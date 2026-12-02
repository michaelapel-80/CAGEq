//! A sine you can retune while it plays: the probe tone the UI scrubs across the spectrum.
//!
//! The UI moves the frequency in events (a pointer move or key repeat every 4-17 ms, never evenly
//! spaced), and each takes a few ms of IPC to arrive. Following the events as they arrive would
//! step the pitch at every one, and a ramp between them still wobbles: the audio thread only knows
//! when an event *arrived*, not when the pointer *was* there, and at 2 octaves/s each ms of
//! that uncertainty is 2.4 cents (the harness in the tests measured ~11 cents peak to peak at
//! 60 Hz updates). So:
//!
//! * **Each event carries the UI's own timestamp**, and the oscillator replays the events on its
//!   own sample clock, [`PLAYOUT_DELAY_SECS`] behind: the first event of a gesture fixes the
//!   offset between the two clocks, later events land at their own time after it, and the
//!   frequency moves in straight lines (in log Hz) from one to the next. The delay is what lets
//!   the next event be known before the line toward it has to start. The tone so follows the
//!   hand's real path, however unevenly the events arrive. Same idea as the scopes' playout clock.
//! * **Phase is continuous.** One accumulator (in cycles, `f64`); only how fast it advances
//!   changes, so no retune can click.
//! * **Two short one-pole smoothers** ([`GLIDE_TAU_SECS`]) round the corners where one line meets
//!   the next, so the frequency's slope is continuous too.
//! * **Level glides the same way** (linear amplitude, [`LEVEL_TAU_SECS`]), which also gives the
//!   start a fade-in and the stop a fade-out with no extra machinery: start at gain 0, stop by
//!   aiming at 0 and waiting for [`TunableSine::is_silent`].
//!
//! Platform-agnostic on purpose, like [`crate::signal`]: the WASAPI render loop lives in the
//! Windows half of the crate; this is only the math, so it's testable anywhere.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

/// Lowest frequency the tone will play.
pub const MIN_HZ: f64 = 10.0;
/// Highest frequency, before the rate-dependent cap in [`clamp_hz`].
pub const MAX_HZ: f64 = 24_000.0;
/// How far behind the UI's events the oscillator replays them. Has to cover one event interval
/// plus the IPC delay, or the line toward the next event can't start on time and the scrub
/// stalls and catches up. On the harness (`glide_ripple_table` in the tests: 60 Hz events ±30 %,
/// 0-3 ms IPC, 2 ms blocks) 25 ms follows the pointer's path exactly where 15 ms still rippled
/// 13 cents at 2 octaves/s, and where chasing events as they arrive ripples 12 cents at the
/// same ~30 ms lag. At 240 Hz events 15 ms would do; 25 covers both.
pub const PLAYOUT_DELAY_SECS: f64 = 0.025;
/// Each of the two corner-rounding poles on the frequency path. Only rounds where one line meets
/// the next (and a jump's ramp); it adds ~2 tau of lag, so it's kept short.
pub const GLIDE_TAU_SECS: f64 = 0.003;
/// Each of the level glide's two poles. Long enough that no level step or start/stop clicks;
/// short enough that a stop still sounds immediate.
pub const LEVEL_TAU_SECS: f64 = 0.008;
/// A pause between events longer than this ends a gesture: the next event re-fixes the clocks'
/// offset (so the delay doesn't creep), and the tone glides to it over the playout delay.
const GESTURE_GAP_MS: f64 = 100.0;
/// The most events [`ToneControl`] holds before dropping the oldest, should the render thread
/// stop draining it. Several seconds of 240 Hz events.
const MAX_PENDING: usize = 2048;
/// The gain below which a fading-out tone counts as finished (-120 dB).
const SILENT_GAIN: f64 = 1e-6;

/// `hz` clamped to what the tone will play at `rate`: [`MIN_HZ`]..[`MAX_HZ`], and never above
/// 0.45 of the rate (a sine at Nyquist is no sine at all). A non-finite `hz` becomes 1 kHz.
pub fn clamp_hz(hz: f64, rate: f64) -> f64 {
    if !hz.is_finite() {
        return 1000.0;
    }
    hz.clamp(MIN_HZ, MAX_HZ.min(0.45 * rate).max(MIN_HZ))
}

