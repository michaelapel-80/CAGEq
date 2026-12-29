/**
 * TimeScope's drawing: the render loop, everything it keeps from frame to frame, and the constants
 * only it uses — moved out of the component so it can run in a render worker (timeScopeWorker.ts),
 * on `OffscreenCanvas`es the component hands over, where nothing the page does on its main thread
 * (a React render after a slot switch, a layout) can hold up a frame: at 240 Hz such work cost the
 * scope a frame, and a roll scrolling across the screen shows one at once. Where a worker can't
 * have the stream (no shared ring), the component runs this on the page instead, as before.
 *
 * No imports of the page's (React, Tauri, the DOM): what the loop needs from there comes in as
 * state (`TimeScopeState`), set by the component when it changes.
 */
import { frameClock } from "./frameClock";
import { REST_MIN_MS, restLoop } from "./restLoop";
import { type FadingInverse, retargetFadingInverse, stepFadingInverse } from "./biquad";
import { detectorSample, findRisingEdge, triggerDetector, type TriggerDetector, type TriggerSlope } from "./scopeTrigger";
import type { Quiet, ScopeSlice, ScopeTake } from "./scopeClock";
import { GAIN_SMOOTH_S, type Peak, PEAK_REPORT_MS, PeakFinder, PeakReport } from "./gainRider";
import { createPhosphor, frameDoseMult, heldDoseMult, settleMs, spotSigma, substepWeights, type PhosphorCanvas, type TraceSegments, type TraceSweeps } from "./phosphor";
import { ROLL_MS_PER_DIV_STEPS, RollScope } from "./rollScope";
import { LANCZOS_A, LANCZOS_TAPS, lanczosAt, lanczosRow, lanczosWeights, LANCZOS_PHASES, MAX_PIECES, PIECE_PX } from "./beamPath";
import type { ScopeEq } from "./Vectorscope";

/** Live-tunable render parameters (see Vectorscope's identical rationale — a live panel beats a
 *  recompile). `undistort` shares Vectorscope's meaning and machinery: it undoes the loudness-match
 *  preamp *and* inverse-filters the applied EQ, recovering the pre-EQ level and shape rather than
 *  just amplifying the post-EQ trace — a manual gain knob would need re-tuning every time the
 *  preamp changes (a different headphone/target/slot), this tracks it automatically. `msPerDivIdx`
 *  is an index into `MS_PER_DIV_STEPS` (a classic scope-dial time/div, not a free-form span) —
 *  decoupled from the backend's ~16 ms emission size once a ring buffer is needed for triggering
 *  anyway, so it's exposed in both modes, not just when triggered; there's deliberately no
 *  longer-timescale/envelope mode, this stays a short-timescale instrument.
 *  `trigger`/`triggerFilterHz` and `mode` (L/R⇄Mix) are surfaced separately, as quick toolbar
 *  toggles rather than panel sliders — they're mode switches flipped often, not fine-tuning knobs —
 *  but they're still ordinary `Params` fields underneath, so "Save as default"/"Reset" (the tuning
 *  panel's own buttons) cover them exactly like everything else. */
