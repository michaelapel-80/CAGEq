//! Post-EQ loudness monitoring via WASAPI render-endpoint loopback.
//!
//! Independent of the custom-APO work: loopback taps the mix at the render endpoint, which is
//! already *after* EqualizerAPO in the pipeline — so it's the post-EQ signal, exactly what
//! validates the auto-LUFS preamp ("did the loudness match land?").
//!
//! A [`Monitor`] owns a capture thread that opens loopback on a chosen endpoint, computes
//! peak/RMS (ourselves) and BS.1770 K-weighted momentary/short-term LUFS (via the reference
//! `ebur128` port — getting the K-weighting + gating right by hand at arbitrary sample rates is
//! a correctness rabbit hole not worth re-treading), and reports a [`MeterUpdate`] ~20×/s.
//!
//! Real capture is Windows-only; on other platforms [`Monitor::start`] returns an error and the
//! crate is a no-op stub, so the workspace still builds cross-platform.

use serde::Serialize;

pub mod signal;
pub mod tunable;
pub mod true_peak;

/// One meter reading, pushed to the UI ~60×/s (every `TICK`). Plain data, so it's
/// platform-independent.
#[derive(Clone, Debug, Serialize)]
pub struct MeterUpdate {
    /// Peak level, dBTP (oversampled true peak, see [`true_peak`] — catches inter-sample overs a
    /// plain sample-peak scan would miss, so this can read above 0 on hot/limited material) — a
    /// PPM-style follower on top of that (instant attack, brief hold, release), floored at -120.
    pub peak_db: f32,
    /// True RMS level (VU-integrated), dBFS, floored at -120.
    pub rms_db: f32,
    /// BS.1770 K-weighted momentary loudness (400 ms window), LUFS (floored at -70).
    pub momentary_lufs: f32,
    /// BS.1770 K-weighted short-term loudness (3 s window), LUFS (floored at -70).
    pub short_term_lufs: f32,
    /// BS.1770 gated integrated loudness — the whole measurement's overall level, EBU R128's
    /// headline number — LUFS (floored at -70). Accumulates for as long as the capture session
    /// stays open (a slot/A-B/Dry switch does *not* reset it, only a device/rate change does, or
    /// the reset control below), same window `loudness_range` gates against.
    pub integrated_lufs: f32,
    /// EBU Tech 3342 loudness range (LRA): the spread, in LU, between the 10th and 95th
    /// percentile of gated short-term loudness across the whole measurement — a real statistical
    /// dynamics measure, not a crest-factor stat. `0.0` (not negative, never NaN) before there's
    /// enough history for a meaningful gate, same as `integrated_lufs` above.
    pub loudness_range: f32,
    /// The loudest true peak (dBTP) seen since the last reset — an all-time high-water mark, not
    /// the PPM-style decaying `peak_db` above. Floored at -120.
    pub true_peak_max_db: f32,
    /// `false` when the endpoint produced no audio this window — the UI shows an idle state
    /// rather than a misleading `-120`/`-70`.
    pub signal: bool,
    /// Phosphor-persistence histogram of the level bar: per-segment brightness 0..1, from the
    /// quietest segment (index 0) up. A segment lights when the level covers it and decays
    /// otherwise, so always-covered low segments stay bright and peaks leave a fading afterglow —
    /// the meter's glow. Empty while idle.
    pub bins: Vec<f32>,
    /// The endpoint's real, uncapped shared-mode mix sample rate (Hz) — i.e. Windows' configured
    /// playback rate for this device. `0` while the session is (re)opening. The UI surfaces it
    /// next to the device picker (read-only format display) for its original
    /// purpose: matching the *device's* configured rate to the source material's own rate to
    /// avoid Windows resampling. Deliberately NOT `run_session`'s own (possibly lower —
    /// `CAPTURE_RATE_CAP`) internal analysis rate: that's what the loopback capture and every
    /// on-screen scope/spectrum/meter reading is actually computed from, but reporting it here
    /// instead of the true device rate would make this readout lie about what device rate you
    /// actually need to match, which defeats its whole purpose.
    pub sample_rate: u32,
}

/// A post-EQ spectrum snapshot (loopback FFT), emitted a few times a second on its own channel.
/// Log-frequency bins so it drops straight onto the EQ chart's log axis; the source spectrum is
/// derivable later by dividing out the known filter response. Plain data → platform-independent.
#[derive(Clone, Debug, Serialize)]
pub struct SpectrumUpdate {
    /// Smoothed magnitude per log-frequency bin, dB (relative), from low freq (index 0) up.
    pub db: Vec<f32>,
    /// One-to-one with `db`, but the true linear-FFT level at each bin's span — the *max* of the
    /// (temporally-smoothed) linear power spectrum over `[lo, hi]`, not `gaussian_power`'s
    /// density-weighted average. `db` is the right thing to *draw*: a real spectral-density shape,
    /// correct for broadband content, that accepts a swept tone reading up to ~19dB low at HF as
    /// the tradeoff (see `gaussian_power`'s doc). That droop is real dilution, though, not just a
    /// cosmetic slope — a tone's whole energy sits in 1-2 linear bins, and averaging those with an
    /// increasingly wide window of near-silent neighbours understates its actual level. Taking the
    /// max over the same span instead reports whichever linear bin actually saw the tone,
    /// undiluted. Only meant for reading a *specific* frequency's level (a detected peak, the
    /// hover cursor) — as a curve it would be a poor density estimator (biased high, noisy) for
    /// broadband material, which is exactly why it's a second field and not a `db` replacement.
    pub peak_db: Vec<f32>,
    /// One-to-one with `peak_db`: the frequency (Hz) of the linear FFT bin `peak_db` took its
    /// level from, refined to sub-bin precision the same way `peak_candidates` refines its peaks
    /// (`interpolate_peak`). The display bins are far coarser than the FFT at high frequency
    /// (240 log bins span ~550 Hz each near 19 kHz), so this is what lets the hover cursor snap to
    /// a quiet line the peak finder never reports and still read its frequency to a few tenths of
    /// a hertz at worst, as long as the tone stands out from what surrounds it (measured across
    /// frequency, window length and noise: `peak_hz_accuracy_across_frequency_window_and_noise`).
    /// 0 where the span holds no power at all.
    pub peak_hz: Vec<f32>,
    /// `db`, but *before* the density-normalization fix (`gaussian_power`'s own doc, "A FOURTH
    /// correction") — the same Gaussian-weighted *sum* that function computes on the way to its
    /// own density average (`acc`, its second return value), calibrated with its own constant
    /// (`Spectrum::raw_power_scale`, Parseval/S2-based — *not* `power_scale`, which is built for
    /// reading a single peak bin and overshoots by several dB if reused for a summed quantity like
    /// this one, measured live before that got corrected). Two genuinely different, both-correct-
    /// in-their-own-convention readings result: `db` is power *spectral density* (right for
    /// broadband/noise-floor claims — pink noise reads the correct -3 dB/octave); `db_raw`
    /// approximates the *total* power captured over each display bin's span instead, which is
    /// Parseval-consistent for a concentrated source (recovers a swept tone's true level with none
    /// of `db`'s dilution droop — matches `peak_db` at the same bin to within ~1dB, verified for
    /// several frequencies) — and, for broadband content, reads pink noise flat, the conventional
    /// RTA display.
    ///
    /// **Below ~150 Hz those two properties can't both hold**, and pink noise wins: the display's
    /// log bins there are narrower than the analysis window can resolve (e.g. 0.6 Hz bins at 20 Hz
    /// against a ≥1.5 Hz-resolution window), so a tone's energy is genuinely spread across many
    /// bins and each bin only owns its share of it. `db_raw` reports each bin's *band power*
    /// (flat for pink noise, verified to ≈0.5 dB down to 20 Hz), so an isolated low tone reads
    /// progressively lower in this curve — measured ≈ -4 dB at 100 Hz, ≈ -10 dB at 20 Hz — where
    /// it used to read true but pink noise read up to +9 dB high (a constant-*bandwidth* sum on
    /// what was meant to be a constant-*percentage* display). A low tone's true level is what
    /// `peak_db` (and `peak_candidates`) are for. Computed unconditionally (cheap — reuses the same `gaussian_power` call
    /// already made for `db`, just an extra multiply-and-log step) so SpectrumScope's Tilt toggle
    /// needs no backend coordination, the same "always compute both, let each view pick" pattern
    /// `db_lin` below already established.
    pub db_raw: Vec<f32>,
    /// `db`/`peak_db`'s exact counterparts on a *linear*-frequency axis instead (constant-Hz
    /// spacing spanning the same [`f_min`, `f_max`], `N_LIN_BINS` bins — see that constant's own
    /// doc). For SpectrumScope's optional linear-axis mode: a harmonic series reads as an
    /// evenly-*spaced* comb there, unlike on the log axis, where it bunches at the bottom and
    /// spreads at the top. Computed unconditionally (cheap relative to the log reduction, whose
    /// cost is dominated by its widest, high-frequency Gaussian windows — a linear axis has no
    /// such widening) rather than gated behind a toggle, so EqChart (always log) and
    /// SpectrumScope (either) can each just read whichever fields they want.
    pub db_lin: Vec<f32>,
    pub peak_db_lin: Vec<f32>,
    /// `peak_hz`'s counterpart for `peak_db_lin`.
    pub peak_hz_lin: Vec<f32>,
    /// `db_lin`'s counterpart to `db_raw` — see that field's own doc.
    pub db_lin_raw: Vec<f32>,
    /// When the newest analysis window's last sample is due at the device, in 100 ns units of the
    /// performance counter — the loopback packet's timestamp (`ScopeUpdate::t0`'s clock), offset to
    /// that sample. 0 when unknown (an idle decay update, or a timestamp error). The UI applies the
    /// update on the scopes' playout timeline at this time, so updates land evenly, one per FFT
    /// step, in step with playback.
    pub t_end: u64,
    /// `false` when the endpoint produced no audio this window (same silence test as
    /// [`MeterUpdate::signal`]). The analyzer view blanks its beam on this instead of painting the
    /// idle-decay sweep: without it, the ~35 dB/s slide to the floor is *actively redrawn* into
    /// the phosphor trail for seconds after the music stops — which reads as burn-in, and had been
    /// chased as a (nonexistent) trail-decay bug through several rendering rewrites before the
    /// rebuild-after-hard-clear behavior gave away that the content was being repainted, not stuck.
    pub signal: bool,
    /// Centre frequency of bin 0 (Hz); bins are geometrically spaced up to `f_max`.
    pub f_min: f32,
    /// Centre frequency of the last bin (Hz).
    pub f_max: f32,
    /// The spectral peaks, loudest first (up to `PEAK_CANDIDATES`): every prominent local maximum
    /// within `PEAK_MAX_RANGE_DB` of the loudest, harmonics and the window's own sidelobes
    /// included. Found on the raw linear power spectrum (uniform, frequency-independent
    /// resolution), not on `db`'s log-binned curve: its Gaussian-density smoothing widens with
    /// frequency, which dilutes and reshapes a high tone enough that sub-bin interpolation on it
    /// produced wildly wrong frequencies at the top of the spectrum. Which of them are worth
    /// showing is the view's business (SpectrumScope: peakPersist.ts, harmonicSeries.ts), as it
    /// may show the spectrum with the EQ taken back out, where other peaks come out on top.
    pub peak_candidates: Vec<SpectrumPeak>,
    /// The analysis window's resolution: sample rate / window length, Hz, without zero padding.
    /// What decides how far apart two peaks must be to be two, and how far a tone's sidelobes
    /// reach.
    pub resolution_hz: f32,
}

/// One detected spectral peak — see [`SpectrumUpdate::peak_candidates`].
#[derive(Clone, Copy, Debug, Serialize)]
pub struct SpectrumPeak {
    pub hz: f32,
    pub db: f32,
}

/// A stereo vectorscope window (loopback X-Y goniometer): decimated (left, right) sample pairs
/// for the front-end phosphor scope. `xy` is interleaved `l0, r0, l1, r1, …` at raw sample
/// amplitude (≈ -1..1); a mono endpoint sends `l == r`. Empty while idle. Platform-independent.
#[derive(Clone, Debug, Serialize)]
pub struct ScopeUpdate {
    pub xy: Vec<f32>,
    /// `false` when the endpoint produced no audio this window — the UI idles the scope.
    pub signal: bool,
    /// The endpoint's mix sample rate (Hz) — the rate these samples (and thus the applied EQ) are
    /// at, so the scope's inverse-filter ("undistort") mode can build coefficients at the same fs.
    pub rate: u32,
    /// When `xy`'s first sample was at the endpoint: the loopback packet's own QPC position
    /// (`IAudioCaptureClient::GetBuffer`), in 100 ns units of the system's performance counter.
    /// 0 when unknown (no samples, or the engine flagged a timestamp error).
    pub t0: u64,
    /// When this window was sent, on the same clock as `t0` — 0 off Windows. With `t0`, places
    /// the window on the timeline: the UI's clock, also the performance counter, differs from it
    /// only by a constant offset.
    pub sent: u64,
}

#[cfg(windows)]
pub use windows_impl::{Monitor, TestSignal};

#[cfg(not(windows))]
pub use stub::{Monitor, TestSignal};

/// The Windows default render endpoint's WASAPI id (`{0.0.0.00000000}.{guid}`), or `None` off
/// Windows / on failure. Used to choose the right `ms-settings:` deep-link: the app's device id
/// (the registry GUID) is the suffix of this, so a `contains` match tells whether the selected
/// device *is* the default. Runs the COM query on its own thread so it doesn't
/// disturb the caller's apartment.
#[cfg(windows)]
pub fn default_render_id() -> Option<String> {
    std::thread::spawn(windows_impl::default_render_id).join().ok().flatten()
}
#[cfg(not(windows))]
pub fn default_render_id() -> Option<String> {
    None
}

