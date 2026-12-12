//! Dev test-signal generator — plays a known signal out a render endpoint via WASAPI shared
//! mode, so the running app's loopback spectrum/meters can be verified end-to-end. The signal
//! passes through Equalizer APO on the way out, and the app's spectrum is *source-referred* (it
//! back-subtracts the applied EQ magnitude per bin), so steady pink noise reads flat and stays
//! flat no matter which filters are applied — a direct check that the pre-filter/source
//! reconstruction is correct (a flat source stays flat under any EQ). A sine is the calibrated
//! spot-check for bin position/level (also EQ-invariant, for the same reason).
//!
//! The actual signal synthesis (`Waveform`, `Signal`, the wavetable builder, `ISP_MAX_OVER_DB`)
//! lives in `cageq_monitor::signal` — shared with the in-app test-tone generator window
//! (`cageq-app`'s `start_test_generator` command) so the two "drivers" can't independently drift
//! against each other. This file keeps only what's CLI-specific: arg parsing, the
//! `--unsafe`/level-ceiling policy, `eprintln!` diagnostics, and the interactive render loop
//! (Ctrl+C-driven, with a `--seconds` auto-stop).
//!
//! Run it alongside CAGEq (it plays, the app captures):
//!   cargo run -p cageq-monitor --example testtone                     # pink noise, -20 dBFS
//!   cargo run -p cageq-monitor --example testtone -- --pink           # same, explicit
//!   cargo run -p cageq-monitor --example testtone -- --white          # white noise
//!   cargo run -p cageq-monitor --example testtone -- --sine 1000      # 1 kHz sine
//!   cargo run -p cageq-monitor --example testtone -- --square 220     # 220 Hz square
//!   cargo run -p cageq-monitor --example testtone -- --triangle 220   # 220 Hz triangle
//!   cargo run -p cageq-monitor --example testtone -- --sawtooth 220   # 220 Hz sawtooth
//!   cargo run -p cageq-monitor --example testtone -- --pulse 100      # 100 Hz pulse train (10% duty)
//!   cargo run -p cageq-monitor --example testtone -- --level -24
//!   cargo run -p cageq-monitor --example testtone -- --seconds 10     # auto-stop w/ fade-out
//!   cargo run -p cageq-monitor --example testtone -- --device "Phonitor"  # match by name
//!   cargo run -p cageq-monitor --example testtone -- --sine 12000 --rate 44100  # test Windows' resampler
//!   cargo run -p cageq-monitor --example testtone -- --isp 3.0103 --unsafe  # +3 dBTP true-peak over
//!   cargo run -p cageq-monitor --example testtone -- --isp16 7.185384 --unsafe  # +7.19 dBTP, 16-sample pattern
//!   cargo run -p cageq-monitor --example testtone -- --chirp-log 20 20000 8     # log sweep, repeats every 8s
//!   cargo run -p cageq-monitor --example testtone -- --chirp-linear 20 20000 8  # linear sweep, same range
//!   cargo run -p cageq-monitor --example testtone -- --am 1000 5 1.0    # 1kHz carrier, 5Hz/100% AM
//!   cargo run -p cageq-monitor --example testtone -- --fm 1000 5 200    # 1kHz carrier, ±200Hz/5Hz FM
//!   cargo run -p cageq-monitor --example testtone -- --poison 1000 250 --unsafe  # inject NaN/Inf every 250ms
//!
//! `--sine`/`--square`/`--triangle`/`--sawtooth`/`--pulse`/`--pink`/`--white`/`--isp`/`--isp16`/
//! `--chirp-log`/`--chirp-linear`/`--am`/`--fm`/`--poison` are all mutually exclusive (one signal
//! at a time); omitting every one of them plays pink noise, same as passing `--pink` explicitly.
//!
//! `--chirp-log`/`--chirp-linear <f0> <f1> <seconds>` sweep from `f0` to `f1` Hz over `<seconds>`,
//! then repeat — useful for watching the loopback spectrum sweep across the whole band in one
//! continuous pass instead of checking discrete frequencies by hand. `--chirp-log` spends equal
//! *time* per octave (matching the app's own log-Hz spectrum axis, so the sweep crosses the
//! display at a constant visual rate) — `--chirp-linear` spends equal time per Hz, which at a wide
//! `f0`..`f1` range spends almost no time in the bass by comparison. The repeat is seamless-ish by
//! construction (a short fade in/out at each cycle boundary, same idea as the whole session's own
//! startup/stop fade — see `chirp_phase`'s own doc in `cageq_monitor::signal` for why a naive
//! repeat would otherwise click), not a perfectly continuous sweep.
//!
//! `--am <carrier_hz> <mod_hz> <depth>` amplitude-modulates a sine carrier by another sine at
//! `mod_hz`, `depth` the classic AM modulation index (0..1, 1 = full/"100%" modulation) — produces
//! sidebands at `carrier_hz ± mod_hz` only, useful for a simple, known two-sideband check of
//! frequency resolution or envelope/tremolo-style behavior. Peak level stays exactly `--level`
//! regardless of `depth` (see `am_sample`'s own doc in `cageq_monitor::signal`).
//!
//! `--fm <carrier_hz> <mod_hz> <deviation_hz>` frequency-modulates a sine carrier instead —
//! `deviation_hz` how far the instantaneous frequency swings away from `carrier_hz`, at a
//! `mod_hz` rate — producing the classic Bessel-function sideband comb at `carrier_hz ± n·mod_hz`
//! (more/stronger sidebands as `deviation_hz/mod_hz`, the modulation index, grows), useful for a
//! richer frequency-resolution or intermodulation-style check than AM's simple two sidebands.
//!
//! `--isp <db-over>` is a different kind of test signal from the rest: not a spectrum-shape check,
//! but a *true-peak* one. Every other signal here is judged purely by its sample values, but a
//! sample stream at or below 0 dBFS can still reconstruct, on a real DAC, to an analog waveform
//! that peaks *above* 0 dBFS between samples — the "inter-sample peak" (ISP) a true-peak meter
//! catches and a sample-peak meter can't. `--isp` builds the textbook example: a sine at exactly
//! Fs/4 with a 45°-phase offset, so consecutive samples land at ±sin(45°) = ±1/√2 while the
//! continuous waveform's own peak — sitting exactly at the midpoint between two samples, by
//! construction — reaches ±1. That's a factor of √2 between sample peak and true peak, i.e.
//! 20·log10(√2) = 10·log10(2) ≈ 3.0103 dB, exactly and independent of level or which (correctly
//! bandlimited) reconstruction filter the DAC uses — every one of them reproduces the same
//! original sinusoid. `<db-over>` is how far above 0 dBFS the *true* peak should land (0..=3.0103,
//! clamped); the sample-domain level needed to hit it (`db-over - 3.0103`, always ≤ 0 dBFS) is
//! derived automatically and `--level` is ignored. 3.0103 dB is the largest overshoot a single pure
//! tone can produce deterministically, reconstruction-filter-agnostic. See ITU-R BS.1770 Annex 2 /
//! EBU Tech 3341 for the same construction used as the standard true-peak-meter calibration example.
//!
//! `--isp16 <db-over>` goes further with several tones: `ISP16_PATTERN`, a sustained 16-sample
//! pattern whose odd harmonics all peak together at one midpoint, reaching +7.1854 dB over its
//! sample peak (`ISP16_MAX_OVER_DB`, see its doc). Same clamping, same `--unsafe` rule, and
//! `--level` is ignored the same way. Its top line is 7·Fs/16, so most of its energy sits at the
//! top of the audio band: mind your tweeters. A BS.1770 true-peak meter can under-read it,
//! because its short filter droops up there; CAGEq's own meter doesn't (`true_peak`'s doc).
//!
//! Pink and white noise are also the calibrated pair for the Monitor pane's
//! spectrum *display* (not just the source-referred EQ check above): pink noise's power spectral
//! density is -3dB/octave by definition (equal energy per octave — the textbook reason it's used
//! as a reference signal at all), so it should read as a straight, flat-DIAGONAL line log-log;
//! white noise's PSD is flat by definition, so it should read as a flat-HORIZONTAL line. Together
//! they're a direct, no-guessing check that the spectrum's own per-bin reduction is doing
//! power-per-Hz (density) rather than power-summed-over-a-widening-band, the exact bug
//! `cageq-monitor`'s `gaussian_power` had until it was caught live against a real analyzer showing
//! the correct pink slope and CAGEq showing flat instead. The four non-sine tone shapes are
//! synthesised as an exact band-limited Fourier sum (harmonics only up to just below Nyquist, at
//! each shape's textbook amplitude — 1/k for square/sawtooth, 1/k² for triangle, 2·d·sinc(k·d) for
//! pulse at its own fixed duty cycle `d` — see `Waveform::sample`'s own doc for why pulse's
//! spectrum shape differs from the other three), not generated naively (e.g. a hard comparison for
//! square, a wrapped ramp for sawtooth) — a naive version has harmonic content out to infinity, so
//! anything above Nyquist folds back down and contaminates the very spectrum shape this tool
//! exists to let you verify against a known-correct reference. So the loopback spectrum for, say,
//! `--square 220` should show *only* clean odd harmonics falling off at -6 dB/octave up to the
//! Nyquist-adjacent cutoff, and nothing else — `--pulse 220` should show *every* harmonic at close
//! to equal amplitude out to roughly the duty cycle's own reciprocal, then rolling off.
//!
//! `--sync <interval_secs>` beeps every that many seconds over a quiet tone, for checking sound
//! against picture — see `signal::sync_sample`.
//!
//! `--rate <hz>` forces a *source* rate different from the device's — Windows' shared-mode
//! resampler (AUTOCONVERT) then converts it up/down to the device rate, so any resampling images/
//! aliasing show up in the loopback spectrum. Pair with a tone flag and a Dry slot to isolate it.
//!
//! Safety: the level is clamped to ≤ -3 dBFS, every sample is hard-limited just below full scale,
//! and it fades in (and out, with --seconds) — so even with EQ boosts stacked on top it can't
//! blast. `--unsafe` lifts both clamps for a deliberate full-scale (0 dBFS) torture test. Ctrl+C
//! stops it (abrupt; use --seconds for a clean fade-out).
//!
//! `--isp`/`--isp16` always require `--unsafe`: even at its gentlest (`--isp 0`, a true peak sitting right
//! at 0 dBTP) the sample-domain level it needs is -3.0103 dBFS — already past the default -3 dBFS
//! ceiling — and every `--isp` value above 0 needs a sample level closer to 0 dBFS still. There's
//! no in-between "safe" `--isp` setting the way there is for the other signals.
//!
//! `--poison <carrier_hz> <interval_ms>` is a different kind of torture test again: not a
//! spectrum-shape or true-peak check, but a *robustness* one, for whatever's downstream on this
//! shared WASAPI endpoint — this project's own APO included. It plays an ordinary sine at
//! `carrier_hz`, but substitutes a literal NaN, then +Inf, then -Inf (cycling) for one whole
//! sample every `interval_ms` milliseconds. Requires `--unsafe`: not because the carrier itself
//! is loud (it isn't — ordinary `--level` rules apply to it) but because deliberately pushing a
//! non-finite sample onto a *shared* endpoint is reckless towards anything else mixed with it
//! downstream, so this needs the same explicit opt-in as `--isp`.
//!
//!   cargo run -p cageq-monitor --example testtone -- --poison 1000 250 --unsafe
//!
//! plays a 1 kHz carrier and injects one non-finite sample every 250 ms. Point it at CAGEq (or any
//! other APO you want to check) and confirm the output stays audible and finite straight through
//! each injection rather than glitching into silence or noise and staying that way.
//!
//! **What this actually found, live, against `cageq-apo`'s EFX registration on a real endpoint**:
//! audiodg silently scrubs the non-finite sample to silence before an endpoint-effect APO ever
//! sees it — real behavior, but undocumented and unversioned, and specific to that one slot (a
//! shared-mode mixer summing concurrent app streams — `NaN + anything = NaN` — has an obvious
//! incentive to contain one misbehaving stream there before it takes every other app on the
//! endpoint down with it). It says nothing about an SFX/LFX registration (per-stream, *before*
//! the mix that motivates the scrub exists at all) or an exclusive-mode stream (bypasses the
//! engine's mixer/APO graph entirely), and it could stop happening on a future Windows/driver
//! build with no notice. `cageq_apo::dsp::BiquadState` carries its delay registers forever by
//! design (so retuning live never re-triggers EqAPO's own reload bloom), and has no natural way
//! to recover from a NaN that does get through — every arithmetic op on one yields a NaN, so it
//! would poison the cascade permanently rather than for one sample. This signal is what let that
//! sanitization (see `Cascade::process`'s own comment) get verified as a live regression test
//! rather than staying an untested hypothesis, and it's still the tool for checking whatever
//! slot/registration an APO runs in that a shared mixer doesn't already stand in front of.