export type Params = {
  trailTau: number;
  tail: number;
  glow: number;
  glowHdr: number; // glow while the trace is shown in HDR (see SpectrumScope's own Params doc)
  beam: number;
  bloom: number; // tight-radius glow intensity (phosphor.ts's bloomIntensity) — 0 = off; see
  //                Vectorscope.tsx's own Params doc, tried there first
  haze: number; // broad, faint glow intensity (phosphor.ts's bloomWide) — 0 = off
  saturation: number; // the phosphor's saturation (phosphor.ts's setTone) — 0 = linear
  contrast: number; // the display response, intensity^contrast (phosphor.ts's setTone) — 1 = linear
  headroom: number; // how far past the display's white the phosphor saturates (phosphor.ts's setTone) — 1 = at white
  bloomWhite: number; // the bloom's colour, 0 the beam's hue to 1 white (phosphor.ts's setTone)
  hdr: boolean; // on an HDR screen, show light above white (hdrScreen.ts)
  hdrPeak: number; // how far above, times white (phosphor.ts's setCeiling)
  speedDim: number; // how much the GPU beam dims where it moves fast — 1 = a real beam's, 0 = a drawn line's
  ease: number; // triggered: how fast the drawn trace eases to each new picture, ms (see SWEEP_HZ's doc) — 0 = off
  undistort: boolean;
  msPerDivIdx: number;
  // Off: roll mode (rollScope.ts), with its own timebase and glow.
  trigger: boolean;
  rollMsPerDivIdx: number;
  rollGlow: number;
  triggerFilterHz: number;
  triggerSlope: TriggerSlope; // the trigger low-pass's order per pass, 0 = off (scopeTrigger.ts)
  mode: "lr" | "mix";
};
// Classic 1-2-5 time/div sequence, same convention a real scope's dial steps through. 10 divisions
// (DIVISIONS) is the standard horizontal graticule count, so total span = ms/div × 10.
export const MS_PER_DIV_STEPS = [0.2, 0.5, 1, 2, 5, 10];
export const DIVISIONS = 10;
// The GPU beam's path between samples is reconstructed (beamPath.ts). Here, at most DENSE_PIECES
// per interval, or one per pixel of its width where samples sit further apart, up to MAX_PIECES:
// dense content (pink noise at 2-8 samples/px) is within 4% of a 16x reconstruction at 4 pieces
// (straight chords: 20-30% off), while sparse samples (a few kHz at 0.2 ms/div) need ~8-16 — cheap
// there, the window being few samples. Measured cost per window, both lanes: ~0.3 ms for a tone,
// ~0.6 ms for dense content at the default 50 ms, ~1.8 ms at 100 ms of 96 kHz.
const DENSE_PIECES = 4;
export const REF_SIZE = 512; // beam width authored against this reference height, then scaled
// Peak-hold ballistics for the faint clip-reference lines — instant attack, brief hold, then
// linear-dB release (a PPM-style follower, same shape as the level meter's — values mirror
// cageq-monitor's PEAK_RELEASE_DB_PER_SEC/PEAK_HOLD/DB_FLOOR for a consistent feel app-wide).
// Tracked locally per lane from the *displayed* samples (not the meter's own value) so it stays
// correct in both modes: with undistort on, the meter's raw-output peak wouldn't match a trace
// that's now been amplified/reshaped — the line would sit *inside* the beam it's supposed to
// reference. Tracking the same outL/outR the trace itself draws is correct by construction.
const PEAK_RELEASE_DB_PER_SEC = 20;
const PEAK_HOLD_MS = 1200;
const DB_FLOOR = -120;
/** The peak lines' fall from full scale to nothing, ms: the rest (restLoop.ts) waits for it. */
const PEAK_FALL_MS = (-1000 * DB_FLOOR) / PEAK_RELEASE_DB_PER_SEC;
// The release stops at what the signal reads now (the latest window's reading), not below it: the
// hold only re-arms on a reading at or above the line, so a steady tone whose readings wobble a hair
// under the one that set it (0.001 dB, with undistort on) let the hold lapse every second or so,
// and the line fell until the next window pushed it back — a dip of up to 0.44 dB for a frame or
// four (logged live). A falling signal is still followed down, at the release rate. A reading older
// than PEAK_READING_STALE_MS no longer holds the line up: the stream sends no windows in silence,
// and the line has to release then.
const PEAK_READING_STALE_MS = 50;
// A trace on every frame, with a frame's worth of dose: the playout clock (scopeClock.ts) gives each
// frame its own stretch of audio, and on a frame it has none for (a late window: "starved") the
// last trace is drawn again, as a scope re-sweeping a steady signal would show it. Drawn only on
// frames a window had arrived in, the Fast preset's 20 ms trail decayed in every gap: a steady
// signal's brightness swung 20–26% RMS frame to frame (simulated against the old stream's
// timing). Held up to TRACE_HOLD_MS; past that the trace fades. (With no stream at all
// it runs on through silence: see `silence`.)
const TRACE_HOLD_MS = 100;
// Triggered, the picture can only change when a new trigger edge comes along — once per period of
// whatever the trigger locks onto. Under a low sub-bass (the 18 Hz drop in a test jingle: a new
// edge every ~43 ms) or a reverb tail's irregular lows, that's ~25 changes a second, and with a
// short trail each one landed as a near-hard cut: it read as dropped frames although the lock was
// right. So the drawn trace eases toward each new picture instead (exponentially, the Ease
// setting's time constant, ms; 6 chosen live, after 15, 8 and 4: a transient sits elsewhere in each
// new picture, so it only grows until the next edge, and with an edge every 9 ms 8 left it at 68% of
// its height, 4 at 90%, 6 at 78%, for a steadier picture than 4), drawn at the shapes it passes
// through: the picture changes continuously between edges. Triggered pictures line up at the trigger
// point, so consecutive ones differ mostly in shape, growing to the right — where easing reads as
// change in place, not the morph it makes of a free-running window sliding under it; free-run doesn't
// ease. Far from a real CRT, which jumps per sweep, but dense content reads much clearer for it.
//
// The GPU draws the motion itself: each piece of the trace swept from where the frame starts to where
// it ends, as one smear (phosphor.ts's `addSweeps`). Easing and the path's reconstruction are both
// linear, so every shape on the way is a mix of the frame's first shape and its target, and those two
// curves are all that's built, however far the trace moves. It used to be drawn as up to 16 copies a
// frame, each the whole trace built again and so capped by its CPU cost, which at 240 Hz left about
// three: fine inline, but a full-screen pop-out moves several times as many pixels with the same thin
// beam and needed hundreds, and showed a stack of separate lines (reported live). Against 1000 copies
// at 4K the sweep is within 2% rms on a moving bass note, 16 copies 16%, 3 copies 36%, for less GPU
// time than the 16 (harness, 2026-12-12).
//
// A long frame is swept in stretches of 1/SWEEP_HZ, for the paths that bend on the way and the light
// that fades meanwhile (`substepWeights`); at most SWEEP_MAX of them.
const SWEEP_HZ = 240;
const SWEEP_MAX = 16;
// A swept piece spans at most this many px sideways: `addSweeps` draws it upright-edged.
const SWEEP_PIECE_DX = 1.6;
// Peak *detection* takes the K-th largest rectified sample in the block, not the plain max and
// not a windowed/smoothed value — a sustained tone has many samples near its own peak, one every
// cycle for as long as it lasts, scattered across the whole block rather than adjacent; an
// isolated glitch — lossy-codec pre/post-echo artifacts, or ringing from the undistort inverse
// filter (a deep EQ cut inverts into a resonant boost, see inverseBiquadCoeffs in biquad.ts, which
// decays cycle to cycle rather than sustaining) — only ever has a handful, clustered right at its
// start. Requiring K corroborating samples *anywhere* in the block (not contiguous) tells the two
// apart correctly regardless of frequency: two earlier attempts at a contiguous window — a
// one-pole envelope, then a sliding-window erosion — both discounted *every* brief event in
// proportion to its width, so widening either to catch glitches also read genuine high-frequency
// content low (its rectified envelope dips near zero every half-cycle, same as a glitch decaying,
// at any window wide enough to matter). Expressed as a duration (PEAK_CONFIRM_MS → K = samples in
// that many ms) so it's identical in effect at 44.1/48/96/192 kHz. Only affects this reference
// line — the drawn trace itself is untouched.
const PEAK_CONFIRM_MS = 1.0;
// …over the last PEAK_SPAN_MS of audio, read from the trigger ring, not over each scope window on
// its own: the windows aren't a fixed length — each carries however many of the loopback's 10 ms
// packets arrived since the last ~16 ms emit, mostly one or two — and with K fixed, how far down
// the rectified signal's top K reaches depends on how much signal there is to rank. A band-limited
// 500 Hz square at 48 kHz has 4 samples per period on its Gibbs crest (+1.42 dB), the next 4 at
// +0.52, the next at +0.28: K = 48 read +0.28 dB in a one-packet window and +0.52 in a two-packet
// one, so every two-packet window lifted the line, which held and then fell back — a jump on a
// steady tone. Over a fixed span a steady square reads within 0.09 dB at any frequency (simulated,
// 440 Hz to 5 kHz; the per-window rule swung up to 0.86). 16 ms: the stream's own window, so K
// still asks for what it was tuned to ask for.
const PEAK_SPAN_MS = 16;
// Roll's peak log (see `peakLogAt`): readings come once per stream window, ~100-240 a second, so
// this covers ROLL_MAX_S with room to spare.
const PEAK_LOG_CAP = 8192;
// Peak-line opacity. These used to be drawn *into* the accumulating trail every frame with
// source-over at 0.35, which doesn't stay at 0.35: re-blending over the faded previous frame
// converges on L = 0.35·C + 0.65·(L·keep), i.e. ~0.65·C at the default trail (and brighter still at
// longer ones — the reference line's brightness silently tracked a cosmetic slider). Drawn once per
// frame onto a cleared layer it would be exactly 0.35·C, about half as bright, which is what made
// them look washed out after the move. This is that convergence point, now fixed and predictable
// instead of trail-dependent.
const PEAK_LINE_ALPHA = 0.65;

// --- Triggering ---------------------------------------------------------------------------
// A stable oscilloscope-style trigger needs pre/post-trigger history the raw ~16 ms `scope`
// windows alone don't provide, so incoming samples are appended to a ring buffer (raw display
// samples + a persistently-filtered mono trigger-detector signal, both written incrementally as
// data streams in — never re-filtered from scratch each frame, which would both waste work on the
// overlapping portion and reset the filter's state every frame, corrupting its settling).
const RING_CAP = 1 << 17; // ~2.7 s at 48 kHz / ~680 ms at 192 kHz — generous, trivial memory
// Where the trigger point sits across the display window, in whole divisions so it lands on a
// graticule line (it used to be a quarter of the window: 2.5 divisions, between two lines).
const TRIGGER_PRE_DIVS = 2;
// Below this shift on screen (px), the window is read at the nearest sample instead of interpolated
// to the fractional edge: a long timebase packs many samples per pixel, where the shift is invisible
// and the interpolation (LANCZOS_TAPS per sample, both lanes) would only cost.
const SUBSAMPLE_MIN_PX = 0.05;
const TRIGGER_SEARCH_MS = 250; // how far back to look for a qualifying edge before giving up
// How long one edge may go on being drawn, in audio arriving after it was first drawn, ms. Until a
// newer edge comes along the search keeps finding the same one, and the picture then stands still:
// rarely, on content where the lock fails, for a few hundred ms (reported live), while the music
// goes on. Past this the scope free-runs until there's a new edge, as a real scope's auto mode does.
// Not on the first repeat: bass legitimately has no newer edge for a while (a 25 Hz tone repeats
// its edge for ~2 frames at 60 fps, the picture identical anyway), so the hold covers the longest
// period the knob passes — 50 ms at its 20 Hz minimum.
const TRIGGER_HOLD_MS = 60;
// When the trigger's cutoff (or the rate) changes, the history the search can reach is run through
// the new detector again, so the change has no settling transient: the search span, the longest
// display window, and the forward pass's run-in.
const TRIGGER_REFILTER_MS = TRIGGER_SEARCH_MS + 100 + 100;
// The detector itself (zero-phase low-pass, AC-coupled level, settling) lives in scopeTrigger.ts.