#[cfg(windows)]
mod windows_impl {
    use super::{MeterUpdate, ScopeUpdate, SpectrumPeak, SpectrumUpdate};
    use std::collections::VecDeque;
    use std::error::Error;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, Instant};

    use realfft::num_complex::Complex;
    use realfft::{RealFftPlanner, RealToComplex};
    use wasapi::{
        initialize_mta, AudioClient, Device, DeviceEnumerator, Direction, SampleType, StreamMode, WaveFormat,
    };

    /// Floor on the shared-mode stream buffer's duration (100ns units — 100ms), used by both
    /// `render_pink` and `run_session`'s own `StreamMode::PollingShared`. The device's own bare
    /// `get_device_period()` default is a *latency* setting, not a safety margin — some
    /// devices/drivers report a shorter default period at higher sample rates (lower configured
    /// latency there), and polling mode is the `wasapi` crate's own documented "more prone to
    /// glitches when running at low latency" mode (event-driven mode avoids that, but isn't worth
    /// the extra API surface for either of these). Neither loopback capture nor the self-test's
    /// pink noise has any reason to chase low latency — a fixed, generous floor trades startup
    /// delay (both already fade in) for real headroom. Same fix, same reasoning, as
    /// `cageq-monitor/examples/testtone.rs`'s own `BUFFER_FLOOR_HNS` — ported here since that fix
    /// only covered the dev example, not this library's own two `PollingShared` sites.
    const BUFFER_FLOOR_HNS: i64 = 1_000_000;

    /// How long the tone generator fades out over when stopped by hand. It used to stop dead on
    /// the next sample, wherever the waveform was, which clicks; the 120 ms fade it already had
    /// only covered an auto-stop (`seconds`). Short, since a stop is meant to be immediate — 20 ms
    /// is past the few-ms range where a cut still reads as a click.
    const STOP_FADE_SECS: f32 = 0.02;
    /// The most a stop waits for what's still queued to play before closing the stream anyway —
    /// the 100 ms buffer floor (see BUFFER_FLOOR_HNS), the fade, and margin. Replaces a fixed
    /// 200 ms sleep: the stream drains in however long its own queue lasts, usually well under.
    const DRAIN_MAX: Duration = Duration::from_millis(300);

    /// How much audio the tunable tone keeps queued ahead of the device. It refills to this rather
    /// than to the whole (100 ms floor) buffer, because everything queued is latency between a
    /// scrub and hearing it; the buffer's size stays as headroom for a refill that runs late. On
    /// top of this comes the oscillator's own playout delay (`tunable::PLAYOUT_DELAY_SECS`).
    const TONE_LEAD_SECS: f64 = 0.02;

    /// The manual stop's fade-out gain `frames_since` frames after the stop, of a fade
    /// `fade_frames` long: linear from 1 down, `None` once it's done.
    fn stop_ramp(frames_since: u64, fade_frames: u64) -> Option<f32> {
        (frames_since < fade_frames).then(|| 1.0 - frames_since as f32 / fade_frames as f32)
    }

    /// `get_device_period()`'s own default, floored at [`BUFFER_FLOOR_HNS`] — see that constant's
    /// own doc for why the bare default isn't safe to hand `StreamMode::PollingShared` as-is.
    fn safe_buffer_hns(audio_client: &AudioClient) -> Result<i64, Box<dyn Error>> {
        let (def_period, _min_period) = audio_client.get_device_period()?;
        Ok(def_period.max(BUFFER_FLOOR_HNS))
    }

    /// Ceiling on the rate `run_session` ever asks the capture endpoint for, regardless of the
    /// device's own (possibly much higher) native mix rate — nothing in this crate's analysis
    /// (spectrum/scope/meter) needs more than this to be useful. `autoconvert: true` (already set)
    /// makes Windows' own shared-mode engine resample the loopback down to this transparently —
    /// the same AUTOCONVERT mechanism `cageq-monitor/examples/testtone.rs`'s `--rate` flag uses
    /// deliberately in the opposite direction (forcing a *source* rate below the device's, to test
    /// the resampler).
    ///
    /// First tried at 96 kHz — fixed silently-dropped samples at *extreme* device rates
    /// (192/384 kHz), where the whole capture loop's own per-second cost (the spectrum FFT
    /// especially — its analysis window scales up with rate, and it's recomputed on every hop, so
    /// its cost grows faster than linearly with rate) had clearly outrun real time. But testing at
    /// 96 kHz then found a moderate 88.2 kHz device rate *also* wasn't safe: the loop was measured
    /// (a temporary counter in `TimeScope.tsx`) actually managing only ~44 scope emits/sec against
    /// the intended 60 (`SCOPE_INTERVAL`), ~23ms real cadence instead of 16ms — enough for more
    /// than `SCOPE_MAX_POINTS` samples to pile up between emits, silently truncating the excess and
    /// splicing a real discontinuity into `TimeScope`'s ring buffer (visible only once the display
    /// window was wide enough to span one of those seams — narrow ms/div settings could dodge it by
    /// chance).
    ///
    /// That measurement was taken in a **debug build**, though — release measured ~13x lower CPU
    /// for the same session (~4% of a single core in debug vs ~0.3% in release, live-measured), the
    /// usual gap for tight numeric loops (FFT, biquad filtering) with debug's lack of inlining/
    /// vectorization. 96 kHz may well be genuinely safe in release, where this whole analysis
    /// pipeline was always going to actually run — restored to 96 kHz so that's testable at all
    /// (a lower cap here would silently mask a release build that never even attempts the rate in
    /// question). If a release build still shows the symptom (scope-only glitch, clean spectrum,
    /// `n` pinned at exactly `SCOPE_MAX_POINTS`) at 96 kHz, lower this — not `SCOPE_MAX_POINTS` — to
    /// whatever rate that same build actually keeps up with.
    const CAPTURE_RATE_CAP: u32 = 96_000;

    /// dB floor for peak/RMS so a silent endpoint reports a finite number, not -inf.
    const DB_FLOOR: f32 = -120.0;
    /// LUFS floor (below the BS.1770 absolute gate) for the same reason.
    const LUFS_FLOOR: f32 = -70.0;
    /// Emit cadence (~60 fps). Decoupled from the metering ballistics below, which are time-based
    /// — so the fast rate makes the meter smooth, not twitchy (BS.1770 sets window *lengths*, not
    /// a refresh rate; the LUFS windows stay 400 ms / 3 s inside ebur128 regardless).
    const TICK: Duration = Duration::from_millis(16);
    /// Peak meter release: linear dB/s after the hold expires (attack is instant). PPM-like.
    const PEAK_RELEASE_DB_PER_SEC: f32 = 20.0;
    /// Hold a fresh peak this long before it starts releasing, so transients stay readable.
    const PEAK_HOLD: Duration = Duration::from_millis(350);
    /// True-RMS integration for the reference line (symmetric one-pole, VU-like ~300 ms). The
    /// glowing bar itself is the peak's phosphor-decay envelope; this is just the honest RMS
    /// marker drawn on top of it.
    const RMS_TAU_SECS: f64 = 0.3;
    /// No frames for at least this long ⇒ the endpoint is idle (report `signal: false`).
    const SILENCE_GAP: Duration = Duration::from_millis(300);
    /// While capturing the default device because the selected one isn't there: how often to look
    /// whether it is back.
    const RETURN_CHECK: Duration = Duration::from_secs(2);
    /// Largest sample magnitude taken as audio (+120 dBFS) — see `usable_sample`.
    const MAX_SAMPLE: f32 = 1e6;
    /// Momentary and short-term loudness are put together from blocks this long, each measured once
    /// as it fills up (see [`Loudness`]), so they move in steps of it.
    const LOUDNESS_BLOCK_MS: u32 = 10;
    /// Blocks in the momentary (400 ms) and short-term (3 s) windows.
    const MOMENTARY_BLOCKS: usize = 400 / LOUDNESS_BLOCK_MS as usize;
    const SHORT_TERM_BLOCKS: usize = 3000 / LOUDNESS_BLOCK_MS as usize;
    /// How often integrated loudness and loudness range are worked out again: that goes over
    /// everything measured so far, so on every tick it cost more the longer the app ran (4.7% of a
    /// core after 8 hours). They can't change faster than this shows: integrated gains a block every
    /// 100 ms, range one a second.
    const INTEGRATED_INTERVAL: Duration = Duration::from_millis(100);
    const RANGE_INTERVAL: Duration = Duration::from_secs(1);
    /// Level-bar range (dBFS): the phosphor histogram's segments span BAR_MIN_DB..0.
    const BAR_MIN_DB: f32 = -40.0;
    /// Number of segments in the phosphor level histogram (bar resolution).
    const N_BINS: usize = 64;
    /// Phosphor persistence: per-segment brightness decay time constant (seconds) — the afterglow.
    const PHOSPHOR_DECAY_SECS: f32 = 1.2;
    /// Fraction of the way from the block RMS toward its peak used as the histogram coverage level
    /// — a touch of peak so transients poke above the energy fill without saturating the bar.
    const PEAK_BLEND: f32 = 1.0;
    /// Brightness ramp: a segment reaches full brightness when the level sits this many dB above
    /// it, fading to dark at the level. Sets the fill's tonal range — smaller = steeper/punchier,
    /// larger = a gentler glow.
    const GLOW_SPAN_DB: f32 = 3.0;

    // --- spectrum analyzer (post-EQ loopback FFT) ---
    /// Shortest *analysis window* the analyzer offers, and its default, at ≤48 kHz (8192 samples ≈
    /// 171 ms — decent low-end for resonance hunting). Scaled up with the sample rate in
    /// [`Spectrum::new`] so the window *duration* — and thus the true frequency resolution, Δf =
    /// rate/analysis_size, i.e. how well two close tones can be told apart — stays constant at
    /// 96/192 kHz instead of halving/quartering. We only ever display up to 20 kHz, so analysing
    /// the whole (wider) band and ignoring the bins above 20 kHz is simpler and alias-free vs.
    /// decimating the input.
    ///
    /// This is the *real* window length, not the FFT transform length — see `ZERO_PAD_FACTOR`
    /// below for why those are no longer the same number.
    ///
    /// The default, not the only option: the UI's window-size slider is stepless between this and
    /// [`MAX_FFT_SIZE`] (in [`FFT_SIZE_STEP`] increments — see [`snap_fft_size`]), passed straight
    /// through as `Spectrum::new`'s `base_fft_size`. Shorter than this is deliberately not offered:
    /// `GAUSSIAN_FLOOR_SIGMA_BINS` and the peak-detection tuning were all settled at ≥ this size.
    const BASE_FFT_SIZE: usize = 8192;
    /// Longest window — 4x [`BASE_FFT_SIZE`], ≈683 ms at ≤48 kHz, ≈0.73 Hz raw bins instead of
    /// ≈2.9 Hz (both at [`ZERO_PAD_FACTOR`]). The window can grow this far and no further because
    /// it must fit inside the fixed transform (`padded_size`); it reaches it exactly, i.e. zero
    /// padding, at this size.
    ///
    /// Not a CPU tradeoff at all, in fact. Total FFT cost/sec is `O(M log M) × hops/sec`, where
    /// `M` is `padded_size` (see that local's own doc for the fixed-budget mechanism) and
    /// `hops/sec = rate / fft_hop`. At any given sample rate `M` is the *same* fixed budget at every
    /// window size (padding just shrinks as the real window grows into it) and `fft_hop` is the
    /// same duration at every window size too (see `window_params`), so the cost is *flat* across
    /// the whole range — exactly the default's (~0.3% of one core in release, per
    /// [`CAPTURE_RATE_CAP`]'s own measurement; CPU was never the constraint here at any size).
    /// Higher sample rates are the real cost driver instead: `mult` scales `M` directly (see
    /// `padded_size`'s own doc), linearly, with no such cancellation. `FFT_OVERLAP_DIV` is a
    /// genuinely different knob from either: more overlap buys smoother/faster-updating output at
    /// whichever resolution is already chosen, linearly in CPU — it cannot buy more resolution
    /// itself (that's fixed by window *duration* alone, a Fourier uncertainty-principle floor, not
    /// an implementation gap `ZERO_PAD_FACTOR` or overlap can paper over).
    ///
    /// The actual price is smearing content that changes within the window's own duration —
    /// fine for hunting a stationary headphone/room resonance, worse for anything transient (a
    /// fast sweep, a percussive test tone) — which is exactly why the default sits at the short
    /// end of the range rather than here: the smearing cost is paid on *everything*, all the time,
    /// for a resolution win that only matters when specifically hunting a narrow low-frequency
    /// feature.
    const MAX_FFT_SIZE: usize = 32768;
    /// Granularity of the window-size setting, in samples at the ≤48 kHz base rate (≈5.3 ms per
    /// step; 97 positions across `BASE_FFT_SIZE..=MAX_FFT_SIZE`). Effectively stepless as far as
    /// resolution goes, but not arbitrary: every window length stays a multiple of 256 samples
    /// (1 KiB of `f32`, a multiple of both a cache line and any SIMD width the windowing loop
    /// could be vectorized to), and a slider drag can only ever produce a bounded set of distinct
    /// windows — each change rebuilds the Hann window and its S1/S2 sums, so the granularity also
    /// bounds that churn. The FFT itself is unaffected either way: every window is zero-padded
    /// into the same fixed power-of-two transform, so no size ever replans it or hands the FFT an
    /// awkward length.
    const FFT_SIZE_STEP: usize = 256;

    /// Clamp a requested window size into `BASE_FFT_SIZE..=MAX_FFT_SIZE` and snap it to the nearest
    /// [`FFT_SIZE_STEP`]. The one defensive gate for whatever crosses the Tauri IPC boundary (the
    /// frontend's slider only ever sends valid values, but this is where an arbitrary huge one
    /// would otherwise mean an arbitrarily huge window/allocation). The previous three fixed sizes
    /// (8192/16384/32768) are all multiples of the step, so a saved setting keeps meaning the same
    /// thing.
    fn snap_fft_size(requested: usize) -> usize {
        let clamped = requested.clamp(BASE_FFT_SIZE, MAX_FFT_SIZE);
        (clamped + FFT_SIZE_STEP / 2) / FFT_SIZE_STEP * FFT_SIZE_STEP
    }
    /// Defines the *fixed* interpolation budget every window size shares: `BASE_FFT_SIZE ×
    /// ZERO_PAD_FACTOR × mult` (see `Spectrum::new`'s `padded_size`) is the total FFT transform
    /// length at [`BASE_FFT_SIZE`], and every larger window reuses that exact same budget rather
    /// than multiplying its own, larger real window by this factor again —
    /// see `padded_size`'s own doc for why growing both independently double-pays for the same
    /// thing. This is NOT the same thing as more resolution: resolution (how well two close tones
    /// can be told apart) is fixed by the analysis window's time *duration*, unaffected by this.
    /// Zero-padding instead *interpolates* the transform of that same finite window more finely
    /// — a finite-duration signal has a well-defined continuous Fourier transform, and the
    /// unpadded FFT only ever samples it coarsely; padding computes more exact samples of that
    /// identical continuous function, not new/approximated information. This is the standard
    /// technique real-time spectrum analyzers use to look smooth without a longer (higher-
    /// latency) window.
    ///
    /// Concretely: 5.9 Hz bins (BASE_FFT_SIZE alone) let the 240 *log*-spaced display bins outrun
    /// the linear FFT's own resolution below ~200 Hz — several adjacent display bins there end up
    /// reading the exact same linear bin, a genuine plateau the display has to render honestly
    /// (see EqChart/SpectrumScope's dedup) rather than smooth over. At ×4 (≈1.5 Hz bins) that
    /// crossover drops to ~50 Hz, shrinking the affected range by roughly the same factor, for a
    /// modest one-time FFT cost (O(N log N), so ×4 the points costs well under ×4) and zero added
    /// latency — same real samples, same hop cadence, just more (interpolated) output bins. That
    /// ~1.5 Hz figure is also what the *budget* is pegged to, at any window size — see `padded_size`.
    const ZERO_PAD_FACTOR: usize = 4;
    /// Floor on `gaussian_power`'s sigma, in the same padded-linear-bin units `ranges` already
    /// uses — see that function's doc for the full case history this closes out. Width-matching
    /// sigma to each log bin's own local span (the un-floored formula) correctly tames hard
    /// bin-membership roughness on dense content, but near the low-frequency crossover that local
    /// span is only a bin or so wide — too narrow to also smooth over the analysis window's own
    /// sidelobe structure, a *fixed-Hz* artifact unrelated to the local decimation ratio.
    ///
    /// A first attempt set this to `4.0 * ZERO_PAD_FACTOR` (16), reasoning "the Hann mainlobe
    /// width, in padded-bin units" — wrong, because a Gaussian's effective reach is several σ
    /// (`gaussian_power` built `radius` from `sigma * 4.0` then), so that set the *sigma* to the
    /// mainlobe width and the actual kernel reach to ~4x the mainlobe width. In practice that
    /// smeared away all frequency resolution below ~100 Hz — confirmed directly in
    /// `cageq-monitor/tests/decimation_spike.rs`'s `floor_sweep_preserves_low_frequency_resolution`
    /// test: at floor=16, even two tones a full octave apart (60/120 Hz) no longer show a
    /// distinguishable dip between their peaks.
    ///
    /// `2.0` is the corrected, spike-verified value: comfortably covers the known sidelobe-null
    /// spacing (~2 unpadded bins) while leaving real closely-spaced content resolved with wide
    /// margin — the tightest pair tested (40/60 Hz, 0.58 octave apart) still shows a 7.67 dB dip
    /// at floor=2.0 (vs. 0.15 dB — effectively merged — at floor=6.0, and total collapse by 16).
    /// Costs some smoothness versus the more aggressive floors (60 Hz near-peak roughness only
    /// drops from 13.65 dB to 7.09 dB, not down to ~1 dB) — a deliberate trade favoring resolution,
    /// per direct user feedback that the heavier floor was "too heavy handed... 0 frequency
    /// resolution below 100Hz."
    const GAUSSIAN_FLOOR_SIGMA_BINS: f32 = 2.0;
    /// Uniform multiplier on `gaussian_power`'s natural (pre-floor) half-width — an extra smoothing
    /// margin independent of the floor above (which is a `max()` and so only ever acts at the low
    /// end; at high frequency the natural width-matched sigma already dwarfs any reasonable floor).
    ///
    /// 1.0: none. It was 1.2 from the Gaussian reduction's start, a "smidge" more smoothing at the
    /// high end asked for by eye — when the curve was sampled once per bin and the drawn spline
    /// invented its shape between points, which is very likely the roughness that was seen. The
    /// spike's own roughness measure never showed a difference (0.1 dB on dense harmonic content
    /// above 7 kHz at every multiplier from 1.0 to 1.5), and once `DISPLAY_OVERSAMPLE` drew the
    /// curve's real shape, 1.0 compared live as clearly finer-resolved with no added noise. Not a
    /// display-only setting: it widens the analysis kernel, so dropping it read high tones ~0.8 dB
    /// higher (10·log10 1.2) and noise in `db_raw` (the RTA/K-weighted tilts) ~0.8 dB lower in the
    /// top octaves, where the natural width rather than the floor sets the kernel.
    const GAUSSIAN_WIDTH_MULT: f32 = 1.0;
    /// How far each display point's Gaussian reaches, in σ. Wherever it ends, a strong tone leaving
    /// the kernel takes its own tail with it in one step, from its skirt straight down to whatever
    /// lies beyond. At 4σ (a weight of e⁻⁸, -35 dB) that was a cliff on every flank about 35 dB
    /// below the peak, and between harmonics a single-point gash: a 100 Hz square at the longest
    /// window showed 17 such steps, the worst 63 dB between neighbouring points. At 7σ (e⁻²⁴·⁵,
    /// -106 dB) the edge sits below anything the display shows, even with the floor at -150 dB
    /// under a full-scale tone; 8σ measured no better. Costs ~20% more snapshot time (0.93 to 1.12
    /// ms per update at 48 kHz, release), ~5 ms of CPU a second at ~23 updates a second.
    const KERNEL_REACH_SIGMAS: f32 = 7.0;
    /// The rate the base size is tuned for; higher rates scale the FFT proportionally.
    const BASE_RATE: f32 = 48_000.0;
    /// Hop is a quarter of [`BASE_FFT_SIZE`]'s (per-rate) window → 75% overlap at Base, Welch-style
    /// averaging. The hop is the same *duration* at every tier, so the larger tiers overlap more
    /// (87.5% Med, 93.75% High): that buys update cadence/latency, not extra statistical averaging —
    /// successive windows there are highly correlated.
    const FFT_OVERLAP_DIV: usize = 4;
    /// Number of log-frequency display bins spanning [SPEC_F_MIN, SPEC_F_MAX] — the display's
    /// *analysis* resolution (~1/24 octave): each bin's span, and with it its Gaussian's width (see
    /// `gaussian_power`), is 1/(N_LOG_BINS - 1) of the range. Not the number of values sent, which
    /// is `N_LOG_POINTS` — see `DISPLAY_OVERSAMPLE`.
    const N_LOG_BINS: usize = 240;
    /// Number of *linear*-frequency display bins spanning the same [SPEC_F_MIN, SPEC_F_MAX] range
    /// — `SpectrumUpdate::db_lin`/`peak_db_lin`, for SpectrumScope's optional linear-axis mode
    /// (constant-Hz spacing, unlike `N_LOG_BINS`'s constant-*percentage* spacing — better for
    /// reading a harmonic series as the evenly-spaced comb it actually is). Matches `N_LOG_BINS`
    /// for a first cut; purely a display-resolution knob, independently tunable later. Like
    /// `N_LOG_BINS`, the analysis resolution, not the number of values sent (`N_LIN_POINTS`).
    const N_LIN_BINS: usize = 240;
    /// Display points per bin spacing: the same bin-wide Gaussians, evaluated at this many times
    /// as many centres. Each bin's Gaussian is only ~0.5 bin spacings wide (`GAUSSIAN_WIDTH_MULT`
    /// × half a bin), so one value per bin samples the smoothed spectrum too coarsely to show its
    /// shape: a tone's lobe at the top was 3-4 points, and the drawn spline invented the shape
    /// between them — misshapen lobes, glaring on a maximised window, ~10 device px per bin.
    /// Oversampling draws the real shape of the same curve; every reading (levels, lobe widths,
    /// `db_raw`'s band power, `peak_db`) stays what it was at one point per bin. Narrower bins
    /// instead would have changed all of those (tones +3 dB at the top, `db_raw` -3 dB, rougher
    /// noise).
    const DISPLAY_OVERSAMPLE: usize = 4;
    /// Values per log-axis update: `N_LOG_BINS`' grid, `DISPLAY_OVERSAMPLE` times as dense.
    const N_LOG_POINTS: usize = (N_LOG_BINS - 1) * DISPLAY_OVERSAMPLE + 1;
    /// Values per linear-axis update, likewise.
    const N_LIN_POINTS: usize = (N_LIN_BINS - 1) * DISPLAY_OVERSAMPLE + 1;
    const SPEC_F_MIN: f32 = 20.0;
    const SPEC_F_MAX: f32 = 20_000.0;
    /// dB floor for empty/silent spectrum bins — just a `log(0)`/finite-number guard, not a claim
    /// about where the analyzer's own precision runs out. Both charts clip their drawing to a
    /// fixed, independent -90 dBFS (`SPEC_TOP_DB - SPEC_DYN` in `SpectrumScope.tsx`/`EqChart.tsx`),
    /// so nothing this deep is ever visible in the drawn curve, peak markers, or `findPeaks`' own
    /// silence gate — this floor only bounds `db`/`peak_db`'s numeric value, and is set deliberately
    /// far below the visible range so the hover/peak readout can report a genuine sub-floor
    /// measurement (e.g. `peak_db`'s undiluted per-bin reading, which correctly scales with the
    /// real analysis window via FFT processing gain for incoherent content — see `max_power_at`'s
    /// doc) instead of being clamped to a number that looks like a limit but isn't one.
    const SPEC_FLOOR: f32 = -210.0;

    // --- peak-finding (`peak_candidates`) ------------------------------------------------------
    // Ported from `SpectrumScope.tsx`'s former client-side `findPeaks`/`interpolatePeak` (values
    // unchanged) — moved here because that function ran on `db`'s log-binned, Gaussian-*density*
    // smoothed curve, whose smoothing sigma widens with frequency (see `gaussian_power`'s own
    // doc). That's fine for drawing a broadband shape, but a high-frequency tone gets smeared
    // into a broad, shallow, not-reliably-parabolic hump across many log bins, each smoothed with
    // a *different*-width kernel — sub-bin interpolation on that produced wildly wrong
    // frequencies at the top of the spectrum. Finding peaks here instead, directly on
    // `avg_power` (uniform, frequency-*independent* linear-bin resolution, before it's ever
    // collapsed into log bins), sidesteps the problem at its source rather than compensating for
    // it after the data is already lossy.

    /// Up to this many `SpectrumUpdate::peak_candidates`, loudest first: enough for several tones
    /// with all their harmonics, small enough not to matter next to the bins.
    const PEAK_CANDIDATES: usize = 128;
    /// A candidate's dB must exceed both its flanking valleys by at least this much to count as a
    /// real, standalone peak rather than a shoulder riding on a bigger one.
    const PEAK_MIN_PROMINENCE_DB: f32 = 6.0;
    /// A candidate more than this many dB below the loudest thing in the frame isn't reported.
    /// Wide, as harmonics are often 30 dB and more under their fundamental, and they're what tells
    /// it apart.
    const PEAK_MAX_RANGE_DB: f32 = 60.0;
    /// The most a peak's refined level may exceed its highest bin's, dB: what a tone midway between
    /// two bins loses there (Hann scalloping, 1.42 dB with no zero padding). The parabola through
    /// the bins overshoots without limit where one neighbour is a null of the window, which read
    /// the sidelobes beside a tone on a round frequency up to 14 dB too loud.
    const PEAK_MAX_REFINE_DB: f32 = 1.5;
    /// Absolute "nothing real happening" gate: a frame whose loudest bin doesn't even reach this
    /// mirrors the frontend's own visible-plot floor (`SPEC_TOP_DB - SPEC_DYN` in
    /// `SpectrumScope.tsx`/`EqChart.tsx`, both `0 - 90`) — kept in sync by hand, the same
    /// convention this codebase already uses for other cross-language mirrored constants. Without
    /// it, WASAPI keeps delivering (all near-zero) frames as long as a stream is open, so pure
    /// digital silence would still have *a* loudest bin and could still report "peaks" that are
    /// really just the noise floor's own ripple.
    const PEAK_SILENCE_FLOOR_DB: f32 = -90.0;

    /// Power-spectrum smoothing time constant (seconds) — just enough to settle pure FFT/windowing
    /// noise across a couple of hops (~43 ms each at the default window, see fft_hop), not to
    /// steady the display over time: that's the front-end's job now (canvas phosphor persistence,
    /// plus interpolating between spectrum events instead of snapping). A slower constant here
    /// used to add its own multi-hop lag *underneath* the front-end's persistence — two decays
    /// compounding into a sluggish "slow fall" that no front-end tuning could get out from under,
    /// since it was baked into the values themselves before they ever left the backend.
    ///
    /// **Deliberately a fixed number of seconds, not a fraction of the hop** — tried the latter
    /// (`SPEC_TAU_HOPS = 0.469`, reproducing this exact 0.02s/43ms ratio at the default window,
    /// scaling proportionally at the longest window's then-171 ms hop) on the reasoning that it
    /// kept the *relative* damping-per-hop constant across window sizes, the same principle that
    /// correctly governs `GAUSSIAN_FLOOR_SIGMA_BINS`. Reverted after live use: at high-res that
    /// works out to an ≈80 ms time constant, and it "feels incredibly slow" — perceived
    /// sluggishness tracks *absolute* response latency, not a ratio to the update cadence, unlike
    /// the Gaussian floor's case (there, the physical thing being covered — the Hann window's own
    /// sidelobe spacing — itself shrinks in Hz as the window lengthens, so scaling proportionally
    /// is physically correct; here, nothing about human time-perception scales with FFT hop size).
    /// The fixed 0.02s left *less* relative smoothing at high-res, back when the hop grew with the
    /// window (barely more than one raw hop's own noise got through — "slightly steppy... but
    /// still felt ok"). The hop is now the same ~43 ms at every tier (see `fft_hop`), so this
    /// constant smooths identically across tiers and that steppiness is gone at its source.
    const SPEC_TAU_SECS: f32 = 0.02;
    /// Spectrum emit tick — 60 fps, matching the level meter, so a finished hop goes out within
    /// 16 ms. An update is only sent when there's something new, though (`Spectrum::take_fresh`):
    /// while audio plays that's once per hop, ~23/s.
    const SPECTRUM_INTERVAL: Duration = Duration::from_millis(16);
    /// While silent the idle decay changes the spectrum on every tick; updates are held to about
    /// the hop cadence there too, rather than a full-size payload 60 times a second for a fade.
    const SPECTRUM_IDLE_INTERVAL: Duration = Duration::from_millis(40);
    /// Power multiplier applied per emit while genuinely silent (endpoint idle) — fades the stored
    /// spectrum toward the floor instead of freezing it lit (≈35 dB/s at the 16 ms cadence).
    const SPEC_IDLE_DECAY: f32 = 0.88;
    /// Bin power under which the idle fade is over: well below what either of the spectrum's scales
    /// (`power_scale`, `raw_power_scale`, ~1e-7 and smaller) lifts to SPEC_FLOOR.
    const IDLE_DONE_POWER: f32 = 1e-16;
    /// How often an idle spectrum is still sent once its fade is over, so a page reading the
    /// `Channel` doesn't take the stream for wedged (streams.ts's STALL_MS, 3 s).
    const SPECTRUM_KEEPALIVE: Duration = Duration::from_secs(1);

    // --- stereo vectorscope (loopback X-Y goniometer) ---
    /// The cadence of the empty windows that tell the UI the endpoint is idle (see
    /// [`SCOPE_IDLE_AFTER`]), and the window length `SCOPE_MAX_POINTS` is sized from. Windows
    /// with audio go out on a loopback packet boundary instead, once they hold at least
    /// [`SCOPE_WINDOW_MIN`]: at the usual 10 ms engine period, every packet, 100 a second. On a
    /// timer instead, a 16 ms tick caught one packet or two, and the windows ran 10 or 20 ms of
    /// audio at uneven 15 to 22 ms intervals.
    const SCOPE_INTERVAL: Duration = Duration::from_millis(16);
    /// The least audio a scope window carries: one 10 ms packet, with room for resampling to leave
    /// a packet a frame short; a shorter engine period (a low-latency client on the endpoint)
    /// gathers packets up to it. Short, because the UI buffers the stream to a steady clock and
    /// has to hold at least one window's worth: a shorter window is less latency there.
    const SCOPE_WINDOW_MIN: Duration = Duration::from_micros(9_000);
    /// No packet for this long: the window so far goes out as it is, then an empty one every
    /// `SCOPE_INTERVAL` until audio resumes, as the UI's idle state (a resting beam) expects.
    /// Longer than any engine period, so it never fires between packets of a playing stream.
    const SCOPE_IDLE_AFTER: Duration = Duration::from_millis(40);
    /// The longest the capture loop waits for the next packet's event before looking anyway: the
    /// meter and spectrum ticks run on time while the endpoint is idle (it delivers nothing then),
    /// and where loopback doesn't signal its event (Windows 10 before 1703) this is the old poll.
    const CAPTURE_WAIT_MS: u32 = 5;
    /// Safety margin `SCOPE_MAX_POINTS` carries over the *raw* `CAPTURE_RATE_CAP × SCOPE_INTERVAL`
    /// product — covers the capture loop's own cadence slipping past `SCOPE_INTERVAL` under load
    /// (see `CAPTURE_RATE_CAP`'s own doc: measured ~1.36x slower than intended in one debug-build
    /// test), not just raw device throughput at a perfectly-timed 16 ms cadence.
    const SCOPE_MAX_POINTS_MARGIN: usize = 3;
    /// Max (l, r) pairs sent per emit — the *contiguous tail* of the window, in order and **not**
    /// stride-decimated, so the front-end can connect them into a continuous beam trace. Decimation
    /// would shred the drawn Lissajous figures of oscilloscope-music.
    ///
    /// Must comfortably cover what a full `SCOPE_INTERVAL` window *actually* generates — this is a
    /// genuine cap, not just a display-density choice: whatever's generated beyond it is silently
    /// dropped by `tail_pairs` (only the newest `SCOPE_MAX_POINTS` survive), which `TimeScope.tsx`'s
    /// ring buffer then splices to the *next* emit as if no time had passed — a real discontinuity
    /// in an otherwise-continuous stream, not a cosmetic one (reported live as a *perfectly stable,
    /// reproducible* non-sine shape on a pure sine input — deterministic because the same phase gets
    /// dropped every single emit at a fixed cadence/tone-frequency pair, not random glitching; also
    /// visible on Vectorscope, which reads this identical truncated stream).
    ///
    /// **Derived from `CAPTURE_RATE_CAP`, not hand-picked, deliberately**: this used to be a bare
    /// `2048`, reasoned as "enough now that capture is capped at 96 kHz" — true at the time, but
    /// nothing *tied* the two constants together, so raising `CAPTURE_RATE_CAP` alone (exactly what
    /// happened testing whether 384 kHz holds up in a release build) silently reintroduced this
    /// exact truncation bug. Deriving it here makes that coupling structural instead of a comment
    /// someone has to remember to keep in sync.
    const SCOPE_MAX_POINTS: usize = (CAPTURE_RATE_CAP as u128 * SCOPE_INTERVAL.as_millis() / 1000) as usize * SCOPE_MAX_POINTS_MARGIN;

    /// A running loopback monitor. Dropping it (or calling [`Monitor::stop`]) ends the thread.
    pub struct Monitor {
        stop: Arc<AtomicBool>,
        handle: Option<JoinHandle<()>>,
    }

    impl Monitor {
        /// Start monitoring. `endpoint_id` is the app's device id (the MMDevices registry endpoint
        /// GUID); the matching WASAPI endpoint is found by suffix (its id is `{0.0.0.0…}.{guid}`),
        /// falling back to the default render endpoint when `None` or unmatched. `on_update` is
        /// called from the capture thread ~20×/s.
        /// `scope_viewers` is a shared count of open vectorscope views (inline + pop-out window);
        /// the loopback only accumulates and emits the (heavier) `scope` stream while it's > 0, so
        /// nothing's serialized when no one is watching the scope.
        ///
        /// `fft_size` selects the spectrum analyzer's window size — any value in
        /// `BASE_FFT_SIZE..=MAX_FFT_SIZE`, snapped to `FFT_SIZE_STEP` (see [`snap_fft_size`] and
        /// those constants' own docs for the tradeoff), read live off the shared atomic every read
        /// (see `Spectrum::reconfigure`) — changing it does *not* restart the monitor. Shared
        /// with the Tauri layer (`SpecFftSizeState`) so it survives a monitor restart (e.g. a device
        /// change) too.
        ///
        /// `reset_lufs` is the same shape again: set it once (from the Tauri layer's
        /// `LufsResetState`) to restart the Integrated/Loudness Range/Peak Max measurement on the
        /// very next tick, without touching momentary/short-term or restarting the monitor —
        /// checked-and-cleared inside `run_session`'s own loop.
        // Each argument is a distinct piece of shared state (the stop flag, the UI's live controls) or a
        // callback; a struct to carry them would only rename them.
        #[allow(clippy::too_many_arguments)]
        pub fn start<F, G, H>(
            endpoint_id: Option<String>,
            scope_viewers: Arc<AtomicUsize>,
            fft_size: Arc<AtomicUsize>,
            reset_lufs: Arc<AtomicBool>,
            on_update: F,
            on_spectrum: G,
            on_scope: H,
        ) -> Result<Monitor, String>
        where
            F: Fn(MeterUpdate) + Send + 'static,
            G: Fn(SpectrumUpdate) + Send + 'static,
            H: Fn(ScopeUpdate) + Send + 'static,
        {
            let stop = Arc::new(AtomicBool::new(false));
            let stop_thread = stop.clone();
            let handle = thread::Builder::new()
                .name("cageq-loopback".into())
                .spawn(move || {
                    if let Err(e) = capture_loop(
                        endpoint_id,
                        &stop_thread,
                        &scope_viewers,
                        fft_size,
                        reset_lufs,
                        on_update,
                        on_spectrum,
                        on_scope,
                    ) {
                        // A failed monitor simply yields no updates; surface why for debugging.
                        eprintln!("[cageq-monitor] capture ended: {e}");
                    }
                })
                .map_err(|e| e.to_string())?;
            Ok(Monitor { stop, handle: Some(handle) })
        }

        /// Signal the capture thread to stop and wait for it to unwind.
        pub fn stop(mut self) {
            self.shutdown();
        }

        fn shutdown(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    impl Drop for Monitor {
        fn drop(&mut self) {
            self.shutdown();
        }
    }

    /// A self-terminating render (playback) signal, one of two flavors: [`start`](Self::start), a
    /// safe fixed pink-noise player (the render counterpart to the loopback — the app's Self-test
    /// plays this through EqAPO while the loopback captures the result, to prove end-to-end that
    /// the EQ chain is actually applying corrections), or [`start_generator`](Self::start_generator),
    /// the general-purpose test-tone generator behind the in-app window, or
    /// [`start_tunable`](Self::start_tunable), the sine the UI retunes live (see
    /// [`crate::tunable`]). Either way, level is faded in and the caller stops it when done.
    pub struct TestSignal {
        stop: Arc<AtomicBool>,
        handle: Option<JoinHandle<()>>,
        /// The tunable tone's live controls; `None` for the other two kinds.
        tone: Option<Arc<crate::tunable::ToneControl>>,
    }

    impl TestSignal {
        /// Start pink noise on `endpoint_id` (or the default render endpoint) until [`stop`].
        pub fn start(endpoint_id: Option<String>) -> Result<TestSignal, String> {
            let stop = Arc::new(AtomicBool::new(false));
            let stop_thread = stop.clone();
            let handle = thread::Builder::new()
                .name("cageq-testsignal".into())
                .spawn(move || {
                    if let Err(e) = render_pink(endpoint_id, &stop_thread) {
                        eprintln!("[cageq-monitor] test signal ended: {e}");
                    }
                })
                .map_err(|e| e.to_string())?;
            Ok(TestSignal { stop, handle: Some(handle), tone: None })
        }

        pub fn stop(mut self) {
            self.shutdown();
        }

        /// Like [`stop`](Self::stop), without waiting for it: the render thread fades the signal
        /// out, lets what's still queued play, and closes the stream on its own. For a caller that
        /// mustn't block — a Tauri command that isn't `async` runs on the thread every window's
        /// IPC goes through, so the wait in `stop` froze the whole UI (the instruments for 200 ms
        /// on every tone stop, with the old fixed drain). A signal started right after can overlap
        /// this one's last few tens of ms; both fade, so nothing clicks.
        pub fn stop_detached(mut self) {
            self.stop.store(true, Ordering::Relaxed);
            // Dropping a JoinHandle detaches the thread; Drop's own shutdown then has nothing to join.
            self.handle.take();
        }

        /// Start the general-purpose test-tone generator (the in-app window, `cageq-app`'s
        /// `start_test_generator` command) on `endpoint_id` (or the default render endpoint)
        /// until [`stop`](Self::stop). Independent render path from `start`'s fixed self-test
        /// pink noise — see `render_generator`'s own doc for why they're not merged.
        pub fn start_generator(
            endpoint_id: Option<String>,
            params: crate::signal::GeneratorParams,
        ) -> Result<TestSignal, String> {
            let stop = Arc::new(AtomicBool::new(false));
            let stop_thread = stop.clone();
            let handle = thread::Builder::new()
                .name("cageq-testgenerator".into())
                .spawn(move || {
                    if let Err(e) = render_generator(endpoint_id, params, &stop_thread) {
                        eprintln!("[cageq-monitor] test generator ended: {e}");
                    }
                })
                .map_err(|e| e.to_string())?;
            Ok(TestSignal { stop, handle: Some(handle), tone: None })
        }

        /// Start the tunable tone at `hz`, fading in to `gain` (linear), on `endpoint_id` (or the
        /// default render endpoint) until [`stop`](Self::stop). Retune it with
        /// [`tone`](Self::tone); `hz`/`gain` are taken as given, so the caller clamps them.
        pub fn start_tunable(endpoint_id: Option<String>, hz: f64, gain: f32, wave: crate::tunable::Wave) -> Result<TestSignal, String> {
            let stop = Arc::new(AtomicBool::new(false));
            let stop_thread = stop.clone();
            let control = Arc::new(crate::tunable::ToneControl::new(gain, wave));
            let control_thread = control.clone();
            let handle = thread::Builder::new()
                .name("cageq-tunabletone".into())
                .spawn(move || {
                    if let Err(e) = render_tunable(endpoint_id, hz, &control_thread, &stop_thread) {
                        eprintln!("[cageq-monitor] tunable tone ended: {e}");
                    }
                })
                .map_err(|e| e.to_string())?;
            Ok(TestSignal { stop, handle: Some(handle), tone: Some(control) })
        }

        /// The tunable tone's live controls, if this is one.
        pub fn tone(&self) -> Option<&crate::tunable::ToneControl> {
            self.tone.as_deref()
        }

        fn shutdown(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    impl Drop for TestSignal {
        fn drop(&mut self) {
            self.shutdown();
        }
    }

    /// Render faded-in pink noise out the endpoint at [`crate::signal::SAFE_PLAYBACK_CEILING_DBFS`]
    /// until `stop`. Shared-mode render, so it passes through EqAPO like any app's audio (the
    /// whole point of the self-test).
    fn render_pink(endpoint_id: Option<String>, stop: &AtomicBool) -> Result<(), Box<dyn Error>> {
        initialize_mta().ok()?;
        let enumerator = DeviceEnumerator::new()?;
        let (device, _) = resolve_device(&enumerator, &endpoint_id)?;
        let mut audio_client = device.get_iaudioclient()?;
        let mix = audio_client.get_mixformat()?;
        let rate = mix.get_samplespersec();
        let channels = mix.get_nchannels();
        let desired =
            WaveFormat::new(32, 32, &SampleType::Float, rate as usize, channels as usize, None);
        let block_align = desired.get_blockalign() as usize;
        let mode = StreamMode::PollingShared { autoconvert: true, buffer_duration_hns: safe_buffer_hns(&audio_client)? };
        audio_client.initialize_client(&desired, &Direction::Render, &mode)?;
        let render = audio_client.get_audiorenderclient()?;

        let gain = 10f32.powf(crate::signal::SAFE_PLAYBACK_CEILING_DBFS / 20.0);
        let fade = (0.12 * rate as f32) as u64; // 120 ms fade-in — no startup pop
        audio_client.start_stream()?;

        let mut frame: u64 = 0;
        let mut rng: u32 = 0x2545_f491; // xorshift white source
        let (mut b0, mut b1, mut b2) = (0f32, 0f32, 0f32); // Paul Kellet economy pink filter
        let mut buf: Vec<u8> = Vec::new();
        while !stop.load(Ordering::Relaxed) {
            let space = audio_client.get_available_space_in_frames()? as usize;
            if space == 0 {
                thread::sleep(Duration::from_millis(2));
                continue;
            }
            buf.clear();
            for _ in 0..space {
                let env = if frame < fade { frame as f32 / fade as f32 } else { 1.0 };
                rng ^= rng << 13;
                rng ^= rng >> 17;
                rng ^= rng << 5;
                let white = (rng as f32 / u32::MAX as f32) * 2.0 - 1.0;
                b0 = 0.99765 * b0 + white * 0.0990460;
                b1 = 0.96300 * b1 + white * 0.2965164;
                b2 = 0.57000 * b2 + white * 1.0526913;
                let s = ((b0 + b1 + b2 + white * 0.1848) * 0.11 * gain * env).clamp(-0.891, 0.891);
                let bytes = s.to_le_bytes();
                for _ in 0..channels {
                    buf.extend_from_slice(&bytes);
                }
                frame += 1;
            }
            let frames = buf.len() / block_align;
            if frames > 0 {
                render.write_to_device(frames, &buf, None)?;
            }
        }
        let _ = audio_client.stop_stream();
        Ok(())
    }

    /// Render the tunable tone (`crate::tunable`) out the endpoint until `stop`, retuned live
    /// through `control`. Shared mode, like every app's audio, so it passes through CAGEq's own
    /// APO and is heard corrected.
    ///
    /// Unlike the other two render loops this one doesn't fill the whole buffer each pass: it keeps
    /// [`TONE_LEAD_SECS`] queued, since anything queued is latency between a scrub and hearing it.
    /// Events are drained once per pass, so each is seen at most one pass (~1 ms) after it
    /// arrives; the oscillator's playout delay absorbs that along with the IPC's own. A stop
    /// aims the level at 0 and ends once the glide has got there.
    fn render_tunable(
        endpoint_id: Option<String>,
        start_hz: f64,
        control: &crate::tunable::ToneControl,
        stop: &AtomicBool,
    ) -> Result<(), Box<dyn Error>> {
        use crate::tunable::TunableTone;

        initialize_mta().ok()?;
        let enumerator = DeviceEnumerator::new()?;
        let (device, _) = resolve_device(&enumerator, &endpoint_id)?;
        let mut audio_client = device.get_iaudioclient()?;
        let mix = audio_client.get_mixformat()?;
        let rate = mix.get_samplespersec();
        let channels = mix.get_nchannels();
        let desired = WaveFormat::new(32, 32, &SampleType::Float, rate as usize, channels as usize, None);
        let block_align = desired.get_blockalign() as usize;
        let mode = StreamMode::PollingShared { autoconvert: true, buffer_duration_hns: safe_buffer_hns(&audio_client)? };
        audio_client.initialize_client(&desired, &Direction::Render, &mode)?;
        let render = audio_client.get_audiorenderclient()?;
        let buffer_frames = audio_client.get_buffer_size()? as usize;
        let lead = ((TONE_LEAD_SECS * rate as f64) as usize).clamp(1, buffer_frames);

        let mut tone = TunableTone::new(rate as f64, start_hz);
        tone.set_wave(control.wave());
        let mut events = Vec::new();
        let mut buf: Vec<u8> = Vec::new();
        audio_client.start_stream()?;
        // A device that stops taking frames would otherwise hold the fade-out open forever.
        let mut stop_deadline: Option<Instant> = None;
        loop {
            if stop_deadline.is_none() && stop.load(Ordering::Relaxed) {
                stop_deadline = Some(Instant::now() + DRAIN_MAX);
            }
            if stop_deadline.is_some_and(|d| Instant::now() >= d) {
                break;
            }
            events.clear();
            control.drain_into(&mut events);
            for e in &events {
                tone.retune(e.at_ms, e.hz);
            }
            tone.set_wave(control.wave());
            let want = lead.saturating_sub(audio_client.get_current_padding()? as usize);
            if want == 0 {
                thread::sleep(Duration::from_millis(1));
                continue;
            }
            let gain = if stop_deadline.is_some() { 0.0 } else { control.gain() as f64 };
            buf.clear();
            for _ in 0..want {
                // Same final ceiling as the generator's non-unsafe mode (-1 dBFS); the level
                // itself is capped well below it by the caller.
                let s = (tone.next(gain) as f32).clamp(-0.891, 0.891);
                let bytes = s.to_le_bytes();
                for _ in 0..channels {
                    buf.extend_from_slice(&bytes);
                }
            }
            render.write_to_device(buf.len() / block_align, &buf, None)?;
            if stop_deadline.is_some() && tone.is_silent() {
                break;
            }
        }

        // Let the fade-out play before tearing down, as render_generator does.
        let drain_until = Instant::now() + DRAIN_MAX;
        while Instant::now() < drain_until {
            match audio_client.get_current_padding() {
                Ok(0) | Err(_) => break,
                Ok(_) => thread::sleep(Duration::from_millis(2)),
            }
        }
        let _ = audio_client.stop_stream();
        Ok(())
    }

    /// Render `params.signal` out the endpoint until `stop`, honoring `params.seconds` as an
    /// auto-stop with a fade-out. Mirrors `testtone.rs`'s own main loop (device/format/stream
    /// setup, fade in/out envelope, wavetable indexing for `Tone`/`Isp`/`Isp16`, `PinkNoise` for
    /// `Pink`/`White`) but stop-flag-driven instead of Ctrl+C-driven, and silent (no `eprintln!`
    /// diagnostics — those are CLI-only concerns `testtone.rs` keeps for itself).
    ///
    /// Kept independent from [`render_pink`] rather than generalizing that function to cover both:
    /// `render_pink` backs the app's Self-test feature (real users rely on its exact fixed
    /// behavior — pink noise, -18 dBFS, no seconds/rate/level parameters), and threading a much
    /// larger parameter surface through it risks changing that behavior by accident. Two render
    /// loops sharing `resolve_device`/`safe_buffer_hns` (device/buffer setup) and, for the new
    /// path only, `crate::signal`'s synthesis (see that module's own doc for why *that* part is
    /// shared) is a smaller blast radius than one loop trying to serve both.
    fn render_generator(
        endpoint_id: Option<String>,
        params: crate::signal::GeneratorParams,
        stop: &AtomicBool,
    ) -> Result<(), Box<dyn Error>> {
        use crate::signal::{
            am_sample, build_wavetable, chirp_phase, fm_phase, poison_override, sync_sample, wavetable_sample,
            wavetable_step, PinkNoise, Signal,
        };

        initialize_mta().ok()?;
        let enumerator = DeviceEnumerator::new()?;
        let (device, _) = resolve_device(&enumerator, &endpoint_id)?;
        let mut audio_client = device.get_iaudioclient()?;
        let mix = audio_client.get_mixformat()?;
        let mix_rate = mix.get_samplespersec();
        let channels = mix.get_nchannels();
        // Source rate: the device mix rate unless forced — when it differs, AUTOCONVERT below
        // makes the engine resample up/down to the mix rate (the whole point of `rate_override`).
        let rate = params.rate_override.unwrap_or(mix_rate);
        let desired = WaveFormat::new(32, 32, &SampleType::Float, rate as usize, channels as usize, None);
        let block_align = desired.get_blockalign() as usize;
        let mode = StreamMode::PollingShared { autoconvert: true, buffer_duration_hns: safe_buffer_hns(&audio_client)? };
        audio_client.initialize_client(&desired, &Direction::Render, &mode)?;
        let render = audio_client.get_audiorenderclient()?;

        let gain = 10f32.powf(params.level_dbfs / 20.0);
        let total_frames: Option<u64> = params.seconds.map(|s| (s * rate as f32) as u64);
        let fade_frames = (0.12 * rate as f32) as u64; // 120 ms fade in/out — kills startup/stop pops
        let table = build_wavetable(params.signal, rate);
        let step = wavetable_step(params.signal, rate);
        let mut phase: f64 = 0.0;
        let mut noise = PinkNoise::new();
        // Chirp's own repeat-cycle length in frames — see the `Signal::Chirp` arm below for why
        // it repeats via a local per-cycle fade rather than carrying an accumulated phase across
        // the wrap. Unused (stays 1) for every other signal.
        let chirp_cycle_frames = if let Signal::Chirp { duration_secs, .. } = params.signal {
            ((duration_secs * rate as f64).round() as u64).max(1)
        } else {
            1
        };

        audio_client.start_stream()?;
        let mut frame: u64 = 0;
        let mut buf: Vec<u8> = Vec::new();
        // A stop fades out (STOP_FADE_SECS) from the frame it's seen at, rather than cutting.
        let stop_fade_frames = ((STOP_FADE_SECS * rate as f32) as u64).max(1);
        let mut stop_from: Option<u64> = None;
        // A device that stops taking frames would otherwise hold the fade open forever.
        let mut stop_deadline: Option<Instant> = None;
        let mut done = false;
        while !done {
            if stop_from.is_none() && stop.load(Ordering::Relaxed) {
                stop_from = Some(frame);
                stop_deadline = Some(Instant::now() + DRAIN_MAX);
            }
            if stop_deadline.is_some_and(|d| Instant::now() >= d) {
                break;
            }
            if let Some(total) = total_frames {
                if frame >= total {
                    break;
                }
            }
            let space = audio_client.get_available_space_in_frames()? as usize;
            if space == 0 {
                thread::sleep(Duration::from_millis(2));
                continue;
            }
            buf.clear();
            for _ in 0..space {
                if stop_from.is_none() && stop.load(Ordering::Relaxed) {
                    stop_from = Some(frame);
                    stop_deadline = Some(Instant::now() + DRAIN_MAX);
                }
                let stop_gain = match stop_from {
                    Some(from) => match stop_ramp(frame - from, stop_fade_frames) {
                        Some(g) => g,
                        None => {
                            done = true;
                            break;
                        }
                    },
                    None => 1.0,
                };
                if let Some(total) = total_frames {
                    if frame >= total {
                        break;
                    }
                }
                let mut env = if frame < fade_frames { frame as f32 / fade_frames as f32 } else { 1.0 };
                if let Some(total) = total_frames {
                    let rem = total.saturating_sub(frame);
                    if rem < fade_frames {
                        env = env.min(rem as f32 / fade_frames as f32);
                    }
                }
                env *= stop_gain;
                let mono = match params.signal {
                    Signal::Tone { .. } | Signal::Isp { .. } | Signal::Isp16 { .. } => {
                        let s = wavetable_sample(&table, phase) * gain;
                        phase = (phase + step).rem_euclid(table.len() as f64);
                        s
                    }
                    Signal::White => noise.next_white() * gain,
                    Signal::Pink => noise.next_pink() * gain,
                    Signal::Chirp { f0, f1, duration_secs, log } => {
                        let frame_in_cycle = frame % chirp_cycle_frames;
                        let t = frame_in_cycle as f64 / rate as f64;
                        let s = chirp_phase(f0, f1, duration_secs, log, t).sin() as f32 * gain;
                        // Local fade in/out at every repeat boundary, same `fade_frames` pattern
                        // as the session-level `env` above but measured against the cycle instead
                        // of the whole session — a naive phase wrap generally isn't continuous
                        // and would otherwise click every `duration_secs` (see `Signal::Chirp`'s
                        // own doc).
                        let mut cycle_env = if frame_in_cycle < fade_frames {
                            frame_in_cycle as f32 / fade_frames as f32
                        } else {
                            1.0
                        };
                        let rem_in_cycle = chirp_cycle_frames.saturating_sub(frame_in_cycle);
                        if rem_in_cycle < fade_frames {
                            cycle_env = cycle_env.min(rem_in_cycle as f32 / fade_frames as f32);
                        }
                        s * cycle_env
                    }
                    Signal::Am { carrier_hz, mod_hz, depth } => {
                        let t = frame as f64 / rate as f64;
                        am_sample(carrier_hz, mod_hz, depth, t) as f32 * gain
                    }
                    Signal::Fm { carrier_hz, mod_hz, deviation_hz } => {
                        let t = frame as f64 / rate as f64;
                        fm_phase(carrier_hz, mod_hz, deviation_hz, t).sin() as f32 * gain
                    }
                    Signal::Sync { interval_secs } => sync_sample(interval_secs, rate, frame) as f32 * gain,
                    Signal::Poison { carrier_hz, .. } => {
                        let t = frame as f64 / rate as f64;
                        (std::f64::consts::TAU * carrier_hz * t).sin() as f32 * gain
                    }
                };
                let mut s = (mono * env).clamp(-params.sample_ceil, params.sample_ceil);
                // Must come after the clamp above, never folded into `mono` — see
                // `poison_override`'s own doc for why the clamp would otherwise launder a
                // genuinely non-finite value back into a finite one.
                if let Some(poison) = poison_override(params.signal, frame, fade_frames) {
                    s = poison;
                }
                let bytes = s.to_le_bytes();
                for _ in 0..channels {
                    buf.extend_from_slice(&bytes);
                }
                frame += 1;
            }
            let frames = buf.len() / block_align;
            if frames > 0 {
                render.write_to_device(frames, &buf, None)?;
            }
        }

        // Let what's queued play out before tearing down, so the fade-out (a stop's, or an
        // auto-stop's) is actually heard: until the engine has taken every frame, at most DRAIN_MAX.
        let drain_until = Instant::now() + DRAIN_MAX;
        while Instant::now() < drain_until {
            match audio_client.get_current_padding() {
                Ok(0) | Err(_) => break,
                Ok(_) => thread::sleep(Duration::from_millis(2)),
            }
        }
        let _ = audio_client.stop_stream();
        Ok(())
    }

    /// Round to a fixed number of decimal digits before it goes out over IPC. `f32`'s shortest
    /// round-trip text (what serde_json emits) can run to 8-9 significant digits even though only
    /// ~1-2 decimals are ever meaningful here — at ~60Hz across a few hundred bins that difference
    /// is real, sustained JSON-parse garbage on the JS side (a WebView2 GC-pressure finding, not a
    /// display concern), so we quantize outgoing values instead of the physically-precise ones.
    fn round_to(v: f32, decimals: i32) -> f32 {
        let scale = 10f32.powi(decimals);
        (v * scale).round() / scale
    }

    /// Collapse `power` (one value per linear FFT bin) onto a single log-display-bin reading, over
    /// the bin's own exact (fractional) span `[lo, hi]` — a Gaussian-weighted integral, not a
    /// rectangular (boxcar) one and not the single loudest sample in the range.
    ///
    /// This is the third reduction this bin has used, and the case for each replacement is worth
    /// keeping (verified against synthetic ground truth in `cageq-monitor/tests/decimation_spike.rs`
    /// each time, not live-guessed):
    ///  1. `.fold(max)` (original): at the high end a single display bin spans dozens to hundreds
    ///     of linear bins (more so since `ZERO_PAD_FACTOR` densified them), and independently
    ///     peak-picking each one from a mostly-unrelated neighbouring window produces adjacent
    ///     display bins whose reported level barely correlates — a jagged, uncorrelated zigzag on
    ///     dense/busy content.
    ///  2. A rectangular (boxcar) integral over `[lo, hi]` fixed that, and is also the *more*
    ///     correct read for an isolated tone by Parseval's theorem (recovers the tone's whole main
    ///     lobe rather than one sample of it, immune to "scalloping loss"). But a box's inclusion
    ///     rule is all-or-nothing: a discrete spectral feature (a harmonic partial, FFT sidelobe
    ///     structure) sitting near a boundary counts *entirely* toward whichever side it falls on,
    ///     so as that hard boundary sweeps past dense discrete content from bin to bin, each
    ///     feature flips in or out abruptly — the spike's own measurement shows this literally
    ///     quantizes the output to `log10(integer count of partials included)`, jumping between
    ///     discrete levels even though the underlying content barely changes.
    ///  3. Gaussian removes the hard edge: a feature near a boundary contributes partially to BOTH
    ///     neighbouring bins, blended smoothly, so the same sweep produces a smoothly-varying total
    ///     instead of a jagged one — measured 3.7x smoother on a synthetic harmonic series, with
    ///     the max/box/gaussian ordering coming out monotonic exactly as predicted.
    ///
    /// One theory the spike *ruled out*, worth not re-trying: this is NOT classical decimation
    /// aliasing in the continuous-signal sense, and a box's sidelobes are not "leaking" outside
    /// bin content in — a rectangular weight over already-computed frequency-domain power values
    /// has *zero* response outside its own exact range, by construction (unlike a window applied
    /// to time-domain data before an FFT, which does have real sidelobes — the Hann-window case
    /// this same investigation found in `SpectrumUpdate`'s own history). The problem was always
    /// hard bin-membership on discrete content, not out-of-band leakage.
    ///
    /// Sigma is set to the bin's own nominal half-width (`(hi-lo)/2`), i.e. matched to the *local*
    /// decimation ratio exactly the way `[lo, hi]` already is — wide in linear-bin terms low in
    /// the spectrum, narrow high up — scaled by `GAUSSIAN_WIDTH_MULT` (1.0 now; see its doc for the
    /// "smidge" it used to add) and then floored at `GAUSSIAN_FLOOR_SIGMA_BINS` (see that
    /// constant's own doc for why the width-matched value alone isn't enough at the low end: near
    /// the low-frequency crossover the local span is too narrow to smooth over the analysis
    /// window's own, fixed-Hz sidelobe structure, a second, different-scale problem from the one
    /// width-matching alone solves).
    ///
    /// A FOURTH correction, reported live against real pink noise ("perfectly equal magnitude...
    /// reading high"): this used to be scaled by `(hi-lo)`, matching the boxcar integral's "total
    /// power over this span" units. That's exactly the bug — reported live and reproduced with a
    /// direct FabFilter Pro-Q screenshot (pink noise sloping down ~-3dB/octave, not flat). Real
    /// analyzers display power SPECTRAL DENSITY (power per Hz), not power sitting over the display
    /// bin's own bandwidth: a log bin's bandwidth grows with frequency (1 linear bin at 20Hz, ~287
    /// at 14.5kHz — `cageq-monitor/tests/decimation_spike.rs`'s `old_max_vs_new_gaussian_on_pink_noise`),
    /// so a `*(hi-lo)` reading grows right along with it for any broadband signal — flat instead of
    /// the correct -3dB/octave for pink noise, confirmed to ~0.02dB of theory once removed
    /// (`decimation_spike.rs`'s `gaussian_floor_bias_on_pink_noise`). Simply dropping
    /// the `*(hi-lo)` factor — reporting the Gaussian-weighted AVERAGE, not the average scaled up by
    /// the span it was estimated over — is the fix. The pre-normalized *sum* (`acc`, everything
    /// below divides by `wsum` to get; this function's second return value) is worth keeping
    /// around rather than discarding, though — see `SpectrumUpdate::db_raw`'s own doc for why: it's
    /// what a later `db_raw` display mode reconstructs "un-density-normalized" power from, and
    /// measured live to be a genuinely unbiased total for a concentrated source (unlike re-scaling
    /// the average back up by the bin's own nominal span, which reads a systematic several dB high
    /// — `sigma` isn't literally `(hi-lo)/2`, it's that scaled by `GAUSSIAN_WIDTH_MULT` and then
    /// floored, so multiplying by the nominal span doesn't actually invert this function's own
    /// weighting).
    ///
    /// This does cost something for an isolated TONE: sigma still widens with frequency (needed —
    /// a 12 kHz window scan during the decimation investigation showed a sigma that *doesn't* track the
    /// bin's own width can miss real content sitting away from the bin's centre entirely, ~76 bins
    /// off in that measured case), and averaging a tone's few genuinely-loud bins together with an
    /// increasingly wide window of near-silent neighbours dilutes it — a real, ~19dB droop measured
    /// from 60Hz to 18kHz for a swept full-scale tone. This is the textbook resolution-bandwidth
    /// tradeoff of ANY constant-Q/fractional-octave analyzer (confirmed against a real reference
    /// technique — Tylka & Choueiri, JAES, "fractional-octave smoothing" — not fixable without a
    /// genuinely different architecture, e.g. multi-resolution FFT). Accepted per direct user
    /// steer: broadband content is the common case here, and a correct noise floor/pink-noise
    /// reading matters more than a perfectly flat tone sweep — `db_raw` (using this function's
    /// `acc` return) is what routes around it for whoever wants that instead.
    ///
    /// The weights depend only on the span, never on the audio, so this builds them once (for a
    /// spectrum of `len` linear bins) and [`GaussianPower::apply`] reuses them for every update —
    /// an `exp` per tap per update otherwise, the bulk of the reduction's cost. `apply` returns
    /// `(density, raw)` — `acc/wsum` (the density this function exists for) and `acc` itself (the
    /// pre-normalization weighted sum, `db_raw`'s own input).
    fn gaussian_power(len: usize, lo: f32, hi: f32) -> GaussianPower {
        let lo = lo.max(0.0);
        let hi = hi.min(len.saturating_sub(1) as f32);
        // A point above the spectrum's top, on a device running below 40 kHz (a Bluetooth headset
        // in a call): nothing to weigh, so it reads silence.
        if lo > hi {
            return GaussianPower { lo_i: 0, weights: Vec::new(), density_scale: 0.0, raw_scale: 0.0 };
        }
        let center = (lo + hi) / 2.0;
        let half_width = ((hi - lo) / 2.0) * GAUSSIAN_WIDTH_MULT;
        let sigma = half_width.max(GAUSSIAN_FLOOR_SIGMA_BINS);
        let radius = (sigma * KERNEL_REACH_SIGMAS).ceil() as i32;
        let c = center.round() as i32;
        let lo_i = (c - radius).max(0) as usize;
        let hi_i = ((c + radius) as usize).min(len.saturating_sub(1));
        let weights: Vec<f32> = (lo_i..=hi_i)
            .map(|i| {
                let d = i as f32 - center;
                (-0.5 * (d / sigma).powi(2)).exp()
            })
            .collect();
        let wsum: f32 = weights.iter().sum();
        if wsum > 0.0 {
            // `raw` is `acc` scaled by `half_width / sigma` — 1.0 wherever the kernel is exactly
            // the bin's own width-matched one (everything above the `GAUSSIAN_FLOOR_SIGMA_BINS`
            // crossover, ~167 Hz at 48 kHz), and < 1 only where the floor has *widened* the kernel
            // past the bin's own span. `acc` sums over the kernel's whole effective width, so left
            // alone, a floored bin would sum a constant-Hz bandwidth while its own nominal band
            // keeps shrinking with frequency — and for pink noise (density ∝ 1/f) that reads +3
            // dB/octave *higher* toward low frequencies, ≈ +9 dB at 20 Hz (measured; see the
            // `db_raw_reads_pink_noise_flat_down_to_the_low_end` test). Scaling by `half_width / sigma` restores what a
            // kernel of the bin's own width would have summed, i.e. the band power the display bin
            // actually spans. (`density` above needs no such correction — dividing by `wsum`
            // already normalizes the kernel's width away.)
            GaussianPower { lo_i, weights, density_scale: 1.0 / wsum, raw_scale: half_width / sigma }
        } else {
            GaussianPower { lo_i, weights: Vec::new(), density_scale: 0.0, raw_scale: 0.0 }
        }
    }

    /// One display point's precomputed [`gaussian_power`] weights.
    struct GaussianPower {
        lo_i: usize,
        weights: Vec<f32>,
        density_scale: f32, // 1 / the weights' sum
        raw_scale: f32,     // half_width / sigma — see the comment where `gaussian_power` sets it
    }

    /// The sum of `a[i] * b[i]`, in eight running sums the compiler can keep in one vector register
    /// (it may not reorder a plain float sum). Most of a [`Spectrum::snapshot`]'s time was this.
    fn dot(a: &[f32], b: &[f32]) -> f32 {
        const LANES: usize = 8;
        let (a8, a_rest) = a.as_chunks::<LANES>();
        let (b8, b_rest) = b.as_chunks::<LANES>();
        let rest: f32 = a_rest.iter().zip(b_rest).map(|(x, y)| x * y).sum();
        let mut sums = [0.0f32; LANES];
        for (x, y) in a8.iter().zip(b8) {
            for k in 0..LANES {
                sums[k] += x[k] * y[k];
            }
        }
        sums.iter().sum::<f32>() + rest
    }

    impl GaussianPower {
        /// `(density, raw)` of `power` — see [`gaussian_power`].
        fn apply(&self, power: &[f32]) -> (f32, f32) {
            let acc = dot(&power[self.lo_i..self.lo_i + self.weights.len()], &self.weights);
            (acc * self.density_scale, acc * self.raw_scale)
        }
    }

    /// Companion to `gaussian_power`, for `SpectrumUpdate::peak_db` — the plain max of `power`
    /// over the bin's own exact (fractional) span `[lo, hi]`, rounded outward to whole linear
    /// bins rather than weighted/interpolated at the edges. Unlike `gaussian_power`, correctness
    /// here isn't about a smooth *shape*: this only ever gets read at a single reported frequency
    /// (a peak, the cursor), so there's no adjacent-bin sweep to jump between and nothing for a
    /// hard edge to visibly break.
    ///
    /// Also returns the index of the linear bin it came from (the first, on a tie), for
    /// `SpectrumUpdate::peak_hz`.
    fn max_power_at(power: &[f32], lo: f32, hi: f32) -> (f32, usize) {
        let lo_i = lo.max(0.0).floor() as usize;
        let hi_i = (hi.max(0.0).ceil() as usize).min(power.len().saturating_sub(1));
        let mut best = (0.0f32, lo_i);
        for (i, &p) in power.iter().enumerate().take(hi_i + 1).skip(lo_i) {
            if p > best.0 {
                best = (p, i);
            }
        }
        best
    }

    /// Sub-bin frequency (Hz) of a maximum at linear bin `i`: [`interpolate_peak`] on the three
    /// bins around it, in dB — the same refinement `peak_candidates` applies to its peaks.
    fn refined_hz(power: &[f32], i: usize, bin_hz: f32) -> f32 {
        let n = power.len();
        if i == 0 || i + 1 >= n {
            return bin_hz * i as f32;
        }
        let db = |p: f32| if p > 0.0 { 10.0 * p.log10() } else { -400.0 };
        let v = [db(power[i - 1]), db(power[i]), db(power[i + 1])];
        let (ri, _) = interpolate_peak(&v, 1, 3);
        bin_hz * (i as f32 - 1.0 + ri)
    }

    fn to_db(linear: f32) -> f32 {
        if linear <= 0.0 {
            DB_FLOOR
        } else {
            (20.0 * linear.log10()).max(DB_FLOOR)
        }
    }

    /// The spectral peaks in `power[0..n)` (raw, uniformly-spaced linear FFT bins), refined
    /// (`interpolate_peak`) and loudest first: local maxima, prominent enough to be a real peak
    /// rather than FFT noise (`PEAK_MIN_PROMINENCE_DB`) and within `PEAK_MAX_RANGE_DB` of the
    /// loudest. No plateau/tied-run walk: raw `f32` power values essentially never tie exactly.
    fn peak_candidates(
        power: &[f32],
        power_scale: f32,
        bin_hz: f32,
    ) -> Vec<SpectrumPeak> {
        let n = power.len();
        if n < 3 {
            return Vec::new();
        }
        // Everything up to the refinement compares the powers themselves, ratios standing in for dB
        // differences: the order is the same, and a logarithm per bin was most of this function.
        let db = |p: f32| if p > 0.0 { 10.0 * (p * power_scale).log10() } else { f32::NEG_INFINITY };
        let ratio = |db: f32| 10f32.powf(db / 10.0);
        let loudest = power.iter().fold(0.0f32, |m, &p| m.max(p));
        // Absolute silence gate — see PEAK_SILENCE_FLOOR_DB's own doc. WASAPI keeps delivering
        // (all near-zero) frames as long as a stream is open, so this can't rely on `signal`.
        if db(loudest) < PEAK_SILENCE_FLOOR_DB {
            return Vec::new();
        }

        // 1) Local maxima — only within [SPEC_F_MIN, SPEC_F_MAX], the range the chart/readout
        // actually display. `power` is the raw linear FFT spectrum, which extends from DC (and up
        // to Nyquist) regardless of what the UI shows, so without this a genuine local maximum
        // below 20 Hz (rumble, DC leakage) or above 20 kHz could be reported and land in the peak
        // readout as a number the axis has no room for — confusing on its own even if the on-chart
        // cross itself falls off the visible edge.
        let min_bin = ((SPEC_F_MIN / bin_hz).ceil() as usize).max(1);
        let max_bin = ((SPEC_F_MAX / bin_hz).floor() as usize).min(n - 1);
        let mut candidates: Vec<(usize, f32)> = Vec::new();
        for i in min_bin..max_bin {
            if power[i] > power[i - 1] && power[i] >= power[i + 1] {
                candidates.push((i, power[i]));
            }
        }

        // 2) Prominence: walk outward from each candidate until the ground rises back above it
        // (or the array ends), tracking the lowest point crossed each way. A shoulder bump never
        // finds a valley deep enough before running into the bigger peak it's riding on; a
        // standalone peak does.
        let min_prominence = ratio(PEAK_MIN_PROMINENCE_DB);
        let prominent: Vec<(usize, f32)> = candidates
            .into_iter()
            .filter(|&(i, val)| {
                let mut left_min = val;
                let mut j = i;
                while j > 0 && power[j - 1] <= val {
                    j -= 1;
                    left_min = left_min.min(power[j]);
                }
                let mut right_min = val;
                let mut k = i;
                while k + 1 < n && power[k + 1] <= val {
                    k += 1;
                    right_min = right_min.min(power[k]);
                }
                val >= left_min.max(right_min) * min_prominence
            })
            .collect();

        // 2.5) Noise-floor gate: prominence alone can't tell a real quiet feature from the
        // floor's own statistical ripple — this can, since it's relative to the loudest thing
        // actually in the frame rather than each candidate's own immediate neighbours.
        let quietest = loudest / ratio(PEAK_MAX_RANGE_DB);
        let audible: Vec<(usize, f32)> = prominent.into_iter().filter(|&(_, val)| val >= quietest).collect();

        // Refined before they're ranked, not after: a partial falling between two bins reads up
        // to ~1 dB low at its nearest bin (Hann scalloping — nothing interpolates it away with no
        // zero padding left, at the longest window), more than the gap between neighbouring
        // partials of a pulse train, so ranking by the bin level picked the wrong one of two.
        let mut out: Vec<SpectrumPeak> = audible
            .into_iter()
            .map(|(i, _)| {
                let v = [db(power[i - 1]), db(power[i]), db(power[i + 1])]; // min_bin >= 1, max_bin <= n - 1
                let (d, rv) = interpolate_peak(&v, 1, 3);
                SpectrumPeak { hz: bin_hz * (i as f32 + (d - 1.0)), db: rv }
            })
            .collect();
        out.sort_by(|a, b| b.db.partial_cmp(&a.db).unwrap_or(std::cmp::Ordering::Equal));
        out
    }

    /// Parabolic (quadratic) interpolation across the three linear bins straddling a peak at
    /// integer index `i`, refining both its frequency and level to sub-bin precision — the
    /// standard technique for sub-bin FFT peak/pitch estimation, principled here because these
    /// are actual (Hann-windowed, zero-padded-for-interpolation) FFT bins with a smooth,
    /// well-behaved main lobe near an isolated tone. This used to run on `db`'s log-binned,
    /// cross-bin-varying-kernel curve instead (see the note above `PEAK_CANDIDATES`), where that
    /// smoothness assumption broke down at high frequency and produced wildly wrong frequencies —
    /// the bug `peak_candidates` exists to fix by not running on that curve at all. Returns `i`
    /// untouched at an array edge or where the fit is degenerate (denominator ~0, a genuinely
    /// flat top).
    fn interpolate_peak(v: &[f32], i: usize, n: usize) -> (f32, f32) {
        if i == 0 || i >= n - 1 {
            return (i as f32, v[i]);
        }
        let ym1 = v[i - 1];
        let y0 = v[i];
        let yp1 = v[i + 1];
        let denom = ym1 - 2.0 * y0 + yp1;
        if denom.abs() < 1e-9 {
            return (i as f32, y0);
        }
        let d = (0.5 * (ym1 - yp1) / denom).clamp(-0.5, 0.5);
        (i as f32 + d, y0 + (-0.25 * (ym1 - yp1) * d).min(PEAK_MAX_REFINE_DB))
    }

    fn clamp_lufs(v: f64) -> f32 {
        if v.is_finite() {
            (v as f32).max(LUFS_FLOOR)
        } else {
            LUFS_FLOOR
        }
    }

    /// Same idea as `clamp_lufs`, but for a LU *width* (loudness range) rather than an absolute
    /// LUFS level — 0.0 is the natural floor (no spread yet), not -70; `ebur128` itself already
    /// never returns negative or NaN here, this just guards the non-finite case the same way.
    fn clamp_lu(v: f64) -> f32 {
        if v.is_finite() {
            (v as f32).max(0.0)
        } else {
            0.0
        }
    }

    /// Post-EQ spectrum analyzer: accumulates mono loopback samples, runs overlapping Hann-windowed
    /// FFTs, lightly averages the power spectrum across hops, and collapses it onto log-frequency
    /// bins. No peak-hold here — the front-end's own persistence covers that job now.
    struct Spectrum {
        fft: Arc<dyn RealToComplex<f32>>,
        base_fft_size: usize,      // current, already-snapped window size — reconfigure()'s change guard
        analysis_size: usize,      // real, windowed sample count (BASE_FFT_SIZE scaled to rate) —
                                    // governs window duration/hop timing, i.e. true resolution
        fft_hop: usize,            // hop between windows = BASE_FFT_SIZE*mult / FFT_OVERLAP_DIV — the
                                    // same duration at every window size, see `window_params`
        in_buf: Vec<f32>,          // realfft input scratch, len padded_size (see that local's own
                                    // doc — the fixed per-rate budget, not analysis_size*ZERO_PAD_FACTOR
                                    // at every tier) — only the first analysis_size entries ever hold real samples,
                                    // the rest must stay exactly 0.0 (see push(): realfft documents
                                    // input as "garbage after calling", so it's re-zeroed every hop
                                    // rather than trusted to stay zero from init)
        out_buf: Vec<Complex<f32>>, // realfft output scratch (len in_buf.len()/2 + 1)
        scratch: Vec<Complex<f32>>,
        window: Vec<f32>,          // Hann window, len analysis_size — the real samples only
        accum: VecDeque<f32>,      // mono sample accumulator
        avg_power: Vec<f32>,       // smoothed linear power per (padded, interpolated) FFT bin
        ranges: Vec<DisplayPoint>, // per log-axis point — see `DisplayPoint`
        ranges_lin: Vec<DisplayPoint>, // per linear-axis point: same, constant-Hz spacing instead
        smoothing: f32,            // power-average coefficient per hop
        power_scale: f32,          // |X|² -> normalized power so a full-scale sine reads ~0 dBFS
        raw_power_scale: f32,      // db_raw's own calibration constant — see its own doc, and
                                    // gaussian_power's ("A FOURTH correction"), for why it's a
                                    // different constant from power_scale (S2/energetic-gain
                                    // Parseval calibration, not S1/coherent-gain single-bin)
        padded_size: usize,        // rate-only (see `new`'s own local of the same name) — kept as
                                    // a field, unlike that local, only because `reconfigure` needs
                                    // it again to recompute `raw_power_scale` on a tier change
        bin_hz: f32,               // Hz per linear (padded) FFT bin — uniform, unlike a log bin's
        idle_done: bool,           // the idle fade is over (`decay_idle`)
        fresh: bool,               // avg_power changed since the last `take_fresh` — see its doc
    }

    /// One display point: the exact (fractional) linear-bin span of the display bin centred on it
    /// — a whole bin wide even though points sit `DISPLAY_OVERSAMPLE` to a bin — and that span's
    /// precomputed Gaussian (see `gaussian_power`).
    struct DisplayPoint {
        lo: f32,
        hi: f32,
        gauss: GaussianPower,
    }

    /// The window-dependent half of `Spectrum::new`'s computation — everything that depends on
    /// `base_fft_size` (the window-size slider's value) at a fixed `rate`. Shared by `Spectrum::new`
    /// and `Spectrum::reconfigure`, the latter of which live-changes exactly these fields without
    /// touching the FFT plan/`padded_size`/bin ranges — see that method's own doc for why those
    /// don't belong here (they're rate-only, not window-dependent).
    struct WindowParams {
        base_fft_size: usize, // clamped and snapped by `snap_fft_size`
        mult: usize,
        analysis_size: usize,
        fft_hop: usize,
        window: Vec<f32>,
        smoothing: f32,
        power_scale: f32,
        // S2 (energetic gain, Σw[n]²) — `db_raw`'s own calibration input, alongside the
        // tier-invariant `padded_size` neither `new` nor `reconfigure` have in scope here (see
        // `power_scale`'s own comment above). Combined into the actual `raw_power_scale` constant
        // by whichever of those two callers has `padded_size` on hand.
        s2: f32,
    }

    impl Spectrum {
        /// `base_fft_size` is the app's stepless window-size slider value — clamped and snapped by
        /// [`snap_fft_size`] (the one defensive gate for whatever crosses the Tauri IPC boundary).
        fn window_params(rate: u32, base_fft_size: usize) -> WindowParams {
            let base_fft_size = snap_fft_size(base_fft_size);
            // Scale the real analysis window up with the rate so its *duration* (≈171 ms at the
            // default base size) stays constant: analysis_size = base × next_pow2(round(rate /
            // 48 kHz)). At BASE_FFT_SIZE: 48 k→8192, 96 k→16384, 192 k→32768 (44.1/88.2/176.4
            // round to the same multiples). Keeps the true (unpadded) resolution identical across
            // devices instead of coarsening at high rates.
            let mult = ((rate as f32 / BASE_RATE).round().max(1.0) as usize).next_power_of_two();
            let analysis_size = base_fft_size * mult;
            // Constant across every window size (≈42.7 ms at every rate — BASE_FFT_SIZE's own
            // quarter-window), NOT a quarter of the chosen window: the transform is the same
            // fixed-length `padded_size` FFT at every size (see `new`), so a constant hop costs the
            // same per second at every size too — never more than the default does — while a hop
            // scaling with the window only ever made the longer windows *less* responsive (171 ms
            // between updates at the longest, i.e. ~6 spectra/sec feeding the front-end's phosphor
            // accumulator instead of ~23) for a CPU saving nobody needed.
            let fft_hop = BASE_FFT_SIZE * mult / FFT_OVERLAP_DIV;
            // Windows only the real (analysis_size) portion — the padding is zeros regardless of
            // any window coefficient, so extending the window formula over it would be dead work.
            let window: Vec<f32> = (0..analysis_size)
                .map(|n| {
                    0.5 - 0.5 * (2.0 * std::f32::consts::PI * n as f32 / analysis_size as f32).cos()
                })
                .collect();
            let smoothing = 1.0 - (-(fft_hop as f32 / rate as f32) / SPEC_TAU_SECS).exp();
            // Amplitude normalization: a full-scale sine at a bin centre gives |X| = S1/2 (window
            // coherent gain), so multiply the one-sided amplitude by 2/S1 to read 1.0 → 0 dBFS. In
            // the power domain that's (2/S1)². S1 = sum(window) — unaffected by the zero padding
            // (zeros contribute nothing to the sum either way), so this is still exactly the real
            // (analysis_size) window's own coherent gain, FFT-size independent as before.
            let s1: f32 = window.iter().sum();
            let power_scale = (2.0 / s1).powi(2);
            // Input to `db_raw`'s own calibration constant (`raw_power_scale`, computed by `new`/
            // `reconfigure` once `padded_size` is in scope — see `WindowParams::s2`'s own doc) — see
            // `gaussian_power`'s doc ("A FOURTH correction") for why it needs S2 (energetic gain,
            // `Σw[n]²`) rather than S1 (coherent gain) above: derived from Parseval's theorem
            // rather than the single-peak-bin relation `power_scale` is built on.
            let s2: f32 = window.iter().map(|w| w * w).sum();
            WindowParams {
                base_fft_size,
                mult,
                analysis_size,
                fft_hop,
                window,
                smoothing,
                power_scale,
                s2,
            }
        }

        /// `base_fft_size` is the app's stepless window-size slider value, passed straight through
        /// (clamped/snapped by [`snap_fft_size`]) — see [`BASE_FFT_SIZE`]/[`MAX_FFT_SIZE`]'s own
        /// docs for what a larger one trades away. Changed live via `reconfigure`.
        fn new(rate: u32, base_fft_size: usize) -> Self {
            let tp = Self::window_params(rate, base_fft_size);
            // The FFT is planned and run at a fixed total length — BASE_FFT_SIZE's own
            // ZERO_PAD_FACTOR×mult budget (see that constant's doc) — not analysis_size's own
            // ZERO_PAD_FACTOR× every time: at BASE_FFT_SIZE this is exactly analysis_size ×
            // ZERO_PAD_FACTOR as before (real + padding both scale with mult identically), but at
            // larger window sizes the larger real window increasingly eats into that
            // same fixed budget instead of multiplying it further — padding shrinks as real
            // resolution grows, rather than both growing together and interpolating the same
            // ~1.5 Hz-at-48kHz crossover redundantly. `max` covers MAX_FFT_SIZE, whose real
            // window already meets (not exceeds) the budget, i.e. zero padding, not negative.
            // Still always a power of two (every term is), so this transform is exactly as cheap
            // per-point as an unpadded one of the same total length, same as before. Rate-only —
            // unlike everything in `WindowParams`, never changes on a `reconfigure`.
            let padded_size = tp.analysis_size.max(BASE_FFT_SIZE * ZERO_PAD_FACTOR * tp.mult);
            // `db_raw`'s calibration constant (see its own doc, and `gaussian_power`'s "A FOURTH
            // correction"): Parseval's theorem relates a windowed tone's *total* power, summed
            // across the *whole* (padded) DFT's one-sided bins, to `S2 = Σw[n]²` — not `S1` —
            // giving `amplitude² ≈ (4 / (padded_size × S2)) × Σ|X[k]|²` (excluding the negligible
            // DC/Nyquist edge terms for a tone away from them). This is a different derivation
            // from `power_scale`'s own single-peak-bin coherent-gain relation just above, and a
            // different constant — reusing `power_scale` for a *summed* (not single-bin) reading
            // is exactly what overshot when first tried (see git history/commit message for the
            // measured bias this fixes).
            let raw_power_scale = 4.0 / (padded_size as f32 * tp.s2);

            let fft = RealFftPlanner::<f32>::new().plan_fft_forward(padded_size);
            let in_buf = fft.make_input_vec();
            let out_buf = fft.make_output_vec();
            let scratch = fft.make_scratch_vec();

            let n_lin = padded_size / 2 + 1;
            let bin_hz = rate as f32 / padded_size as f32;
            let point = |lo: f32, hi: f32| {
                let lo = lo.max(0.0);
                let hi = hi.min((n_lin - 1) as f32);
                DisplayPoint { lo, hi, gauss: gaussian_power(n_lin, lo, hi) }
            };
            // The bin spacing (`ratio`) sets each span's width; the points sit DISPLAY_OVERSAMPLE
            // times as densely (`step`). Exact (fractional) linear-bin boundaries, deliberately NOT
            // rounded to integers — `gaussian_power` derives each bin's Gaussian centre and width
            // directly from these, so an integer-rounded boundary would just reintroduce the same
            // "bin count jumps as the true fractional width crosses an integer" artifact the
            // Gaussian exists to avoid (see that function's doc).
            let ratio = (SPEC_F_MAX / SPEC_F_MIN).powf(1.0 / (N_LOG_BINS as f32 - 1.0));
            let half = ratio.sqrt();
            let step = (SPEC_F_MAX / SPEC_F_MIN).powf(1.0 / (N_LOG_POINTS as f32 - 1.0));
            let ranges: Vec<DisplayPoint> = (0..N_LOG_POINTS)
                .map(|i| {
                    let fc = SPEC_F_MIN * step.powi(i as i32);
                    point((fc / half) / bin_hz, (fc * half) / bin_hz)
                })
                .collect();
            // Same idea, constant-Hz width instead of constant-percentage: each point owns the
            // bin-wide window around its own evenly-spaced centre.
            let lin_bin_width = (SPEC_F_MAX - SPEC_F_MIN) / (N_LIN_BINS as f32 - 1.0);
            let lin_step = (SPEC_F_MAX - SPEC_F_MIN) / (N_LIN_POINTS as f32 - 1.0);
            let ranges_lin: Vec<DisplayPoint> = (0..N_LIN_POINTS)
                .map(|i| {
                    let fc = SPEC_F_MIN + lin_step * i as f32;
                    point((fc - lin_bin_width / 2.0) / bin_hz, (fc + lin_bin_width / 2.0) / bin_hz)
                })
                .collect();

            Spectrum {
                fft,
                base_fft_size: tp.base_fft_size,
                analysis_size: tp.analysis_size,
                fft_hop: tp.fft_hop,
                in_buf,
                out_buf,
                scratch,
                window: tp.window,
                accum: VecDeque::new(),
                avg_power: vec![0.0; n_lin],
                ranges,
                ranges_lin,
                smoothing: tp.smoothing,
                power_scale: tp.power_scale,
                raw_power_scale,
                padded_size,
                bin_hz,
                fresh: false,
                idle_done: false,
            }
        }

        /// Live-reconfigure the analysis window when the shared window-size setting changes — called
        /// every read from `run_session`'s main loop (see `capture_loop`). Unlike a rate change
        /// (which invalidates the whole WASAPI session and rebuilds `Spectrum` from scratch), a
        /// tier change never touches the FFT plan, `padded_size`, or the bin `ranges`/`ranges_lin`
        /// (all rate-only, not window-dependent — see `padded_size`'s own doc in `new`), so this only
        /// replaces the real-window-derived fields from `WindowParams`. `avg_power` is left as-is:
        /// its bins mean the same thing either way, so the running average just blends across the
        /// change instead of resetting.
        fn reconfigure(&mut self, rate: u32, base_fft_size: usize) {
            let snapped = snap_fft_size(base_fft_size);
            if snapped == self.base_fft_size {
                return; // already at the requested size — the common case, checked on every read
            }
            let tp = Self::window_params(rate, snapped);
            self.base_fft_size = tp.base_fft_size;
            self.analysis_size = tp.analysis_size;
            self.fft_hop = tp.fft_hop;
            self.window = tp.window;
            self.smoothing = tp.smoothing;
            self.power_scale = tp.power_scale;
            // padded_size is window-invariant (unlike everything else here) so self.padded_size,
            // set once in `new`, is still correct — only S2 (from the new window) changed. See
            // `new`'s own comment on `raw_power_scale` for the formula.
            self.raw_power_scale = 4.0 / (self.padded_size as f32 * tp.s2);
        }

        /// Feed mono samples; runs an FFT for every full hop and folds it into the running average.
        /// Returns, when this push completed an FFT step, how many of `mono`'s samples come after
        /// the newest analysis window's end (0: it ends with `mono`) — what its time is taken from.
        fn push(&mut self, mono: &[f32]) -> Option<usize> {
            self.accum.extend(mono.iter().copied());
            let mut after = None;
            while self.accum.len() >= self.analysis_size {
                after = Some(self.accum.len() - self.analysis_size);
                for (i, w) in self.window.iter().enumerate() {
                    self.in_buf[i] = self.accum[i] * w;
                }
                // The zero-padded tail. realfft documents `process`/`process_with_scratch`'s input
                // as "garbage after calling" (it's reused as working space), so this can't be
                // zeroed once at init and trusted to stay that way — re-zeroed every hop instead.
                // Cheap: FFT_OVERLAP_DIV=4 means this runs at most 4x/hop-worth of audio, and it's
                // a plain fill, not per-sample work.
                self.in_buf[self.analysis_size..].fill(0.0);
                if self
                    .fft
                    .process_with_scratch(&mut self.in_buf, &mut self.out_buf, &mut self.scratch)
                    .is_ok()
                {
                    let a = self.smoothing;
                    for (avg, c) in self.avg_power.iter_mut().zip(self.out_buf.iter()) {
                        *avg += a * (c.norm_sqr() - *avg);
                    }
                    self.fresh = true;
                    self.idle_done = false;
                }
                // One bulk removal instead of `fft_hop` individual `pop_front` calls — same net
                // effect (each call's own bookkeeping — wraparound index math, capacity checks —
                // repeated per element adds up at the larger window tiers, especially unoptimized;
                // `drain` does it once). The `Drain` iterator removes its whole range on drop even
                // though its yielded items are never read here.
                self.accum.drain(..self.fft_hop);
            }
            after
        }

        /// Audio is back after a pause during which the endpoint delivered nothing. The samples kept
        /// from before it are silenced rather than dropped: the first new window still completes on
        /// time, but no longer brings the old sound back with it.
        fn restart_after_gap(&mut self) {
            self.accum.iter_mut().for_each(|s| *s = 0.0);
        }

        /// Fade the stored power toward the floor — called on an emit tick with no fresh audio, so the
        /// spectrum decays during silence instead of freezing at its last values.
        /// Ends in true zero once every bin is under the display's floor (SPEC_FLOOR); nothing
        /// changes from there until audio comes back.
        fn decay_idle(&mut self) {
            if self.idle_done {
                return;
            }
            let mut loudest = 0.0f32;
            for p in self.avg_power.iter_mut() {
                *p *= SPEC_IDLE_DECAY;
                loudest = loudest.max(*p);
            }
            if loudest < IDLE_DONE_POWER {
                self.avg_power.fill(0.0);
                self.idle_done = true;
            }
            self.fresh = true;
        }

        /// Whether `avg_power` changed since the last call — a hop finished, or it decayed. The
        /// emit tick (`SPECTRUM_INTERVAL`) runs ~2.6x as often as hops land, and an update with
        /// nothing new is the same values serialized, sent and parsed again: at
        /// `DISPLAY_OVERSAMPLE` points that's real JSON and garbage-collection load in the webview
        /// for nothing.
        fn take_fresh(&mut self) -> bool {
            std::mem::take(&mut self.fresh)
        }

        /// Collapse `avg_power` onto `ranges` (dB) — shared by both the log and linear axis
        /// reductions in `snapshot`, which differ only in how `ranges` itself was built
        /// (`Spectrum::new`'s `ranges` vs `ranges_lin`); this half doesn't know or care which.
        /// Returns `(db, db_raw, peak_db)` — see `SpectrumUpdate::db_raw`'s own doc for what it is
        /// and why it's worth a second field alongside `db`.
        /// One set of display bins: `(db, db_raw, peak_db, peak_hz)`.
        fn reduce(
            avg_power: &[f32],
            power_scale: f32,
            raw_power_scale: f32,
            bin_hz: f32,
            ranges: &[DisplayPoint],
        ) -> (Vec<f32>, Vec<f32>, Vec<f32>, Vec<f32>) {
            let mut db = Vec::with_capacity(ranges.len());
            let mut db_raw = Vec::with_capacity(ranges.len());
            let mut peak_db = Vec::with_capacity(ranges.len());
            let mut peak_hz = Vec::with_capacity(ranges.len());
            for &DisplayPoint { lo, hi, ref gauss } in ranges {
                // Gaussian-weighted integral of linear power across the bin's own span, not
                // the single loudest sample in it — see `gaussian_power`'s doc for the full case
                // history (this replaced `.fold(max)`, then a rectangular/boxcar sum, in that
                // order; both are in git history if the reasoning against either is ever needed
                // again). Verified against synthetic ground truth before landing here — see
                // `cageq-monitor/tests/decimation_spike.rs`, kept.
                let (power, raw_power) = gauss.apply(avg_power);
                let cur = if power > 0.0 {
                    (10.0 * (power * power_scale).log10()).max(SPEC_FLOOR)
                } else {
                    SPEC_FLOOR
                };
                db.push(round_to(cur, 1));

                // `db_raw`: the pre-normalization weighted sum `gaussian_power` computed on the
                // way to its own density average — see that function's own doc ("A FOURTH
                // correction") for why this, calibrated with `raw_power_scale` (Parseval/S2-based
                // — see `Spectrum::new`'s own comment on it), not `power_scale`: `power_scale` is
                // built for reading a *single* peak bin (`peak_db`/`db` both use it correctly for
                // that), and reusing it for a *summed* quantity like this one overshoots by
                // several dB for a concentrated source — measured live against `peak_db` at the
                // same bin before this was corrected.
                let raw_cur = if raw_power > 0.0 {
                    (10.0 * (raw_power * raw_power_scale).log10()).max(SPEC_FLOOR)
                } else {
                    SPEC_FLOOR
                };
                db_raw.push(round_to(raw_cur, 1));

                // Same span, but the true (undiluted) level — see `peak_db`'s own doc on
                // `SpectrumUpdate` for why this is a second reduction rather than reusing `power`.
                let (pk, pk_i) = max_power_at(avg_power, lo, hi);
                let pk_cur = if pk > 0.0 {
                    (10.0 * (pk * power_scale).log10()).max(SPEC_FLOOR)
                } else {
                    SPEC_FLOOR
                };
                peak_db.push(round_to(pk_cur, 1));
                peak_hz.push(if pk > 0.0 { round_to(refined_hz(avg_power, pk_i, bin_hz), 1) } else { 0.0 });
            }
            (db, db_raw, peak_db, peak_hz)
        }

        /// Collapse the averaged power onto both the log and linear display bins (dB).
        fn snapshot(&mut self, signal: bool) -> SpectrumUpdate {
            let (db, db_raw, peak_db, peak_hz) =
                Self::reduce(&self.avg_power, self.power_scale, self.raw_power_scale, self.bin_hz, &self.ranges);
            let (db_lin, db_lin_raw, peak_db_lin, peak_hz_lin) =
                Self::reduce(&self.avg_power, self.power_scale, self.raw_power_scale, self.bin_hz, &self.ranges_lin);
            let mut candidates = peak_candidates(&self.avg_power, self.power_scale, self.bin_hz);
            candidates.truncate(PEAK_CANDIDATES);
            SpectrumUpdate {
                db,
                peak_db,
                peak_hz,
                db_raw,
                db_lin,
                peak_db_lin,
                peak_hz_lin,
                db_lin_raw,
                signal,
                f_min: SPEC_F_MIN,
                f_max: SPEC_F_MAX,
                peak_candidates: candidates,
                resolution_hz: self.bin_hz * self.padded_size as f32 / self.analysis_size as f32,
                t_end: 0,
            }
        }
    }

    /// The active render device with the app's endpoint id (registry GUID), if it is there.
    fn find_device(enumerator: &DeviceEnumerator, id: &str) -> Result<Option<Device>, Box<dyn Error>> {
        let want = id.to_ascii_lowercase();
        for dev in &enumerator.get_device_collection(&Direction::Render)? {
            let dev = dev?;
            if let Ok(dev_id) = dev.get_id() {
                if dev_id.to_ascii_lowercase().contains(&want) {
                    return Ok(Some(dev));
                }
            }
        }
        Ok(None)
    }

    /// Resolve the app's endpoint id to a WASAPI render device, else the default one. Also says
    /// whether it had to fall back, so the session can move over once the device returns.
    fn resolve_device(
        enumerator: &DeviceEnumerator,
        endpoint_id: &Option<String>,
    ) -> Result<(Device, bool), Box<dyn Error>> {
        if let Some(id) = endpoint_id {
            if let Some(dev) = find_device(enumerator, id)? {
                return Ok((dev, false));
            }
        }
        Ok((enumerator.get_default_device(&Direction::Render)?, endpoint_id.is_some()))
    }

    /// The default render endpoint's id — for the deep-link default check. Own-thread COM init
    /// (see the public wrapper) so it's safe to call from any Tauri command thread.
    pub(super) fn default_render_id() -> Option<String> {
        let _ = initialize_mta(); // fresh thread → no COM yet; ignore (enumerator fails to None if not)
        let enumerator = DeviceEnumerator::new().ok()?;
        let dev = enumerator.get_default_device(&Direction::Render).ok()?;
        dev.get_id().ok()
    }


    /// Minimal 32-bit-float WAV writer, for the loopback recorder below.
    ///
    /// Hand-rolled rather than pulling in a crate: it is a 44-byte header and raw samples, and
    /// this exists to settle arguments about what the audio actually did — a dependency for
    /// that would be out of proportion.
    struct WavRecorder {
        file: std::fs::File,
        bytes: u32,
        channels: u16,
        rate: u32,
    }

    impl WavRecorder {
        fn new(path: &std::path::Path, rate: u32, channels: u16) -> std::io::Result<WavRecorder> {
            use std::io::Write;
            let file = std::fs::File::create(path)?;
            let mut rec = WavRecorder { file, bytes: 0, channels, rate };
            let header = rec.header();
            rec.file.write_all(&header)?;
            Ok(rec)
        }

        fn write(&mut self, interleaved: &[f32]) {
            use std::io::{Seek, SeekFrom, Write};
            // A recorder that kills the capture thread would be worse than no recorder, so a
            // write failure is dropped rather than propagated onto the audio path.
            let mut buf = Vec::with_capacity(interleaved.len() * 4);
            for s in interleaved {
                buf.extend_from_slice(&s.to_le_bytes());
            }
            if self.file.write_all(&buf).is_ok() {
                self.bytes = self.bytes.saturating_add(buf.len() as u32);
            }
            // Keep the header's sizes current after every buffer, not just in `finish`: closing
            // the app ends the process without the capture loop ever exiting cleanly, which left
            // a header still claiming zero bytes — a file no tool would read. Two small seeks per
            // ~10 ms buffer, only while recording is switched on at all.
            let header = self.header();
            if self.file.seek(SeekFrom::Start(0)).is_ok() {
                let _ = self.file.write_all(&header);
            }
            let _ = self.file.seek(SeekFrom::End(0));
        }

        fn finish(mut self) {
            use std::io::{Seek, SeekFrom, Write};
            let h = self.header();
            let _ = self.file.seek(SeekFrom::Start(0));
            let _ = self.file.write_all(&h);
            let _ = self.file.flush();
        }

        /// The 44-byte IEEE-float WAV header for what has been written so far.
        fn header(&self) -> Vec<u8> {
            let block_align = self.channels * 4;
            let mut h = Vec::with_capacity(44);
            h.extend_from_slice(b"RIFF");
            h.extend_from_slice(&(36 + self.bytes).to_le_bytes());
            h.extend_from_slice(b"WAVEfmt ");
            h.extend_from_slice(&16u32.to_le_bytes());
            h.extend_from_slice(&3u16.to_le_bytes()); // IEEE float
            h.extend_from_slice(&self.channels.to_le_bytes());
            h.extend_from_slice(&self.rate.to_le_bytes());
            h.extend_from_slice(&(self.rate * block_align as u32).to_le_bytes());
            h.extend_from_slice(&block_align.to_le_bytes());
            h.extend_from_slice(&32u16.to_le_bytes()); // bits per sample
            h.extend_from_slice(b"data");
            h.extend_from_slice(&self.bytes.to_le_bytes());
            h
        }
    }
    // Each argument is a distinct piece of shared state (the stop flag, the UI's live controls) or a
    // callback; a struct to carry them would only rename them.
    #[allow(clippy::too_many_arguments)]
    fn capture_loop<F, G, H>(
        endpoint_id: Option<String>,
        stop: &AtomicBool,
        scope_viewers: &AtomicUsize,
        fft_size: Arc<AtomicUsize>,
        reset_lufs: Arc<AtomicBool>,
        on_update: F,
        on_spectrum: G,
        on_scope: H,
    ) -> Result<(), Box<dyn Error>>
    where
        F: Fn(MeterUpdate),
        G: Fn(SpectrumUpdate),
        H: Fn(ScopeUpdate),
    {
        initialize_mta().ok()?;

        // Supervisor: (re)open the endpoint and meter until it invalidates or we're told to stop.
        // A shared-mode format change (sample-rate switch, an exclusive-mode app grabbing the
        // device, a default-device change) invalidates the capture client — WASAPI surfaces that
        // as an error from the next read. Rather than ending the thread (which froze the meter
        // until the user toggled it off/on), tear down and reopen: get_mixformat re-reads the new
        // rate and the loudness state is rebuilt for it, so a rate change self-heals.
        while !stop.load(Ordering::Relaxed) {
            if let Err(e) = run_session(
                &endpoint_id,
                stop,
                scope_viewers,
                &fft_size,
                &reset_lufs,
                &on_update,
                &on_spectrum,
                &on_scope,
            ) {
                eprintln!("[cageq-monitor] reopening capture after: {e}");
                // Show the UI an idle state during the gap, then back off before reopening. A
                // reopen already rebuilds the ebur128 instance from scratch (see run_session), so
                // Integrated/LRA/Peak Max reset here too — same floor as the fresh-instance state.
                on_update(MeterUpdate {
                    peak_db: DB_FLOOR,
                    rms_db: DB_FLOOR,
                    momentary_lufs: LUFS_FLOOR,
                    short_term_lufs: LUFS_FLOOR,
                    integrated_lufs: LUFS_FLOOR,
                    loudness_range: 0.0,
                    true_peak_max_db: DB_FLOOR,
                    signal: false,
                    bins: Vec::new(),
                    sample_rate: 0, // unknown until the session reopens and re-reads the mix format
                });
                on_scope(ScopeUpdate { xy: Vec::new(), signal: false, rate: 0, t0: 0, sent: qpc_now_hns() });
                sleep_unless_stopped(stop, Duration::from_millis(500));
            }
        }
        Ok(())
    }

    /// Take the most recent (contiguous) `max_pairs` from interleaved `(l, r)` data, order intact —
    /// so consecutive samples stay adjacent and the front-end can join them into the beam trace.
    /// No decimation (that would break oscilloscope-music figures); an already-small window passes
    /// through whole.
    fn tail_pairs(lr: &[f32], max_pairs: usize) -> Vec<f32> {
        let pairs = lr.len() / 2;
        if pairs == 0 || max_pairs == 0 {
            return Vec::new();
        }
        let take = pairs.min(max_pairs);
        lr[(pairs - take) * 2..pairs * 2].to_vec()
    }

    /// The performance counter now, in 100 ns units — the clock WASAPI's packet timestamps are on.
    fn qpc_now_hns() -> u64 {
        #[link(name = "kernel32")]
        extern "system" {
            fn QueryPerformanceCounter(count: *mut i64) -> i32;
            fn QueryPerformanceFrequency(freq: *mut i64) -> i32;
        }
        let (mut count, mut freq) = (0i64, 0i64);
        // SAFETY: both write one i64 through a valid pointer; they cannot fail on XP or later.
        unsafe {
            QueryPerformanceCounter(&mut count);
            QueryPerformanceFrequency(&mut freq);
        }
        if freq <= 0 {
            return 0;
        }
        (count as i128 * 10_000_000 / freq as i128) as u64
    }

    /// Sleep up to `dur`, returning early if a stop is requested.
    fn sleep_unless_stopped(stop: &AtomicBool, dur: Duration) {
        let deadline = Instant::now() + dur;
        while Instant::now() < deadline {
            if stop.load(Ordering::Relaxed) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    /// One loudness reading: its last value, when it was worked out, and whether there has been
    /// audio since.
    struct Reading {
        value: f64,
        at: Option<Instant>,
        stale: bool,
    }

    impl Reading {
        fn new(value: f64) -> Self {
            Self { value, at: None, stale: false }
        }

        /// Work it out again at `now`, if there's something new in it and `every` is up.
        fn update(&mut self, now: Instant, every: Duration, read: impl FnOnce() -> f64) {
            if self.stale && self.at.is_none_or(|t| now.duration_since(t) >= every) {
                self.value = read();
                self.at = Some(now);
                self.stale = false;
            }
        }
    }

    /// The loudness readings, fed and read through here.
    ///
    /// `ebur128` keeps the last 3 s of filtered samples and sums the squares of a whole window each
    /// time it's asked for one: momentary and short-term on every tick added up each sample some 200
    /// times over (measured: 1.1% of a core at 48 kHz, against 0.05% for the filtering itself). So
    /// it's asked for each [`LOUDNESS_BLOCK_MS`] block once, and the windows are summed from those.
    struct Loudness {
        blocks: [f64; SHORT_TERM_BLOCKS], // each block's mean energy, a ring; zero before any audio
        next: usize,                      // the ring's oldest block, written next
        filled: usize,                    // frames measured of the block still filling up
        silent: usize,                    // blocks of the current gap entered so far (`gap`)
        integrated: Reading,
        range: Reading,
    }

    impl Default for Loudness {
        fn default() -> Self {
            Self {
                blocks: [0.0; SHORT_TERM_BLOCKS],
                next: 0,
                filled: 0,
                silent: 0,
                integrated: Reading::new(f64::NEG_INFINITY),
                range: Reading::new(f64::NAN),
            }
        }
    }

    /// BS.1770's offset from mean energy (dB) to LUFS, which `ebur128` has applied to what it returns.
    const LUFS_OFFSET: f64 = 0.691;

    impl Loudness {
        /// Measure interleaved `frames` with `ebu`, which has to be fed only through here.
        fn add(&mut self, ebu: &mut ebur128::EbuR128, frames: &[f32]) -> Result<(), ebur128::Error> {
            let channels = ebu.channels() as usize;
            let block = (ebu.rate() * LOUDNESS_BLOCK_MS / 1000) as usize;
            let mut rest = frames;
            while !rest.is_empty() {
                let (now, later) = rest.split_at(rest.len().min((block - self.filled) * channels));
                ebu.add_frames_f32(now)?;
                rest = later;
                self.filled += now.len() / channels;
                if self.filled >= block {
                    let lufs = ebu.loudness_window(LOUDNESS_BLOCK_MS)?;
                    self.blocks[self.next] = 10f64.powf((lufs + LUFS_OFFSET) / 10.0); // -inf: zero
                    self.next = (self.next + 1) % SHORT_TERM_BLOCKS;
                    self.filled = 0;
                }
            }
            self.silent = 0;
            self.integrated.stale = true;
            self.range.stale = true;
            Ok(())
        }

        /// No audio has come for `gap` so far: that time is silence, so momentary and short-term
        /// fall as they would on a silent stream. A player that closes its stream mid-sound leaves
        /// the endpoint delivering nothing, not zeros, and the windows would otherwise stand still,
        /// and still hold the old sound when the next one starts. `ebu` isn't told: integrated and
        /// range leave silence out anyway.
        fn gap(&mut self, gap: Duration) {
            let blocks = (gap.as_millis() / u128::from(LOUDNESS_BLOCK_MS)) as usize;
            for _ in 0..blocks.saturating_sub(self.silent).min(SHORT_TERM_BLOCKS) {
                self.blocks[self.next] = 0.0;
                self.next = (self.next + 1) % SHORT_TERM_BLOCKS;
            }
            self.silent = self.silent.max(blocks);
        }

        /// LUFS over the last `n` blocks.
        fn window(&self, n: usize) -> f64 {
            let sum: f64 = (1..=n).map(|back| self.blocks[(self.next + SHORT_TERM_BLOCKS - back) % SHORT_TERM_BLOCKS]).sum();
            10.0 * (sum / n as f64).log10() - LUFS_OFFSET
        }

        fn momentary(&self) -> f64 {
            self.window(MOMENTARY_BLOCKS)
        }

        fn short_term(&self) -> f64 {
            self.window(SHORT_TERM_BLOCKS)
        }

        /// Bring integrated and range up to date with `ebu`, once they're due.
        fn update(&mut self, ebu: &ebur128::EbuR128, now: Instant) {
            self.integrated.update(now, INTEGRATED_INTERVAL, || ebu.loudness_global().unwrap_or(f64::NEG_INFINITY));
            self.range.update(now, RANGE_INTERVAL, || ebu.loudness_range().unwrap_or(f64::NAN));
        }
    }

    /// A captured sample as the analysis can use it. One NaN, infinite or absurdly large value
    /// (its power overflows) would stay in every running average for good and blank the spectrum,
    /// RMS and loudness until the stream is reopened, so such a sample counts as silence.
    fn usable_sample(s: f32) -> f32 {
        if s.abs() <= MAX_SAMPLE {
            s
        } else {
            0.0
        }
    }

    /// One capture session: open loopback on the (re-resolved) endpoint at its current mix format
    /// and meter until stopped (returns `Ok`) or the stream errors/invalidates (returns `Err`, so
    /// the supervisor reopens — e.g. after a sample-rate change).
    // Each argument is a distinct piece of shared state (the stop flag, the UI's live controls) or a
    // callback; a struct to carry them would only rename them.
    #[allow(clippy::too_many_arguments)]
    fn run_session<F, G, H>(
        endpoint_id: &Option<String>,
        stop: &AtomicBool,
        scope_viewers: &AtomicUsize,
        fft_size: &Arc<AtomicUsize>,
        reset_lufs: &Arc<AtomicBool>,
        on_update: &F,
        on_spectrum: &G,
        on_scope: &H,
    ) -> Result<(), Box<dyn Error>>
    where
        F: Fn(MeterUpdate),
        G: Fn(SpectrumUpdate),
        H: Fn(ScopeUpdate),
    {
        let enumerator = DeviceEnumerator::new()?;
        let (device, fell_back) = resolve_device(&enumerator, endpoint_id)?;
        let mut last_return_check = Instant::now();
        let mut audio_client = device.get_iaudioclient()?;

        // Capture at the endpoint's shared-mode mix rate/channels (capped — see
        // CAPTURE_RATE_CAP's own doc), but ask for f32 with autoconvert so we always parse a
        // known sample type. `device_rate` is the endpoint's real, uncapped rate — kept
        // separately so `MeterUpdate.sample_rate` can still report Windows' actual configured
        // rate to the UI (its own doc's whole point: "match your device sample rate to the
        // source sample rate") rather than silently reporting the internal analysis cap instead.
        let mix = audio_client.get_mixformat()?;
        let device_rate = mix.get_samplespersec();
        let rate = device_rate.min(CAPTURE_RATE_CAP);
        let channels = mix.get_nchannels();
        let desired =
            WaveFormat::new(32, 32, &SampleType::Float, rate as usize, channels as usize, None);
        let bytes_per_frame = desired.get_blockalign() as usize;

        // Event-driven: woken as each loopback packet lands (one per engine pass, the device's
        // period, usually 10 ms), not on a 5 ms poll that left each packet up to 5 ms late, by a
        // different amount every time. See CAPTURE_WAIT_MS for the timeout.
        let mode =
            StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: safe_buffer_hns(&audio_client)? };
        audio_client.initialize_client(&desired, &Direction::Capture, &mode)?;
        let packet_event = audio_client.set_get_eventhandle()?;
        let capture = audio_client.get_audiocaptureclient()?;

        // K-weighted loudness at the *actual* endpoint rate (ebur128 recomputes coefficients).
        // I | LRA add Integrated loudness and EBU Tech 3342 Loudness Range — both real gated
        // statistics `ebur128` already implements, not reimplemented here. True peak is
        // deliberately *not* taken from it: its BS.1770 filter misses overs near the top of the
        // band (see `true_peak`'s module doc), so `tp` below does that job, Peak Max included.
        let mut ebu = ebur128::EbuR128::new(
            channels as u32,
            rate,
            ebur128::Mode::M | ebur128::Mode::S | ebur128::Mode::I | ebur128::Mode::LRA,
        )
        .map_err(|e| format!("ebur128 init: {e:?}"))?;
        let mut tp = crate::true_peak::TruePeak::new(channels as usize);
        // A fresh instance has nothing to reset; drop any stale request left over from before this
        // session opened (e.g. a reset clicked while the endpoint was mid-reopen) rather than
        // firing it pointlessly on the first tick below.
        reset_lufs.store(false, Ordering::Relaxed);

        let mut spectrum = Spectrum::new(rate, fft_size.load(Ordering::Relaxed));

        audio_client.start_stream()?;

        // Raw loopback recorder, off unless CAGEQ_RECORD names a file. Captures exactly what
        // the endpoint produced, post-EQ, sample for sample — the only way to settle what a
        // transition actually did rather than what a synthetic model says it should have.
        // Deliberately env-gated: it costs a running app nothing and cannot destabilise the
        // monitor for anyone not asking for it.
        let mut recorder = std::env::var_os("CAGEQ_RECORD").and_then(|p| {
            let path = std::path::PathBuf::from(p);
            match WavRecorder::new(&path, rate, channels) {
                Ok(r) => {
                    eprintln!("[cageq-monitor] recording loopback to {}", path.display());
                    Some(r)
                }
                Err(e) => {
                    eprintln!("[cageq-monitor] could not record to {}: {e}", path.display());
                    None
                }
            }
        });

        let mut queue: VecDeque<u8> = VecDeque::new();
        let mut frames: Vec<f32> = Vec::new(); // interleaved, reused each read for ebur128
        let mut mono: Vec<f32> = Vec::new(); // per-read mono downmix, fed to the FFT
        let mut scope_lr: Vec<f32> = Vec::new(); // (l, r) pairs since the last scope emit
        let mut scope_t0: u64 = 0; // scope_lr's first sample's packet timestamp (ScopeUpdate::t0)
        let mut spectrum_t_end: u64 = 0; // the newest FFT step's window end (SpectrumUpdate::t_end)
        // Per-tick block accumulators (reset every emit). The peak side lives in `tp`
        // (`take_block` each tick): true peak, linear, can exceed 1.0 — i.e. positive dBTP — on
        // real inter-sample overs, not a plain sample-peak scan: a reconstruction filter can
        // overshoot between samples on hot/limited material, which a max-abs-of-samples scan
        // can't see at all.
        let mut block_sum_sq = 0.0f64;
        let mut block_count: u64 = 0;
        // Persistent, time-based meter ballistics (carried across ticks).
        let mut peak_db = DB_FLOOR; // held/decaying peak, dBFS
        let mut peak_hold_until = Instant::now();
        let mut rms_mean_sq = 0.0f64; // one-pole-smoothed mean square
        let mut intensity = vec![0.0f32; N_BINS]; // phosphor histogram brightness per segment
        let mut last_tick = Instant::now();
        let mut last_spectrum = Instant::now();
        let mut last_spectrum_emit = Instant::now();
        let mut last_spectrum_signal = false;
        let mut last_scope = Instant::now();
        let mut last_signal = Instant::now();
        let mut loudness_error_logged = false;
        let mut loudness = Loudness::default();

        while !stop.load(Ordering::Relaxed) {
            // On the default device only because the selected one was gone: once it is back, end
            // this session, and the supervisor opens the right one.
            if fell_back && last_return_check.elapsed() >= RETURN_CHECK {
                last_return_check = Instant::now();
                if let Some(id) = endpoint_id {
                    if matches!(find_device(&enumerator, id), Ok(Some(_))) {
                        eprintln!("[cageq-monitor] the selected device is back, switching to it");
                        break;
                    }
                }
            }
            let before = queue.len();
            let packet = capture.read_from_device_to_deque(&mut queue)?;
            let got_data = queue.len() > before;
            // Not for a shorter wait: that's a late packet, and what's in it continues the last one.
            let gap = last_signal.elapsed();
            if gap >= SILENCE_GAP {
                loudness.gap(gap);
            }
            if got_data {
                // An idle endpoint's loopback delivers nothing at all, so audio after a gap
                // doesn't continue the samples before it: the true-peak filter starts afresh
                // rather than ringing on the join (see `restart_after_gap`).
                if gap >= SILENCE_GAP {
                    tp.restart_after_gap();
                    spectrum.restart_after_gap();
                }
                last_signal = Instant::now();
            }
            // Only do the (heavier) vectorscope work when a scope view is actually open.
            let scope_on = scope_viewers.load(Ordering::Relaxed) > 0;
            if !scope_on && !scope_lr.is_empty() {
                scope_lr.clear();
            }
            if got_data && scope_on && scope_lr.is_empty() {
                scope_t0 = if packet.flags.timestamp_error { 0 } else { packet.timestamp };
            }

            frames.clear();
            mono.clear();
            while queue.len() >= bytes_per_frame {
                let mut frame_sum = 0.0f32;
                let mut ch0 = 0.0f32; // first channel (L) for the vectorscope
                let mut ch1 = 0.0f32; // second channel (R); stays == L for a mono endpoint
                for c in 0..channels {
                    let b = [
                        queue.pop_front().unwrap(),
                        queue.pop_front().unwrap(),
                        queue.pop_front().unwrap(),
                        queue.pop_front().unwrap(),
                    ];
                    let s = usable_sample(f32::from_le_bytes(b));
                    if c == 0 {
                        ch0 = s;
                        ch1 = s;
                    } else if c == 1 {
                        ch1 = s;
                    }
                    frames.push(s);
                    frame_sum += s;
                    block_sum_sq += (s as f64) * (s as f64);
                    block_count += 1;
                }
                mono.push(frame_sum / channels as f32);
                if scope_on {
                    scope_lr.push(ch0);
                    scope_lr.push(ch1);
                }
            }
            if let Some(r) = recorder.as_mut() {
                r.write(&frames);
            }

            if !frames.is_empty() {
                // Said once, not every buffer: the loudness readouts would otherwise just stop
                // moving with nothing anywhere saying why.
                if let Err(e) = loudness.add(&mut ebu, &frames) {
                    if !loudness_error_logged {
                        eprintln!("[cageq-monitor] loudness measurement failed, its readouts stop here: {e}");
                        loudness_error_logged = true;
                    }
                }
                tp.push(&frames);
            }
            // Cheap no-op when the tier hasn't changed (see `reconfigure`'s own doc) — checked
            // unconditionally, even on a silent/empty read, so a slider drag takes effect
            // immediately regardless of whether audio happens to be playing.
            spectrum.reconfigure(rate, fft_size.load(Ordering::Relaxed));
            if !mono.is_empty() {
                if let Some(after) = spectrum.push(&mono) {
                    // The window's end: `after` samples before the end of this packet's.
                    spectrum_t_end = if packet.flags.timestamp_error || packet.timestamp == 0 {
                        0
                    } else {
                        packet.timestamp + (mono.len().saturating_sub(after) as u64 * 10_000_000) / rate as u64
                    };
                }
            }

            if last_tick.elapsed() >= TICK {
                let dt = last_tick.elapsed().as_secs_f32();
                let now = Instant::now();

                // Peak: instant attack, brief hold, then linear-dB release — a PPM-style follower
                // that reads cleanly at 60 fps instead of flickering on a raw per-tick max.
                let block_peak_db = to_db(tp.take_block());
                if block_peak_db >= peak_db {
                    peak_db = block_peak_db;
                    peak_hold_until = now + PEAK_HOLD;
                } else if now >= peak_hold_until {
                    peak_db = (peak_db - PEAK_RELEASE_DB_PER_SEC * dt).max(DB_FLOOR);
                }

                // True RMS for the reference line: a plain symmetric integrator (VU-like). The
                // bar's glow and decay come from the phosphor histogram below, not from here.
                let block_ms = if block_count > 0 { block_sum_sq / block_count as f64 } else { 0.0 };
                let alpha = 1.0 - (-(dt as f64) / RMS_TAU_SECS).exp();
                rms_mean_sq += alpha * (block_ms - rms_mean_sq);

                // Phosphor histogram. Coverage level is mostly the block RMS (energy) — peaks sit
                // near 0 dBFS on most material and would saturate the bar, whereas energy shows
                // where the sound actually sits — with a little peak blended in so transients poke
                // up. Each segment's *target* brightness ramps with how far the level sits above it
                // (deeper = brighter), so the fill has real tonal range instead of a flat block;
                // segments hold their brightest recent value and decay from it (the afterglow), so
                // a passing peak leaves a fading trail above the current level.
                let rms_now_db = to_db(block_ms.sqrt() as f32);
                let cover_db = rms_now_db + PEAK_BLEND * (block_peak_db - rms_now_db);
                let decay = (-dt / PHOSPHOR_DECAY_SECS).exp();
                for (i, cell) in intensity.iter_mut().enumerate() {
                    let seg_db = BAR_MIN_DB * (1.0 - (i as f32 + 0.5) / N_BINS as f32);
                    let target = ((cover_db - seg_db) / GLOW_SPAN_DB).clamp(0.0, 1.0);
                    *cell = (*cell * decay).max(target);
                }

                // A pending reset (§ meter's "restart measurement" control) restarts Integrated/
                // Loudness Range/Peak Max together with momentary/short-term filter state —
                // `EbuR128::reset()` is a full reset, so this takes effect for every field below
                // at once, on this very tick. `tp` keeps its filter history (see `reset_max`).
                if reset_lufs.swap(false, Ordering::Relaxed) {
                    ebu.reset();
                    tp.reset_max();
                    loudness = Loudness::default();
                }
                loudness.update(&ebu, now);

                on_update(MeterUpdate {
                    peak_db,
                    rms_db: to_db(rms_mean_sq.sqrt() as f32),
                    momentary_lufs: clamp_lufs(loudness.momentary()),
                    short_term_lufs: clamp_lufs(loudness.short_term()),
                    integrated_lufs: clamp_lufs(loudness.integrated.value),
                    loudness_range: clamp_lu(loudness.range.value),
                    true_peak_max_db: to_db(tp.max()),
                    signal: last_signal.elapsed() < SILENCE_GAP,
                    bins: intensity.iter().map(|&v| round_to(v, 3)).collect(),
                    sample_rate: device_rate,
                });

                block_sum_sq = 0.0;
                block_count = 0;
                last_tick = now;
            }

            // Spectrum on its own (slower) cadence — the FFTs themselves ran in `push` above. Only
            // decay toward the floor on genuine silence (endpoint idle), not merely "no new hop
            // finished in the last SPECTRUM_INTERVAL" — the hop is ~43 ms (see fft_hop) and the emit
            // tick is 16 ms, so during perfectly normal continuous playback most ticks land between
            // hops; treating that gap as "idle" faded the display in a spurious sawtooth even with
            // real audio flowing. Silence detection reuses the same `last_signal`/SILENCE_GAP the
            // meter's own `signal` field uses just below, for the same "endpoint has gone idle" test.
            //
            // While audio plays, an update goes out as soon as an FFT step completes, stamped with
            // its window's end (`t_end`) — not on the next 16 ms check: this loop runs on packet
            // boundaries, so a 16 ms check landed on a 20 ms grid and held each step back by 0 to
            // 20 ms, which the UI showed as the trace stepping unevenly (measured: updates 20, 40
            // or 60 ms apart for a 42.7 ms step; worst seen on a chirp).
            let signal = last_signal.elapsed() < SILENCE_GAP;
            if signal {
                if signal != last_spectrum_signal || spectrum.take_fresh() {
                    let mut update = spectrum.snapshot(true);
                    update.t_end = spectrum_t_end;
                    on_spectrum(update);
                    last_spectrum_emit = Instant::now();
                    last_spectrum_signal = true;
                }
                last_spectrum = Instant::now();
            } else if last_spectrum.elapsed() >= SPECTRUM_INTERVAL {
                spectrum.decay_idle();
                let due = last_spectrum_emit.elapsed() >= SPECTRUM_IDLE_INTERVAL;
                let keepalive = last_spectrum_emit.elapsed() >= SPECTRUM_KEEPALIVE;
                if signal != last_spectrum_signal || (due && spectrum.take_fresh()) || keepalive {
                    on_spectrum(spectrum.snapshot(false));
                    last_spectrum_emit = Instant::now();
                    last_spectrum_signal = false;
                }
                last_spectrum = Instant::now();
            }

            // Vectorscope: emit the contiguous (l, r) window (see tail_pairs) — but only while a
            // scope view is open, so the heavier stream costs nothing when nobody's watching. On a
            // packet boundary once it holds SCOPE_WINDOW_MIN of audio (this loop reads one packet
            // per pass), or on time once packets have stopped (SCOPE_IDLE_AFTER).
            let scope_full = scope_lr.len() / 2 >= (rate as f64 * SCOPE_WINDOW_MIN.as_secs_f64()) as usize;
            let scope_idle = last_signal.elapsed() >= SCOPE_IDLE_AFTER && last_scope.elapsed() >= SCOPE_INTERVAL;
            if scope_on && (scope_full || scope_idle) {
                let signal = last_signal.elapsed() < SILENCE_GAP;
                let xy = if signal { tail_pairs(&scope_lr, SCOPE_MAX_POINTS) } else { Vec::new() };
                // The first sample sent: past any `tail_pairs` dropped off the front.
                let dropped = (scope_lr.len() - xy.len()) / 2;
                let t0 = if xy.is_empty() || scope_t0 == 0 {
                    0
                } else {
                    scope_t0 + (dropped as u64 * 10_000_000) / rate as u64
                };
                on_scope(ScopeUpdate { xy, signal, rate, t0, sent: qpc_now_hns() });
                scope_lr.clear();
                last_scope = Instant::now();
            }

            // Nothing ready: wait for the next packet (see CAPTURE_WAIT_MS). A timeout is no error.
            if !got_data {
                let _ = packet_event.wait_for_event(CAPTURE_WAIT_MS);
            }
        }

        // Patch the WAV header before anything else: a recording whose sizes were never
        // written back is a file no tool will open, wasting the whole capture.
        if let Some(r) = recorder.take() {
            r.finish();
            eprintln!("[cageq-monitor] recording closed");
        }

        let _ = audio_client.stop_stream();
        Ok(())
    }

    #[cfg(test)]
    mod cheaper_readings {
        use super::*;

        /// A device below 40 kHz has no spectrum at the top of the display; those points read
        /// silence (building their weights used to panic and end the capture thread).
        #[test]
        fn low_device_rates_are_analysed() {
            for rate in [8_000u32, 16_000, 22_050, 24_000, 32_000, 44_100] {
                let mut sp = Spectrum::new(rate, BASE_FFT_SIZE);
                let hz = rate as f32 / 8.0;
                let tone: Vec<f32> =
                    (0..4 * rate as usize).map(|i| (i as f32 * std::f32::consts::TAU * hz / rate as f32).sin()).collect();
                sp.push(&tone);
                let u = sp.snapshot(true);
                let loudest = u.peak_db.iter().copied().fold(f32::MIN, f32::max);
                assert!(loudest.abs() < 1.5, "{rate} Hz: the full-scale tone reads {loudest} dB");
                assert!(u.db.iter().chain(&u.peak_db).chain(&u.db_raw).all(|v| v.is_finite()), "{rate} Hz");
                if rate < 40_000 {
                    assert!(*u.peak_db.last().unwrap() < -80.0, "{rate} Hz: something reads above Nyquist");
                }
            }
        }

        /// What played before a pause doesn't show up again when audio returns.
        #[test]
        fn a_pause_leaves_no_old_audio_on_the_spectrum() {
            for size in [BASE_FFT_SIZE, MAX_FFT_SIZE] {
                let mut sp = Spectrum::new(48_000, size);
                let tone: Vec<f32> =
                    (0..48_000).map(|i| (i as f32 * std::f32::consts::TAU * 1000.0 / 48_000.0).sin()).collect();
                sp.push(&tone);
                while !sp.idle_done {
                    sp.decay_idle();
                }
                sp.restart_after_gap();
                let (mut steps, mut loudest) = (0, f32::MIN);
                for _ in 0..100 {
                    if sp.push(&[0.0; 480]).is_some() {
                        steps += 1;
                        loudest = sp.snapshot(true).peak_db.iter().copied().fold(loudest, f32::max);
                    }
                }
                assert!(steps > 10, "size {size}: the analysis stalled");
                assert!(loudest < -100.0, "size {size}: the old tone came back at {loudest} dB");
            }
        }

        /// A selected device that isn't there gives the default one, and says so; that is what makes
        /// the session look out for its return. Skips on a machine without an audio output.
        #[test]
        fn a_missing_device_falls_back_and_says_so() {
            let Some(default) = default_render_id() else { return };
            let enumerator = DeviceEnumerator::new().unwrap();
            let (dev, fell_back) = resolve_device(&enumerator, &Some("{no-such-endpoint}".into())).unwrap();
            assert!(fell_back);
            assert_eq!(dev.get_id().unwrap(), default);

            let (dev, fell_back) = resolve_device(&enumerator, &Some(default.clone())).unwrap();
            assert!(!fell_back);
            assert_eq!(dev.get_id().unwrap(), default);

            // Following the default on purpose is not a fallback.
            assert!(!resolve_device(&enumerator, &None).unwrap().1);
        }

        /// One bad sample costs that sample, not the readouts.
        #[test]
        fn a_bad_sample_does_not_stick() {
            for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, f32::MAX] {
                assert_eq!(usable_sample(bad), 0.0);
                let mut audio: Vec<f32> = (0..96_000).map(|i| (i as f32 * 0.2).sin()).collect();
                audio[100] = bad;
                let audio: Vec<f32> = audio.into_iter().map(usable_sample).collect();
                let mut sp = Spectrum::new(48_000, BASE_FFT_SIZE);
                sp.push(&audio);
                assert!(sp.avg_power.iter().all(|p| p.is_finite()));
            }
            assert_eq!(usable_sample(-3.5), -3.5);
        }

        /// The vectorisable sum is the plain one, at every length around a multiple of its lanes.
        #[test]
        fn dot_matches_the_plain_sum() {
            for n in [0usize, 1, 7, 8, 9, 16, 31, 1000] {
                let a: Vec<f32> = (0..n).map(|i| (i as f32 * 0.37).sin()).collect();
                let b: Vec<f32> = (0..n).map(|i| (i as f32 * 0.11).cos()).collect();
                let plain: f64 = a.iter().zip(&b).map(|(x, y)| f64::from(*x) * f64::from(*y)).sum();
                assert!((f64::from(dot(&a, &b)) - plain).abs() < 1e-4, "length {n}");
            }
        }

        fn loudness_meter(channels: u32, rate: u32) -> ebur128::EbuR128 {
            let mode = ebur128::Mode::M | ebur128::Mode::S | ebur128::Mode::I | ebur128::Mode::LRA;
            ebur128::EbuR128::new(channels, rate, mode).unwrap()
        }

        /// Summed from blocks, momentary and short-term are the library's own to the last bit that
        /// matters: whenever a block has just ended, from the first one on, through level jumps and
        /// silence, across a reset, at every usual rate and channel count, however the audio is cut up.
        #[test]
        fn block_loudness_matches_the_library() {
            for (channels, rate) in [(2u32, 44_100u32), (2, 48_000), (1, 48_000), (6, 48_000), (2, 96_000), (2, 192_000)] {
                let mut ebu = loudness_meter(channels, rate);
                let mut l = Loudness::default();
                let mut compared = 0;
                let mut x = 1u32;
                let mut at = 0usize;
                for k in 0..900usize {
                    if k == 600 {
                        ebu.reset();
                        l = Loudness::default();
                    }
                    let a = [0.5f32, 0.01, 0.0, 0.2][k / 70 % 4];
                    x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    // Every other piece ends with a block; the rest end anywhere.
                    let block = (rate / 100) as usize;
                    let n = if k % 2 == 0 { x as usize % (2 * block) + 1 } else { block - l.filled };
                    let piece: Vec<f32> = (0..n * channels as usize)
                        .map(|i| a * (((at + i / channels as usize) as f32) * 0.05 + (i % channels as usize) as f32).sin())
                        .collect();
                    at += n;
                    l.add(&mut ebu, &piece).unwrap();
                    if l.filled == 0 {
                        for (ours, theirs) in
                            [(l.momentary(), ebu.loudness_momentary().unwrap()), (l.short_term(), ebu.loudness_shortterm().unwrap())]
                        {
                            assert!(ours == theirs || (ours - theirs).abs() < 1e-6, "{channels} ch {rate} Hz, piece {k}: {ours} vs {theirs}");
                        }
                        compared += 1;
                    }
                }
                assert!(compared >= 450, "{compared}");
            }
        }

        /// Read at their own pace, integrated and range are the library's own, and the last audio
        /// before a stop still reaches them.
        #[test]
        fn cached_loudness_ends_on_the_true_values() {
            let mut ebu = loudness_meter(2, 48_000);
            let mut l = Loudness::default();
            let mut now = Instant::now();
            for k in 0..600 {
                let a = if k % 200 < 100 { 0.3 } else { 0.05 };
                let block: Vec<f32> = (0..1920).map(|i| a * ((i / 2) as f32 * 0.13).sin()).collect();
                l.add(&mut ebu, &block).unwrap();
                now += Duration::from_millis(20);
                l.update(&ebu, now);
            }
            for _ in 0..60 {
                now += Duration::from_millis(20); // no more audio
                l.update(&ebu, now);
            }
            assert_eq!(l.integrated.value, ebu.loudness_global().unwrap());
            assert_eq!(l.range.value, ebu.loudness_range().unwrap());
            assert!(!l.integrated.stale && !l.range.stale);
        }

        /// A stream that just ends reads as one that goes on silent, reported in whatever steps the
        /// capture loop comes round: the windows empty, and sound after the gap isn't averaged with
        /// the sound before it. Integrated stays where it was.
        #[test]
        fn a_gap_counts_as_silence() {
            let tone = |a: f32, ms: usize| -> Vec<f32> { (0..96 * ms).map(|i| a * ((i / 2) as f32 * 0.13).sin()).collect() };
            let (mut ebu, mut fed) = (loudness_meter(2, 48_000), loudness_meter(2, 48_000));
            let (mut l, mut lib) = (Loudness::default(), Loudness::default());
            l.add(&mut ebu, &tone(0.5, 4000)).unwrap();
            lib.add(&mut fed, &tone(0.5, 4000)).unwrap();
            let (loud, integrated) = (l.short_term(), ebu.loudness_global().unwrap());
            let same = |a: f64, b: f64| clamp_lufs(a) == clamp_lufs(b) || (a - b).abs() < 0.1;
            let mut silent = 0; // ms fed to the library
            for ms in [300, 316, 333, 700, 705, 1500, 2900] {
                l.gap(Duration::from_millis(ms));
                lib.add(&mut fed, &tone(0.0, ms as usize / 10 * 10 - silent)).unwrap();
                silent = ms as usize / 10 * 10;
                assert!(same(l.momentary(), lib.momentary()), "{ms} ms: {} vs {}", l.momentary(), lib.momentary());
                assert!(same(l.short_term(), lib.short_term()), "{ms} ms: {} vs {}", l.short_term(), lib.short_term());
            }
            assert!(l.short_term() < loud - 10.0);
            l.gap(Duration::from_secs(3600));
            assert_eq!(clamp_lufs(l.short_term()), LUFS_FLOOR);
            assert_eq!(ebu.loudness_global().unwrap(), integrated);
            // A quiet sound after it reads as itself at once, and a second gap counts from its own start.
            l.add(&mut ebu, &tone(0.05, 400)).unwrap();
            assert!((l.momentary() - (loud - 20.0)).abs() < 0.2, "{} after {loud}", l.momentary());
            l.gap(Duration::from_millis(400));
            assert_eq!(clamp_lufs(l.momentary()), LUFS_FLOOR);
        }

        /// The idle fade ends with the display at its floor, then stops reporting changes until
        /// there's audio again.
        #[test]
        fn the_idle_fade_ends() {
            let mut sp = Spectrum::new(48_000, BASE_FFT_SIZE);
            let tone: Vec<f32> = (0..48_000).map(|i| (i as f32 * 0.2).sin()).collect();
            sp.push(&tone);
            assert!(sp.take_fresh());
            let mut steps = 0;
            while !sp.idle_done {
                sp.decay_idle();
                steps += 1;
                assert!(steps < 2000, "never ends");
            }
            assert!(sp.take_fresh(), "the last step is still sent");
            let u = sp.snapshot(false);
            assert!(u.db.iter().chain(&u.db_raw).chain(&u.peak_db).all(|&v| v == SPEC_FLOOR));
            sp.decay_idle();
            assert!(!sp.take_fresh());
            sp.push(&tone);
            assert!(sp.take_fresh() && !sp.idle_done);
        }
    }

    #[cfg(test)]
    mod tone_stop {
        use super::*;

        /// The manual stop's fade starts at full level, never rises, reaches a step's worth of
        /// silence on its last frame, and then ends — and lasts exactly STOP_FADE_SECS.
        #[test]
        fn the_stop_fade_ramps_down_and_ends() {
            let rate = 48_000u32;
            let fade = ((STOP_FADE_SECS * rate as f32) as u64).max(1);
            assert_eq!(fade, 960, "20 ms at 48 kHz");
            assert_eq!(stop_ramp(0, fade), Some(1.0));
            let mut prev = 1.0f32;
            for i in 1..fade {
                let g = stop_ramp(i, fade).expect("still fading");
                assert!(g < prev && g > 0.0, "frame {i}: {g} after {prev}");
                prev = g;
            }
            assert!(prev <= 1.0 / fade as f32 + 1e-6, "last step {prev}");
            assert_eq!(stop_ramp(fade, fade), None);
            assert_eq!(stop_ramp(fade + 5, fade), None);
        }

        /// The drain bound covers what a stop can still have queued: the buffer floor and the fade.
        #[test]
        fn the_drain_bound_covers_the_buffer_and_the_fade() {
            let buffer = Duration::from_nanos(BUFFER_FLOOR_HNS as u64 * 100);
            assert!(DRAIN_MAX > buffer + Duration::from_secs_f32(STOP_FADE_SECS));
        }
    }

    #[cfg(test)]
    mod spectrum_reduction {
        // A regression guard on the actual production `Spectrum` pipeline (not the isolated
        // `tests/decimation_spike.rs`, which validated the reduction *method* against synthetic
        // ground truth before it was ported here) — a pure tone's spectrum should be one smooth,
        // monotonic lobe on each side of its peak, with no bumps or reversals. This is exactly the
        // property `.fold(max)` and a plain boxcar sum each failed at some point this investigation
        // (see `gaussian_power`'s doc for the full case history) — asserted here, not just printed,
        // so a future change to the reduction that reintroduces either failure mode fails a test
        // instead of needing a live screenshot to notice again.
        use super::*;

        /// A representative mid-range window size for the tests below (the old "Med" tier) — any
        /// size in `BASE_FFT_SIZE..=MAX_FFT_SIZE` behaves the same, this is just a fixed sample.
        const MID_FFT_SIZE: usize = 16384;

        /// The whole point of `padded_size`'s fixed-budget formula (see its own doc): at a fixed
        /// sample rate, the FFT transform length — and so its CPU cost — must be *identical*
        /// across all three window tiers, not grow with them the way a flat `analysis_size ×
        /// ZERO_PAD_FACTOR` would. `avg_power.len() == padded_size/2 + 1`, so its length is a
        /// direct, inspectable proxy for `padded_size` from outside `Spectrum::new`.
        #[test]
        fn padded_transform_size_is_constant_across_tiers_at_a_fixed_rate() {
            let rate = 48_000u32;
            let base = Spectrum::new(rate, BASE_FFT_SIZE).avg_power.len();
            let med = Spectrum::new(rate, MID_FFT_SIZE).avg_power.len();
            let high = Spectrum::new(rate, MAX_FFT_SIZE).avg_power.len();
            assert_eq!(base, med, "Med should reuse Base's exact transform budget");
            assert_eq!(base, high, "High should reuse Base's exact transform budget too");
        }

        /// Companion to the test above: the transform is the same fixed size at every tier, so the
        /// hop must be the same *duration* at every tier too — otherwise the larger tiers just
        /// update less often (171 ms between spectra at High vs. Base's ~43 ms) for a saving the
        /// fixed transform already made unnecessary. Base's own value (2048 at 48 kHz, ≈42.7 ms)
        /// is the reference and must not move.
        #[test]
        fn fft_hop_is_constant_across_tiers_at_a_fixed_rate() {
            for rate in [44_100u32, 48_000, 96_000] {
                let base = Spectrum::new(rate, BASE_FFT_SIZE).fft_hop;
                let med = Spectrum::new(rate, MID_FFT_SIZE).fft_hop;
                let high = Spectrum::new(rate, MAX_FFT_SIZE).fft_hop;
                assert_eq!(base, med, "Med's hop should match Base's at {rate} Hz");
                assert_eq!(base, high, "High's hop should match Base's at {rate} Hz");
            }
            assert_eq!(Spectrum::new(48_000, BASE_FFT_SIZE).fft_hop, 2048);
            assert_eq!(Spectrum::new(96_000, BASE_FFT_SIZE).fft_hop, 4096, "hop duration holds at 96 kHz");
        }

        /// `push` reports where each FFT step's window ends inside the pushed chunk — the
        /// spectrum update's timestamp (`SpectrumUpdate::t_end`) is that sample's. Fed in 10 ms
        /// packets, every reported end must sit exactly on the analysis grid: the first window's
        /// end, then one hop after another, none skipped.
        #[test]
        fn push_reports_where_each_step_ends() {
            let mut spec = Spectrum::new(48_000, BASE_FFT_SIZE);
            let (size, hop) = (spec.analysis_size, spec.fft_hop);
            let chunk = vec![0.25f32; 480];
            let (mut fed, mut ends) = (0usize, Vec::new());
            for _ in 0..400 {
                if let Some(after) = spec.push(&chunk) {
                    ends.push(fed + chunk.len() - after);
                }
                fed += chunk.len();
            }
            assert!(ends.len() > 10, "too few steps: {}", ends.len());
            for (k, end) in ends.iter().enumerate() {
                assert_eq!(*end, size + k * hop, "step {k}");
            }
        }

        /// `reconfigure` recomputes the hop from `window_params` too — a live size change must land
        /// on the same constant, and never leave a stale per-tier value behind.
        #[test]
        fn reconfigure_keeps_the_hop_constant() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
            let base_hop = spec.fft_hop;
            spec.reconfigure(rate, MAX_FFT_SIZE);
            assert_eq!(spec.fft_hop, base_hop);
            spec.reconfigure(rate, BASE_FFT_SIZE);
            assert_eq!(spec.fft_hop, base_hop);
        }

        /// The window size is stepless now, not three fixed tiers: any request is clamped into
        /// `BASE_FFT_SIZE..=MAX_FFT_SIZE` and snapped to the nearest `FFT_SIZE_STEP`, and the three
        /// sizes the old tiers used (and so any saved setting) pass through unchanged.
        #[test]
        fn window_size_is_stepless_snapped_and_clamped() {
            assert_eq!(snap_fft_size(12_345), 12_288, "nearest multiple of the step");
            assert_eq!(snap_fft_size(20_000), 19_968);
            assert_eq!(snap_fft_size(100), BASE_FFT_SIZE, "below the range clamps up");
            assert_eq!(snap_fft_size(usize::MAX), MAX_FFT_SIZE, "above the range clamps down, however huge");
            for legacy in [8192usize, 16384, 32768] {
                assert_eq!(snap_fft_size(legacy), legacy, "a legacy tier value must keep meaning itself");
            }
            for request in (0..40_000).step_by(37) {
                let got = snap_fft_size(request);
                assert_eq!(got % FFT_SIZE_STEP, 0, "{request} -> {got} is not on the step grid");
                assert!((BASE_FFT_SIZE..=MAX_FFT_SIZE).contains(&got), "{request} -> {got} out of range");
            }
        }

        /// A live change to an *arbitrary* size (not just one of the old three) must land on the
        /// snapped value while leaving the FFT plan/transform length and hop untouched — the same
        /// invariants `reconfigure_changes_tier_in_place_without_replanning_the_fft` holds for the
        /// endpoints, now for the whole continuous range.
        #[test]
        fn reconfigure_to_an_arbitrary_size_keeps_the_plan_and_hop() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
            let padded = spec.avg_power.len();
            let hop = spec.fft_hop;
            spec.reconfigure(rate, 20_000);
            assert_eq!(spec.analysis_size, 19_968);
            assert_eq!(spec.window.len(), 19_968);
            assert_eq!(spec.avg_power.len(), padded, "no replan: same transform length");
            assert_eq!(spec.fft_hop, hop, "hop stays the same duration");
            spec.reconfigure(rate, 20_050); // still within half a step of 19_968: a no-op, not a rebuild
            assert_eq!(spec.analysis_size, 19_968);
        }

        /// Not a check but a tool: runs every `*.f32` (48 kHz mono, raw) in `CAGEQ_PEAK_DUMP` through
        /// the real analysis and writes the peaks of every FFT step next to it, as
        /// `<name>.<window>.json`: `[[t_end_seconds, [hz, db, ...]], ...]`. For scoring
        /// harmonicSeries.ts on signals with known content (cageq-app/spike/fundamentals):
        /// `CAGEQ_PEAK_DUMP=<dir> cargo test -p cageq-monitor --release --lib dump_peak -- --ignored`
        #[test]
        #[ignore = "writes files; needs CAGEQ_PEAK_DUMP"]
        fn dump_peak_candidates() {
            let dir = std::env::var("CAGEQ_PEAK_DUMP").expect("CAGEQ_PEAK_DUMP: a folder of .f32 files");
            let rate = 48_000u32;
            for entry in std::fs::read_dir(&dir).unwrap() {
                let path = entry.unwrap().path();
                if path.extension().and_then(|e| e.to_str()) != Some("f32") {
                    continue;
                }
                let bytes = std::fs::read(&path).unwrap();
                let x: Vec<f32> = bytes.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect();
                for size in [BASE_FFT_SIZE, MID_FFT_SIZE, MAX_FFT_SIZE] {
                    let mut spec = Spectrum::new(rate, size);
                    let mut steps = Vec::new();
                    for (i, chunk) in x.chunks(480).enumerate() {
                        if let Some(after) = spec.push(chunk) {
                            let t = (i * 480 + chunk.len() - after) as f64 / rate as f64;
                            let u = spec.snapshot(true);
                            let peaks: Vec<String> = u.peak_candidates.iter().map(|p| format!("{:.3},{:.2}", p.hz, p.db)).collect();
                            let curve: Vec<String> = u.db_raw.iter().map(|v| format!("{v:.2}")).collect();
                            steps.push(format!("[{t:.4},[{}],[{}]]", peaks.join(","), curve.join(",")));
                        }
                    }
                    std::fs::write(path.with_extension(format!("{size}.json")), format!("[{}]", steps.join(",\n"))).unwrap();
                }
            }
        }

        /// The budget itself still scales with the sample-rate `mult`, same as before this
        /// change — only the *tier* stopped growing the transform, not the rate.
        #[test]
        fn padded_transform_size_still_scales_with_sample_rate() {
            let at_48k = Spectrum::new(48_000, BASE_FFT_SIZE).avg_power.len();
            let at_96k = Spectrum::new(96_000, BASE_FFT_SIZE).avg_power.len();
            assert!(at_96k > at_48k, "96 kHz ({at_96k}) should budget more than 48 kHz ({at_48k})");
        }

        /// The whole point of the live-reconfigure fix: a tier change in place must move
        /// `analysis_size`/`window` to the new tier's values while leaving `avg_power.len()` (the
        /// `padded_size` proxy — see the tests above) untouched, i.e. no FFT replan happens.
        #[test]
        fn reconfigure_changes_tier_in_place_without_replanning_the_fft() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
            let padded_before = spec.avg_power.len();
            assert_eq!(spec.analysis_size, BASE_FFT_SIZE);

            spec.reconfigure(rate, MAX_FFT_SIZE);
            assert_eq!(spec.analysis_size, MAX_FFT_SIZE, "the new window size should have taken effect");
            assert_eq!(spec.window.len(), MAX_FFT_SIZE);
            assert_eq!(spec.avg_power.len(), padded_before, "padded_size must not change");

            // Reconfiguring to the tier it's already at is a documented no-op.
            spec.reconfigure(rate, MAX_FFT_SIZE);
            assert_eq!(spec.analysis_size, MAX_FFT_SIZE);
            assert_eq!(spec.avg_power.len(), padded_before);

            spec.reconfigure(rate, BASE_FFT_SIZE);
            assert_eq!(spec.analysis_size, BASE_FFT_SIZE, "should be able to reconfigure back down");
            assert_eq!(spec.avg_power.len(), padded_before);
        }

        /// A strong tone leaving a display point's kernel must not drop the curve in one step: the
        /// kernel's reach ([`KERNEL_REACH_SIGMAS`]) has to carry its tail below anything shown.
        /// The odd harmonics of a square leave near-silent gaps between them, so any cliff at the
        /// kernel's edge stands out (at 4σ: 17 steps, the worst 63 dB).
        #[test]
        fn a_square_waves_harmonics_have_no_cliffs() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, MAX_FFT_SIZE);
            let total = rate as usize * 4;
            let mut buf = vec![0.0f32; 4096];
            let mut n0 = 0usize;
            while n0 < total {
                let n = buf.len().min(total - n0);
                for (k, s) in buf.iter_mut().take(n).enumerate() {
                    let t = (n0 + k) as f64 / rate as f64;
                    *s = if (t * 100.0).fract() < 0.5 { 0.25 } else { -0.25 };
                }
                spec.push(&buf[..n]);
                n0 += n;
            }
            let u = spec.snapshot(true);
            let n = u.db.len();
            let hz = |i: usize| u.f_min * (u.f_max / u.f_min).powf(i as f32 / (n - 1) as f32);
            // A step is a jump between neighbours far bigger than the slope on either side of it.
            let steps: Vec<(f32, usize)> = (2..n - 2)
                .map(|i| {
                    let d = u.db[i + 1] - u.db[i];
                    let around = (u.db[i] - u.db[i - 1]).abs().max((u.db[i + 2] - u.db[i + 1]).abs());
                    (d.abs() - around, i)
                })
                .collect();
            let (worst, i) = steps.iter().copied().max_by(|a, b| a.0.total_cmp(&b.0)).unwrap();
            assert!(
                worst < 3.0,
                "a {worst:.1} dB step at {:.1} Hz: {:.1} -> {:.1} dB",
                hz(i),
                u.db[i],
                u.db[i + 1]
            );
        }

        #[test]
        fn pure_tone_lobe_is_monotonic_each_side_of_peak() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
            let freq = 60.0f32;
            let amp = 0.5f32;
            let total_samples = rate as usize * 2; // 2s — well past SPEC_TAU_SECS settling
            let mut phase = 0.0f64;
            let step = 2.0 * std::f64::consts::PI * freq as f64 / rate as f64;
            let mut buf = vec![0.0f32; 4096];
            let mut fed = 0;
            while fed < total_samples {
                let n = buf.len().min(total_samples - fed);
                for s in buf.iter_mut().take(n) {
                    *s = amp * phase.sin() as f32;
                    phase += step;
                }
                spec.push(&buf[..n]);
                fed += n;
            }

            let update = spec.snapshot(true);
            let peak_i = update
                .db
                .iter()
                .enumerate()
                .max_by(|a, b| a.1.partial_cmp(b.1).unwrap())
                .map(|(i, _)| i)
                .unwrap();

            // Monotonically non-increasing moving outward from the peak, checked over a window
            // wide enough to cover the sidelobe-null region a boxcar/max reduction showed
            // artifacts in (±20 bins was comfortably past it in the original diagnosis; points
            // are DISPLAY_OVERSAMPLE to a bin).
            let window = 20 * DISPLAY_OVERSAMPLE;
            let mut prev = update.db[peak_i];
            for i in (peak_i.saturating_sub(window)..peak_i).rev() {
                assert!(
                    update.db[i] <= prev + 0.05, // small tolerance for floating-point/rounding noise
                    "non-monotonic on the falling-frequency side at bin {i}: {} > {prev} (peak at bin {peak_i})",
                    update.db[i]
                );
                prev = update.db[i];
            }
            prev = update.db[peak_i];
            let end = (peak_i + window).min(update.db.len());
            for (i, &db) in update.db.iter().enumerate().take(end).skip(peak_i + 1) {
                assert!(
                    db <= prev + 0.05,
                    "non-monotonic on the rising-frequency side at bin {i}: {db} > {prev} (peak at bin {peak_i})"
                );
                prev = db;
            }
        }

        /// The reason `peak_db` exists at all: `db`'s density-normalized reduction genuinely
        /// dilutes an isolated tone at HF (the accepted ~19dB droop — see `gaussian_power`'s doc,
        /// and `decimation_spike.rs`'s `production_formula_tone_and_pink_noise_behavior` for the
        /// measured curve). A full-scale 12kHz tone is well up that droop; `max_power_at`'s job is to
        /// still report it at ~0dBFS despite `db` reporting it well below that at the same bin.
        #[test]
        fn peak_db_recovers_a_full_scale_tone_that_db_droops() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
            let freq = 12_000.0f32;
            let amp = 1.0f32;
            let total_samples = rate as usize * 2; // 2s — well past SPEC_TAU_SECS settling
            let mut phase = 0.0f64;
            let step = 2.0 * std::f64::consts::PI * freq as f64 / rate as f64;
            let mut buf = vec![0.0f32; 4096];
            let mut fed = 0;
            while fed < total_samples {
                let n = buf.len().min(total_samples - fed);
                for s in buf.iter_mut().take(n) {
                    *s = amp * phase.sin() as f32;
                    phase += step;
                }
                spec.push(&buf[..n]);
                fed += n;
            }

            let update = spec.snapshot(true);
            let peak_i = update
                .db
                .iter()
                .enumerate()
                .max_by(|a, b| a.1.partial_cmp(b.1).unwrap())
                .map(|(i, _)| i)
                .unwrap();

            // The droop this whole field exists to route around: `db` at the tone's own peak bin
            // reads well below 0dBFS despite the input being a full-scale sine.
            assert!(
                update.db[peak_i] < -10.0,
                "expected the documented HF droop in db at 12kHz, got {} dB — if this no longer \
                 droops, gaussian_power's tradeoff changed and peak_db's rationale should be \
                 re-checked, not just this assertion loosened",
                update.db[peak_i]
            );
            // peak_db at the same bin should read close to the true 0dBFS level instead — a
            // generous tolerance covers residual scalloping loss, not the ~10dB+ of density
            // dilution `db` shows at this frequency.
            assert!(
                update.peak_db[peak_i] > -1.5,
                "peak_db should recover the true tone level near 0dBFS, got {} dB (db read {} dB \
                 at the same bin)",
                update.peak_db[peak_i],
                update.db[peak_i]
            );
        }

        /// Feed a -70 dBFS sine at `freq` (plus white noise at `noise_db` dBFS RMS, if any) through
        /// the analyzer with an `fft_size` window, and return `peak_hz`'s error in Hz on the log
        /// and the linear axis, read from the display bin a hover cursor at `freq` would snap to.
        fn peak_hz_error(freq: f64, noise_db: Option<f64>, fft_size: usize) -> (f64, f64) {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, fft_size);
            let amp = 10f64.powf(-70.0 / 20.0);
            // Uniform white noise from a fixed-seed xorshift: RMS of uniform[-1, 1] is 1/sqrt(3).
            let noise_amp = noise_db.map_or(0.0, |db| 10f64.powf(db / 20.0) * 3f64.sqrt());
            let mut seed = 0x9E37_79B9u32;
            let step = 2.0 * std::f64::consts::PI * freq / rate as f64;
            let mut phase = 0.0f64;
            let mut buf = vec![0.0f32; 4096];
            for _ in 0..(rate as usize * 3 / buf.len()) {
                for s in buf.iter_mut() {
                    seed ^= seed << 13;
                    seed ^= seed >> 17;
                    seed ^= seed << 5;
                    let noise = (seed as f64 / u32::MAX as f64 * 2.0 - 1.0) * noise_amp;
                    *s = (amp * phase.sin() + noise) as f32;
                    phase += step;
                }
                spec.push(&buf);
            }
            let u = spec.snapshot(true);
            let read = |levels: &[f32], hz: &[f32], at: f64| -> f64 {
                let n = levels.len();
                let lo = (at.floor() as usize).saturating_sub(3);
                let hi = (at.ceil() as usize + 3).min(n - 1);
                let best = (lo..=hi).max_by(|&a, &b| levels[a].partial_cmp(&levels[b]).unwrap()).unwrap();
                (hz[best] as f64 - freq).abs()
            };
            let n_log = u.peak_db.len() as f64;
            let n_lin = u.peak_db_lin.len() as f64;
            let (f0, f1) = (u.f_min as f64, u.f_max as f64);
            (
                read(&u.peak_db, &u.peak_hz, (freq / f0).ln() / (f1 / f0).ln() * (n_log - 1.0)),
                read(&u.peak_db_lin, &u.peak_hz_lin, (freq - f0) / (f1 - f0) * (n_lin - 1.0)),
            )
        }

        /// How exactly `peak_hz` reads a tone, across frequency, window length and noise — the
        /// basis for the readout's tenth-of-a-hertz display (peakSnap.ts). The display bins are far
        /// coarser than the FFT at high frequency (~550 Hz near 19 kHz on the log axis), so the
        /// frequency comes from the raw FFT, refined by `interpolate_peak`. Tones sit off any FFT
        /// bin centre. Run with `--nocapture` for the table.
        ///
        /// Measured (2026-10-25), error in Hz, log/linear axis alike unless noted:
        ///
        /// | window | noise (tone -70 dBFS) | 100 Hz | 1 kHz | 5 kHz | 15.6 kHz | 18.8 kHz |
        /// |---|---|---|---|---|---|---|
        /// | 171 ms | none      | 0.03 | <0.05 | <0.05 | <0.05 | <0.05 |
        /// | 171 ms | -60 dBFS  | 0.13 | 0.10  | 0.10  | <0.05 | <0.05 |
        /// | 171 ms | -45 dBFS  | 0.53 (linear: 294) | 0.20 | 0.30 | 0.20 | 1215 (linear: 15) |
        /// | 683 ms | none      | 0.03 | <0.05 | <0.05 | <0.05 | <0.05 |
        /// | 683 ms | -60 dBFS  | 0.03 | <0.05 | <0.05 | <0.05 | <0.05 |
        /// | 683 ms | -45 dBFS  | 0.03 | 0.10  | <0.05 | 0.30  | <0.05 |
        ///
        /// (<0.05: below `peak_hz`'s own 0.1 Hz rounding.) So while the tone stands out, the
        /// reading is good to a few tenths of a hertz at worst. The two large errors are not the
        /// estimate drifting: 25 dB under broadband noise, with the short window, the tone no
        /// longer stands out within the bins searched, and a noise peak wins. The longer window's
        /// extra 6 dB of per-bin signal-to-noise brings both back. That case is the documented
        /// limit and is not asserted.
        #[test]
        fn peak_hz_accuracy_across_frequency_window_and_noise() {
            let freqs = [100.37, 1_003.7, 5_003.7, 15_625.0, 18_812.3];
            for (fft_size, window) in [(BASE_FFT_SIZE, "171 ms"), (MAX_FFT_SIZE, "683 ms")] {
                for noise_db in [None, Some(-60.0), Some(-45.0)] {
                    let label = noise_db.map_or("clean".to_string(), |db| format!("noise {db} dBFS"));
                    let bound = match (noise_db, fft_size == MAX_FFT_SIZE) {
                        (None, _) => Some(0.1),
                        (Some(db), _) if db < -50.0 => Some(0.25),
                        (_, true) => Some(0.5),
                        (_, false) => None, // the tone gets lost in the noise: see the doc
                    };
                    let mut row = format!("{window:>7} {label:<16}");
                    for &f in &freqs {
                        let (log_err, lin_err) = peak_hz_error(f, noise_db, fft_size);
                        row += &format!(" {f:>9.1}: {log_err:5.2}/{lin_err:5.2}");
                        if let Some(bound) = bound {
                            assert!(
                                log_err < bound && lin_err < bound,
                                "{window}, {label}, {f} Hz: error {log_err:.2} / {lin_err:.2} Hz (bound {bound})"
                            );
                        }
                    }
                    println!("{row}");
                }
            }
        }

        /// The actual claim behind moving Tilt server-side (see `SpectrumUpdate::db_raw`'s own
        /// doc): the Parseval/S2-calibrated Gaussian-weighted sum recovers a swept tone's level
        /// without `db`'s dilution droop — unlike a fixed additive dB/octave slope (the frontend
        /// approximation this replaced, which couldn't correct a non-slope dilution effect) or
        /// re-scaling the average by the bin's own nominal span (the first server-side attempt,
        /// which reused `power_scale` — a single-peak-bin calibration — for a summed quantity and
        /// measured a systematic +5 to +7dB overshoot live before this was corrected). Checked at
        /// several frequencies, not just one: the S1-vs-S2 bug this pins was a near-constant
        /// offset, which a single-frequency test could pass by accident if the tolerance happened
        /// to swallow it.
        #[test]
        fn db_raw_recovers_a_swept_tone_without_dbs_dilution_droop() {
            let rate = 48_000u32;
            for freq in [200.0f32, 1000.0, 3000.0, 6000.0, 12000.0, 18000.0] {
                let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
                let amp = 1.0f32;
                let total_samples = rate as usize * 2;
                let mut phase = 0.0f64;
                let step = 2.0 * std::f64::consts::PI * freq as f64 / rate as f64;
                let mut buf = vec![0.0f32; 4096];
                let mut fed = 0;
                while fed < total_samples {
                    let n = buf.len().min(total_samples - fed);
                    for s in buf.iter_mut().take(n) {
                        *s = amp * phase.sin() as f32;
                        phase += step;
                    }
                    spec.push(&buf[..n]);
                    fed += n;
                }

                let update = spec.snapshot(true);
                let peak_i = update
                    .db
                    .iter()
                    .enumerate()
                    .max_by(|a, b| a.1.partial_cmp(b.1).unwrap())
                    .map(|(i, _)| i)
                    .unwrap();

                if freq >= 1000.0 {
                    assert!(
                        update.db[peak_i] < -5.0,
                        "expected db to still show a real HF droop at {freq}Hz, got {} dB",
                        update.db[peak_i]
                    );
                }
                // Tight, two-sided: db_raw should land close to peak_db's own true-0dBFS reading
                // at every frequency, not just clear some generous one-sided floor — an S1/S2
                // calibration mistake reads as a systematic offset in exactly this check.
                let diff = (update.db_raw[peak_i] - update.peak_db[peak_i]).abs();
                assert!(
                    diff < 2.0,
                    "db_raw should track peak_db closely at {freq}Hz — db_raw {} dB, peak_db {} \
                     dB, diff {diff:.2} dB (db read {} dB at the same bin)",
                    update.db_raw[peak_i],
                    update.peak_db[peak_i],
                    update.db[peak_i]
                );
            }
        }

        /// The other half of the same claim: `db_raw` should still read pink noise flat (the
        /// pre-density-normalization, conventional-RTA behavior it's reviving on purpose — see
        /// `SpectrumUpdate::db_raw`'s own doc), even though it now also fixes tones. Measured as
        /// the *slope* of a linear fit against bin index, not the raw spread (max-min): pink
        /// noise is genuine random noise, so individual bins carry real sample-to-sample variance
        /// on top of the systematic tilt this test actually cares about, and — since `db_raw` is
        /// just `db`'s own per-bin power rescaled by a *deterministic* per-bin span — that random
        /// component is identical in both, only the systematic slope differs. A spread-based check
        /// would conflate the two and wash out the improvement; the slope isolates it.
        /// `db_raw` must read pink noise flat all the way down, not just in the mid range the
        /// slope test below covers (~63 Hz-6.4 kHz, a generous fraction of `db`'s own slope). The
        /// regression this guards: below the `GAUSSIAN_FLOOR_SIGMA_BINS` crossover (~167 Hz at 48
        /// kHz) the raw Gaussian *sum* used to keep summing a constant-Hz bandwidth while each
        /// display bin's own band kept shrinking, so pink noise read +3 dB/octave HIGH toward low
        /// frequencies — measured +9 dB at 20 Hz, +4-5 dB at 50 Hz, on both the Base and High-res
        /// tiers (the floor is in padded-bin units, so it doesn't move with the tier). Averaged
        /// over many snapshots (in dB) so a single frame's chi-square scatter doesn't decide it;
        /// `db` (already density-correct) is the tolerance's own noise-floor reference.
        #[test]
        fn db_raw_reads_pink_noise_flat_down_to_the_low_end() {
            let rate = 48_000u32;
            let step = (SPEC_F_MAX / SPEC_F_MIN).powf(1.0 / (N_LOG_POINTS as f32 - 1.0));
            let idx = |f: f32| ((f / SPEC_F_MIN).ln() / step.ln()).round() as usize;
            for tier in [BASE_FFT_SIZE, MAX_FFT_SIZE] {
                let mut spec = Spectrum::new(rate, tier);
                let mut noise = crate::signal::PinkNoise::new();
                let mut buf = vec![0.0f32; 4096];
                let mut sum_raw = vec![0.0f32; N_LOG_POINTS];
                let mut frames = 0;
                for k in 0..(rate as usize * 30 / 4096) {
                    for s in buf.iter_mut() {
                        *s = noise.next_pink() * 0.5;
                    }
                    spec.push(&buf);
                    if k > 24 && k % 2 == 0 {
                        let u = spec.snapshot(true);
                        for (acc, v) in sum_raw.iter_mut().zip(&u.db_raw) {
                            *acc += v;
                        }
                        frames += 1;
                    }
                }
                let mean = |f: f32| sum_raw[idx(f)] / frames as f32;
                let at_1k = mean(1000.0);
                for f in [20.0f32, 30.0, 50.0, 70.0, 100.0, 150.0, 200.0, 300.0, 500.0, 3000.0, 10_000.0] {
                    let err = mean(f) - at_1k;
                    assert!(
                        err.abs() < 2.0,
                        "tier {tier}: db_raw on pink noise should read flat, but {f} Hz is {err:+.2} dB off its own 1 kHz level"
                    );
                }
            }
        }

        #[test]
        fn db_raw_reads_pink_noise_flatter_than_db() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
            let mut noise = crate::signal::PinkNoise::new();
            let total_samples = rate as usize * 4; // longer settle — broadband, not a single tone
            let mut buf = vec![0.0f32; 4096];
            let mut fed = 0;
            while fed < total_samples {
                let n = buf.len().min(total_samples - fed);
                for s in buf.iter_mut().take(n) {
                    *s = noise.next_pink() * 0.5;
                }
                spec.push(&buf[..n]);
                fed += n;
            }

            let update = spec.snapshot(true);
            // Mid-range bins only (roughly 100Hz-10kHz at this SPEC_F_MIN/F_MAX span) — comfortably
            // away from the floor at either end, where a pink source has real, settled energy.
            let lo = update.db.len() / 6;
            let hi = update.db.len() * 5 / 6;
            // Ordinary-least-squares slope of `v[lo..hi]` against its own bin index — bins are
            // log-spaced at a constant frequency ratio, so a constant dB/octave tilt is already a
            // constant dB/*bin* slope here, no log-frequency conversion needed.
            let slope = |v: &[f32]| -> f32 {
                let seg = &v[lo..hi];
                let n = seg.len() as f32;
                let xbar = (n - 1.0) / 2.0;
                let ybar = seg.iter().sum::<f32>() / n;
                let mut sxy = 0.0f32;
                let mut sxx = 0.0f32;
                for (i, &y) in seg.iter().enumerate() {
                    let x = i as f32 - xbar;
                    sxy += x * (y - ybar);
                    sxx += x * x;
                }
                sxy / sxx
            };
            let db_slope = slope(&update.db);
            let raw_slope = slope(&update.db_raw);
            // -3 dB/octave is ~-0.125 dB per bin (24 to the octave), DISPLAY_OVERSAMPLE points each.
            assert!(
                db_slope < -0.05 / DISPLAY_OVERSAMPLE as f32,
                "expected db to show a real declining tilt, got slope {db_slope:.4} dB/point"
            );
            // A generous fraction, not near-zero: pink noise is genuine random noise, so the
            // regression itself carries sampling scatter on top of whatever systematic tilt
            // remains — this only needs to show db_raw's tilt is clearly, substantially smaller,
            // not that it's a perfect zero.
            assert!(
                raw_slope.abs() < db_slope.abs() * 0.5,
                "db_raw's tilt should be substantially smaller than db's — db slope {db_slope:.4} dB/point, \
                 db_raw slope {raw_slope:.4} dB/point"
            );
        }
    }

    #[cfg(test)]
    mod peak_finding {
        use super::*;

        /// Near-equal partials are ranked by their refined level, not their nearest bin's. A 100 Hz
        /// pulse train (duty 0.1) puts its 3-4 kHz lobe's top between 3.4 and 3.5 kHz, with the
        /// 3.5 kHz harmonic ~0.2 dB louder. At the longest window there is no zero padding, so
        /// 3.5 kHz (0.4 bin off a bin centre) read ~0.4 dB *below* 3.4 kHz (0.1 bin off) at its
        /// nearest bin, and the finder marked 3.4 kHz. Both windows must pick 3.5 kHz.
        #[test]
        fn near_equal_partials_rank_by_refined_level() {
            let rate = 48_000u32;
            for tier in [BASE_FFT_SIZE, MAX_FFT_SIZE] {
                let mut spec = Spectrum::new(rate, tier);
                let step = 2.0 * std::f64::consts::PI * 100.0 / rate as f64;
                let mut theta = 0.0f64;
                let mut buf = vec![0.0f32; 4096];
                for _ in 0..(rate as usize * 3 / buf.len()) {
                    for s in buf.iter_mut() {
                        *s = 0.3 * crate::signal::Waveform::Pulse.sample(theta, 200);
                        theta += step;
                    }
                    spec.push(&buf);
                }
                let u = spec.snapshot(true);
                assert!(u.peak_candidates.windows(2).all(|w| w[0].db >= w[1].db), "loudest first");
                let top = u.peak_candidates.iter().find(|p| (3000.0..4000.0).contains(&p.hz)).expect("a peak in the 3-4 kHz lobe");
                assert!((top.hz - 3500.0).abs() < 1.0, "tier {tier}: {} Hz ranks first in the 3-4 kHz lobe, expected 3500", top.hz);
            }
        }

        /// Feed `spec` a full-scale sine at `freq` Hz for 2s (well past `SPEC_TAU_SECS`
        /// settling), matching `spectrum_reduction`'s own harness.
        fn feed_tone(spec: &mut Spectrum, rate: u32, freq: f32) {
            let total_samples = rate as usize * 2;
            let mut phase = 0.0f64;
            let step = 2.0 * std::f64::consts::PI * freq as f64 / rate as f64;
            let mut buf = vec![0.0f32; 4096];
            let mut fed = 0;
            while fed < total_samples {
                let n = buf.len().min(total_samples - fed);
                for s in buf.iter_mut().take(n) {
                    *s = phase.sin() as f32;
                    phase += step;
                }
                spec.push(&buf[..n]);
                fed += n;
            }
        }

        /// Everything but the loudest peak is at the window's sidelobe level (Hann: -31.5 dB) or
        /// under, i.e. nothing else is reported as a tone.
        fn assert_only_sidelobes_besides(peaks: &[SpectrumPeak]) {
            assert!(!peaks.is_empty(), "expected a peak");
            assert!(peaks[1..].iter().all(|p| p.db < peaks[0].db - 29.0), "expected one tone, got {peaks:?}");
        }

        /// Sidelobes are read at their own level: on a frequency where the window's nulls fall
        /// exactly on bins, the parabola through a sidelobe and a null overshot by up to 14 dB
        /// (see `PEAK_MAX_REFINE_DB`).
        #[test]
        fn sidelobes_of_a_tone_on_a_bin_are_not_inflated() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
            feed_tone(&mut spec, rate, 3_000.0); // bin 2048 of the padded transform
            assert_only_sidelobes_besides(&spec.snapshot(true).peak_candidates);
        }

        /// The actual regression case: a tone at a frequency with no special relationship to the
        /// bin grid (not a "nice" round number). The bug this whole feature fixes only shows up
        /// at the top of the spectrum, where the old log-bin approach's fractional-bin error
        /// translated to hundreds of Hz — this asserts the refined frequency lands within a few
        /// linear-bin-widths of the truth instead.
        #[test]
        fn an_awkward_high_frequency_tone_is_found_accurately() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
            let freq = 15_437.0f32;
            feed_tone(&mut spec, rate, freq);

            let peaks = spec.snapshot(true).peak_candidates;
            assert_only_sidelobes_besides(&peaks);
            let bin_hz = rate as f32 / (BASE_FFT_SIZE as f32 * ZERO_PAD_FACTOR as f32);
            let err = (peaks[0].hz - freq).abs();
            assert!(
                err < bin_hz * 5.0,
                "peak reported at {} Hz, {err} Hz off {freq} Hz (bin width {bin_hz} Hz) — \
                 log-bin peak-finding used to be off by hundreds of Hz here",
                peaks[0].hz
            );
        }

        /// Same check at a plain, bin-grid-friendly frequency — a sanity baseline the awkward
        /// case above is compared against conceptually, not derived from.
        #[test]
        fn a_round_frequency_tone_is_found_accurately() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
            let freq = 1_000.0f32;
            feed_tone(&mut spec, rate, freq);

            let peaks = spec.snapshot(true).peak_candidates;
            assert_only_sidelobes_besides(&peaks);
            let bin_hz = rate as f32 / (BASE_FFT_SIZE as f32 * ZERO_PAD_FACTOR as f32);
            assert!((peaks[0].hz - freq).abs() < bin_hz * 5.0);
        }

        #[test]
        fn true_silence_reports_no_peaks() {
            let rate = 48_000u32;
            let mut spec = Spectrum::new(rate, BASE_FFT_SIZE);
            spec.push(&vec![0.0f32; rate as usize * 2]);
            assert!(spec.snapshot(true).peak_candidates.is_empty());
        }

        /// Below this, `peak_candidates` operates directly on synthetic power arrays rather than a
        /// real `Spectrum` — precise control over exact bin values, for the algorithmic cases
        /// that don't need a real FFT to exercise (silence-gate math aside, already covered above
        /// against the real pipeline).
        const TEST_BIN_HZ: f32 = 10.0;

        /// Build a synthetic power spectrum of mostly-floor bins with isolated single-bin peaks
        /// at the given (bin index, dB) pairs — `power_scale = 1.0` throughout, so dB is exactly
        /// `10*log10(power)`.
        fn synth(n: usize, peaks_db: &[(usize, f32)]) -> Vec<f32> {
            let floor_db = -150.0f32;
            let mut v = vec![10f32.powf(floor_db / 10.0); n];
            for &(i, db) in peaks_db {
                v[i] = 10f32.powf(db / 10.0);
            }
            v
        }

        /// The raw linear spectrum runs from DC up to Nyquist regardless of what the chart shows
        /// (20 Hz–20 kHz) — a genuine local maximum outside that range (rumble/DC leakage below
        /// 20 Hz, content above 20 kHz) must not be reported: there's no axis position for it, and
        /// it would show up as a confusing number in the peak readout even if the on-chart cross
        /// itself fell off the visible edge.
        #[test]
        fn peaks_outside_the_displayed_range_are_not_reported() {
            // Bin 1 = 10 Hz (below 20 Hz); bin 2500 = 25000 Hz (above 20 kHz); bin 100 = 1000 Hz,
            // safely inside the displayed range and the one peak that should survive.
            let power = synth(3000, &[(1, -10.0), (100, -12.0), (2500, -10.0)]);
            let peaks = peak_candidates(&power, 1.0, TEST_BIN_HZ);
            assert_eq!(peaks.len(), 1, "only the in-range peak should be reported, got {peaks:?}");
            assert!((peaks[0].hz - 1000.0).abs() < TEST_BIN_HZ * 2.0);
        }

        #[test]
        fn a_quiet_candidate_far_below_the_loudest_is_gated_out() {
            // Two peaks 65 dB apart, past PEAK_MAX_RANGE_DB — only the loud one should qualify.
            let power = synth(2000, &[(100, -10.0), (300, -75.0)]);
            let peaks = peak_candidates(&power, 1.0, TEST_BIN_HZ);
            assert_eq!(peaks.len(), 1);
            assert!((peaks[0].hz - 1000.0).abs() < TEST_BIN_HZ * 2.0);
        }
    }

    /// First loudness-side tests in this crate — everything up to here only exercised
    /// `Spectrum`/`peak_candidates`. Drives `ebur128::EbuR128` directly (no WASAPI needed, same
    /// "test the underlying machinery" approach `tests/decimation_spike.rs` already takes for
    /// `Spectrum`), so this is really a test of *this crate's own integration* (which mode flags
    /// are enabled, that a reset actually reaches every field) rather than re-proving `ebur128`'s
    /// own Tech 3342 math, which is out of scope here.
    #[cfg(test)]
    mod loudness {
        use super::*;

        const TEST_RATE: u32 = 48_000;

        /// A full-scale sine at `freq` Hz, `secs` long, interleaved mono-as-stereo (both channels
        /// identical) — `EbuR128` wants real frame data, not a bare mono stream, for a 2-channel
        /// instance. `gain` scales linear amplitude (1.0 = 0 dBFS).
        fn tone_frames(freq: f32, secs: f32, gain: f32) -> Vec<f32> {
            let n = (TEST_RATE as f32 * secs) as usize;
            let step = 2.0 * std::f64::consts::PI * freq as f64 / TEST_RATE as f64;
            let mut out = Vec::with_capacity(n * 2);
            for i in 0..n {
                let s = (gain as f64 * (step * i as f64).sin()) as f32;
                out.push(s);
                out.push(s);
            }
            out
        }

        fn new_ebu() -> ebur128::EbuR128 {
            ebur128::EbuR128::new(
                2,
                TEST_RATE,
                ebur128::Mode::M | ebur128::Mode::S | ebur128::Mode::I | ebur128::Mode::LRA,
            )
            .expect("ebur128 init")
        }

        /// A programme alternating between a loud and a much quieter passage should show a real,
        /// positive Loudness Range — the whole reason LRA exists (a track that's just constant
        /// loudness the whole way through has ~0 LU, one that alternates loud/quiet has a wide
        /// spread) — and Integrated should land somewhere between the two blocks' own levels, not
        /// at either extreme.
        #[test]
        fn alternating_loud_and_quiet_blocks_show_a_real_loudness_range() {
            let mut ebu = new_ebu();
            for _ in 0..6 {
                ebu.add_frames_f32(&tone_frames(1000.0, 3.0, 0.8)).unwrap(); // loud
                ebu.add_frames_f32(&tone_frames(1000.0, 3.0, 0.05)).unwrap(); // quiet
            }

            let integrated = ebu.loudness_global().unwrap();
            let lra = ebu.loudness_range().unwrap();
            assert!(integrated.is_finite(), "expected a real integrated reading, got {integrated}");
            assert!(lra > 3.0, "alternating loud/quiet should show a real LRA spread, got {lra} LU");
        }

        /// A programme at one constant level should show a small Loudness Range — the negative
        /// case for the test above, so a real spread isn't just LRA always reading high.
        #[test]
        fn constant_level_shows_a_small_loudness_range() {
            let mut ebu = new_ebu();
            for _ in 0..6 {
                ebu.add_frames_f32(&tone_frames(1000.0, 3.0, 0.3)).unwrap();
            }
            let lra = ebu.loudness_range().unwrap();
            assert!(lra < 1.0, "a constant-level programme should show ~0 LRA, got {lra} LU");
        }

        /// `EbuR128::reset()` — what the meter's reset control calls — should drop Integrated back
        /// to "no data" (-inf, clamped to LUFS_FLOOR by `clamp_lufs`) and Loudness Range back to
        /// 0, together, in one call. Peak Max resets separately (`TruePeak::reset_max`, tested in
        /// `true_peak`).
        #[test]
        fn reset_clears_integrated_and_range_together() {
            let mut ebu = new_ebu();
            ebu.add_frames_f32(&tone_frames(1000.0, 3.0, 0.9)).unwrap();
            ebu.add_frames_f32(&tone_frames(1000.0, 3.0, 0.05)).unwrap();

            assert!(ebu.loudness_global().unwrap().is_finite());

            ebu.reset();

            assert_eq!(clamp_lufs(ebu.loudness_global().unwrap_or(f64::NEG_INFINITY)), LUFS_FLOOR);
            assert_eq!(clamp_lu(ebu.loudness_range().unwrap_or(f64::NAN)), 0.0);
        }
    }
}

