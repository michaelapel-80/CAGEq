//! A probe tone you can retune while it plays: what the UI scrubs across the spectrum. Either a
//! sine or a narrow band of noise.
//!
//! The UI moves the frequency in events (a pointer move or key repeat every 4-17 ms, never evenly
//! spaced), and each takes a few ms of IPC to arrive. Following the events as they arrive would
//! step the pitch at every one, and a ramp between them still wobbles: the audio thread only knows
//! when an event *arrived*, not when the pointer *was* there, and at 2 octaves/s each ms of
//! that uncertainty is 2.4 cents (the harness in the tests measured ~11 cents peak to peak at
//! 60 Hz updates). So:
//!
//! * **Each event carries the UI's own timestamp**, and the tone replays the events on its own
//!   sample clock, [`PLAYOUT_DELAY_SECS`] behind: the first event of a gesture fixes the offset
//!   between the two clocks, later events land at their own time after it, and the frequency
//!   moves in straight lines (in log Hz) from one to the next. The delay is what lets the next
//!   event be known before the line toward it has to start. The tone so follows the hand's real
//!   path, however unevenly the events arrive. Same idea as the scopes' playout clock.
//! * **Phase is continuous.** One accumulator (in cycles, `f64`); only how fast it advances
//!   changes, so no retune can click.
//! * **Two short one-pole smoothers** ([`GLIDE_TAU_SECS`]) round the corners where one line meets
//!   the next, so the frequency's slope is continuous too.
//! * **Anything that can't glide switches in silence.** A gesture that starts far from where the
//!   tone is (a band's T, a typed frequency) would otherwise glide there over the playout delay,
//!   and three octaves in 25 ms is a chirp. Past [`JUMP_OCTAVES`] the tone fades out over
//!   [`DIP_SECS`], changes frequency in the silence, and fades back in. A waveform change takes
//!   the same dip.
//! * **Level glides the same way** (linear amplitude, [`LEVEL_TAU_SECS`]), which also gives the
//!   start a fade-in and the stop a fade-out with no extra machinery: start at gain 0, stop by
//!   aiming at 0 and waiting for [`TunableTone::is_silent`].
//!
//! **Noise** ([`Wave::Noise`]) is white noise through two cascaded state-variable bandpasses,
//! [`NOISE_BAND_OCTAVES`] wide at -3 dB. The SVF (Simper's trapezoidal form) is the one that stays
//! well-behaved with its frequency moving every sample, so the band glides on the same path the
//! sine does. Each band is scaled to the RMS of a sine at the same level, so switching waveform
//! doesn't change loudness and any two bands are electrically equal: a loudness difference heard
//! between them is the headphone (and the ear), not the generator. A band is far less sensitive to
//! how the headphones sit than a sine, whose level at one exact frequency moves with every
//! reseating. A narrow band rings for a long time (~180 ms at 20 Hz), so wherever it starts afresh
//! (a jump, a waveform switch) the filter is run ahead in the silence first and comes in already
//! at its full, steady level.
//!
//! **The band has some width between the ears** ([`noise_correlation`]). The same noise on both
//! sides sits at a point in the middle of the head; two independent noises are heard as just that,
//! one at each ear. So two noises go out as mid and side, left `a·m + b·s` and right `a·m - b·s`
//! with `a² + b² = 1`: that sets the correlation between the ears and leaves each ear's level
//! exactly as it was. In the bass the band stays mono: it fluctuates only as fast as it is wide
//! (~6 Hz at 100 Hz), and a difference that slow is heard as the noise drifting from side to side.
//!
//! (An alternating mode, probe / below / probe / above in bursts, was tried in `656cc52` and
//! removed: by ear it didn't add much.)
//!
//! Platform-agnostic on purpose, like [`crate::signal`]: the WASAPI render loop lives in the
//! Windows half of the crate; this is only the math, so it's testable anywhere.

use std::collections::VecDeque;
use std::f64::consts::{LN_2, PI, TAU};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

