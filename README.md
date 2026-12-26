# CAGEq — Caged Auto-Gain EQ

A Windows desktop app for creating, managing, and **loudness-neutrally comparing** parametric
headphone EQ corrections, built on real headphone measurement data.

**[⬇ Download the latest installer](../../releases/latest)** (Windows, x64: the
`CAGEq_…_x64-setup.exe` under Assets). See [Getting started](#getting-started) for more.

CAGEq computes the correction (via [AutoEq](https://github.com/jaakkopasanen/AutoEq)'s fitting
framework, plus its own custom-filter editor) and drives the actual audio processing either
through [Equalizer APO](https://sourceforge.net/projects/equalizerapo/) or through its own
purpose-built Windows Audio Processing Object — the A/B/Dry comparison, the safety mechanisms,
and the click-free live editing around it are what make either one actually usable.

CAGEq grew out of using [AQUA](https://github.com/h39s/AQUA): its AutoEq corrections worked well,
but tuning them further by hand called for a real A/B comparison, automatic loudness matching, and
a layer of your own on top of the AutoEq fit instead of edits to it. That was more than a fork
could carry, so CAGEq is an independent implementation on a deliberately different stack (no
shared code), and has since grown its own audio engine, instrumentation and filter design.

![The main correction view: an EQ curve against a live post-EQ spectrum backdrop, level/LUFS
meters, filter-band editor, and A/B/Dry comparison controls.](docs/screenshot.png)

## The problem

Getting a good *starting point* for a headphone correction curve is a largely solved problem
(thanks, AutoEq) — but a measurement-to-target fit is a generally good match, not a perfect one
for *your* ears and *your* pair: individual anatomy shapes your own frequency response, headphones
bypass most of the head-related transfer function your brain is calibrated for, the measurement
rig can't reproduce your anatomy unless it was measured with in-ear mics in your own ears, and
there's sample variation between individual headphone units. So the curve still needs hand-tuning
to close that gap. Comparing curves *meaningfully by ear* while you do that isn't solved either:
any EQ change also shifts perceived loudness, so a naive A/B swap answers "does A just sound
louder?" instead of "does A sound better?". And hand-tuning your own filters without guardrails
risks digital clipping or jarring level jumps.

## What CAGEq does about it

* **Loudness-neutral comparison (auto-LUFS).** Every correction gets a compensation gain worked
  out from the EQ curve itself: how much louder or quieter the curve makes pink noise — a
  stand-in for an average music spectrum — under the hearing-weighted loudness of ITU-R
  BS.1770-4. A/B/Dry then differ only in tone, not level. It is one static preamp value,
  recalculated only when the correction changes: CAGEq never listens to the music to chase a
  loudness target, and the processing stays strictly linear — no compressor, no gain riding
  the signal.
* **Click-free real-time switching** between two independent filter slots (A/B) and the
  unmodified original (Dry) — including one-key switching (`A`/`S`/`D`) so you don't have to look
  at the screen while listening. Equalizer APO switches cleanly enough for everyday listening;
  CAGEq's own audio engine is built for the stricter job of a fair comparison. Filter state
  carries across every switch, each change is ramped over a time matched to how far the response
  actually moves (in level *and* phase), and every band keeps its place when another is toggled.
  Each kind of transition was measured offline against an ideal blend of the before and after,
  then checked by ear, so that what you hear when switching is the difference between A and B —
  not the switch itself (see below for why this needed its own engine).
* **Cascaded clipping protection.** Several independent safety stages guard against digital
  overs, including when multiple filters stack in ways that look harmless individually.
* **Custom filters for everyone, not just experts.** Set parametric bands by hand (graphical EQ,
  chart-drag, or precise numeric entry) if you want to; use curated or your own saved presets if
  you don't. Besides bells, shelves and a high-pass there's a true constant-slope tilt: a pivot
  and a slope in dB per octave, straight from 20 Hz to 20 kHz.
* **A tunable test tone for finding peaks and dips by ear.** A sine or a narrow band of noise
  you sweep across the spectrum, heard through your correction, so a resonance in your
  headphones stands out as the tone passes it. One click drops a narrow band right where the
  tone is; a band's own T button puts the tone on it and keeps it there as you move the band.
* **Auto-fit and hand-tuned filters stay separate but merge cleanly at runtime** — adjusting your
  own bands never loses or fights the underlying AutoEq correction.
* **Optional warping-corrected filters** (with CAGEq's own audio engine): each band keeps the
  shape its Fc, gain and Q describe across the whole audible range, instead of being squeezed at
  the top end, and comes out the same at 44.1, 48 or 96 kHz. The standard (RBJ) design stays the default. See [How it works](#how-it-works) for why.

## Built-in instrumentation

CAGEq ships its own oscilloscope, stereo vectorscope, spectrum analyzer, and level/LUFS meters,
all fed by a live WASAPI loopback capture of the actual (post-EQ) output — not mockups.
On a screen with HDR turned on in Windows, the oscilloscope, the vectorscope and the spectrum analyzer
show the dense parts of their trace brighter than white instead of washing them out; ordinary
screenshots and recordings don't capture that.

By default, the oscilloscope, vectorscope, and spectrum analyzer don't show that raw capture —
they inverse-filter it back to the pre-EQ source image ("undistort"), so e.g. steady pink noise
still reads flat no matter how aggressive the correction is; each has its own toggle to switch to
the raw post-EQ signal instead. Streaming services turn loud masters down, so the oscilloscope and
the vectorscope share a display gain that scales the picture back up, set by hand or riding the
peaks; it never touches the sound. The meters are the one exception and always show the real post-EQ
output, since that's what actually needs measuring for safety. Undistort can't undo a high-pass
band, though: toward DC its response falls away so steeply that the lowest frequencies drop below
the signal's resolution, and DC itself is gone entirely, so there is nothing left to invert. The
scopes show such a band as it is, phase shift included. Oscilloscope music relies on near-DC
content to position its image and on exact phase to draw it, so with a high-pass active the image
comes out displaced and warped. Use Dry or a slot without one to watch it.

The scopes share a CRT-phosphor-style persistence/bloom renderer — a trailing glow that decays at
a real, tunable rate, closer to a real analog scope's look than a plain clear-and-redraw.

* **Smooth on high-refresh displays.** Audio arrives in 10 ms windows, with a fresh spectrum
  every ~43 ms, but the renderer runs at the display's own refresh rate, on the GPU. The scopes
  play each window out against its own capture timestamp rather than drawing it whenever it
  happens to arrive, so motion stays even through the usual delivery jitter. Each frame advances
  the phosphor decay by the real time elapsed, and the spectrum traces glide toward each new
  reading with a short time constant instead of jumping to it, so nothing sits still between
  updates. The renderer is optimized to hold a consistent frame time of 4.2 ms or less (one frame
  at 240 Hz), including keeping garbage-collection pauses from dropping frames.

A few things about the oscilloscope specifically:

* **A trigger that holds still on real music, not just test tones.** It triggers on a low-passed
  copy of the signal (the Trigger filter, 120 Hz by default), so the bass line sets the timing
  while the trace itself stays full-bandwidth. A raw zero crossing on a full mix jumps between
  whichever harmonics happen to cross first.
* **Zero-phase, so the lock doesn't drift with pitch.** An ordinary one-way low-pass delays the
  edge it finds by a few milliseconds, more the lower the note, so the waveform slides under the
  trigger point as a bass line moves. CAGEq runs the filter forward and then backward (a 2nd-order
  Butterworth each way), which cancels that delay: on synthetic test signals every trigger lands
  within about 0.1 ms of the true crossing.
* **AC-coupled.** The trigger level follows the filtered signal's own 50 ms average instead of
  sitting at zero, so content with a near-DC offset (oscilloscope music, for one) still crosses it.
* **A new picture as fast as the audio allows.** Every new 10 ms of audio gets a fresh edge search,
  and the trace redraws at the display's refresh rate. When the music only offers a new edge a
  couple of dozen times a second (deep bass, a reverb tail), the trace glides from one picture to
  the next (the Ease setting) instead of jumping. If no edge qualifies, it free-runs, as a
  hardware scope's auto mode does.
* **Roll mode for longer stretches.** With the trigger off, the trace scrolls right to left
  across 0.5 to 10 s. Each pixel column is lit by how long the beam would dwell at each height, as
  on a CRT at a slow sweep, so it shows the dynamics of a whole phrase in the same look as the
  triggered trace.

<img src="docs/Scope.png" width="689" alt="The triggered oscilloscope (with trigger/mix controls)
and stereo vectorscope side by side, both rendered with the CRT-phosphor persistence trail.">

<img src="docs/Scope_roll.png" width="689" alt="The oscilloscope in Roll mode: several seconds of
music scrolling right to left, each transient a spike above the sustained band.">

*Triggered (top) and Roll (bottom).*

A few things about the spectrum analyzer specifically:

* **A fast, constant update rate whatever the window size** — heavy window overlap means a new
  result lands every ~43 ms (a quarter of the shortest window) instead of waiting out a full window
  per update, and that rate doesn't change with the window length: a longer window just overlaps
  more (75% at the shortest, ~94% at the longest). That leaves the window length as the plain
  time/frequency trade-off: a shorter window follows the music more closely, a longer one resolves
  finer detail. Even the shortest separates tones about 12 Hz apart, plenty for a spectrum read on
  a log axis, so the quicker response is often the better choice. The window length itself is
  tuned smoothly (~171-683 ms at 48 kHz, in ~5 ms steps) rather than in the usual power-of-two
  jumps — every window is zero-padded into the same fixed-size FFT, so an arbitrary length costs
  nothing extra.
* **Interpolated on top of that**, both in frequency (zero-padding resolves the same window's
  transform more finely, not adding fake information, and the trace is a smooth spline through
  the bins) and over time (between updates the trace glides toward each new reading with a
  ~30 ms time constant), so the display reads as continuous motion rather than a stepped,
  sample-and-hold look.
* **Still readable on fast-moving signals**, since the CRT-phosphor persistence above integrates
  rapid change into a legible trail instead of flickering into noise.
* **A "Distribution" render-tuning preset for a denser read than a single trace** — a much longer
  setting of the same phosphor decay above, so a bin that keeps recurring builds up brighter than
  one that only flickered through once. Behaves like an analog CRT spectrum analyzer's persistence,
  not a modern digital one's boxcar/linear-decay density display — a good qualitative read, not an
  exact density measurement.

<img src="docs/SpectrumScope.png" width="830" alt="The spectrum analyzer, with the fundamentals
marked, named along the top and read out below the chart.">

The level meter (phosphor-beam rendered, like the scopes) carries true-peak and true-RMS marks.
The true peak comes from CAGEq's own 8x-oversampling detector, flat up to 20 kHz: it catches the
inter-sample overs a plain sample-peak read misses, including near the top of the band, where
BS.1770's example filter can read them up to 4 dB low at 44.1 kHz. A full BS.1770 loudness
readout sits beside the meter — momentary, short-term, integrated, and loudness range (EBU Tech
3342 LRA), plus a peak-max high-water mark, the cumulative ones (integrated, LRA, peak max)
restartable on demand — making the auto-loudness compensation this app is built around actually
visible rather than just trusted to work.

![The level/LUFS meter: peak and RMS bars, and the full BS.1770 readout (momentary, short-term,
integrated, loudness range, peak max).](docs/Meter.png)

## Safety first

CAGEq follows "no sound beats wrong sound": any inconsistency drops the system into a defined,
silent safe state immediately. Digital clipping (above 0 dBFS) is guarded against by several
independent checks, not a single calculation anyone could get wrong.

## How it works

![CAGEq's architecture: the React/TypeScript frontend talks to the native Rust core over Tauri
commands and gets live audio data back; the core drives either Equalizer APO (through its config
file) or CAGEq's own APO (coefficients over shared memory), both running inside the Windows audio
engine, and captures the post-EQ output over WASAPI loopback for the instruments.](docs/architecture.svg)

* **Why Rust, not Python:** CAGEq originally called out to a Python sidecar (NumPy/SciPy/AutoEq)
  over JSON-RPC for the fit itself, to reuse AutoEq's established fitting algorithm rather than
  reimplementing it. That algorithm — the FR-prep, the SLSQP parametric-EQ solver, the
  measurement/target catalogue fetch — now runs natively in Rust (`cageq-peq-solver`,
  `cageq-catalog`), validated against the original Python/AutoEq implementation rather than
  assumed equivalent: the fit against AutoEq-generated fixtures and side-by-side comparison tests
  against the live Python code, the CSV parser exhaustively against every one of AutoEq's 6,815
  measurement and 61 target files. The main reason was startup cost: a frozen Python sidecar
  with NumPy/SciPy took noticeably long to come up on every launch (different packaging, e.g.
  uv, might have narrowed that gap). Package size was a secondary one — trivial in absolute terms
  these days, but a large share of the installer for one fitting routine. And with AutoEq's
  upstream inactive for over a year, owning the algorithm directly costs little in keeping up
  with upstream changes. The app no longer starts a Python process at all; the reference
  implementation still lives in the repo purely as the comparison target those validation tests
  run against.
* **Why Rust/Tauri:** a lean native WebView2 shell instead of a bundled Chromium (Electron). The
  orchestrator itself doesn't need Rust's performance to do its job — but two other components in
  this same Rust codebase have their own reasons: the spectrum analyzer's FFT runs on
  [`rustfft`](https://github.com/ejmahler/RustFFT), which benchmarks itself against FFTW and
  claims to match or beat it. A GPU-accelerated path was evaluated and measured *worse*, not
  neutral — at this workload's batch size of one FFT per ~43 ms hop, the fixed per-dispatch
  upload/sync/readback cost outweighs the entire CPU transform, costing 2-3x more CPU than just
  doing it on the CPU outright, and even async pipelining only reaches break-even at 96 kHz. On an
  AMD Ryzen 9 7900X, a release build's single-core load for the FFT alone is ~0.3% at 96 kHz (the
  spectrum analyzer's own capped ceiling — the actual correction filters always run at the
  device's real sample rate, capped or not). CAGEq's own APO runs inside `audiodg.exe`'s real-time
  audio callback, where missing a deadline means an audible glitch rather than a slow UI — though
  it leans on a fair amount of `unsafe` to interop with its C++ COM shim, so it isn't a clean
  memory-safety win either.
* **Why RBJ cookbook filters by default, and warping-corrected ones as an option:** AutoEq fits
  its filter parameters (Fc, gain, Q) against the RBJ cookbook response, Equalizer APO computes
  its filters with the same formulas, and so does nearly every EQ app an export lands in, so RBJ
  is the default. Its one flaw is the bilinear transform's frequency warping: a band's shape gets
  squeezed toward Nyquist, half the sample rate and the highest frequency the signal can carry (a
  12 kHz, Q 1 bell at 48 kHz is ~2.3 dB off at 19 kHz), so the same band comes out slightly
  differently at 44.1, 48 and 96 kHz. The optional warping-corrected model follows the response
  the band's Fc, gain and Q actually describe, all the way up. That reference is the "analog
  prototype": the ideal transfer function the cookbook itself starts from, not analog hardware.
  So this is about accuracy, not a sound character; real analog EQs track Fc and Q only loosely
  and add non-linearities of their own. Tests check, band by band, that the corrected model never
  lands further from that ideal than RBJ does; the designs it uses are credited under
  [Acknowledgments](#acknowledgments). The fit itself gains little, since AutoEq keeps every
  centre frequency at or below 10 kHz and fits only a smoothed average above ~6-8 kHz. The real
  gains are hand-placed treble bands, and a curve that carries over from the 48 kHz fit to 44.1
  or 96 kHz nearly unchanged. Switching models re-runs the fit, so the engine
  never runs parameters optimized for the other model. It needs CAGEq's own engine: Equalizer APO
  does accept raw biquad coefficients, but those hold at one sample rate only and would run the
  wrong filter after a device rate change. Every curve the app draws comes from the same Rust
  crate the engine runs (`cageq-biquad`, compiled to WebAssembly), so what you tune is what runs.
* **Why a second, custom audio engine alongside Equalizer APO:** the whole point of this app is a
  meaningful A/B. Equalizer APO's config-reload crossfade puts a bloom on every switch, not just
  every edit — not a hard click, but measurable, and audible with real program material. Read
  naively, it can pass for an actual difference between A and B when there is none, undermining
  the exact comparison CAGEq exists to make trustworthy. CAGEq's own APO keeps filter state across
  switches and ramps coefficients live over a control channel instead, making A/B/Dry switching
  close to fully transparent. A cleaner single-edit transition comes along for free, but
  transparent switching is the actual reason for the one-time elevated setup step it costs.
  Equalizer APO remains fully supported for anyone who already uses it or wants its other
  features.

Windows-only, with no port planned. The fit, the catalogue, the filter maths and the data model
are plain Rust and would carry over, but three things that make up most of the app would not:

* **The audio engine.** Both backends live inside the Windows audio engine. Another platform
  would need its own, on Linux most likely a PipeWire filter node, and it would need the same
  state-keeping, ramped switching that makes A/B transparent, or there's no point.
* **The instruments' capture.** The scopes, meter and spectrum read the post-EQ output over
  WASAPI loopback and line up with what you hear by its timestamps.
* **The webview.** Tauri runs on WebView2 (Chromium) on Windows, but on WebKitGTK on Linux and
  WKWebView on macOS. The live audio reaches the page through WebView2 shared buffers, with no
  message per update, and neither of the others has an equivalent. The message-based fallback
  still in the code is the path that caused garbage-collector hitches and stalled during window
  drags before the switch (see `shared_streams.rs`). The GPU-drawn instruments and the
  oscilloscope's render worker have also been tuned and measured on Chromium only.

Windows-on-Arm isn't natively built or tested, but should already work today via the Equalizer
APO backend and its own ARM64 build: CAGEq there only ever writes Equalizer APO's config files
(its own `cageq.txt`, plus one `Include:` line in `config.txt`), never loads anything into
`audiodg.exe` itself, and the rest of the app (the Tauri shell) isn't
real-time-critical code, so running under Windows' x64 emulation should be a non-issue. CAGEq's
own custom APO is the one piece that doesn't work there — it loads in-process into `audiodg.exe`,
which is genuinely architecture-matched on Arm, so it would need an actual native ARM64 build
(and, unverified either way: neither path has been run on real Arm hardware).

Built with heavy AI assistance (Claude) across the whole stack, not just the frontend — worth
saying plainly rather than leaving it to be inferred. In practice that means the DSP math is
checked against an analytic ground truth rather than just listened to, corners of the Windows
audio APIs got verified against source/documentation rather than assumed, and behavior that
matters (loudness matching, clipping protection, the fail-safe path) was tested directly, not
taken on faith.

## Status

Largely feature-complete, and most rough edges should be ironed out by now. It hasn't seen a
wide deployment, though, so expect the odd surprise on hardware and drivers it hasn't met yet.
Bug reports are welcome; please include your audio device and Windows version.

## Getting started

Grab the installer from [Releases](../../releases/latest), or see [DEPLOY.md](DEPLOY.md) for the
full installation walkthrough and building from source (maintainers).

## License

[GPL-3.0-or-later](LICENSE). Third-party code bundled into the built application (Rust crates,
the NLopt C library the fit's SLSQP solver links, the frontend's npm packages) is almost all
permissively licensed (MIT/BSD/Apache-2.0/ISC and similar); the exceptions are weak-copyleft and
GPL-compatible — a few Rust crates under MPL-2.0, and NLopt, which as built here falls under
LGPL-2.1-or-later. See [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt) for the full list and
their license texts.

## Acknowledgments

* [AutoEq](https://github.com/jaakkopasanen/AutoEq) — the fitting framework and measurement/target
  curve database this app builds corrections from.
* [Equalizer APO](https://sourceforge.net/projects/equalizerapo/) — one of the two audio engines
  CAGEq can drive.
* [AQUA](https://github.com/h39s/AQUA) — the project that first suggested this space was worth
  building a real UI for.
* [Peace](https://sourceforge.net/projects/peace-equalizer-apo-extension/) — another Equalizer APO GUI,
  with a much deeper feature set than AQUA's, if a dated UI.
* [FabFilter Pro-Q 4](https://www.fabfilter.com/products/pro-q-4-equalizer-plug-in), whose bells
  and shelves keep their shape up to Nyquist instead of cramping there, prompted the search for a
  published way to do the same. Its own design is proprietary and isn't what CAGEq implements —
  the warping-corrected filter model builds on:
  * Mark Muranov, [*Analysis and Design of Digital Parametric Filters Without Frequency
    Warping*](https://escholarship.org/uc/item/04z7p1h7) (MS thesis, UC San Diego, 2025), and its
    reference implementation [CustomParametricFilters](https://github.com/Speechrezz/CustomParametricFilters),
    which CAGEq's version was checked against. This is the peaking and band-pass design.
  * Sophocles J. Orfanidis, *Digital Parametric Equalizer Design with Prescribed Nyquist-Frequency
    Gain* (J. Audio Eng. Soc. 45, 1997), which the thesis builds on.
  * Martin Vicanek, [*Matched Two-Pole Digital Shelving
    Filters*](https://www.vicanek.de/articles/2poleShelvingFits.pdf) (2024, rev. 2025),
    generalised in CAGEq from Butterworth to any Q for the shelves.
  * Yuriy Ivantsov, [*On the Ideal Bilinear and Biquadratic Digital
    Filter*](https://ivantsovy.com/research/paper1.pdf) (2025, rev. 2026), the shelf design
    CAGEq blends to where Vicanek's cannot be realised.