#[cfg(not(windows))]
mod stub {
    use super::{MeterUpdate, ScopeUpdate, SpectrumUpdate};

    /// Non-Windows stub: loopback monitoring needs WASAPI, so [`Monitor::start`] just errors.
    pub struct Monitor;

    impl Monitor {
        pub fn start<F, G, H>(
            _endpoint_id: Option<String>,
            _scope_viewers: std::sync::Arc<std::sync::atomic::AtomicUsize>,
            _fft_size: std::sync::Arc<std::sync::atomic::AtomicUsize>,
            _reset_lufs: std::sync::Arc<std::sync::atomic::AtomicBool>,
            _on_update: F,
            _on_spectrum: G,
            _on_scope: H,
        ) -> Result<Monitor, String>
        where
            F: Fn(MeterUpdate) + Send + 'static,
            G: Fn(SpectrumUpdate) + Send + 'static,
            H: Fn(ScopeUpdate) + Send + 'static,
        {
            Err("loopback monitoring is only available on Windows".to_string())
        }

        pub fn stop(self) {}
    }

    /// Non-Windows stub for the self-test signal player (WASAPI render is Windows-only).
    pub struct TestSignal;

    impl TestSignal {
        pub fn start(_endpoint_id: Option<String>) -> Result<TestSignal, String> {
            Err("test-signal playback is only available on Windows".to_string())
        }

        pub fn start_generator(
            _endpoint_id: Option<String>,
            _params: crate::signal::GeneratorParams,
        ) -> Result<TestSignal, String> {
            Err("test-signal playback is only available on Windows".to_string())
        }

        pub fn start_tunable(_endpoint_id: Option<String>, _hz: f64, _gain: f32, _wave: crate::tunable::Wave) -> Result<TestSignal, String> {
            Err("test-signal playback is only available on Windows".to_string())
        }

        pub fn tone(&self) -> Option<&crate::tunable::ToneControl> {
            None
        }

        pub fn stop(self) {}

        pub fn stop_detached(self) {}
    }
}