/// Lowest frequency the tone will play.
pub const MIN_HZ: f64 = 10.0;
/// Highest frequency, before the rate-dependent cap in [`clamp_hz`].
pub const MAX_HZ: f64 = 24_000.0;
/// How far behind the UI's events the tone replays them. Has to cover one event interval plus
/// the IPC delay, or the line toward the next event can't start on time and the scrub stalls and
/// catches up. On the harness (`glide_ripple_table` in the tests: 60 Hz events ±30 %, 0-3 ms IPC,
/// 2 ms blocks) 25 ms follows the pointer's path exactly where 15 ms still rippled 13 cents at
/// 2 octaves/s, and where chasing events as they arrive ripples 12 cents at the same ~30 ms lag.
/// At 240 Hz events 15 ms would do; 25 covers both.
pub const PLAYOUT_DELAY_SECS: f64 = 0.025;
/// Each of the two corner-rounding poles on the frequency path. Only rounds where one line meets
/// the next; it adds ~2 tau of lag, so it's kept short.
pub const GLIDE_TAU_SECS: f64 = 0.003;
/// Each of the level glide's two poles. Long enough that no level step or start/stop clicks;
/// short enough that a stop still sounds immediate.
pub const LEVEL_TAU_SECS: f64 = 0.008;
/// How far (octaves) a new gesture has to start from the playing frequency to count as a jump,
/// which dips (see the module doc) instead of gliding. Wider than the probe's coarse arrow step
/// (1/6 octave), which should still glide.
pub const JUMP_OCTAVES: f64 = 0.25;
/// Each half of a dip: the fade out, then the fade back in (raised cosine, so neither end has a
/// corner to click on).
pub const DIP_SECS: f64 = 0.010;
/// The noise band's width at -3 dB, in octaves: a semitone. A third of an octave (the classic
/// band) was too broad by ear to place a narrow resonance; this still averages over enough
/// frequencies not to move with the headphones' fit the way a sine does.
pub const NOISE_BAND_OCTAVES: f64 = 1.0 / 12.0;
/// The noise band's correlation between left and right: 1 (mono) up to the first frequency (Hz),
/// easing in log frequency to [`NOISE_CORRELATION`] at the second. See [`noise_correlation`].
/// Chosen by ear: 0.8 was very spacious, and 0.98 is already enough to leave the middle of the head.
const NOISE_WIDTH_HZ: (f64, f64) = (200.0, 1000.0);
const NOISE_CORRELATION: f64 = 0.98;
/// How far a restarted noise band's filter is run ahead before it's heard, in its own time
/// constants (amplitude; the variance is then within e^-16 of steady), and the most it's allowed
/// to cost (seconds of samples, computed at once in the render loop).
const NOISE_PRIME_TAUS: f64 = 8.0;
const NOISE_PRIME_MAX_SECS: f64 = 0.5;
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

/// What the tone sounds like.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Wave {
    Sine,
    /// A [`NOISE_BAND_OCTAVES`]-wide band of noise centred on the frequency.
    Noise,
}

/// What the UI writes and the render thread reads. Level and waveform are plain atomics (only the
/// latest matters); frequency events queue, since every one of them is a point on the path. The
/// queue's lock is only ever held to push or to swap out, and the render thread only `try_lock`s
/// it, so it never waits on the UI.
pub struct ToneControl {
    events: Mutex<Vec<Retune>>,
    gain_bits: AtomicU32,
    /// 1: noise; 0: sine.
    wave_bits: AtomicU32,
}