// Trail/Glow orthogonality: at steady state (a dose landing every `dtSinceTrace` seconds, decaying
// at `exp(-dt/trailTau)` between doses), accumulated brightness is approximately
// `dose_per_second * trailTau` (see phosphor.ts's DOSE_REF_FPS doc for the same derivation) — so
// *only* moving Trail longer measurably brightens a steady/dwelling signal even with Glow untouched,
// reported live as the two sliders reading as coupled rather than independent controls (persistence
// length vs. brightness, which is what they're meant to be). `TAU_REF / trailTau` in doseMult below
// cancels that trailTau term. Anchored at a real 100 ms, not at this view's own (arbitrary, prone to
// drifting with the next re-tune) default trailTau: with that anchor, `glow` reads as "steady-state
// brightness units per 100 ms of persistence" — a fixed, physically meaningful reference instead of
// an implementation detail.
//
// First attempt anchored at a full second (TAU_REF=1), which is *also* physically meaningful but
// shrinks `glow` by trailTau/TAU_REF — here, 0.06/1 = 16.7x. That shrunk value is what gets drawn
// onto the 8-bit 2D scratch canvas *before* doseMult's float-precision correction ever applies — the
// dimmest content rounds to just 0 or 1 out of 255, so it flips unpredictably between invisible and
// (once dose-multiplied back up) suddenly fully saturated. Reported live (on Vectorscope, same
// mechanism here) as reproducible, sharply-banded artifacts on periodic content. 100ms shrinks
// `glow` by only 0.06/0.1 = 0.6x here (i.e. barely at all), staying comfortably clear of that
// quantisation cliff while still being a fixed, non-arbitrary reference. DEFAULTS.glow below is
// `old_glow * old_trailTau / TAU_REF` (0.50 * 0.06 / 0.1 = 0.30), chosen so the shipped default
// renders identically to before the original decoupling change — only the number's meaning moved,
// twice now. (A third time with the GPU beam's linear light — see DEFAULTS and FALLBACK_GLOW_SCALE.)
const TAU_REF = 0.1;
// Roll mode's trail, s: next to none. The picture moves, and a display holding each frame already
// smears motion as the eye follows it; a trail would add to that and lag (see rollScope.ts).
const ROLL_TAU = 0.001;
// The Canvas 2D fallback still strokes at alpha = glow, as before linear light: scaled back by the
// factor glow's default moved by (0.2 -> 0.8), so it keeps the look it had.
const FALLBACK_GLOW_SCALE = 0.2 / 0.8;

/** Lane geometry (vertical centre + amplitude scale + label) for the current channel mode — shared
 *  between the graticule and the trace so they always agree. `amp` leaves a small margin (0.5 of
 *  the lane's half-height) so a full-scale sample doesn't touch the lane's edge/divider. */
export type Lane = { cy: number; amp: number; label: string | null };
export function laneLayout(mode: "lr" | "mix", H: number): Lane[] {
  if (mode === "mix") return [{ cy: H / 2, amp: H * 0.5, label: null }];
  const laneH = H / 2;
  return [
    { cy: laneH / 2, amp: laneH * 0.5, label: "L" },
    { cy: laneH + laneH / 2, amp: laneH * 0.5, label: "R" },
  ];
}

/** The K-th largest of `mag[0..n)` (rectified samples) — the peak-detection core described at
 *  `PEAK_CONFIRM_MS` above. `k = 1` is the plain max; `k` clamps to `n` for a block shorter than
 *  the confirmation window, which just falls back to the max rather than under-reading. Sorts
 *  `mag`'s first `n` entries in place (ascending — `%TypedArray%.sort()`'s numeric default, unlike
 *  `Array`'s lexicographic one, so no comparator needed) — the caller's scratch buffer, so it's
 *  fine to mutate; cheap at these block sizes (a handful of thousand samples at most) and simpler
 *  than a partial-selection algorithm for no measurable cost at this rate. */
function kthLargest(mag: Float64Array, n: number, k: number): number {
  if (n === 0) return 0;
  const view = mag.subarray(0, n);
  view.sort();
  return view[Math.max(0, n - Math.min(k, n))];
}

/** What the loop draws from, set by the component as it changes. */
export type TimeScopeState = {
  params: Params;
  /** The active EQ cascade, for undistort (Vectorscope's `scope-eq`). */
  eq: ScopeEq;
  /** The display gain, linear (scopeGain.tsx): after undistort, and without it too. */
  gain: number;
  /** What the beam width takes on top of the tube's own size (appZoom.ts's `beamScale`). */
  beamScale: number;
  /** The canvases' backing-store size, device px. */
  width: number;
  height: number;
  /** Whether the screen is an HDR one (hdrScreen.ts). */
  hdrScreen: boolean;
  /** The colour behind the canvases, 0..255 (phosphor.ts's `backdropRgb`). */
  backdrop: readonly [number, number, number];
};

/** Where the loop runs and what it reads: its two canvases (the phosphor trace, and the peak lines'
 *  layer above it), its audio (a playout-clock reader's `take`), the accent colour, and the
 *  frame-rate cap's gate. */
export type TimeScopeEnv = {
  trail: PhosphorCanvas;
  peak: PhosphorCanvas;
  take: (now: number) => ScopeTake;
  /** Whether there's no sound at this time (ScopeClock's `quiet`): the loop rests once the picture settled. */
  quiet: (now: number) => Quiet;
  /** The window can't be seen (RestLoopOptions' `hidden`). */
  hidden: () => boolean;
  accent: readonly [number, number, number];
  frameDue: (now: number) => boolean;
  /** The trace's peak now and then (scopeGain.tsx's Auto). */
  onPeak: (peak: Peak) => void;
  /** Where warnings go: a worker's console isn't the page's, so the worker forwards them. */
  warn?: (text: string) => void;
};

export type TimeScopeRenderer = {
  set(patch: Partial<TimeScopeState>): void;
  stop(): void;
};