/// One frequency event from the UI: where the tone should be, and when the UI saw it there (ms,
/// the UI's own clock; only differences between events are used).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Retune {
    pub at_ms: f64,
    pub hz: f64,
}

/// What the UI writes and the render thread reads. The level is a plain atomic (only the latest
/// matters); frequency events queue, since every one of them is a point on the path. The queue's
/// lock is only ever held to push or to swap out, and the render thread only `try_lock`s it, so
/// it never waits on the UI.
pub struct ToneControl {
    events: Mutex<Vec<Retune>>,
    gain_bits: AtomicU32,
}

impl ToneControl {
    pub fn new(gain: f32) -> Self {
        ToneControl { events: Mutex::new(Vec::new()), gain_bits: AtomicU32::new(gain.to_bits()) }
    }

    pub fn retune(&self, at_ms: f64, hz: f64) {
        if let Ok(mut q) = self.events.lock() {
            if q.len() >= MAX_PENDING {
                q.remove(0);
            }
            q.push(Retune { at_ms, hz });
        }
    }

    pub fn set_gain(&self, gain: f32) {
        self.gain_bits.store(gain.to_bits(), Ordering::Relaxed);
    }

    pub fn gain(&self) -> f32 {
        f32::from_bits(self.gain_bits.load(Ordering::Relaxed))
    }

    /// Move whatever events have arrived into `out` (appended, oldest first). Never blocks: if the
    /// UI holds the lock right now, they're picked up next block.
    pub fn drain_into(&self, out: &mut Vec<Retune>) {
        if let Ok(mut q) = self.events.try_lock() {
            out.append(&mut q);
        }
    }
}

/// One pole's per-sample coefficient for time constant `tau` at `rate`.
fn pole(tau: f64, rate: f64) -> f64 {
    1.0 - (-1.0 / (tau * rate)).exp()
}

/// The oscillator itself. See the module doc for the design.
pub struct TunableSine {
    rate: f64,
    /// Position in the current cycle, `0.0..1.0`.
    phase: f64,
    /// The sample [`next`](Self::next) renders next, on the oscillator's own clock.
    now: f64,
    /// The point the path is coming from (sample time, `ln hz`), and the points still ahead of it.
    from: (f64, f64),
    path: VecDeque<(f64, f64)>,
    /// The current gesture's clock offset: a UI time (ms) and the sample it plays at.
    anchor: Option<(f64, f64)>,
    last_ms: f64,
    delay: f64,
    /// The frequency's two corner-rounding stages, in `ln(hz)`; the second is what plays.
    log_hz: [f64; 2],
    /// The level glide's two stages, linear amplitude; the second is what plays.
    gain: [f64; 2],
    k_freq: f64,
    k_gain: f64,
}

impl TunableSine {
    /// Start at `hz` and silent: the first samples fade in toward whatever gain is asked for.
    pub fn new(rate: f64, hz: f64) -> Self {
        Self::with_params(rate, hz, PLAYOUT_DELAY_SECS, GLIDE_TAU_SECS, LEVEL_TAU_SECS)
    }

    pub fn with_params(rate: f64, hz: f64, delay_secs: f64, glide_tau: f64, level_tau: f64) -> Self {
        let l = clamp_hz(hz, rate).ln();
        TunableSine {
            rate,
            phase: 0.0,
            now: 0.0,
            from: (0.0, l),
            path: VecDeque::new(),
            anchor: None,
            last_ms: f64::NEG_INFINITY,
            delay: delay_secs * rate,
            log_hz: [l, l],
            gain: [0.0, 0.0],
            k_freq: pole(glide_tau, rate),
            k_gain: pole(level_tau, rate),
        }
    }