impl ToneControl {
    pub fn new(gain: f32, wave: Wave) -> Self {
        let c = ToneControl { events: Mutex::new(Vec::new()), gain_bits: AtomicU32::new(gain.to_bits()), wave_bits: AtomicU32::new(0) };
        c.set_wave(wave);
        c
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

    pub fn set_wave(&self, wave: Wave) {
        self.wave_bits.store((wave == Wave::Noise) as u32, Ordering::Relaxed);
    }

    pub fn wave(&self) -> Wave {
        if self.wave_bits.load(Ordering::Relaxed) != 0 { Wave::Noise } else { Wave::Sine }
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

/// A raised-cosine ramp from 0 to 1 as `x` goes 0 to 1 (clamped).
fn rise(x: f64) -> f64 {
    0.5 * (1.0 - (PI * x.clamp(0.0, 1.0)).cos())
}

/// How alike the noise band's left and right are when centred on `hz`: 1 is mono, 0 unrelated.
/// Mono in the bass and less so further up, the way a diffuse sound field reaches the two ears.
pub fn noise_correlation(hz: f64) -> f64 {
    let (lo, hi) = NOISE_WIDTH_HZ;
    1.0 - (1.0 - NOISE_CORRELATION) * rise((hz / lo).ln() / (hi / lo).ln())
}

/// A fade out, a switch in the silence, and a fade back in (sample times).
#[derive(Debug, Clone, Copy)]
struct Dip {
    start: f64,
    mid: f64,
    end: f64,
    /// The frequency to switch to (`ln hz`); `None` leaves it where the path has it.
    target: Option<f64>,
    switched: bool,
}

impl Dip {
    fn env(&self, now: f64) -> f64 {
        if now < self.mid {
            1.0 - rise((now - self.start) / (self.mid - self.start))
        } else {
            rise((now - self.mid) / (self.end - self.mid))
        }
    }
}

/// One state-variable filter stage (Simper's trapezoidal SVF), bandpass output.
#[derive(Debug, Clone, Copy, Default)]
struct Svf {
    ic1: f64,
    ic2: f64,
}

impl Svf {
    /// One sample through, at the coefficients `(a1, a2, a3)`; returns the bandpass (`v1`).
    fn bandpass(&mut self, x: f64, (a1, a2, a3): (f64, f64, f64)) -> f64 {
        let v3 = x - self.ic2;
        let v1 = a1 * self.ic1 + a2 * v3;
        let v2 = self.ic2 + a2 * self.ic1 + a3 * v3;
        self.ic1 = 2.0 * v1 - self.ic1;
        self.ic2 = 2.0 * v2 - self.ic2;
        v1
    }
}

/// One noise: its white source and its two identical SVF bandpasses.
#[derive(Debug, Clone)]
struct Lane {
    rng: u32,
    stages: [Svf; 2],
}

impl Lane {
    /// Uniform white noise in -1..1 (variance 1/3).
    fn white(&mut self) -> f64 {
        self.rng ^= self.rng << 13;
        self.rng ^= self.rng >> 17;
        self.rng ^= self.rng << 5;
        self.rng as f64 / u32::MAX as f64 * 2.0 - 1.0
    }

    /// `x` through the cascade, at [`BandNoise::coefficients`] (unity gain at the centre).
    fn filter(&mut self, x: f64, (coef, k): ((f64, f64, f64), f64)) -> f64 {
        self.stages.iter_mut().fold(x, |x, s| k * s.bandpass(x, coef))
    }
}

/// The band-noise source: two independent noises in the same band, played as mid and side.
#[derive(Debug, Clone)]
struct BandNoise {
    lanes: [Lane; 2],
    /// The band's edges as multiples of its centre: 2^(∓b/2).
    edges: (f64, f64),
}

/// Two identical second-order bandpasses, |H|² = 1/(1 + Q²x²)² with x = f/fc - fc/f, are -3 dB
/// where Q·x is this.
const CASCADE_3DB_QX: f64 = 0.643_594_252_905_582_6; // sqrt(√2 - 1)

impl BandNoise {
    fn new() -> Self {
        let h = NOISE_BAND_OCTAVES / 2.0;
        let lane = |rng| Lane { rng, stages: [Svf::default(); 2] };
        BandNoise { lanes: [lane(0x2545_f491), lane(0x9e37_79b9)], edges: (2f64.powf(-h), 2f64.powf(h)) }
    }

    /// Start afresh at `hz`: clear the old band's state, then run the filter ahead on its own noise
    /// until the new band is steady, so it isn't heard building up (see [`NOISE_PRIME_TAUS`]).
    fn prime(&mut self, hz: f64, rate: f64) {
        let coef = self.coefficients(hz, rate);
        // Each stage's amplitude time constant: Q/(π·fc), Q = 1/k.
        let tau = 1.0 / (coef.1 * PI * hz);
        let n = (NOISE_PRIME_TAUS * tau).min(NOISE_PRIME_MAX_SECS) * rate;
        for lane in &mut self.lanes {
            lane.stages = [Svf::default(); 2];
            for _ in 0..n as usize {
                let w = lane.white();
                lane.filter(w, coef);
            }
        }
    }

    /// The stages' coefficients `(a1, a2, a3)` and damping `k` (= 1/Q) for a band at `hz`.
    ///
    /// Designed from its edges, both pre-warped, rather than from its centre and a fixed Q: the
    /// bilinear transform squeezes everything toward Nyquist, and a band pre-warped at its centre
    /// only came out at half its width by 16 kHz at 48 kHz (edges at -9 and -13 dB), which is
    /// where treble resonances get probed. The analog prototype's centre is the edges' geometric
    /// mean, so the edges are exactly where they should be and the peak sits a few cents above
    /// `hz` up there, which doesn't matter for a band. The top edge is held under Nyquist.
    fn coefficients(&self, hz: f64, rate: f64) -> ((f64, f64, f64), f64) {
        let lo = (PI * hz * self.edges.0 / rate).tan();
        let hi = (PI * hz * self.edges.1 / rate).min(0.49 * PI).tan();
        let g = (lo * hi).sqrt();
        let k = (hi - lo) / (CASCADE_3DB_QX * g);
        let a1 = 1.0 / (1.0 + g * (g + k));
        ((a1, g * a1, g * g * a1), k)
    }

    /// The next sample of the band centred on `hz`, left and right, each at the RMS of a unit sine
    /// (1/√2) whatever the correlation between them.
    fn next(&mut self, hz: f64, rate: f64) -> [f64; 2] {
        let r = noise_correlation(hz);
        let scale = self.scale(hz, rate);
        let [mid, side] = self.next_pair(hz, rate);
        let (m, s) = (((1.0 + r) / 2.0).sqrt() * mid, ((1.0 - r) / 2.0).sqrt() * side);
        [scale * (m + s), scale * (m - s)]
    }

    /// The two independent noises' next samples, filtered but not scaled.
    fn next_pair(&mut self, hz: f64, rate: f64) -> [f64; 2] {
        let coef = self.coefficients(hz, rate);
        self.lanes.each_mut().map(|lane| {
            let w = lane.white();
            lane.filter(w, coef)
        })
    }

    /// What brings the filtered noise to the RMS of a unit sine.
    fn scale(&self, hz: f64, rate: f64) -> f64 {
        // The cascade's noise bandwidth is π·fc/(4Q) (exact for the analog prototype, by
        // Glasser's substitution), and with the edges pre-warped the digital band keeps that
        // shape in log frequency. So white noise of variance 1/3 comes out at variance
        // π·fc/(4Q)·(2/rate)/3, and this scales it to 1/2. The tests hold it to the sine's RMS
        // across the range.
        let q = CASCADE_3DB_QX / (self.edges.1 - self.edges.0);
        (3.0 * rate * q / (PI * hz)).sqrt()
    }
}

/// The tone itself. See the module doc for the design.
pub struct TunableTone {
    rate: f64,
    /// Position in the current cycle, `0.0..1.0`.
    phase: f64,
    /// The sample [`next`](Self::next) renders next, on the tone's own clock.
    now: f64,
    /// The point the path is coming from (sample time, `ln hz`), and the points still ahead of it.
    from: (f64, f64),
    path: VecDeque<(f64, f64)>,
    /// The current gesture's clock offset: a UI time (ms) and the sample it plays at.
    anchor: Option<(f64, f64)>,
    last_ms: f64,
    delay: f64,
    dip: Option<Dip>,
    /// The waveform playing, and the one asked for (switched to in a dip's silence).
    wave: Wave,
    wave_next: Wave,
    noise: BandNoise,
    /// The frequency's two corner-rounding stages, in `ln(hz)`; the second is what plays.
    log_hz: [f64; 2],
    /// The level glide's two stages, linear amplitude; the second is what plays.
    gain: [f64; 2],
    k_freq: f64,
    k_gain: f64,
}

impl TunableTone {
    /// Start at `hz`, a sine, steady, and silent: the first samples fade in toward whatever gain
    /// is asked for.
    pub fn new(rate: f64, hz: f64) -> Self {
        Self::with_params(rate, hz, PLAYOUT_DELAY_SECS, GLIDE_TAU_SECS, LEVEL_TAU_SECS)
    }

    pub fn with_params(rate: f64, hz: f64, delay_secs: f64, glide_tau: f64, level_tau: f64) -> Self {
        let l = clamp_hz(hz, rate).ln();
        TunableTone {
            rate,
            phase: 0.0,
            now: 0.0,
            from: (0.0, l),
            path: VecDeque::new(),
            anchor: None,
            last_ms: f64::NEG_INFINITY,
            delay: delay_secs * rate,
            dip: None,
            wave: Wave::Sine,
            wave_next: Wave::Sine,
            noise: BandNoise::new(),
            log_hz: [l, l],
            gain: [0.0, 0.0],
            k_freq: pole(glide_tau, rate),
            k_gain: pole(level_tau, rate),
        }
    }

    /// Fade out and switch in the silence: to `target` (`ln hz`) if given, and to `wave_next`.
    /// A dip already fading out just takes the new target; one fading back in turns around from
    /// where its envelope has got to, so the level never steps.
    fn begin_dip(&mut self, target: Option<f64>) {
        let half = DIP_SECS * self.rate;
        let start = match self.dip {
            Some(d) if !d.switched => {
                if let Some(t) = target {
                    self.dip = Some(Dip { target: Some(t), ..d });
                }
                return;
            }
            Some(d) => {
                // Fading back in at `e`: start the new fade-out at the point where it is also `e`.
                let e = d.env(self.now);
                self.now - half * (2.0 * e - 1.0).clamp(-1.0, 1.0).acos() / PI
            }
            None => self.now,
        };
        self.dip = Some(Dip { start, mid: start + half, end: start + 2.0 * half, target, switched: false });
    }

    /// Add a UI event to the path. Events must be passed in the order the UI sent them.
    ///
    /// The first event of a gesture (none yet, or after a [`GESTURE_GAP_MS`] pause, or a clock
    /// that went backwards) plays one playout delay from now (or, a jump, in a dip); later ones at
    /// their UI time after it. An event that arrives too late for its slot plays now instead, and
    /// moves the offset with it, so the events after it keep their spacing.
    pub fn retune(&mut self, at_ms: f64, hz: f64) {
        let l = clamp_hz(hz, self.rate).ln();
        let at_ms = if at_ms.is_finite() { at_ms } else { self.last_ms.max(0.0) };
        let new_gesture = self.anchor.is_none() || at_ms - self.last_ms > GESTURE_GAP_MS || at_ms < self.last_ms;
        if new_gesture {
            self.anchor = Some((at_ms, self.now + self.delay));
            // Where the tone is heading: a dip under way counts as being at its target.
            let heading = self.dip.and_then(|d| d.target).unwrap_or(self.log_hz[1]);
            if (l - heading).abs() > JUMP_OCTAVES * LN_2 {
                self.path.clear();
                self.last_ms = at_ms;
                self.begin_dip(Some(l));
                return;
            }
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

    /// Switch waveform: through a dip, or at once while the tone is silent.
    pub fn set_wave(&mut self, wave: Wave) {
        if wave == self.wave_next {
            return;
        }
        self.wave_next = wave;
        if self.is_silent() && self.dip.is_none() {
            self.wave = wave;
            if wave == Wave::Noise {
                self.noise.prime(self.hz(), self.rate);
            }
        } else {
            self.begin_dip(None);
        }
    }

    /// The dip's envelope this sample, switching at its midpoint.
    fn step_dip(&mut self) -> f64 {
        let Some(mut d) = self.dip else { return 1.0 };
        if self.now >= d.mid && !d.switched {
            d.switched = true;
            if let Some(t) = d.target {
                self.from = (self.now, t);
                self.log_hz = [t, t];
            }
            self.wave = self.wave_next;
            if self.wave == Wave::Noise {
                self.noise.prime(clamp_hz(self.log_hz[1].exp(), self.rate), self.rate);
            }
        }
        let env = d.env(self.now);
        self.dip = if self.now >= d.end { None } else { Some(d) };
        if self.dip.is_none() { 1.0 } else { env }
    }

    /// The next sample, left and right, at `target_gain` (glided; linear, clamped to >= 0). A sine
    /// is the same on both.
    pub fn next(&mut self, target_gain: f64) -> [f64; 2] {
        let env = self.step_dip();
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

        let hz = clamp_hz(self.log_hz[1].exp(), self.rate);
        let s = match self.wave {
            Wave::Sine => [(TAU * self.phase).sin(); 2],
            Wave::Noise => self.noise.next(hz, self.rate),
        };
        self.phase += hz / self.rate;
        self.phase -= self.phase.floor();
        s.map(|s| s * self.gain[1] * env)
    }

    /// The frequency playing right now (Hz).
    pub fn hz(&self) -> f64 {
        self.log_hz[1].exp()
    }

    /// The waveform playing right now.
    pub fn wave(&self) -> Wave {
        self.wave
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
            let mut t = TunableTone::new(RATE, 1000.0);
            t.retune(0.0, hz);
            for _ in 0..(RATE as usize / 2) {
                t.next(0.5);
            }
            let s: Vec<f64> = (0..RATE as usize).map(|_| t.next(0.5)[0]).collect();
            let got = measured_hz(&s);
            assert!((cents((got / hz).ln())).abs() < 0.05, "{hz} Hz played as {got}");
        }
    }

    /// The point of the whole module: any retune, however large or abrupt, never jumps the
    /// waveform. The steepest a sine of amplitude `g` at `f` can move per sample is
    /// `2π·f·g/rate`; a click would be a step far above that.
    #[test]
    fn no_retune_jumps_the_waveform() {
        let mut t = TunableTone::new(RATE, 100.0);
        let mut prev = t.next(0.5)[0];
        // Two jumps 15 ms apart on the audio clock: the second catches the first's dip fading
        // back in, which has to turn around from where its envelope is, not restart at full.
        t.retune(0.0, 2000.0);
        for _ in 0..(1.5 * DIP_SECS * RATE) as usize {
            let s = t.next(0.5)[0];
            let bound = std::f64::consts::TAU * t.hz() * 0.5 / RATE * 1.05 + 1e-4;
            assert!((s - prev).abs() <= bound, "step {} > {bound} at {} Hz", (s - prev).abs(), t.hz());
            prev = s;
        }
        t.retune(500.0, 200.0);
        let mut ms = 1000.0;
        for (i, &target) in [100.0, 8000.0, 30.0, 15_000.0, 15_000.0, 1000.0].iter().enumerate() {
            // Alternate a jump (a new gesture) with a burst of close events, and step the level.
            ms += if i % 2 == 0 { 500.0 } else { 5.0 };
            t.retune(ms, target);
            let gain = if i % 2 == 0 { 0.5 } else { 0.05 };
            for _ in 0..(RATE as usize / 10) {
                let s = t.next(gain)[0];
                let bound = std::f64::consts::TAU * t.hz() * 0.5 / RATE * 1.05 + 1e-4;
                assert!((s - prev).abs() <= bound, "step {} > {bound} at {} Hz", (s - prev).abs(), t.hz());
                prev = s;
            }
        }
    }

    /// A jump (a new gesture far from the playing frequency) never sweeps through the frequencies
    /// in between: it fades out, switches in the silence, and fades back in, all within two
    /// `DIP_SECS`, landing exactly on the target.
    #[test]
    fn a_jump_dips_instead_of_chirping() {
        let mut t = TunableTone::new(RATE, 100.0);
        for _ in 0..(RATE as usize / 10) {
            t.next(0.5);
        }
        t.retune(1000.0, 1600.0);
        let mut samples = Vec::new();
        for _ in 0..((2.0 * DIP_SECS * RATE) as usize + 2) {
            let s = t.next(0.5)[0];
            let hz = t.hz();
            let near = |f: f64| (hz / f - 1.0).abs() < 1e-9;
            assert!(near(100.0) || near(1600.0), "swept through {hz} Hz");
            samples.push((s, hz));
        }
        // At the switch the output is silent.
        let switch = samples.iter().position(|&(_, hz)| hz > 200.0).unwrap();
        assert!(samples[switch].0.abs() < 1e-3, "switched at {}", samples[switch].0);
        assert!((t.gain() - 0.5).abs() < 1e-3);
    }

    /// A short hop (a new gesture within `JUMP_OCTAVES`, like an arrow step after a pause) still
    /// glides, and arrives after the playout delay.
    #[test]
    fn a_short_hop_glides() {
        let mut t = TunableTone::new(RATE, 1000.0);
        t.retune(1000.0, 1100.0);
        let settle = ((PLAYOUT_DELAY_SECS + 12.0 * GLIDE_TAU_SECS) * RATE) as usize;
        let mut prev = t.hz();
        for _ in 0..settle {
            t.next(0.5);
            // Glides: moves through the frequencies in between, never back.
            assert!(t.hz() >= prev - 1e-9);
            prev = t.hz();
        }
        assert!(cents((t.hz() / 1100.0).ln()).abs() < 0.5, "at {} Hz", t.hz());
    }

    #[test]
    fn fades_in_from_silence_and_out_to_it() {
        let mut t = TunableTone::new(RATE, 1000.0);
        let first = t.next(0.5)[0].abs();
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
        let mut t = TunableTone::new(RATE, 1000.0);
        t.retune(f64::NAN, f64::INFINITY);
        assert!(t.next(f64::NAN)[0].is_finite());
    }

    #[test]
    fn control_queue_keeps_order_and_bounds_its_size() {
        let c = ToneControl::new(0.1, Wave::Sine);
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

    fn noise_tone(hz: f64) -> TunableTone {
        let mut t = TunableTone::new(RATE, hz);
        t.set_wave(Wave::Noise);
        assert_eq!(t.wave(), Wave::Noise, "silent at the start, so no dip");
        t
    }

    fn rms(s: &[f64]) -> f64 {
        (s.iter().map(|x| x * x).sum::<f64>() / s.len() as f64).sqrt()
    }

    /// The band is NOISE_BAND_OCTAVES wide at -3 dB, wherever it's centred, up into the treble
    /// where the bilinear warp would otherwise squeeze it (see `BandNoise::filter`).
    #[test]
    fn noise_band_has_its_width() {
        for f0 in [50.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0] {
            for edge in [-0.5, 0.5] {
                let f = f0 * 2f64.powf(edge * NOISE_BAND_OCTAVES);
                let mut n = BandNoise::new();
                let out: Vec<f64> = (0..RATE as usize).map(|i| {
                    let coef = n.coefficients(f0, RATE);
                    n.lanes[0].filter((TAU * f * i as f64 / RATE).sin(), coef)
                }).collect();
                let db = 20.0 * (rms(&out[RATE as usize / 2..]) * 2f64.sqrt()).log10();
                assert!((db + 3.0).abs() < 0.05, "{f0} Hz band at {f:.0} Hz: {db:.2} dB");
            }
        }
    }

    /// A band of noise plays at the RMS of the sine at the same level, so switching waveform
    /// doesn't change loudness. Exact rather than measured: white noise of variance 1/3 through a
    /// filter comes out at 1/3 times its impulse response's energy (a band this narrow would need
    /// minutes of noise per frequency to measure to a fraction of a dB in the bass).
    #[test]
    fn noise_matches_the_sine_rms() {
        for hz in [20.0, 100.0, 1000.0, 5000.0, 12_000.0, 16_000.0, 20_000.0] {
            let mut n = BandNoise::new();
            let coef = n.coefficients(hz, RATE);
            let tau = 1.0 / (coef.1 * PI * hz);
            let mut energy = 0.0;
            for i in 0..((40.0 * tau).max(1.0) * RATE) as usize {
                let x = if i == 0 { 1.0 } else { 0.0 };
                let h = n.lanes[0].filter(x, coef);
                energy += h * h;
            }
            let var = energy / 3.0 * n.scale(hz, RATE).powi(2);
            let db = 10.0 * (var / 0.5).log10();
            assert!(db.abs() < 0.4, "{hz} Hz band {db:+.2} dB off the sine");
        }
        // And end to end, where a measurement is quick enough: the noise source really has the
        // variance assumed.
        let mut t = noise_tone(8000.0);
        let s: Vec<[f64; 2]> = (0..8 * RATE as usize).map(|_| t.next(0.5)).skip(RATE as usize / 10).collect();
        for ear in 0..2 {
            let one: Vec<f64> = s.iter().map(|s| s[ear]).collect();
            let db = 20.0 * (rms(&one) / (0.5 / 2f64.sqrt())).log10();
            assert!(db.abs() < 0.3, "8 kHz band, ear {ear}, measured {db:+.2} dB off the sine");
        }
    }

    /// The ears get the intended correlation: identical in the bass, `NOISE_CORRELATION` in the
    /// treble, and the sine always the same on both.
    #[test]
    fn noise_has_the_intended_width() {
        assert_eq!(noise_correlation(20.0), 1.0);
        assert_eq!(noise_correlation(NOISE_WIDTH_HZ.0), 1.0);
        assert!((noise_correlation(20_000.0) - NOISE_CORRELATION).abs() < 1e-12);
        let mut t = noise_tone(100.0);
        assert!((0..RATE as usize).all(|_| { let [l, r] = t.next(0.5); l == r }), "bass isn't mono");
        for hz in [500.0, 2000.0, 8000.0] {
            let mut t = noise_tone(hz);
            let (mut ll, mut rr, mut lr) = (0.0, 0.0, 0.0);
            for _ in 0..60 * RATE as usize {
                let [l, r] = t.next(0.5);
                ll += l * l;
                rr += r * r;
                lr += l * r;
            }
            let got = lr / (ll * rr).sqrt();
            // Judged as the part that differs: near 1, a fixed tolerance couldn't tell it from mono.
            let (got, want) = (1.0 - got, 1.0 - noise_correlation(hz));
            assert!((got / want - 1.0).abs() < 0.1, "{hz} Hz: {got:.4} short of mono, not {want:.4}");
        }
        let mut t = TunableTone::new(RATE, 1000.0);
        assert!((0..4800).all(|_| { let [l, r] = t.next(0.5); l == r }), "the sine isn't mono");
    }

    /// How much a band's image drifts between the ears: the level difference (dB) and the time
    /// difference (µs) over ~100 ms, about as fast as hearing follows a moving source, as RMS over
    /// a minute. What the correlation's frequency range was chosen on. Run with
    /// `cargo test --release -p cageq-monitor image_drift_table -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn image_drift_table() {
        println!("Hz    | r played | level, time drift | at r {NOISE_CORRELATION} | at r 0");
        for hz in [50.0, 100.0, 200.0, 300.0, 400.0, 500.0, 700.0, 1000.0, 2000.0, 5000.0, 10_000.0] {
            let drift = |r: f64| {
                let mut n = BandNoise::new();
                n.prime(hz, RATE);
                let (a, b) = (((1.0 + r) / 2.0).sqrt(), ((1.0 - r) / 2.0).sqrt());
                let quarter = (RATE / (4.0 * hz)).round().max(1.0) as usize;
                let mut past = vec![0.0; quarter];
                let k = pole(0.1, RATE);
                let (mut ll, mut rr, mut lr, mut lq) = (0.0, 0.0, 0.0, 0.0);
                let (mut level, mut time, mut count) = (0.0, 0.0, 0.0);
                for i in 0..60 * RATE as usize {
                    let [m, s] = n.next_pair(hz, RATE);
                    let (l, r) = (a * m + b * s, a * m - b * s);
                    // The right ear a quarter period ago: its quadrature, for the phase between them.
                    let q = std::mem::replace(&mut past[i % quarter], r);
                    for (avg, x) in [(&mut ll, l * l), (&mut rr, r * r), (&mut lr, l * r), (&mut lq, l * q)] {
                        *avg += k * (x - *avg);
                    }
                    if i > RATE as usize {
                        level += (10.0 * (ll / rr).log10()).powi(2);
                        time += (lq.atan2(lr) / (TAU * hz) * 1e6).powi(2);
                        count += 1.0;
                    }
                }
                format!("{:>5.1} dB {:>5.0} us", (level / count).sqrt(), (time / count).sqrt())
            };
            println!("{hz:>5} | {:.2} | {} | {} | {}", noise_correlation(hz), drift(noise_correlation(hz)), drift(NOISE_CORRELATION), drift(0.0));
        }
    }

    /// A band started afresh comes in at its steady level, not building up over its (long) ring
    /// time. Averaged over many starts, since one short stretch of narrow-band noise says little.
    #[test]
    fn a_primed_band_starts_at_full_level() {
        let hz = 200.0;
        let first = (0.02 * RATE) as usize; // about one time constant here
        let mean_start_energy = |prime: bool| {
            let mut n = BandNoise::new();
            let mut sum = 0.0;
            let trials = 200;
            for _ in 0..trials {
                if prime {
                    n.prime(hz, RATE);
                } else {
                    n.lanes[0].stages = [Svf::default(); 2];
                    n.lanes[1].stages = [Svf::default(); 2];
                }
                sum += (0..first).map(|_| n.next(hz, RATE)[0].powi(2)).sum::<f64>() / first as f64;
            }
            sum / trials as f64 / 0.5
        };
        let primed = mean_start_energy(true);
        let cold = mean_start_energy(false);
        assert!((primed - 1.0).abs() < 0.3, "primed start at {primed:.2} of steady");
        assert!(cold < 0.6, "the test can't tell: a cold start at {cold:.2} of steady");
    }

    /// Changing waveform while playing dips: the switch happens in silence and the tone comes back
    /// at full level within the dip's length.
    #[test]
    fn a_waveform_switch_dips() {
        let mut t = TunableTone::new(RATE, 1000.0);
        for _ in 0..(RATE as usize / 10) {
            t.next(0.5);
        }
        t.set_wave(Wave::Noise);
        let mut prev_wave = t.wave();
        let mut switched_at = None;
        for i in 0..(2.0 * DIP_SECS * RATE) as usize + 2 {
            let s = t.next(0.5)[0];
            if t.wave() != prev_wave {
                assert!(s.abs() < 1e-3, "switched at {s}");
                switched_at = Some(i);
                prev_wave = t.wave();
            }
        }
        assert!(switched_at.is_some_and(|i| (i as f64 - DIP_SECS * RATE).abs() < 2.0), "{switched_at:?}");
        assert_eq!(t.wave(), Wave::Noise);
    }

    #[test]
    fn control_carries_the_wave() {
        let c = ToneControl::new(0.1, Wave::Noise);
        assert_eq!(c.wave(), Wave::Noise);
        c.set_wave(Wave::Sine);
        assert_eq!(c.wave(), Wave::Sine);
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
        let mut t = TunableTone::with_params(RATE, 20.0, delay, glide_tau, LEVEL_TAU_SECS);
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