/** Start drawing; null if neither canvas can be drawn on. */
export function startTimeScopeRender(env: TimeScopeEnv, init: TimeScopeState): TimeScopeRenderer | null {
  const cv = env.trail;
  const peakCv = env.peak;
  let state: TimeScopeState = { ...init };
  let gain = state.gain;
  const peakReport = new PeakReport(PEAK_REPORT_MS);
  const peakFinder = new PeakFinder();
  const resize = () => {
    for (const c of [cv, peakCv]) {
      if (c.width !== state.width) c.width = state.width;
      if (c.height !== state.height) c.height = state.height;
    }
  };
  resize();
  const peakCtx = peakCv.getContext("2d") as CanvasRenderingContext2D | null;
  if (!peakCtx) return null;
  // Linear light: the beam's energy model only reads right if half the energy shows as half the
  // light (see PhosphorOptions).
  const phos = createPhosphor(cv, { linearLight: true });
  if (!phos) return null;
  // See SpectrumScope.tsx's identical log — diagnosing a machine-specific "one view reads darker
  // than the others" report by checking whether any view silently fell back off the GPU
  // half-float accumulator (phosphor.ts's `precise`).
  if (!phos.precise) (env.warn ?? console.warn)("[TimeScope] phosphor fell back to the 8-bit canvas accumulator (no half-float GPU support)");
  const [ar, ag, ab] = env.accent;
  // The built, crossfading inverse cascade for undistort (biquad.ts's `FadingInverse`): its own
  // running filter state, rebuilt when the EQ or the rate changes.
  let inv: FadingInverse | null = null;

  let last = performance.now();
  // The newest trace, redrawn until the next window replaces it (TRACE_HOLD_MS): when it was
  // built, and either the GPU path's segments (in `segData`) or the fallback's paths.
  let heldAt = -Infinity;
  let heldSegs: TraceSegments | null = null;
  let heldSweeps: TraceSweeps | null = null; // the same, of an eased trace
  let heldPaths: { paths: Path2D[]; width: number; style: string } | null = null;
  // Per-lane peak-hold (dBFS) and the timestamp its release may resume after — indexed to match
  // `lanes` each frame; resized (and reset) on a mode switch, since "lane 0" means something
  // different in L/R vs mixdown. A brief reset on an intentional mode change is unsurprising.
  let peakDb: number[] = [];
  let peakReading: number[] = []; // each lane's latest reading, and when (see PEAK_READING_STALE_MS)
  let peakReadingAt: number[] = [];
  let peakHoldUntil: number[] = [];
  let magScratch = new Float64Array(0); // reused rectified-magnitude buffer for kthLargest
  // Per-scope-window work buffers, reused across windows (grown when a bigger one is needed, never
  // shrunk — every reader is bounded by `n`/`dispN`, never by `.length`, so spare capacity and
  // stale tail contents are harmless). These used to be fresh `new Float64Array`s per window, at
  // the ~60 Hz scope rate: up to ~5 MB/s of typed-array backing stores at the widest ms/div, which
  // V8 accounts as *external* memory — a classic trigger for full mark-compact GCs (the ~20 ms
  // "Major GC" frames in the profiler), unlike small on-heap garbage that scavenges cheaply.
  let outLBuf = new Float64Array(0);
  let outRBuf = new Float64Array(0);
  let dispLBuf = new Float64Array(0);
  // The GPU path's segments, every lane's (see `addSegments`): x0, y0, x1, y1, alpha each. Grown,
  // never shrunk.
  let segData = new Float32Array(0);
  // One lane's samples for the reconstruction, padded by LANCZOS_A each side (the window's own end
  // samples held). Grown, never shrunk.
  let laneVals = new Float32Array(0);
  let dispRBuf = new Float64Array(0);
  // The eased trace (the Ease setting), per channel, and when it was last stepped: one that has
  // gone unused (a timebase change, free-run, a quiet spell) snaps to the next picture.
  let easeL = new Float64Array(0);
  let easeR = new Float64Array(0);
  let easeN = 0;
  let easeAt = -Infinity;
  const sweepWeights = new Float64Array(SWEEP_MAX); // substepWeights' output, reused
  const sweepSteps = new Float32Array(3 * SWEEP_MAX); // TraceSweeps' steps, reused
  // The swept path's pieces (TraceSweeps' data), and the target shape's samples, as `laneVals` holds
  // the start's. Grown, never shrunk.
  let sweepData = new Float32Array(0);
  let laneTgt = new Float32Array(0);

  // Triggering: a circular buffer of the (possibly undistorted) display samples, plus a parallel
  // buffer of a lowpass-filtered mono trigger-detector value at the same indices — both written
  // incrementally below as data arrives. `totalWritten` is a monotonic sample counter (not a
  // wrapping pointer); physical ring index = `phys(globalIndex)`. See the module-level comment.
  const ringL = new Float64Array(RING_CAP);
  const ringR = new Float64Array(RING_CAP);
  const ringTrig = new Float64Array(RING_CAP);
  let totalWritten = 0;
  const phys = (globalIdx: number) => (((globalIdx % RING_CAP) + RING_CAP) % RING_CAP);
  // The trigger detector's forward state persists across windows (a real filter, not re-zeroed
  // each frame) — rebuilt only when the rate or the tuned cutoff changes, same pattern as `invRef`.
  let trig: TriggerDetector | null = null;
  // The edge drawn last, and `totalWritten` when it was first drawn (see TRIGGER_HOLD_MS).
  let lastEdge = -1;
  let lastEdgeSince = 0;
  // Roll mode's picture, and its history (kept in either mode, so switching to roll shows the
  // last ten seconds at once). `rollRate`: the stream's rate as last seen, for the silence fill.
  const roll = new RollScope();
  let rollRate = 48000;
  // Nothing playing: Windows sends a loopback nothing at all then. The scope runs on through silence
  // instead, as a stream of zero samples would have it: a flat line, as a real scope's, and the
  // counterpart of the vectorscope's resting dot.
  let zeros = new Float32Array(0);
  const silence = (n: number, rate: number): ScopeSlice => {
    if (zeros.length < n) zeros = new Float32Array(n);
    return { l: zeros, r: zeros, start: 0, n, rate, contiguous: true };
  };
  // Roll's peak lines: each stream window's sample peak per lane (not the triggered lines'
  // K-th largest, see the attack below), logged at its position in the roll's sample count, so
  // the lines can show the highest one still on screen — they follow the picture, not a hold
  // timer. A ring, newest at `peakLogEnd - 1`; cleared when the lanes change meaning (L/R vs mix).
  const peakLogAt = new Float64Array(PEAK_LOG_CAP);
  const peakLogDb = new Float64Array(PEAK_LOG_CAP * 2);
  let peakLogEnd = 0;
  let peakLogMode = "";

  const frameDue = env.frameDue; // the optional frame-rate cap (frameLimit.tsx)
  const render = (ts: number) => {
    // The frame's own time — rAF's timestamp, when the frame began, put on the refresh grid
    // (frameClock.ts) — not when this callback happened to start running: that varies by however
    // long the frame's earlier work took, and the playout clock (scopeClock.ts) ties motion to it.
    const now = frameClock.time(ts);
    if (!frameDue(now)) return;
    const dt = Math.max(0, Math.min(0.1, (now - last) / 1000));
    last = now;
    const p = state.params;
    const mode = p.mode;
    const W = cv.width;
    const H = cv.height;
    const lanes = laneLayout(mode, H);
    const glow = state.hdrScreen && p.hdr ? p.glowHdr : p.glow;

    if (peakDb.length !== lanes.length) {
      peakDb = lanes.map(() => DB_FLOOR);
      peakHoldUntil = lanes.map(() => 0);
      peakReading = lanes.map(() => DB_FLOOR);
      peakReadingAt = lanes.map(() => -Infinity);
    }
    // Release: continuous decay once past the hold window, every frame regardless of whether new
    // data arrived this frame (so it doesn't step, it eases down smoothly between scope emits).
    // Down to the latest reading, not past it (see PEAK_READING_STALE_MS). Roll releases on its
    // own, below.
    for (let lane = 0; lane < lanes.length; lane++) {
      if (p.trigger && now >= peakHoldUntil[lane]) {
        const floor = now - peakReadingAt[lane] < PEAK_READING_STALE_MS ? peakReading[lane] : DB_FLOOR;
        peakDb[lane] = Math.max(peakDb[lane] - PEAK_RELEASE_DB_PER_SEC * dt, floor);
      }
    }

    const take = env.take(now);
    if (take.state === "idle") {
      heldAt = -Infinity; // gone quiet: no trace to hold
      peakFinder.reset(); // nor a peak not reported yet
    }
    const rolling = !p.trigger;
    if (!rolling) roll.suspend();
    let fresh = take.slices;
    if (take.state === "idle") {
      if (rolling) {
        const { l, r, n } = silence(Math.round(dt * rollRate), rollRate);
        roll.push(l, r, n, rollRate);
      } else if (fresh.length === 0) fresh = [silence(Math.max(1, Math.round(dt * rollRate)), rollRate)];
    }
    const isNew = fresh.length > 0;
    // Computed up front (before drawing) when new data arrives, so the peak-hold attack below and
    // the trace path further down both read the identical (possibly undistorted) samples.
    let outL: Float64Array | null = null;
    let outR: Float64Array | null = null;
    // The window actually drawn — free-run: the newest ms/div × DIVISIONS span; triggered:
    // anchored at the most recent qualifying edge found in the ring buffer. Set below, after
    // outL/outR exist.
    let dispL: Float64Array | null = null;
    let dispR: Float64Array | null = null;
    let dispN = 0;
    // A trace on every frame (see TRACE_HOLD_MS), so a frame's worth of dose (`frameDoseMult`),
    // with the Trail/Glow orthogonality factor (TAU_REF/p.trailTau — see TAU_REF's own doc).
    const doseMult = frameDoseMult(p.trailTau, TAU_REF);
    if (isNew) {
      let rate = 48000;
      for (const s of fresh) {
        const n = s.n;
        const { l: sl, r: sr, start } = s;

        // Undistort: (re)build the inverse cascade when the filters/rate change or the mode turns
        // on, then run each sample back through it — same machinery/rationale as Vectorscope's.
        // Retargeting crossfades from whatever was running rather than snapping (`FadingInverse`
        // in biquad.ts): an instant swap applies the *new* inverse to samples that are still the
        // *old* filter's real output, a genuine discontinuity a snapshot recording proved isn't
        // in the real (crossfaded) audio at all — see `apo-switch-artifacts` memory, "NOT a bug".
        const eq = state.eq;
        rate = s.rate && s.rate > 0 ? s.rate : 48000;
        if (p.undistort) {
          const iv = inv;
          if (iv === null || iv.filtersRef !== eq.filters || iv.model !== eq.model || iv.rate !== rate) {
            inv = retargetFadingInverse(iv, eq.filters, eq.preampDb, eq.model, rate);
          }
        } else {
          inv = null; // dropped while off; turning back on starts a fresh cascade, no crossfade to a mode that wasn't running
        }
        const iv = inv;
        // Runs with an empty cascade too when there's just a preamp to undo (e.g. Dry, which
        // carries the loudness-match gain but no EQ) — pure gain recovery, no filtering —
        // or while fading out a departing cascade that had either.
        const undistort = iv !== null && (iv.to.coeffs.length > 0 || iv.to.gain !== 1 || iv.from !== null);
        if (outLBuf.length < n) {
          outLBuf = new Float64Array(n);
          outRBuf = new Float64Array(n);
        }
        const gainStep = 1 / (rate * GAIN_SMOOTH_S);
        peakFinder.start(rate);
        outL = outLBuf;
        outR = outRBuf;
        for (let i = 0; i < n; i++) {
          let l = sl[start + i];
          let r = sr[start + i];
          if (undistort) {
            [l, r] = stepFadingInverse(iv!, l, r);
          }
          peakFinder.add(Math.max(Math.abs(l), Math.abs(r)));
          gain += (state.gain - gain) * gainStep;
          outL[i] = l * gain;
          outR[i] = r * gain;
        }
        const report = peakReport.push(peakFinder.peak(), state.gain, now);
        if (report !== null) {
          peakFinder.reset();
          env.onPeak(report);
        }

        // Feed the ring buffer: raw display samples plus a lowpass-filtered mono trigger-detector
        // value, one sample at a time so the filter's state stays continuous across windows (no
        // re-filtering, no transient reset). Rebuild the filter only when rate/cutoff changed, and
        // then run the reachable history through it again (TRIGGER_REFILTER_MS).
        if (!trig || trig.rate !== rate || trig.hz !== p.triggerFilterHz || trig.slope !== p.triggerSlope) {
          trig = triggerDetector(rate, p.triggerFilterHz, p.triggerSlope);
          const from = totalWritten - Math.min(totalWritten, RING_CAP, Math.round((rate * TRIGGER_REFILTER_MS) / 1000));
          for (let i = from; i < totalWritten; i++) {
            const idx = phys(i);
            ringTrig[idx] = detectorSample(trig, (ringL[idx] + ringR[idx]) / 2);
          }
        }
        roll.push(outL, outR, n, rate);
        rollRate = rate;
        for (let i = 0; i < n; i++) {
          const idx = phys(totalWritten);
          ringL[idx] = outL[i];
          ringR[idx] = outR[i];
          ringTrig[idx] = detectorSample(trig, (outL[i] + outR[i]) / 2);
          totalWritten++;
        }

        // Attack: the peak per lane up to the end of this window, from the exact values the trace
        // draws (the ring holds them, undistorted or not) — correct in both modes by construction.
        // The rectified signal's K-th largest sample (PEAK_CONFIRM_MS) over the last PEAK_SPAN_MS.
        const confirmSamples = Math.max(1, Math.round(rate * (PEAK_CONFIRM_MS / 1000)));
        const span = Math.min(totalWritten, RING_CAP, Math.max(1, Math.round(rate * (PEAK_SPAN_MS / 1000))));
        // Roll's log entry: the plain sample peak of every new sample (should a window be longer
        // than the span, too), not the K-th largest — roll draws every sample, a transient's
        // spike included, and K corroborating samples read drums low (measured on synthetic
        // hits: snare 3 dB, hi-hat 13 dB, a two-cycle click not at all).
        const logSpan = Math.min(totalWritten, RING_CAP, Math.max(span, n));
        if (magScratch.length < span) magScratch = new Float64Array(span);
        // Restart the log when the lanes change meaning, or the roll restarted (a rate change).
        if (peakLogMode !== mode || (peakLogEnd > 0 && roll.total < peakLogAt[(peakLogEnd - 1) % PEAK_LOG_CAP])) {
          peakLogMode = mode;
          peakLogEnd = 0;
        }
        for (let lane = 0; lane < lanes.length; lane++) {
          for (let j = 0; j < span; j++) {
            const idx = phys(totalWritten - span + j);
            magScratch[j] = Math.abs(mode === "mix" ? (ringL[idx] + ringR[idx]) / 2 : lane === 0 ? ringL[idx] : ringR[idx]);
          }
          const blockPeak = kthLargest(magScratch, span, confirmSamples);
          const blockDb = 20 * Math.log10(Math.max(blockPeak, 1e-6));
          let logPeak = 0;
          for (let j = totalWritten - logSpan; j < totalWritten; j++) {
            const idx = phys(j);
            const v = Math.abs(mode === "mix" ? (ringL[idx] + ringR[idx]) / 2 : lane === 0 ? ringL[idx] : ringR[idx]);
            if (v > logPeak) logPeak = v;
          }
          peakLogDb[(peakLogEnd % PEAK_LOG_CAP) * 2 + lane] = 20 * Math.log10(Math.max(logPeak, 1e-6));
          peakReading[lane] = blockDb;
          peakReadingAt[lane] = now;
          if (blockDb >= peakDb[lane]) {
            peakDb[lane] = blockDb;
            peakHoldUntil[lane] = now + PEAK_HOLD_MS;
          }
        }
        peakLogAt[peakLogEnd % PEAK_LOG_CAP] = roll.total;
        peakLogEnd++;
      }

      // Pick the display window: free-run always anchors at the newest valid position; triggered
      // searches backward (bounded to TRIGGER_SEARCH_MS) for the most recent rising edge in the
      // trigger signal (see findRisingEdge), falling back to the free-run anchor if none qualifies —
      // that fallback *is* the auto-trigger/timeout behaviour, no separate timer needed since the
      // search window itself is bounded fresh every frame.
      const msPerDiv = MS_PER_DIV_STEPS[p.msPerDivIdx] ?? MS_PER_DIV_STEPS[0];
      const windowSamples = Math.max(2, Math.round(rate * ((msPerDiv * DIVISIONS) / 1000)));
      const preSamples = Math.round((windowSamples * TRIGGER_PRE_DIVS) / DIVISIONS);
      const postSamples = windowSamples - preSamples;
      const ringCount = Math.min(totalWritten, RING_CAP);
      if (ringCount >= windowSamples) {
        const tMax = totalWritten - postSamples; // newest position with enough post-trigger data
        let t = tMax;
        if (p.trigger && trig) {
          const searchSamples = Math.round(rate * (TRIGGER_SEARCH_MS / 1000));
          const tMin = Math.max(totalWritten - ringCount + preSamples, tMax - searchSamples);
          const edge = findRisingEdge(trig, ringTrig, phys, totalWritten - ringCount, totalWritten - 1, tMin, tMax);
          // Another edge, not the same one found again: the search re-runs from a newer end each
          // frame, so the same crossing's fractional position moves by a hair.
          if (edge !== null && Math.abs(edge - lastEdge) >= 0.5) {
            lastEdge = edge;
            lastEdgeSince = totalWritten;
          }
          // The same edge for too long: free-run (tMax) until a newer one turns up.
          if (edge !== null && totalWritten - lastEdgeSince <= (rate * TRIGGER_HOLD_MS) / 1000) t = edge;
        }
        dispN = windowSamples;
        if (dispLBuf.length < windowSamples) {
          dispLBuf = new Float64Array(windowSamples);
          dispRBuf = new Float64Array(windowSamples);
        }
        dispL = dispLBuf;
        dispR = dispRBuf;
        // The edge is fractional (findRisingEdge), so the window starts between two samples: read
        // it band-limited at that offset (beamPath.ts's Lanczos), or a high tone's picture steps by
        // a whole sample as its crossings drift against the sample grid. Only where a sample spans
        // enough of the screen for that to show; denser, the nearest sample.
        const start = Math.floor(t);
        const frac = t - start;
        const first = start - preSamples;
        if (Math.min(frac, 1 - frac) * (W / (windowSamples - 1)) >= SUBSAMPLE_MIN_PX) {
          const wts = lanczosWeights(frac);
          const lo = totalWritten - ringCount;
          const hi = totalWritten - 1;
          for (let j = 0; j < windowSamples; j++) {
            let l = 0;
            let r = 0;
            for (let k = 0; k < LANCZOS_TAPS; k++) {
              const idx = phys(Math.min(hi, Math.max(lo, first + j + k - LANCZOS_A + 1))); // ends held
              l += wts[k] * ringL[idx];
              r += wts[k] * ringR[idx];
            }
            dispL[j] = l;
            dispR[j] = r;
          }
        } else {
          const off = first + Math.round(frac);
          for (let j = 0; j < windowSamples; j++) {
            const idx = phys(off + j);
            dispL[j] = ringL[idx];
            dispR[j] = ringR[idx];
          }
        }
      }
    }

    // 1) Start this frame's trace on a cleared scratch canvas; decaying everything before it is
    // the accumulator's job, applied in commit() below. On the GPU path (`addSegments`) there's
    // no canvas to start: a frame that draws nothing leaves an empty trace either way.
    const ctx = phos.addSegments ? null : phos.begin();

    // 2) Faint peak-hold line(s), mirrored ± around each lane's centreline (a waveform is
    // bipolar; the peak tracked above is a magnitude). On their own cleared layer rather than in
    // the trail: they're redrawn at a constant alpha every frame and the trail is additive, so
    // accumulating them would stack them toward white. The layer sits *below* the trail (DOM
    // order — see the canvases below), preserving the original intent that the beam reads over
    // the reference line wherever they cross, rather than the line painting across the beam.
    // Roll: each lane's line at the highest reading still on screen (see `peakLogAt`) — up to it
    // at once, but down to it (the peak scrolled off the left edge) at the triggered lines'
    // release rate, rather than snapping.
    if (rolling) {
      const msPerDiv = ROLL_MS_PER_DIV_STEPS[p.rollMsPerDivIdx] ?? ROLL_MS_PER_DIV_STEPS[0];
      const from = roll.total - rollRate * ((msPerDiv * DIVISIONS) / 1000);
      for (let lane = 0; lane < lanes.length; lane++) {
        let target = DB_FLOOR;
        if (peakLogMode === mode) {
          for (let e = peakLogEnd - 1; e >= Math.max(0, peakLogEnd - PEAK_LOG_CAP); e--) {
            const i = e % PEAK_LOG_CAP;
            if (peakLogAt[i] < from) break;
            target = Math.max(target, peakLogDb[i * 2 + lane]);
          }
        }
        peakDb[lane] = target >= peakDb[lane] ? target : Math.max(target, peakDb[lane] - PEAK_RELEASE_DB_PER_SEC * dt);
      }
    }
    peakCtx.clearRect(0, 0, W, H);
    peakCtx.strokeStyle = `rgba(230,162,60,${PEAK_LINE_ALPHA})`; // #e6a23c — same amber as .vbar-peak
    peakCtx.lineWidth = Math.max(1, H / REF_SIZE);
    peakCtx.beginPath();
    for (let lane = 0; lane < lanes.length; lane++) {
      const { cy, amp } = lanes[lane];
      const dy = Math.pow(10, peakDb[lane] / 20) * amp;
      // Under a pixel from the centreline is no peak to show: drawn there, at startup and after
      // a silence has released it, the pair read as a reference line on every lane.
      if (dy < peakCtx.lineWidth) continue;
      peakCtx.moveTo(0, cy - dy);
      peakCtx.lineTo(W, cy - dy);
      peakCtx.moveTo(0, cy + dy);
      peakCtx.lineTo(W, cy + dy);
    }
    peakCtx.stroke();

    // 3) The trace itself — the extracted (free-run or triggered) display window, not the raw
    // per-event samples: the window is a fixed ms/div × DIVISIONS span, decoupled from the
    // backend's emission size, and (when triggered) anchored at the found edge rather than
    // "whatever just arrived".
    if (rolling) {
      // Roll: the dwell columns (rollScope.ts), drawn every frame, the head at the newest audio.
      // While the stream is late (`starved`) the head waits for it: the picture pauses rather
      // than showing a gap.
      const sigma = spotSigma(Math.max(0.6, p.beam * (H / REF_SIZE) * state.beamScale));
      const msPerDiv = ROLL_MS_PER_DIV_STEPS[p.rollMsPerDivIdx] ?? ROLL_MS_PER_DIV_STEPS[0];
      roll.setGeometry({
        W,
        H,
        spc: (rollRate * ((msPerDiv * DIVISIONS) / 1000)) / W,
        lanes: lanes.map(({ cy, amp }) => ({ cy, amp })),
        mix: mode === "mix",
        sigma,
      });
      roll.flushHead();
      phos.addColumns?.({
        data: roll.data,
        ringCols: roll.ringCols,
        height: H,
        dirty: roll.takeDirty(),
        head: roll.head(),
        valid: roll.valid(),
        sigma,
        gain: p.rollGlow,
        rgb: [ar, ag, ab],
      });
    } else if (isNew && dispL && dispR && dispN >= 2) {
      // Triggered: ease toward this picture (the Ease setting), the way there drawn as a smear.
      // Free-run, or Ease 0: the picture itself, once. The 8-bit fallback eases, in one pass.
      const easing = p.trigger && p.ease > 0;
      // The width it has inline at the design size, however much bigger the tube is on screen —
      // a maximised window, or the detached one (see `beamScale`).
      const lineWidth = Math.max(0.6, p.beam * (H / REF_SIZE) * state.beamScale);
      if (easing && (easeN !== dispN || now - easeAt > TRACE_HOLD_MS)) {
        if (easeL.length < dispN) {
          easeL = new Float64Array(dispN);
          easeR = new Float64Array(dispN);
        }
        easeL.set(dispL.subarray(0, dispN));
        easeR.set(dispR.subarray(0, dispN));
        easeN = dispN;
      }
      if (easing) easeAt = now;
      const easeTau = p.ease / 1000;
      const tgtL = dispL;
      const tgtR = dispR;
      // Moves the eased trace on by the whole frame.
      const easeFrame = () => {
        const k = Math.exp(-dt / easeTau);
        for (let i = 0; i < dispN; i++) {
          easeL[i] = tgtL[i] + (easeL[i] - tgtL[i]) * k;
          easeR[i] = tgtR[i] + (easeR[i] - tgtR[i]) * k;
        }
      };
      // What is drawn: the eased trace (swept, as the frame begins), or the picture itself.
      const curL = easing ? easeL : dispL;
      const curR = easing ? easeR : dispR;
      // L/R: one path per channel/lane. Mixdown: one path, mono sum, the single full-height lane.
      const valueAt = (i: number, lane: number): number => (mode === "mix" ? (curL[i] + curR[i]) / 2 : lane === 0 ? curL[i] : curR[i]);
      const targetAt = (i: number, lane: number): number => (mode === "mix" ? (tgtL[i] + tgtR[i]) / 2 : lane === 0 ? tgtL[i] : tgtR[i]);
      if (ctx) {
        if (easing) easeFrame();
        const paths = lanes.map(() => new Path2D());
        for (let lane = 0; lane < lanes.length; lane++) {
          const { cy, amp } = lanes[lane];
          const path = paths[lane];
          path.moveTo(0, cy - valueAt(0, lane) * amp);
          for (let i = 1; i < dispN; i++) path.lineTo((i / (dispN - 1)) * W, cy - valueAt(i, lane) * amp);
        }
        ctx.globalCompositeOperation = "lighter";
        ctx.lineWidth = lineWidth;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.strokeStyle = `rgba(${ar},${ag},${ab},${glow * FALLBACK_GLOW_SCALE})`;
        for (const path of paths) ctx.stroke(path);
        heldPaths = { paths, width: lineWidth, style: ctx.strokeStyle };
      } else {
        // The beam, as a CRT's (like Vectorscope's and the meter's): a fixed current, so each
        // sample interval deposits the same energy, spread over however far the beam travels in
        // it — a flat stretch, where it only moves with the sweep, is bright, and a steep edge,
        // where it jumps a long way in one interval, is faint (a square wave's edges nearly
        // vanish, as on a real scope). Energy per sample = glow x the sweep's step per sample, so
        // a flat stretch reads exactly glow at any timebase, as the plain stroke did. Not 1/sweep
        // speed, as a real scope's would: this redraws one window per data update whatever the
        // timebase, so sweeps per second aren't physical here to begin with. Additive across the
        // lanes and wherever the trace crosses itself. The path between samples is reconstructed
        // (see PIECE_PX), and the spot is round (see TraceSegments' `round`): together, a smooth
        // curve reads as one, with no dot at the joins.
        //
        // How much a fast stretch dims is a setting too (speedDim): brightness per length goes as
        // (sweep step / length)^speedDim, so 1 is the beam above and 0 a drawn line, every part of
        // the path as bright as a flat stretch, as before the beam was simulated. In between, fast
        // stretches dim less. Not physics but readability: on dense content the real beam leaves
        // nearly all its light at the turning points of each wiggle, a speckle that lands somewhere
        // new every frame and reads as a fuzzy, shimmering band rather than a waveform; the drawn
        // line keeps each trace one continuous stroke. A flat stretch reads glow either way.
        const step = W / (dispN - 1);
        const maxPieces = Math.min(MAX_PIECES, Math.max(DENSE_PIECES, Math.ceil(step)));
        const padded = dispN + LANCZOS_TAPS;
        if (laneVals.length < padded) laneVals = new Float32Array(padded);
        const padAt = (k: number) => Math.min(dispN - 1, Math.max(0, k - LANCZOS_A));
        let o = 0;
        if (easing) {
          // Both shapes' paths, piece by piece on the same x (TraceSweeps' data).
          if (laneTgt.length < padded) laneTgt = new Float32Array(padded);
          const minPieces = Math.ceil(step / SWEEP_PIECE_DX);
          let moved = 0; // the furthest any sample still has to go, px
          for (let lane = 0; lane < lanes.length; lane++) {
            const { cy, amp } = lanes[lane];
            for (let k = 0; k < padded; k++) {
              laneVals[k] = valueAt(padAt(k), lane);
              laneTgt[k] = targetAt(padAt(k), lane);
            }
            let x0 = 0;
            let s0 = cy - laneVals[LANCZOS_A] * amp;
            let t0 = cy - laneTgt[LANCZOS_A] * amp;
            for (let i = 0; i < dispN - 1; i++) {
              const sEnd = cy - laneVals[i + 1 + LANCZOS_A] * amp;
              const tEnd = cy - laneTgt[i + 1 + LANCZOS_A] * amp;
              moved = Math.max(moved, Math.abs(sEnd - tEnd));
              const rise = Math.max(Math.abs(sEnd - s0), Math.abs(tEnd - t0));
              const want = Math.max(minPieces, Math.min(maxPieces, Math.ceil(Math.hypot(step, rise) / PIECE_PX)));
              // A power of two, so every piece ends exactly on a row of the Lanczos table.
              let n = 1;
              while (n < want && n < LANCZOS_PHASES) n *= 2;
              if (o + 6 * n > sweepData.length) {
                const grown = new Float32Array(Math.max(2 * sweepData.length, o + 6 * n, 12 * lanes.length * dispN));
                grown.set(sweepData.subarray(0, o));
                sweepData = grown;
              }
              for (let j = 1; j <= n; j++) {
                let s1 = sEnd;
                let t1 = tEnd;
                if (j < n) {
                  const row = lanczosRow(j / n);
                  s1 = cy - lanczosAt(laneVals, i, row) * amp;
                  t1 = cy - lanczosAt(laneTgt, i, row) * amp;
                }
                const x1 = (i + j / n) * step;
                sweepData[o] = s0;
                sweepData[o + 1] = s1;
                sweepData[o + 2] = t0;
                sweepData[o + 3] = t1;
                sweepData[o + 4] = x0;
                sweepData[o + 5] = x1;
                o += 6;
                x0 = x1;
                s0 = s1;
                t0 = t1;
              }
            }
          }
          // Standing still, one stretch does.
          const stretches = moved < 0.5 ? 1 : Math.min(SWEEP_MAX, Math.max(1, Math.round(dt * SWEEP_HZ)));
          const h = dt / stretches;
          substepWeights(stretches, h, p.trailTau, sweepWeights);
          for (let i = 0; i < stretches; i++) {
            sweepSteps[3 * i] = Math.exp((-i * h) / easeTau);
            sweepSteps[3 * i + 1] = Math.exp((-(i + 1) * h) / easeTau);
            sweepSteps[3 * i + 2] = glow * sweepWeights[i];
          }
          const sweeps: TraceSweeps = {
            data: sweepData,
            count: o / 6,
            steps: sweepSteps,
            stepCount: stretches,
            dwell: 1 + easeTau / p.trailTau,
            width: lineWidth,
            dim: p.speedDim,
            rgb: [ar, ag, ab],
          };
          phos.addSweeps!(sweeps);
          easeFrame();
          // Held, it's the shape the frame ended on, at rest.
          const rest = sweepSteps[3 * stretches - 2];
          heldSegs = null;
          heldSweeps = { ...sweeps, steps: new Float32Array([rest, rest, glow]), stepCount: 1, reuse: true };
        } else {
          for (let lane = 0; lane < lanes.length; lane++) {
            const { cy, amp } = lanes[lane];
            for (let k = 0; k < padded; k++) laneVals[k] = valueAt(padAt(k), lane);
            let x0 = 0;
            let y0 = cy - laneVals[LANCZOS_A] * amp;
            for (let i = 0; i < dispN - 1; i++) {
              // Pieces by the chord's on-screen length (the reconstructed path is close to it).
              const yEnd = cy - laneVals[i + 1 + LANCZOS_A] * amp;
              const n = Math.min(maxPieces, Math.max(1, Math.ceil(Math.hypot(step, yEnd - y0) / PIECE_PX)));
              if (o + 5 * n > segData.length) {
                const grown = new Float32Array(Math.max(2 * segData.length, o + 5 * n, 5 * lanes.length * (dispN - 1)));
                grown.set(segData.subarray(0, o));
                segData = grown;
              }
              const pieceDx = step / n;
              for (let j = 1; j <= n; j++) {
                let y1 = yEnd;
                if (j < n) y1 = cy - lanczosAt(laneVals, i, lanczosRow(j / n)) * amp;
                const x1 = (i + j / n) * step;
                segData[o] = x0;
                segData[o + 1] = y0;
                segData[o + 2] = x1;
                segData[o + 3] = y1;
                const len = Math.hypot(x1 - x0, y1 - y0); // never zero: x always moves
                segData[o + 4] = glow * (p.speedDim === 1 ? pieceDx / len : Math.pow(pieceDx / len, p.speedDim));
                o += 5;
                x0 = x1;
                y0 = y1;
              }
            }
          }
          heldSweeps = null;
          heldSegs = { data: segData, count: o / 5, width: lineWidth, rgb: [ar, ag, ab], round: true };
          phos.addSegments!(heldSegs);
        }
      }
      heldAt = now;
    } else if (take.state === "starved" && now - heldAt < TRACE_HOLD_MS) {
      // No audio for this frame yet (a late window): the newest trace again (see TRACE_HOLD_MS).
      if (ctx && heldPaths) {
        ctx.globalCompositeOperation = "lighter";
        ctx.lineWidth = heldPaths.width;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.strokeStyle = heldPaths.style;
        for (const path of heldPaths.paths) ctx.stroke(path);
      } else if (!ctx && heldSweeps) {
        phos.addSweeps!(heldSweeps);
      } else if (!ctx && heldSegs) {
        phos.addSegments!({ ...heldSegs, reuse: true });
      }
    }

    // 4) Hand the frame's trace to the accumulator — it decays the history and adds this on top.
    phos.setTone?.(p.saturation, p.contrast, p.headroom, p.bloomWhite);
    phos.setCeiling?.(state.hdrScreen && p.hdr ? p.hdrPeak : 1, state.hdrScreen ? state.backdrop : null);
    if (rolling) phos.commit(dt, ROLL_TAU, 1, heldDoseMult(ROLL_TAU, TAU_REF), p.bloom, p.haze);
    else phos.commit(dt, p.trailTau, p.tail, doseMult, p.bloom, p.haze);
  };

  const stop = restLoop({
    draw: render,
    canvas: cv,
    quiet: env.quiet,
    hidden: env.hidden,
    inputs: () => [state.params, state.beamScale, state.width, state.height, state.hdrScreen, state.backdrop],
    settleMs: () => {
      const p = state.params;
      // Rolling: until the silence has filled the screen. Otherwise the trail's fade.
      const settled = p.trigger
        ? settleMs(p.trailTau, p.tail, p.contrast, env.accent)
        : (ROLL_MS_PER_DIV_STEPS[p.rollMsPerDivIdx] ?? ROLL_MS_PER_DIV_STEPS[0]) * DIVISIONS + 1000;
      return Math.max(REST_MIN_MS, settled) + PEAK_FALL_MS;
    },
  });
  return {
    set(patch) {
      state = { ...state, ...patch };
      if (patch.width !== undefined || patch.height !== undefined) resize();
    },
    stop() {
      stop();
      phos.dispose(); // frees the GL textures/programs; a leaked context would survive the unmount
    },
  };
}