    /// Add a UI event to the path. Events must be passed in the order the UI sent them.
    ///
    /// The first event of a gesture (none yet, or after a [`GESTURE_GAP_MS`] pause, or a clock
    /// that went backwards) plays one playout delay from now; later ones at their UI time after
    /// it. An event that arrives too late for its slot plays now instead, and moves the offset
    /// with it, so the events after it keep their spacing.
    pub fn retune(&mut self, at_ms: f64, hz: f64) {
        let l = clamp_hz(hz, self.rate).ln();
        let at_ms = if at_ms.is_finite() { at_ms } else { self.last_ms.max(0.0) };
        let new_gesture = self.anchor.is_none() || at_ms - self.last_ms > GESTURE_GAP_MS || at_ms < self.last_ms;
        if new_gesture {
            self.anchor = Some((at_ms, self.now + self.delay));
        }
        let anchor = self.anchor.as_mut().expect("set above");
        let mut s = anchor.1 + (at_ms - anchor.0) * self.rate / 1000.0;
        if s < self.now {
            anchor.1 += self.now - s;
            s = self.now;
        }
        self.last_ms = at_ms;
        match self.path.back() {
            Some(&(prev, _)) => self.path.push_back((s.max(prev), l)),
            None => {
                // Holding still since the last point: the line toward this one starts here, now,
                // not back where the hold began.
                self.from = (self.now, self.from.1);
                self.path.push_back((s, l));
            }
        }
    }

    /// The next sample, at `target_gain` (glided; linear, clamped to >= 0).
    pub fn next(&mut self, target_gain: f64) -> f64 {
        while let Some(&p) = self.path.front() {
            if p.0 > self.now {
                break;
            }
            self.from = p;
            self.path.pop_front();
        }
        let target = match self.path.front() {
            Some(&(t1, l1)) => self.from.1 + (l1 - self.from.1) * (self.now - self.from.0) / (t1 - self.from.0),
            None => self.from.1,
        };
        self.now += 1.0;

        self.log_hz[0] += self.k_freq * (target - self.log_hz[0]);
        self.log_hz[1] += self.k_freq * (self.log_hz[0] - self.log_hz[1]);
        let g = if target_gain.is_finite() { target_gain.max(0.0) } else { 0.0 };
        self.gain[0] += self.k_gain * (g - self.gain[0]);
        self.gain[1] += self.k_gain * (self.gain[0] - self.gain[1]);

        let s = (std::f64::consts::TAU * self.phase).sin() * self.gain[1];
        self.phase += self.log_hz[1].exp() / self.rate;
        self.phase -= self.phase.floor();
        s
    }

    /// The frequency playing right now (Hz).
    pub fn hz(&self) -> f64 {
        self.log_hz[1].exp()
    }

    /// The gain playing right now (linear).
    pub fn gain(&self) -> f64 {
        self.gain[1]
    }