#[cfg(windows)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use cageq_monitor::signal::{
        am_sample, build_wavetable, chirp_phase, fm_phase, poison_override, sync_sample, wavetable_sample, wavetable_step,
        ISP16_MAX_OVER_DB, ISP_MAX_OVER_DB, PinkNoise, Signal, Waveform,
    };
    use std::time::Duration;
    use wasapi::{initialize_mta, Direction, SampleType, StreamMode, WaveFormat};

    // --- args (dependency-free parsing) ------------------------------------------------------
    let mut signal: Option<Signal> = None;
    let mut level_dbfs: f32 = -20.0;
    let mut seconds: Option<f32> = None;
    let mut device_match: Option<String> = None;
    let mut rate_override: Option<u32> = None;
    let mut unsafe_mode = false;
    // `--poison`'s second argument is a duration (ms), but `Signal::Poison::every_n_frames` is a
    // frame count, which needs `rate` to compute — not known until the device is opened further
    // down. Held here and converted once `rate` is in hand (see the conversion right after it).
    let mut poison_interval_ms: Option<f64> = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        // Shared by every signal flag: only one at a time, so a leftover --square from a
        // copy-pasted command line can't silently combine with a new --sine (or --pink) instead of
        // erroring.
        let mut set_signal = |sig: Signal| -> Result<(), Box<dyn std::error::Error>> {
            if signal.is_some() {
                return Err("only one of --sine/--square/--triangle/--sawtooth/--pulse/--pink/--white/--isp/--isp16/--chirp-log/--chirp-linear/--am/--fm/--sync/--poison may be given".into());
            }
            signal = Some(sig);
            Ok(())
        };
        match a.as_str() {
            "--sine" => set_signal(Signal::Tone { waveform: Waveform::Sine, hz: args.next().ok_or("--sine needs a frequency")?.parse()? })?,
            "--square" => set_signal(Signal::Tone { waveform: Waveform::Square, hz: args.next().ok_or("--square needs a frequency")?.parse()? })?,
            "--triangle" => set_signal(Signal::Tone { waveform: Waveform::Triangle, hz: args.next().ok_or("--triangle needs a frequency")?.parse()? })?,
            "--sawtooth" => set_signal(Signal::Tone { waveform: Waveform::Sawtooth, hz: args.next().ok_or("--sawtooth needs a frequency")?.parse()? })?,
            "--pulse" => set_signal(Signal::Tone { waveform: Waveform::Pulse, hz: args.next().ok_or("--pulse needs a frequency")?.parse()? })?,
            "--pink" => set_signal(Signal::Pink)?,
            "--white" => set_signal(Signal::White)?,
            "--isp" => set_signal(Signal::Isp { db_over: args.next().ok_or("--isp needs a dB-over-0-dBFS true-peak target (0..=3.0103)")?.parse()? })?,
            "--isp16" => set_signal(Signal::Isp16 { db_over: args.next().ok_or("--isp16 needs a dB-over-0-dBFS true-peak target (0..=7.185384)")?.parse()? })?,
            "--chirp-log" => set_signal(Signal::Chirp {
                f0: args.next().ok_or("--chirp-log needs <f0> <f1> <seconds>")?.parse()?,
                f1: args.next().ok_or("--chirp-log needs <f0> <f1> <seconds>")?.parse()?,
                duration_secs: args.next().ok_or("--chirp-log needs <f0> <f1> <seconds>")?.parse()?,
                log: true,
            })?,
            "--chirp-linear" => set_signal(Signal::Chirp {
                f0: args.next().ok_or("--chirp-linear needs <f0> <f1> <seconds>")?.parse()?,
                f1: args.next().ok_or("--chirp-linear needs <f0> <f1> <seconds>")?.parse()?,
                duration_secs: args.next().ok_or("--chirp-linear needs <f0> <f1> <seconds>")?.parse()?,
                log: false,
            })?,
            "--am" => set_signal(Signal::Am {
                carrier_hz: args.next().ok_or("--am needs <carrier_hz> <mod_hz> <depth>")?.parse()?,
                mod_hz: args.next().ok_or("--am needs <carrier_hz> <mod_hz> <depth>")?.parse()?,
                depth: args.next().ok_or("--am needs <carrier_hz> <mod_hz> <depth>")?.parse()?,
            })?,
            "--fm" => set_signal(Signal::Fm {
                carrier_hz: args.next().ok_or("--fm needs <carrier_hz> <mod_hz> <deviation_hz>")?.parse()?,
                mod_hz: args.next().ok_or("--fm needs <carrier_hz> <mod_hz> <deviation_hz>")?.parse()?,
                deviation_hz: args.next().ok_or("--fm needs <carrier_hz> <mod_hz> <deviation_hz>")?.parse()?,
            })?,
            "--sync" => {
                let interval_secs: f64 = args.next().ok_or("--sync needs an interval in seconds (0.5..=10)")?.parse()?;
                set_signal(Signal::Sync { interval_secs: interval_secs.clamp(0.5, 10.0) })?
            }
            "--poison" => {
                let carrier_hz: f64 = args.next().ok_or("--poison needs <carrier_hz> <interval_ms>")?.parse()?;
                let interval_ms: f64 = args.next().ok_or("--poison needs <carrier_hz> <interval_ms>")?.parse()?;
                poison_interval_ms = Some(interval_ms);
                // every_n_frames is a placeholder here — rate isn't known until the device opens
                // below, where this gets recomputed from poison_interval_ms and reassigned.
                set_signal(Signal::Poison { carrier_hz, every_n_frames: 0 })?
            }
            "--level" => level_dbfs = args.next().ok_or("--level needs a value")?.parse()?,
            "--seconds" => seconds = Some(args.next().ok_or("--seconds needs a value")?.parse()?),
            "--device" => device_match = Some(args.next().ok_or("--device needs a name")?),
            // Force a source sample rate ≠ the device rate → Windows' shared-mode resampler
            // converts it (AUTOCONVERT), so the loopback shows the resampling artifacts. Pair with
            // a tone flag and a Dry slot to isolate the resampler.
            "--rate" => rate_override = Some(args.next().ok_or("--rate needs a value")?.parse()?),
            // Lift the -3 dBFS safety ceiling and the per-sample limiter to allow a full-scale
            // (0 dBFS) torture test. Opt-in and deliberate — mind your ears and gear.
            "--unsafe" => unsafe_mode = true,
            "-h" | "--help" => {
                eprintln!("usage: testtone [--sine|--square|--triangle|--sawtooth|--pulse <hz>] [--pink|--white] [--isp|--isp16 <db-over> --unsafe] [--chirp-log|--chirp-linear <f0> <f1> <seconds>] [--am <carrier_hz> <mod_hz> <depth>] [--fm <carrier_hz> <mod_hz> <deviation_hz>] [--sync <interval_secs>] [--poison <carrier_hz> <interval_ms> --unsafe] [--level <dbfs>] [--rate <hz>] [--seconds <n>] [--device <name-substr>] [--unsafe]");
                return Ok(());
            }
            other => return Err(format!("unknown arg: {other}").into()),
        }
    }
    // No signal flag at all still means pink noise — same as it always has, just now also
    // reachable explicitly via --pink.
    let mut signal = signal.unwrap_or(Signal::Pink);
    if let Some(r) = rate_override {
        if !(8_000..=768_000).contains(&r) {
            return Err(format!("--rate {r} is out of the 8000..=768000 range").into());
        }
    }
    // §ISP: derive the sample-domain level from the requested true-peak overshoot (file header
    // doc), and refuse outright without --unsafe — there is no "safe" --isp setting (see the
    // safety doc above), so this is checked before the generic ceiling logic even gets a chance
    // to just clamp it down to something quieter and silently defeat the whole point.
    if let Signal::Isp { db_over: requested_over } | Signal::Isp16 { db_over: requested_over } = signal {
        let (flag, max_over) = if matches!(signal, Signal::Isp16 { .. }) { ("--isp16", ISP16_MAX_OVER_DB) } else { ("--isp", ISP_MAX_OVER_DB) };
        if !unsafe_mode {
            return Err(format!("{flag} requires --unsafe — it deliberately drives the sample peak up near 0 dBFS to construct a true-peak-over (see the file header doc)").into());
        }
        let over = requested_over.clamp(0.0, max_over);
        if (over - requested_over).abs() > 1e-9 {
            eprintln!(
                "[testtone] {flag} {requested_over} is outside 0..={max_over:.4} (the exact max for this construction) — clamping to {over:.4}."
            );
        }
        // Reassign with the clamped value so every downstream use (status line, wavetable) sees
        // the same number `level_dbfs` below was actually derived from.
        //
        // `level_dbfs` is set to `over` directly, NOT `over - ISP_MAX_OVER_DB` (an earlier,
        // wrong version of this did the latter). The table already carries the ±1/√2 amplitude
        // from the 45° phase offset, and the continuous sine's own peak is exactly the applied
        // *gain* regardless of which points get sampled — so gain-in-dB (`level_dbfs`) IS the
        // true peak in dBTP, directly, with no further offset. It's the discrete SAMPLE peak
        // that sits 3.0103 dB *below* `level_dbfs` (computed just for the log line below), not
        // the other way round. Confirmed against `--isp 3.0103 --unsafe`: `level_dbfs` = 3.0103
        // → gain = √2 → sample peak = √2 · (1/√2) = 1.0 (exactly 0 dBFS, the textbook case) →
        // true peak = √2 · 1.0 = +3.0103 dBTP, matching the request.
        signal = if matches!(signal, Signal::Isp16 { .. }) { Signal::Isp16 { db_over: over } } else { Signal::Isp { db_over: over } };
        level_dbfs = over as f32;
        let sample_peak_dbfs = over - max_over;
        eprintln!(
            "[testtone] {flag}: true (reconstructed) peak targeted at {over:.4} dBTP, sample peak {sample_peak_dbfs:.4} dBFS; --level is ignored for this signal."
        );
    }
    // §Poison: same "no in-between safe setting" posture as §ISP above, checked before the
    // device even opens rather than after — see the file header doc for why this needs --unsafe
    // at all (it isn't about loudness).
    if matches!(signal, Signal::Poison { .. }) && !unsafe_mode {
        return Err("--poison requires --unsafe — it deliberately injects non-finite samples onto the endpoint (see the file header doc)".into());
    }
    // Clamp the level below full scale so a boosted EQ can't drive it into a blast — unless the
    // caller opts into a full-scale (0 dBFS) torture test with --unsafe. `--isp` is exempt: its
    // own clamp above (`0.0..=ISP_MAX_OVER_DB`) already bounds it, and there `level_dbfs` is the
    // *true*-peak target, which legitimately sits above 0 dBFS while the sample values it
    // actually produces never do (they top out at exactly 0 dBFS right at `--isp 3.0103`, per
    // the derivation above) — clamping it the same way as every other signal would silently
    // force every `--isp` request back down to the 0 dBTP boundary case, which is the exact bug
    // this exemption fixes.
    let level_ceil_dbfs: f32 = if unsafe_mode { 0.0 } else { -3.0 };
    if unsafe_mode {
        eprintln!("[testtone] --unsafe: full-scale (0 dBFS) allowed and the per-sample limiter is off — mind your ears/gear.");
    }
    let is_isp = matches!(signal, Signal::Isp { .. } | Signal::Isp16 { .. });
    if !is_isp && level_dbfs > level_ceil_dbfs {
        eprintln!("[testtone] level {level_dbfs} dBFS is above the {level_ceil_dbfs} dBFS ceiling — clamping.");
        level_dbfs = level_ceil_dbfs;
    }
    let gain = 10f32.powf((if is_isp { level_dbfs } else { level_dbfs.clamp(-80.0, level_ceil_dbfs) }) / 20.0);
    // Final per-sample ceiling: ~-1 dBFS normally (keeps pink/EQ peaks off the clip rail), full
    // scale under --unsafe so a 0 dBFS sine passes through untouched.
    let sample_ceil: f32 = if unsafe_mode { 1.0 } else { 0.891 };

    initialize_mta().ok()?;
    let enumerator = wasapi::DeviceEnumerator::new()?;

    // Target: a render endpoint whose friendly name contains --device, else the default.
    let device = match &device_match {
        Some(want) => {
            let want = want.to_ascii_lowercase();
            let mut found = None;
            for dev in &enumerator.get_device_collection(&Direction::Render)? {
                let dev = dev?;
                if dev.get_friendlyname().map(|n| n.to_ascii_lowercase().contains(&want)).unwrap_or(false) {
                    found = Some(dev);
                    break;
                }
            }
            found.ok_or_else(|| format!("no render device matching \"{want}\""))?
        }
        None => enumerator.get_default_device(&Direction::Render)?,
    };
    eprintln!("[testtone] device: {}", device.get_friendlyname().unwrap_or_else(|_| "<unknown>".into()));

    let mut audio_client = device.get_iaudioclient()?;
    let mix = audio_client.get_mixformat()?;
    let mix_rate = mix.get_samplespersec();
    let channels = mix.get_nchannels();
    // Source rate: the device mix rate unless forced. When it differs, AUTOCONVERT below makes the
    // engine resample us up/down to the mix rate — the whole point of --rate.
    let rate = rate_override.unwrap_or(mix_rate);
    // §Poison: now that rate is known, convert the requested interval from ms to frames and
    // replace the placeholder `every_n_frames: 0` set at parse time.
    if let Signal::Poison { carrier_hz, .. } = signal {
        let interval_ms = poison_interval_ms.expect("poison_interval_ms is set whenever signal is Poison — same --poison arm sets both");
        let every_n_frames = ((interval_ms / 1000.0) * rate as f64).round().max(1.0) as u64;
        signal = Signal::Poison { carrier_hz, every_n_frames };
    }
    let desired = WaveFormat::new(32, 32, &SampleType::Float, rate as usize, channels as usize, None);
    let block_align = desired.get_blockalign() as usize;

    // Buffer duration: at least 100ms (BUFFER_FLOOR_HNS), not just the device's own bare
    // `get_device_period()` default. That default is a *latency* setting — some devices/drivers
    // report a shorter default period at higher sample rates (lower configured latency there),
    // and this stream is `StreamMode::PollingShared`, which the `wasapi` crate's own docs on
    // `initialize_client` call out as "less efficient and more prone to glitches when running at
    // low latency" (event-driven mode avoids that, but isn't worth the extra API surface here).
    // Reported live: every waveform, including plain sine (i.e. not a per-sample CPU-cost issue —
    // sine's own `Waveform::sample` is a single `sin()` call, no k_max loop to blow up), glitched
    // specifically above 96 kHz with no `--rate` override (so no AUTOCONVERT resampling involved
    // either — the device's own native mix rate was already >96kHz). A dev test-signal generator
    // has no reason to chase low latency at all — a fixed, generous floor trades a bit of startup/
    // stop delay (already covered by the fade in/out) for headroom against exactly this.
    const BUFFER_FLOOR_HNS: i64 = 1_000_000; // 100ms, in 100ns units
    let (def_period, _min_period) = audio_client.get_device_period()?;
    let buffer_duration_hns = def_period.max(BUFFER_FLOOR_HNS);
    let mode = StreamMode::PollingShared { autoconvert: true, buffer_duration_hns };
    audio_client
        .initialize_client(&desired, &Direction::Render, &mode)
        .map_err(|e| format!("initialize_client at {rate} Hz failed ({e:?}) — the endpoint may not accept this source rate"))?;
    let render = audio_client.get_audiorenderclient()?;
    eprintln!(
        "[testtone] device period: default {:.1}ms, using {:.1}ms, actual buffer {} frames",
        def_period as f64 / 10_000.0,
        buffer_duration_hns as f64 / 10_000.0,
        audio_client.get_buffer_size().unwrap_or(0)
    );

    let total_frames: Option<u64> = seconds.map(|s| (s * rate as f32) as u64);
    let fade_frames = (0.12 * rate as f32) as u64; // 120 ms fade in/out — kills startup/stop pops
    let resample = if rate != mix_rate { format!(" → resampled to {mix_rate} Hz by Windows") } else { String::new() };
    match signal {
        Signal::Tone { waveform, hz } => eprintln!("[testtone] {hz} Hz {} @ {level_dbfs} dBFS, source {rate} Hz / {channels} ch{resample}", waveform.name()),
        Signal::Pink => eprintln!("[testtone] pink noise @ ~{level_dbfs} dBFS, source {rate} Hz / {channels} ch{resample}"),
        Signal::White => eprintln!("[testtone] white noise @ ~{level_dbfs} dBFS, source {rate} Hz / {channels} ch{resample}"),
        Signal::Isp { db_over } => eprintln!(
            "[testtone] ISP torture: Fs/4 45°-phase sine, sample peak {:.4} dBFS → true peak {db_over:.4} dBTP, source {rate} Hz / {channels} ch{resample}",
            db_over - ISP_MAX_OVER_DB
        ),
        Signal::Isp16 { db_over } => eprintln!(
            "[testtone] ISP torture: 16-sample pattern, sample peak {:.4} dBFS → true peak {db_over:.4} dBTP, source {rate} Hz / {channels} ch{resample}",
            db_over - ISP16_MAX_OVER_DB
        ),
        Signal::Chirp { f0, f1, duration_secs, log } => eprintln!(
            "[testtone] {} chirp {f0} Hz → {f1} Hz over {duration_secs}s (repeating) @ {level_dbfs} dBFS, source {rate} Hz / {channels} ch{resample}",
            if log { "log" } else { "linear" }
        ),
        Signal::Am { carrier_hz, mod_hz, depth } => eprintln!(
            "[testtone] AM: {carrier_hz} Hz carrier, {mod_hz} Hz modulator, depth {depth} @ {level_dbfs} dBFS, source {rate} Hz / {channels} ch{resample}"
        ),
        Signal::Sync { interval_secs } => eprintln!(
            "[testtone] A/V sync beep every {interval_secs} s @ {level_dbfs} dBFS, source {rate} Hz / {channels} ch{resample}"
        ),
        Signal::Fm { carrier_hz, mod_hz, deviation_hz } => eprintln!(
            "[testtone] FM: {carrier_hz} Hz carrier, {mod_hz} Hz modulator, ±{deviation_hz} Hz deviation @ {level_dbfs} dBFS, source {rate} Hz / {channels} ch{resample}"
        ),
        Signal::Poison { carrier_hz, every_n_frames } => eprintln!(
            "[testtone] POISON: {carrier_hz} Hz carrier @ {level_dbfs} dBFS, injecting NaN/+Inf/-Inf (cycling) every {every_n_frames} frames (~{:.0} ms) @ {rate} Hz{resample} — the output should stay audible and finite straight through every injection.",
            every_n_frames as f64 / rate as f64 * 1000.0
        ),
    }
    eprintln!("[testtone] Ctrl+C to stop.");

    // Wavetable (Tone/Isp/Isp16) — built once, walked by a fractional phase accumulator
    // (`wavetable_step`/`wavetable_sample`, not a plain integer index — see their own docs for
    // why); Pink/White are generated per-sample below via `PinkNoise` instead (see
    // `build_wavetable`'s own doc for why they don't share this). Both come from
    // `cageq_monitor::signal` now — see this file's header doc for why.
    let table = build_wavetable(signal, rate);
    let step = wavetable_step(signal, rate);
    let mut phase: f64 = 0.0;
    let mut noise = PinkNoise::new();
    // Chirp's own repeat-cycle length in frames — see the `Signal::Chirp` arm below for why it
    // repeats via a local per-cycle fade rather than carrying an accumulated phase across the
    // wrap. Unused (stays 1) for every other signal.
    let chirp_cycle_frames = if let Signal::Chirp { duration_secs, .. } = signal {
        ((duration_secs * rate as f64).round() as u64).max(1)
    } else {
        1
    };

    // Deliberately after the (potentially slow — see `build_wavetable`'s own doc) wavetable build
    // above, not before: starting the stream first would leave the freshly-opened device buffer
    // starving while the table computes, an instant underrun/glitch right at startup instead of
    // the steady-state one this whole precomputation exists to avoid.
    audio_client.start_stream()?;
    let mut buf: Vec<u8> = Vec::new();

    let mut frame: u64 = 0;
    'play: loop {
        if let Some(total) = total_frames {
            if frame >= total {
                break;
            }
        }
        let space = audio_client.get_available_space_in_frames()? as usize;
        if space == 0 {
            std::thread::sleep(Duration::from_millis(2));
            continue;
        }
        buf.clear();
        for _ in 0..space {
            if let Some(total) = total_frames {
                if frame >= total {
                    break;
                }
            }
            // Fade envelope: ramp in over the first `fade_frames`, and (when finite) out over the last.
            let mut env = if frame < fade_frames { frame as f32 / fade_frames as f32 } else { 1.0 };
            if let Some(total) = total_frames {
                let rem = total.saturating_sub(frame);
                if rem < fade_frames {
                    env = env.min(rem as f32 / fade_frames as f32);
                }
            }

            let mono = match signal {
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
                    // Local fade in/out at every repeat boundary, same `fade_frames` pattern as
                    // the session-level `env` above but measured against the cycle instead of the
                    // whole session — a naive phase wrap generally isn't continuous and would
                    // otherwise click every `duration_secs` (see `Signal::Chirp`'s own doc).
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
            let mut s = (mono * env).clamp(-sample_ceil, sample_ceil);
            // Must come after the clamp above, never folded into `mono` — see
            // `poison_override`'s own doc for why the clamp would otherwise launder a genuinely
            // non-finite value back into a finite one before it ever reached the wire.
            if let Some(poison) = poison_override(signal, frame, fade_frames) {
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
        if buf.is_empty() {
            break 'play;
        }
    }

    // Let the last buffer drain before tearing down, so the fade-out is actually heard.
    std::thread::sleep(Duration::from_millis(200));
    audio_client.stop_stream()?;
    eprintln!("[testtone] done.");
    Ok(())
}

#[cfg(not(windows))]
fn main() {
    eprintln!("testtone is Windows-only (WASAPI render).");
}