    /// Whether a tone fading toward 0 has got there: both glide stages under -120 dB.
    pub fn is_silent(&self) -> bool {
        self.gain[0] < SILENT_GAIN && self.gain[1] < SILENT_GAIN
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f64 = 48_000.0;

    fn cents(ratio_ln: f64) -> f64 {
        ratio_ln * 1200.0 / std::f64::consts::LN_2
    }

    /// Zero-crossing frequency estimate over `samples`, rising crossings, sub-sample interpolated.
    fn measured_hz(samples: &[f64]) -> f64 {
        let mut first = None;
        let mut last = 0.0;
        let mut count = 0usize;
        for i in 1..samples.len() {
            let (a, b) = (samples[i - 1], samples[i]);
            if a < 0.0 && b >= 0.0 {
                let t = (i - 1) as f64 + a / (a - b);
                if first.is_none() {
                    first = Some(t);
                } else {
                    count += 1;
                }
                last = t;
            }
        }
        count as f64 * RATE / (last - first.unwrap())
    }

    #[test]
    fn settles_on_the_exact_frequency() {
        for hz in [20.0, 440.0, 1000.0, 12_345.0] {
            let mut t = TunableSine::new(RATE, 1000.0);
            t.retune(0.0, hz);
            for _ in 0..(RATE as usize / 2) {
                t.next(0.5);
            }
            let s: Vec<f64> = (0..RATE as usize).map(|_| t.next(0.5)).collect();
            let got = measured_hz(&s);
            assert!((cents((got / hz).ln())).abs() < 0.05, "{hz} Hz played as {got}");
        }
    }

    /// The point of the whole module: any retune, however large or abrupt, never jumps the
    /// waveform. The steepest a sine of amplitude `g` at `f` can move per sample is
    /// `2π·f·g/rate`; a click would be a step far above that.
    #[test]
    fn no_retune_jumps_the_waveform() {
        let mut t = TunableSine::new(RATE, 100.0);
        let mut prev = t.next(0.5);
        let mut ms = 0.0;
        for (i, &target) in [100.0, 8000.0, 30.0, 15_000.0, 15_000.0, 1000.0].iter().enumerate() {
            // Alternate a jump (a new gesture) with a burst of close events, and step the level.
            ms += if i % 2 == 0 { 500.0 } else { 5.0 };
            t.retune(ms, target);
            let gain = if i % 2 == 0 { 0.5 } else { 0.05 };
            for _ in 0..(RATE as usize / 10) {
                let s = t.next(gain);
                let bound = std::f64::consts::TAU * t.hz() * 0.5 / RATE * 1.05 + 1e-4;
                assert!((s - prev).abs() <= bound, "step {} > {bound} at {} Hz", (s - prev).abs(), t.hz());
                prev = s;
            }
        }
    }

    /// A click on a new frequency (one event, a new gesture) glides there over the playout delay
    /// and is settled a few glide constants later.
    #[test]
    fn a_jump_arrives_after_the_playout_delay() {
        let mut t = TunableSine::new(RATE, 100.0);
        t.retune(1000.0, 1600.0);
        // The two poles trail a steep 25 ms ramp by ~2 tau of it; 12 tau later that's < 0.1 cent.
        let settle = ((PLAYOUT_DELAY_SECS + 12.0 * GLIDE_TAU_SECS) * RATE) as usize;
        for _ in 0..settle {
            t.next(0.5);
        }
        assert!(cents((t.hz() / 1600.0).ln()).abs() < 0.5, "at {} Hz", t.hz());
    }

    #[test]
    fn fades_in_from_silence_and_out_to_it() {
        let mut t = TunableSine::new(RATE, 1000.0);
        let first = t.next(0.5).abs();
        assert!(first < 1e-6, "first sample {first} isn't silent");
        for _ in 0..(RATE as usize / 10) {
            t.next(0.5);
        }
        assert!((t.gain() - 0.5).abs() < 1e-3);
        let mut n = 0;
        while !t.is_silent() {
            t.next(0.0);
            n += 1;
            assert!(n < RATE as usize, "never went silent");
        }
        // Two poles of 8 ms down 114 dB from 0.5: about 18 tau. Fast enough to feel immediate.
        assert!((n as f64 / RATE) < 0.2, "fade-out took {} s", n as f64 / RATE);
    }

    #[test]
    fn clamps_to_the_rate_and_the_range() {
        assert_eq!(clamp_hz(5.0, RATE), MIN_HZ);
        assert_eq!(clamp_hz(30_000.0, RATE), 0.45 * RATE);
        assert_eq!(clamp_hz(30_000.0, 192_000.0), MAX_HZ);
        assert_eq!(clamp_hz(f64::NAN, RATE), 1000.0);
        let mut t = TunableSine::new(RATE, 1000.0);
        t.retune(f64::NAN, f64::INFINITY);
        assert!(t.next(f64::NAN).is_finite());
    }

    #[test]
    fn control_queue_keeps_order_and_bounds_its_size() {
        let c = ToneControl::new(0.1);
        for i in 0..(MAX_PENDING + 10) {
            c.retune(i as f64, 100.0 + i as f64);
        }
        let mut out = Vec::new();
        c.drain_into(&mut out);
        assert_eq!(out.len(), MAX_PENDING);
        assert_eq!(out[0].at_ms, 10.0);
        assert!(out.windows(2).all(|w| w[0].at_ms < w[1].at_ms));
        c.drain_into(&mut out);
        assert_eq!(out.len(), MAX_PENDING);
    }

    /// How the oscillator is told about events in the harness.
    #[derive(Clone, Copy, PartialEq)]
    enum Timing {
        /// Stamped with their arrival time, no playout delay: chasing events as they arrive.
        Arrival,
        /// Stamped with the UI's own time, replayed this many seconds behind.
        Stamped(f64),
    }

    /// Scrub as the UI does. The pointer moves at a constant `oct_per_s`; an event fires every
    /// `1/update_hz` ±`jitter` (fraction of the interval) carrying where the pointer was then,
    /// and reaches the audio thread 0-3 ms later (IPC; in order), which picks it up at the start
    /// of its next 2 ms block. Returns the mean lag behind the pointer (s), and the ripple about
    /// the pointer's line delayed by that lag, peak-to-peak and RMS (cents), in steady motion.
    fn scrub(timing: Timing, glide_tau: f64, update_hz: f64, oct_per_s: f64, jitter: f64) -> (f64, f64, f64) {
        let (settle, secs) = (0.5, 1.5);
        let n = (secs * RATE) as usize;
        let block = (0.002 * RATE) as usize;
        let speed = oct_per_s * std::f64::consts::LN_2; // ln(hz) per second
        let start = 20f64.ln();
        let line = |time: f64| start + speed * time;
        let delay = match timing {
            Timing::Arrival => 0.0,
            Timing::Stamped(d) => d,
        };
        let mut t = TunableSine::with_params(RATE, 20.0, delay, glide_tau, LEVEL_TAU_SECS);
        // A deterministic jitter sequence (xorshift), so the table is reproducible.
        let mut rng: u32 = 0x9e37_79b9;
        let mut uniform = move || {
            rng ^= rng << 13;
            rng ^= rng >> 17;
            rng ^= rng << 5;
            rng as f64 / u32::MAX as f64
        };
        let mut events = Vec::new(); // (fired, arrived, value)
        let (mut fired, mut arrived) = (0.0, 0.0f64);
        while fired < secs {
            arrived = arrived.max(fired + 0.003 * uniform());
            events.push((fired, arrived, line(fired)));
            fired += (1.0 + jitter * (2.0 * uniform() - 1.0)) / update_hz;
        }
        let mut next = 0;
        let mut played = Vec::new();
        for i in 0..n {
            let time = i as f64 / RATE;
            if i % block == 0 {
                while next < events.len() && events[next].1 <= time {
                    let (fired, arrived, value) = events[next];
                    let stamp = if timing == Timing::Arrival { arrived } else { fired };
                    t.retune(stamp * 1000.0, value.exp());
                    next += 1;
                }
            }
            t.next(0.5);
            if time > settle {
                played.push((time, t.hz().ln()));
            }
        }
        let lag = played.iter().map(|&(time, l)| (line(time) - l) / speed).sum::<f64>() / played.len() as f64;
        let resid: Vec<f64> = played.iter().map(|&(time, l)| cents(l - line(time - lag))).collect();
        let lo = resid.iter().cloned().fold(f64::INFINITY, f64::min);
        let hi = resid.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        let rms = (resid.iter().map(|r| r * r).sum::<f64>() / resid.len() as f64).sqrt();
        (lag, hi - lo, rms)
    }

    /// The harness the design was chosen on. Run with
    /// `cargo test -p cageq-monitor glide_ripple_table -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn glide_ripple_table() {
        println!("timing      | tau ms | updates/s | oct/s | lag ms | cents p-p | cents rms");
        let timings = [Timing::Arrival, Timing::Stamped(0.015), Timing::Stamped(0.025), Timing::Stamped(0.035)];
        for timing in timings {
            for tau_ms in [1.0, 3.0, 10.0] {
                for update_hz in [60.0, 240.0] {
                    for oct in [0.5, 2.0, 6.0] {
                        let (lag, pp, rms) = scrub(timing, tau_ms / 1000.0, update_hz, oct, 0.3);
                        let name = match timing {
                            Timing::Arrival => "arrival".to_string(),
                            Timing::Stamped(d) => format!("stamped {:>2}", (d * 1000.0) as u32),
                        };
                        println!(
                            "{name:<11} | {tau_ms:>6} | {update_hz:>9} | {oct:>5} | {:>6.1} | {pp:>9.2} | {rms:>9.2}",
                            lag * 1000.0
                        );
                    }
                }
            }
        }
    }

    /// The default design follows a brisk, jittery 60 Hz-updated scrub within a fraction of a
    /// cent of the pointer's own path, which is the "absolutely smooth" requirement.
    #[test]
    fn default_design_scrubs_smoothly() {
        let (lag, pp, _) = scrub(Timing::Stamped(PLAYOUT_DELAY_SECS), GLIDE_TAU_SECS, 60.0, 2.0, 0.3);
        assert!(pp < 1.0, "ripple {pp} cents p-p");
        assert!(lag < 0.04, "lag {lag} s");
    }
}
