import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { FrameCapRow, frameGate } from "./frameLimit";
import { frameClock } from "./frameClock";
import { APP_ZOOM_EVENT } from "./appZoom";
import { soundQuiet, spectrumAt } from "./streams";
import { pageHidden } from "./pageHidden";
import { REST_MIN_MS, restLoop } from "./restLoop";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Band, composedCurveDb, highPassFc, HP_SLOPES, logGrid, TILT_MAX_SLOPE, phaseDeg, type FadingCurve, type ResponseModel, retargetFadingCurve, stepFadingCurve, undistortable } from "./biquad";
import { fftWindowMs } from "./fftWindow";
import { kWeightingCurve, tiltMode, type TiltMode } from "./kWeighting";
import { TiltGlyph } from "./TiltGlyph";
import { accentRgb, createPhosphor, DOSE_REF_FPS, settleMs, type TraceStroke } from "./phosphor";
import { tessellatedCapacity, tessellateSmooth, traceSmooth } from "./spline";
import { type ParamsMigration, useTunableParams } from "./useTunableParams";
import { fmtReadoutHz, fmtSnappedHz, noteShift, snapBin, snapRequested, snapSpan, SNAP_SPAN_COLOR } from "./peakSnap";

/**
 * Interactive diagram.
 *
 * Log frequency axis (20 Hz – 20 kHz, constant ratio per octave, the audio-standard
 * view) against dB. Curves are computed client-side from band lists with AutoEq's
 * exact biquad model (see biquad.ts), so they match the fit and what EqAPO applies —
 * and so drag interactions can recompute locally without an IPC round-trip.
 *
 * Takes a list of series (curves) plus optional markers (fixed band handles, e.g. the
 * AutoEq fit shown as diamonds) so it can overlay the editable tone layer, the applied
 * total, and the other comparison slots (Dry/A/B) at once. Any series or marker set can
 * be toggled from the legend — a click hides it, so a busy overlay stays legible.
 */

export type Series = {
  /** Stable identity for the legend toggle and React keys. */
  id: string;
  bands: Band[];
  color: string;
  label: string;
  /** Dimmed, thinner context line (not the layer being edited / not the active slot). */
  muted?: boolean;
  /** Start hidden (user can reveal via the legend) — for opt-in "nerd" layers. */
  defaultHidden?: boolean;
  /** Still drawn (and still clipped to whatever range results), but its values don't count toward
   *  the Y auto-range — for a curve whose *shape* is meaningful but whose *magnitude* isn't
   *  representative of "the applied filter": isolate substitutes a bandpass with deep
   *  attenuation outside the audition band for exactly this series' bands, and letting that drive
   *  the scale blows the axis out to reflect the audition, not the actual correction, at exactly
   *  the moment a user is most likely to glance at the chart without re-reading the axis. */
  excludeFromScale?: boolean;
};

/** A fixed (non-draggable) set of band handles drawn as diamonds — e.g. the AutoEq fit. */
export type Marker = {
  id: string;
  bands: Band[];
  color: string;
  label: string;
  defaultHidden?: boolean;
};

/**
 * A pre-sampled reference curve given as raw (frequency, dB) points rather than bands —
 * e.g. AutoEq's ideal correction, which isn't a biquad cascade. Drawn as a thin dotted
 * line so it reads as context the fitted curve is chasing, not another EQ layer.
 */
export type RefCurve = {
  id: string;
  points: { f: number; db: number }[];
  color: string;
  label: string;
  defaultHidden?: boolean;
  /** What the curve is, for its legend chip's tooltip — room for more than the short label. */
  hint?: string;
  /** Draw as a solid curve, like a band series, instead of thin dotted context — for a curve that
   *  is itself the subject (the export dialog's graphic-EQ preview, which has points, not bands). */
  solid?: boolean;
};

/** The filter chain's phase response, drawn on a **secondary right axis** (degrees) — a
 *  Bode-style overlay, off by default. Computed from bands, so it tracks live edits. */
export type PhaseCurve = { id: string; bands: Band[]; color: string; label: string; defaultHidden?: boolean };
/** The phase overlay's colour, wherever a chart shows one. */
export const PHASE_COLOR = "#f59e0b";

/** A live loopback-FFT spectrum snapshot — log-frequency magnitude bins, in dB (relative), plus
 *  the endpoint's silence flag (`signal`, same test as the meter's): during silence the backend
 *  sweeps `db` down to the floor, and SpectrumScope blanks its beam on `signal` rather than
 *  painting that sweep into its phosphor trail (this chart's own backdrop keeps drawing it — the
 *  gentle fade-away is the intended look here). The capture is the post-EQ output; the chart draws
 *  the **pre-filter** (source) view by removing the applied filter response per bin (see
 *  `eqBands`), so it reads against the EQ curve as "what's coming in" rather than the
 *  already-corrected output. `peak_db` is one-to-one with `db`, but reports the true
 *  linear-FFT level (max within the bin's span) instead of `db`'s Gaussian-weighted density
 *  average — the shape to draw vs. the number to read off a peak or the cursor, see
 *  SpectrumScope.tsx's `pScratch` for why the two disagree on purpose. `peaks` is separate again:
 *  already-resolved (Hz, dB) spectral peaks found backend-side on the raw linear spectrum
 *  (`cageq-monitor::find_peaks`) — SpectrumScope's own readout/markers, not drawn here. `db_lin`/
 *  `peak_db_lin` are `db`/`peak_db`'s exact counterparts on a linear (constant-Hz) frequency axis
 *  instead of log — SpectrumScope's own optional linear-axis mode; this chart never reads them,
 *  always drawing log (the right axis for an EQ curve). `db_raw`/`db_lin_raw` are `db`/`db_lin`
 *  before the density-normalization fix (see `SpectrumUpdate::db_raw`'s own Rust doc) — reads pink
 *  noise flat and a swept tone undiluted instead of `db`'s density-correct (but tone-drooping)
 *  reading; this chart's own Tilt toggle (`SpecParams.tilt`, independent of SpectrumScope's) picks
 *  `db_raw` over `db` for its RTA and K-weighted modes alike (K-weighted layers a curve on top,
 *  see `TiltMode`'s own doc) — `db_lin_raw` stays unused here, same as `db_lin`, since this chart
 *  is always log. */
export type SpectrumData = {
  db: number[];
  peak_db: number[];
  db_raw: number[];
  db_lin: number[];
  peak_db_lin: number[];
  db_lin_raw: number[];
  /** The refined frequency of each bin's `peak_db` / `peak_db_lin` level — see peakSnap.ts. */
  peak_hz: number[];
  peak_hz_lin: number[];
  signal: boolean;
  f_min: number;
  f_max: number;
  peaks: { hz: number; db: number }[];
  /** What `peaks` was picked from, loudest first, and the spacing it was picked with — for a
   *  view that repeats the pick on EQ-corrected levels (SpectrumScope's `pickPeaks`). */
  peak_candidates: { hz: number; db: number }[];
  peak_separation_octaves: number;
  /** When the analysis window's last sample is due at the device: 100 ns units of the performance
   *  counter, 0 when unknown — see cageq-monitor's `SpectrumUpdate::t_end` and `spectrumAt`. */
  t_end: number;
};

/** Draggable band handles: X = centre frequency, Y = gain, wheel = Q. A high-pass has no
 *  gain or Q: X only, and the wheel steps its slope. */
export type Nodes = {
  bands: Band[];
  color: string;
  onChange: (index: number, patch: Partial<Band>) => void;
  /** Fired once when a drag finishes (for a final, un-throttled commit). */
  onDragEnd?: () => void;
  /** Double-click empty plot space to create a band there (x → fc, y → gain). */
  onAdd?: (freq_hz: number, gain_db: number) => void;
  /** Double-click a node to remove that band (the symmetric gesture to onAdd). */
  onRemove?: (index: number) => void;
  /** Index of a just-added band to pulse-highlight so the eye catches it. */
  highlightIdx?: number;
  /** Externally highlighted band — the pointer is over its column in the grid, so draw the
   *  node active (enlarged + readout) even though the chart itself isn't being hovered. */
  hoverIdx?: number | null;
  /** Reports which band the chart pointer is over (or dragging) so the grid can echo the
   *  highlight; null when the pointer leaves the handles. */
  onHover?: (index: number | null) => void;
  disabled?: boolean;
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** A phase in degrees folded into [-180°, 180°]. */
const wrapDeg = (v: number) => v - 360 * Math.round(v / 360);


// --- FFT spectrum backdrop: its own tuning set, independent of the level meter's phosphor ---
const SPEC_TOP_DB = 0; // top of the fixed dBFS scale
const SPEC_DYN = 90; // dB shown below the top
// Reference plot height the top-edge stroke's own lineWidth is scaled against — matches the
// component's default `height` prop, same idea as the scope views' REF_SIZE (their own canvases
// just have far more range in practical size than this chart's `height` prop typically does).
const SPEC_STROKE_REF_H = 210;
// Time constant a light exponential smoothing filter applies to the stroke's own Y values only (not
// the wash's) before drawing — see the render effect's own comment for why. Deliberately much
// shorter than the wash's own `tau`: this exists purely to damp small, fast frame-to-frame wobble,
// not to look like a trail — cageq-monitor's own SPEC_TAU_SECS (0.02s) already smooths the backend
// data lightly for responsiveness, and this adds just a bit more on top for the eye specifically.
const STROKE_SMOOTH_TAU = 0.05;
// The ambient wash fill under the curve and the line on top have a Glow each (`glowFill`, `glowLine`,
// see SpecParams): the fill's is a flat (not gradient) alpha, see the backdrop effect's own comment
// for why this stopped being a position-graded gradient at all.
// The stroke deliberately does NOT use the wash's tinted-toward-neutral [r,g,b] (see SPEC_NEUTRAL
// below) — it uses the raw theme accent directly. First tried sharing the wash's colour with only a
// higher alpha (an explicit SPEC_STROKE_BOOST multiplier) — reported live as looking more opaque but
// never actually brighter, at any boost value, which is the correct outcome for the wrong fix: alpha
// only controls how much of a colour shows over the canvas underneath, it can never make that colour
// itself lighter than its own RGB values. The wash only reads as bright, saturated, near-white
// because *many frames* of additive accumulation keep summing that dim base colour toward the 1.0
// clamp — a single-pass stroke has no such stacking to lean on, so it needs to start from a colour
// that's already bright on its own, not a dim one boosted by opacity alone.
// The glow's neutral base before tinting toward the accent — fixed, not the theme's own text
// colour (`--fg`, which is near-black in light mode and near-white in dark mode). Tinting a
// near-white base toward the accent in dark mode, then compositing that over a dark backdrop
// through many overlapping stamped layers, overshoots badly (light-on-dark alpha blending
// accumulates brighter than dark-on-light in gamma-encoded sRGB space) — a flat SPEC_DARK_SCALE
// multiplier tried to compensate for exactly this, but needed constant re-tuning as the renderer's
// own layering changed, and the result is a wash from white toward the accent instead of the
// intended dim colour hint. Just always using the same (light-theme) base sidesteps the asymmetry
// instead of correcting for it — same tone, same visual weight in both themes.
const SPEC_NEUTRAL: [number, number, number] = [15, 15, 15]; // light mode's --fg (#0f0f0f)
const SPEC_TINT = 0.63; // blend the accent this far into the neutral glow — a hint of colour, not a rival to the curves
// Reference cadence the wash fill's own alpha (glowFill) is calibrated against — matches
// cageq-monitor's SPECTRUM_INTERVAL (~60 Hz). The backdrop effect below redraws every animation
// frame rather than only when a new payload lands (fixed a `punch`-exposed flicker — see its own
// comment), which injects the fill's ink far more often than this was tuned against on any display
// faster than SPEC_UPDATE_HZ — corrected via commit()'s `doseMult` (a further multiplier on its own
// dose math, in the shader's float precision — deliberately NOT a `ctx.globalAlpha` scale on the
// fill itself: that's an 8-bit canvas op, and a low globalAlpha on a smooth gradient visibly
// dithered in this WebView2 build, Chromium/Skia's own anti-banding dither made visible by pushing
// an already-smooth low-alpha gradient into a handful of 8-bit levels).
//
// `doseMult` must be `SPEC_UPDATE_HZ / DOSE_REF_FPS` — a plain constant, NOT scaled by `dt` again.
// First attempt used `dt * SPEC_UPDATE_HZ` and reintroduced refresh-rate-dependent brightness, just
// inverted (brighter at LOW Hz this time): commit()'s own `dt/DOSE_REF_DT` already fully corrects
// for render rate on its own (that's its entire purpose), so multiplying in a SECOND `dt`-dependent
// term made the total dose scale as dt² instead of being rate-independent — overcorrecting at high
// Hz, undercorrecting at low Hz. The fix restores exactly one power of `dt` (the one `uDose` already
// contributes): with a fixed `doseMult`, total dose-per-second at any display rate F works out to
// F × glowFill × (dt/DOSE_REF_DT) × doseMult, and since dt ≈ 1/F this reduces to a constant
// (glowFill × doseMult / DOSE_REF_DT) with no F left in it at all — confirmed algebraically at
// 60/120/240 Hz before landing, not just eyeballed on one machine.
const SPEC_UPDATE_HZ = 60;
const SPEC_DOSE_MULT = SPEC_UPDATE_HZ / DOSE_REF_FPS;
// Trail/Glow orthogonality (same fix, same reasoning, as Vectorscope/TimeScope/Meter/SpectrumScope
// — see any of theirs for the fuller derivation): at steady state, accumulated brightness scales
// with `glowFill * tau`, so lengthening the trail silently brightens a dwelling signal even with
// glowFill untouched. Folding `TAU_REF/tau` into the dose cancels that, anchored at a real 100 ms
// for the same reason the scope views are: it reads as "glowFill units per 100 ms of persistence",
// physically meaningful rather than tied to any one view's own default trailTau.
//
// This backdrop was deliberately left OUT of that fix when the others got it (see git history):
// it ran phosphor.ts's `over` blend with a `punch` dial (0 = converges on its own colour, never
// blooms; 1 = mathematically identical to `add`, see phosphor.ts's own doc) rather than plain
// `add`, and the orthogonality formula only holds for `add` — `over`'s self-limiting discount stays
// dose-dependent even at punch=0, so it doesn't cancel the same way. Once the *meter* proved a
// plain `add` accumulator could be tuned to resist blowout on real program material without any
// self-limiting compromise, the same approach became worth trying here — `punch` is gone entirely
// now, this always runs `add` (see the backdrop effect below), and it's on the same footing as
// every other view. Confirmed punch=1 (already mathematically ≡ add) as a live baseline first, so
// this switch changes nothing about what's on screen except now being reachable through Trail/Glow
// like everywhere else.
const TAU_REF = 0.1;

/** Live-tunable trail/glow — a gear-icon panel (like the scope views' `.vs-tuning`) rather than
 *  fixed constants, specifically so `tau` can be re-tuned without a recompile: it's re-tuned often
 *  because it has no principled "correct" value — changes to how *smoothed* the incoming data
 *  already is (e.g. cageq-monitor's SPEC_TAU_SECS) directly change how this reads even though
 *  nothing here moved. The glows ride along for the same reason a trail-length re-tune usually wants
 *  a brightness re-tune alongside it. `glowFill` is what the current spectrum deposits in the
 *  phosphor, so with Saturation it sets how the current window stands against its fading history;
 *  `glowLine` is the line's own opacity, off the accumulator. `tau` is a genuine
 *  time-constant (seconds), same meaning as every other trailTau in the app — see the backdrop
 *  effect's doc comment for why this used to be `fade`, a flat inverted-direction per-event alpha
 *  with no time-base, and no longer is.
 *
 *  `undistort` shares the scope views' own meaning (see `preampDb`'s own doc for what it actually
 *  undoes) — a live toggle rather than always-on, for the same reason SpectrumScope's own copy of
 *  this switch is: sometimes the *post-EQ* shape is what's actually wanted on screen (comparing the
 *  backdrop directly against the curve drawn over it, not the reconstructed source underneath it).
 *
 *  `tilt` is this chart's own copy of SpectrumScope's identically-named switch — same `TiltMode`
 *  (`kWeighting.ts`, off/RTA/K-weighted), but a genuinely independent setting, own storage key
 *  (`cageq-eqchart-spec-params`, same key this whole `SpecParams` bundle already persists under) —
 *  the two views suit different defaults/use cases (this backdrop is read against a static EQ
 *  curve, closer to a conventional RTA; SpectrumScope's is read against itself over time), so
 *  toggling one was never meant to move the other. */
type SpecParams = {
  tau: number;
  tail: number;
  glowLine: number;
  glowFill: number;
  saturation: number; // the phosphor's saturation (phosphor.ts's setTone) — 0 = linear
  contrast: number; // the display response, intensity^contrast (phosphor.ts's setTone) — 1 = linear
  headroom: number; // how far past the display's white the phosphor saturates (phosphor.ts's setTone) — 1 = at white
  undistort: boolean;
  tilt: TiltMode;
};
// Tuned live, on linear light (PhosphorOptions' `linearLight`) with the fill and line's own glows:
// the current window stands out against a long, soft fade of its recent peaks.
const SPEC_DEFAULTS: SpecParams = { tau: 1.5, tail: 6, glowLine: 0.9, glowFill: 0.16, saturation: 2, contrast: 2.2, headroom: 1.8, undistort: true, tilt: "rta" };
/** Version 1: the one `glowBase` split into `glowLine` and `glowFill`, at the ratio it drew them. */
const SPEC_PARAMS_MIGRATION: ParamsMigration = {
  version: 1,
  migrate: (stored) => (typeof stored.glowBase === "number" ? { ...stored, glowLine: stored.glowBase, glowFill: stored.glowBase * 0.5 } : stored),
};

const GRID_HZ = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const F_MIN = 20;
const F_MAX = 20000;
/** The plot rect's top/bottom inset, as a fraction of `height`. Exported so App.tsx's meter-bar
 *  alignment (`plotBox`) and NerdCharts.tsx's `ImpulseChart` derive the same number EqChart's own
 *  PAD uses instead of each carrying a second copy that can silently go stale.
 *
 *  Zero — EqChart's own PAD.t/b (and l/r) dropped to 0 too: curves, gridlines, and the spectrum
 *  backdrop all draw across the full box now, no inset. Keeping the backdrop's own canvas element
 *  in sync with a nonzero inset (whether baked into its draw coordinates or into its own element
 *  size/position) kept drifting out of agreement with the SVG's identically-intended inset,
 *  reported live as the backdrop visibly overshooting the curve's own padded edges (unambiguous
 *  with a pure test tone at 20 Hz/20 kHz) — zero removes the thing that had to stay in sync. */
export const EQ_V_INSET_FRAC = 0;
// Reference curves (measured raw / target) only count toward the Y auto-scale up to this
// frequency: they diverge sharply in the top octaves (measurement noise + treble roll-off),
// which would otherwise blow the scale out to ±24 dB. Still drawn full-range (then clipped).
const RANGE_F_MAX = 12000;
const fmtHz = (f: number) => (f >= 1000 ? `${f / 1000}k` : `${f}`);
// Plain cool white, not an accent colour — a reading tool, not a curve, same reasoning as
// SpectrumScope's identically-named constant.
const CURSOR_LINE_COLOR = "rgba(230,240,255,0.55)";

/** The backend's window-size range for the loopback spectrum analyzer — mirrors cageq-monitor's
 *  `BASE_FFT_SIZE`/`MAX_FFT_SIZE`/`FFT_SIZE_STEP` by value (see those constants' own docs for the
 *  resolution/smearing tradeoff a longer window buys, and why the step is 256 rather than 1). The
 *  window is stepless in that range — it used to be three fixed tiers (8192/16384/32768, all still
 *  valid values, so a saved setting keeps meaning the same thing). The one shared place both this
 *  chart's and SpectrumScope's window-size sliders get their range from, and the values
 *  `App.tsx`'s `specFftSize` state/the `set_spectrum_fft_size` invoke actually send. */
export const SPEC_FFT_MIN = 8192;
export const SPEC_FFT_MAX = 32768;
export const SPEC_FFT_STEP = 256;
/** Window size for a fresh install (nothing stored yet): 240 ms at 48 kHz, on the step grid. A bit
 *  above the minimum to calm the spectrum down — each update averages over a longer stretch of
 *  audio, at the same update rate. Not for resolution: zero-padding already resolves the minimum
 *  window finely enough for music, which rarely has closely spaced low fundamentals. */
export const SPEC_FFT_DEFAULT = 11520;
/** Clamp + snap a window size to the slider's grid — the same rule as the backend's
 *  `snap_fft_size`, so a stored/unset/garbage value always lands on a size the backend would
 *  accept unchanged. (`Math.round` and the backend's `(x + step/2) / step` agree on ties.) */
export function snapFftSize(v: number | undefined): number {
  const n = v !== undefined && Number.isFinite(v) ? v : SPEC_FFT_MIN;
  const clamped = Math.min(SPEC_FFT_MAX, Math.max(SPEC_FFT_MIN, n));
  return Math.round(clamped / SPEC_FFT_STEP) * SPEC_FFT_STEP;
}

/** The window-size slider row, shared by this chart's and SpectrumScope's tuning panels. The
 *  readout is the window's real duration on the current device (`fftWindowMs`), not a fixed
 *  samples/48 kHz — the slider value is in base-rate samples, and the same value lasts 186 ms at
 *  44.1 kHz but 171 ms at 48. Display only: the window itself is unchanged. Linear in window
 *  length: the step is fixed in samples. Under it, smaller, the frequency resolution that
 *  duration buys, so both sides of the time/frequency trade-off move together as it is tuned. */
export function FftSizeRow({ fftSize, sampleRate, onChange }: { fftSize?: number; sampleRate?: number; onChange: (v: number) => void }) {
  const { t } = useTranslation();
  const size = snapFftSize(fftSize);
  const ms = fftWindowMs(size, sampleRate);
  // The other side of the trade-off: the Hann window's -6 dB main-lobe width, 2 bins of the
  // unpadded window (2/T). Two equal tones closer than this merge into one peak; zero-padding
  // interpolates the trace but doesn't narrow it.
  const hz = 2000 / ms;
  return (
    <label className="vs-tune-row vs-tune-fft" title={t("scope.fftSizeHint")}>
      <span className="vs-tune-label">{t("scope.fftSize")}</span>
      <input
        name="fft-size"
        type="range"
        min={SPEC_FFT_MIN}
        max={SPEC_FFT_MAX}
        step={SPEC_FFT_STEP}
        value={size}
        onChange={(e) => onChange(snapFftSize(Number(e.currentTarget.value)))}
      />
      <b>
        {Math.round(ms)} ms
        <small>{hz < 10 ? hz.toFixed(1) : Math.round(hz)} Hz</small>
      </b>
    </label>
  );
}

export function EqChart({
  model,
  series,
  markers = [],
  refs = [],
  phase,
  nodes,
  spectrumRef,
  fftSize,
  onFftSizeChange,
  eqBands,
  preampDb = 0,
  sampleRate,
  legendHost,
  minSpan,
  onFreqSweep,
  onFreqSweepEnd,
  height = 210,
  screen = false,
}: {
  series: Series[];
  markers?: Marker[];
  refs?: RefCurve[];
  phase?: PhaseCurve;
  nodes?: Nodes;
  /** Force the dark `.eq-chart-screen` instrument-screen backdrop even without `spectrumRef` —
   *  for a caller that wants the same on-tube, accent-coloured axis treatment (readable in both
   *  themes, see `.eq-chart-screen`'s own CSS doc) but has no live spectrum and no use for the
   *  spectrum-tuning gear (that stays gated on `spectrumRef` alone, unaffected by this prop) —
   *  e.g. a static bands-only preview chart in a dialog. The main chart doesn't need this: it
   *  always has a `spectrumRef`, which already implies the screen. */
  screen?: boolean;
  /** Floor for the symmetric Y range (± dB). Lets the caller keep the scale stable across a slot
   *  switch (e.g. the larger of both slots' ranges in Comparison mode) instead of rescaling. */
  minSpan?: number;
  /** Live loopback-FFT spectrum drawn as a backdrop on the log-Hz axis, own scale. A ref (not a
   *  value prop): the caller updates it at up to ~60 fps without triggering a React re-render —
   *  the canvas effect below owns its own rAF loop and reads the ref directly, the same pattern
   *  Vectorscope uses for its sample stream. */
  spectrumRef?: RefObject<SpectrumData | null>;
  /** The backend's analysis window size for the (one, shared) loopback spectrum — one of
   *  `SPEC_FFT_MIN..SPEC_FFT_MAX`, same setting SpectrumScope's tune panel exposes, App.tsx-owned since it's
   *  backend-side and global to the one running monitor (see that component's identically-named
   *  props for the full doc — changing it live-reconfigures the running `Spectrum`, no monitor
   *  restart). Both views' sliders just read/write this one shared value, since there's only ever
   *  one backend Spectrum active at a time regardless of which view happens to be on screen. */
  fftSize?: number;
  onFftSizeChange?: (v: number) => void;
  /** The applied filter cascade (AutoEq fit + custom). Its magnitude response is removed from
   *  the post-EQ capture per bin so the backdrop shows the **pre-filter** source spectrum. */
  eqBands?: Band[];
  /** The loudness-match preamp (dB) applied alongside `eqBands` — also removed from the
   *  backdrop, same as Vectorscope/TimeScope's undistort, so it reconstructs the actual *input*
   *  signal rather than just undoing the filter shape and leaving the preamp's level offset in.
   *  Applies even when `eqBands` is empty (Dry still carries this gain). */
  preampDb?: number;
  /** The real device sample rate, when known (App.tsx's own live-tracked value — never the
   *  cageq-monitor loopback pipeline's internal analysis cap, see its own doc). A biquad's
   *  frequency response genuinely depends on fs via the bilinear transform, and every curve/
   *  correction this component draws (the main EQ curve, phase, the spectrum-backdrop
   *  undistort, the hover-cursor readout) used to silently assume `biquad.ts`'s default 48 kHz
   *  regardless of the device's real rate — negligible for a low-frequency band, real and
   *  visible for anything up near Nyquist on a device that isn't exactly 48 kHz (44.1, 88.2,
   *  96, or anything higher). Falls back to that same default only when genuinely unknown
   *  (e.g. before the meter/monitor has reported one). */
  sampleRate?: number;
  /** The model every curve here is realised in — the *effective* one the core reports
   *  (`ApplyResult.model`), never the user's preference: on a backend that cannot honour it,
   *  a matched preference still plays RBJ, and drawing anything else would lie. */
  model: ResponseModel;
  /** If given, the legend renders (via portal) into this element instead of inline — used to
   *  place it full-width below the chart+meters row so long labels have room. */
  legendHost?: HTMLElement | null;
  /** "Frequency finder" — hold the middle mouse button anywhere on the chart to audition a
   *  temporary, high-Q bandpass swept live to the cursor's frequency (by ear, without needing an
   *  existing band the way isolate/solo do), releasing reverts to the normal cascade.
   *  Called repeatedly with the current frequency (once on press, then again on every move while
   *  held) — the caller (App.tsx) owns the actual audio side-effect and start/end distinction, the
   *  same way `nodes.onChange` owns what a node drag actually does; this component only reports
   *  gesture + frequency. */
  onFreqSweep?: (freqHz: number) => void;
  /** Middle mouse button released (or the gesture was cancelled) — restore the normal cascade. */
  onFreqSweepEnd?: () => void;
  height?: number;
}) {
  const { t } = useTranslation();
  const W = 720;
  const H = height;
  const svgRef = useRef<SVGSVGElement>(null);
  const specCanvasRef = useRef<HTMLCanvasElement>(null); // phosphor spectrum backdrop (imperative)
  // The top-edge stroke's own layer — cleared and fully redrawn every frame instead of running
  // through the phosphor accumulator (see the render effect's own comment for why).
  const specStrokeRef = useRef<HTMLCanvasElement>(null);
  // Both backdrop canvases at their on-screen size in device pixels, like the scope views' (and
  // DPR-capped the same way), so the wash and its edge stay sharp at any window size. They used to
  // be W×H (the SVG's viewBox) and CSS-stretched: a bitmap upscale, ~3.75x at full screen, which
  // left the edge stroke visibly soft. The render loop maps its viewBox coordinates onto them.
  const [specRes, setSpecRes] = useState<[number, number]>([W, H]);
  useEffect(() => {
    const el = specCanvasRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(r.width * dpr));
      const h = Math.max(1, Math.round(r.height * dpr));
      setSpecRes((p) => (p[0] === w && p[1] === h ? p : [w, h]));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // Also on a zoom change, which resizes the box on screen without firing the observer (appZoom.ts).
    window.addEventListener(APP_ZOOM_EVENT, measure);
    measure();
    return () => {
      ro.disconnect();
      window.removeEventListener(APP_ZOOM_EVENT, measure);
    };
  }, []);
  // Hover cursor: the fraction (0..1) of the plot's own width the mouse is over, or `null` when
  // not hovering — same pattern as SpectrumScope's identically-named ref (see that file's own doc
  // for why this is a ref written by the pointer handlers and read once per frame, not React state).
  const hoverRef = useRef<number | null>(null);
  // Whether the middle-mouse "frequency finder" gesture (onFreqSweep) is currently held — gates
  // pointermove so it only reports a frequency while actually sweeping, not on every ordinary hover
  // (pointer capture, below, keeps events routed here even if the cursor leaves the SVG mid-drag,
  // but doesn't by itself restrict *when* pointermove fires).
  const sweepingRef = useRef(false);
  // The cursor readout's own DOM — a self-contained overlay inside `.eq-chart` (same `.ss-cursor`
  // pattern SpectrumScope uses: position via `left`% + opacity, both written imperatively from the
  // rAF loop below, not React state — see that component's own doc for why). Local to EqChart
  // (not a prop) since the readout lives inside the chart itself, not somewhere the caller places.
  const cursorElRef = useRef<HTMLDivElement | null>(null);
  const cursorHzRef = useRef<HTMLSpanElement | null>(null);
  const cursorDbRef = useRef<HTMLSpanElement | null>(null);
  const cursorHintRef = useRef<HTMLSpanElement | null>(null); // the faint "⇧": Shift would snap here
  const { params: specParams, setParams: setSpecParams, saveAsDefault: saveSpecDefault, resetToFactory: resetSpecFactory } = useTunableParams(
    "cageq-eqchart-spec-params",
    SPEC_DEFAULTS,
    SPEC_PARAMS_MIGRATION,
  );
  const [specTuning, setSpecTuning] = useState(false);
  const clipId = useId(); // clips the plotted curves to the plot rect (see refPaths)
  // Manual double-click detection from bubbled `click` events. The native `dblclick` is
  // unreliable here: pointer-capture/preventDefault on a node disrupts its synthesis, and on
  // empty space the two clicks often land on *different* thin children (a gridline vs a
  // curve), so the browser fires no dblclick at all. Bubbled clicks always reach the SVG.
  // Records the previous click's time, *screen* position (so the tolerance is a real pixel
  // distance regardless of how wide the 720-unit viewBox is drawn), and what it was over
  // (node index or null) — the second click must match to count as that gesture's double.
  const lastTap = useRef<{ t: number; x: number; y: number; overIdx: number | null } | null>(null);
  const DBL_MS = 450;
  const DBL_DIST = 16; // screen px — did the pointer barely move between the two clicks?
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  // A tilt's node drags its slope *relatively*: where the press landed (dB on the axis) and the
  // slope then. Its node sits on 0 dB at the pivot, which has no gain to follow the pointer to.
  const tiltDrag = useRef<{ db: number; slope: number } | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  // Legend visibility: `overrides` holds only ids the user has clicked; everything else
  // falls back to its `defaultHidden` prop (so opt-in "nerd" layers start off, and a fresh
  // series obeys its default). Absent from both = visible.
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const defaultHidden = useMemo(() => {
    const m: Record<string, boolean> = {};
    for (const s of series) if (s.defaultHidden) m[s.id] = true;
    for (const r of refs) if (r.defaultHidden) m[r.id] = true;
    for (const mk of markers) if (mk.defaultHidden) m[mk.id] = true;
    if (phase?.defaultHidden) m[phase.id] = true;
    return m;
  }, [series, refs, markers, phase]);
  const isHidden = (id: string) => (id in overrides ? overrides[id] : defaultHidden[id] === true);
  const toggle = (id: string) => setOverrides((o) => ({ ...o, [id]: !isHidden(id) }));

  const phaseOn = !!phase && !isHidden(phase.id);
  // No margin at all — curves, gridlines, and the spectrum backdrop all draw across the *full*
  // W×H box, same as SpectrumScope's own full-bleed convention. Was a nonzero inset (PAD.l/r a
  // fixed 10px, PAD.t/b EQ_V_INSET_FRAC*H), specifically to keep on-tube axis labels from being
  // clipped at the edge — dropped because keeping the backdrop's own canvas element in sync with
  // that inset (whether baked into its draw coordinates or into its own element size/position)
  // kept drifting out of agreement with the SVG's identically-intended inset, reported live as the
  // backdrop visibly overshooting the curve's own padded edges (unambiguous with a pure test tone
  // at 20 Hz/20 kHz). Zero removes the thing that had to be kept in sync at all.
  const PAD = { l: 0, r: 0, t: 0, b: 0 };

  const { freqs, curves, yMin, yMax, step } = useMemo(() => {
    const freqs = logGrid(480, F_MIN, F_MAX);
    const curves = series.map((s) => composedCurveDb(s.bands, freqs, model, sampleRate));
    let lo = 0;
    let hi = 0;
    // Auto-range over visible curves and visible marker gains only (hiding a spiky layer
    // lets the rest breathe). The user's own EQ (series) and the fit (markers) use the full
    // range — a deliberate HF boost should be visible. Reference curves (measured raw /
    // target), though, diverge noisily in the top octaves, so those only count up to
    // RANGE_F_MAX; the rest of each ref is still drawn, just clipped to the frame. A series
    // marked `excludeFromScale` is skipped here entirely, same idea for a different reason (see
    // that field's doc) — still drawn, just not allowed to set the axis.
    series.forEach((s, i) => {
      if (isHidden(s.id) || s.excludeFromScale) return;
      const floorHz = highPassFc(s.bands); // a high-pass's stopband doesn't set the scale
      curves[i].forEach((v, k) => {
        if (freqs[k] < floorHz) return;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      });
    });
    for (const m of markers) {
      if (isHidden(m.id)) continue;
      for (const b of m.bands) {
        if (b.gain_db < lo) lo = b.gain_db;
        if (b.gain_db > hi) hi = b.gain_db;
      }
    }
    for (const rc of refs) {
      if (isHidden(rc.id)) continue;
      for (const p of rc.points) {
        if (p.f > RANGE_F_MAX) continue;
        if (p.db < lo) lo = p.db;
        if (p.db > hi) hi = p.db;
      }
    }
    // Symmetric range with a sane floor so a flat curve isn't wildly zoomed. `minSpan` (if given)
    // holds the scale steady across a slot switch — never smaller than what the caller asked for.
    const span = Math.max(6, minSpan ?? 0, Math.ceil(Math.max(Math.abs(lo), Math.abs(hi)) + 1));
    const step = span <= 9 ? 3 : span <= 18 ? 6 : 12;
    return { freqs, curves, yMin: -span, yMax: span, step };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series, markers, refs, overrides, defaultHidden, minSpan, sampleRate, model]);

  // Phase curve on the secondary axis (computed on the same freq grid). Drawn wrapped to ±180°,
  // the usual way: a high-pass adds up to 180° per section towards DC (a 48 dB/oct one at 20 Hz
  // reaches ~360° at the chart's edge), and following that unwrapped would rescale the axis until
  // the correction's own ±10-30° is a flat line. Its degrees range is symmetric and snapped to
  // 45°, so a curve that never wraps keeps its zoomed axis; one that does caps at ±180°.
  // `phaseCurve` stays unwrapped — `phasePath` needs it to find where each wrap happens.
  const { phaseCurve, phaseRange } = useMemo(() => {
    if (!phase) return { phaseCurve: null as Float64Array | null, phaseRange: 90 };
    const p = phaseDeg(phase.bands, freqs, model, sampleRate);
    let m = 45;
    for (const v of p) m = Math.max(m, Math.abs(wrapDeg(v)));
    return { phaseCurve: p, phaseRange: Math.min(180, Math.ceil(m / 45) * 45) };
  }, [phase, freqs, sampleRate, model]);

  const lnMin = Math.log(F_MIN);
  const lnSpan = Math.log(F_MAX) - lnMin;
  const x = (f: number) => PAD.l + ((Math.log(f) - lnMin) / lnSpan) * (W - PAD.l - PAD.r);
  const y = (db: number) => PAD.t + ((yMax - db) / (yMax - yMin)) * (H - PAD.t - PAD.b);
  const yPhase = (deg: number) => PAD.t + ((phaseRange - deg) / (2 * phaseRange)) * (H - PAD.t - PAD.b);
  // Inverse scales, for turning a pointer position back into (frequency, gain).
  const invX = (vx: number) => Math.exp(lnMin + ((vx - PAD.l) / (W - PAD.l - PAD.r)) * lnSpan);
  const invY = (vy: number) => yMax - ((vy - PAD.t) / (H - PAD.t - PAD.b)) * (yMax - yMin);

  /** Pointer client coords -> viewBox coords (the SVG scales to its container). */
  const toViewBox = (clientX: number, clientY: number) => {
    const r = svgRef.current!.getBoundingClientRect();
    return { vx: ((clientX - r.left) / r.width) * W, vy: ((clientY - r.top) / r.height) * H };
  };

  // Q on the wheel. Registered natively with { passive: false } because React's
  // synthetic wheel handler can't preventDefault — without it the page scrolls too.
  useEffect(() => {
    const el = svgRef.current;
    if (!el || !nodes || nodes.disabled) return;
    const onWheel = (e: WheelEvent) => {
      if (hoverIdx == null) return;
      e.preventDefault();
      const band = nodes.bands[hoverIdx];
      if (!band) return;
      if (band.kind === "HighPass") {
        // No Q to set on a Butterworth high-pass; the wheel steps its slope instead (up = steeper).
        const i = HP_SLOPES.indexOf((band.slope ?? 24) as (typeof HP_SLOPES)[number]);
        const next = HP_SLOPES[clamp(i + (e.deltaY > 0 ? -1 : 1), 0, HP_SLOPES.length - 1)];
        if (next !== band.slope) nodes.onChange(hoverIdx, { slope: next });
        return;
      }
      if (band.kind === "Tilt") {
        // No Q either; the wheel steps the slope (up = steeper rise to the treble).
        const next = clamp(band.gain_db + (e.deltaY > 0 ? -0.1 : 0.1), -TILT_MAX_SLOPE, TILT_MAX_SLOPE);
        nodes.onChange(hoverIdx, { gain_db: Math.round(next * 100) / 100 });
        return;
      }
      const factor = e.deltaY > 0 ? 1 / 1.12 : 1.12;
      nodes.onChange(hoverIdx, { q: Math.round(clamp(band.q * factor, 0.1, 20) * 100) / 100 });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [nodes, hoverIdx]);

  // Report the hovered (or dragged) node up so the grid can highlight the matching band —
  // the reverse direction arrives via nodes.hoverIdx. Driven off internal state (not the
  // enter/leave handlers directly) so the leave→enter ordering between adjacent nodes can't
  // leave a stale value; the drag index wins so the link holds even if a fast drag outruns
  // the pointer leaving the circle.
  useEffect(() => {
    nodes?.onHover?.(dragIdx ?? hoverIdx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoverIdx, dragIdx]);

  const paths = useMemo(
    () =>
      curves.map((curve) => {
        let d = "";
        for (let i = 0; i < freqs.length; i++) {
          d += `${i ? "L" : "M"}${x(freqs[i]).toFixed(2)},${y(curve[i]).toFixed(2)}`;
        }
        return d;
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [freqs, curves, yMin, yMax, H],
  );

  // Reference curves come as raw (f, db) points. Use *real* y values (not clamped to the
  // range) and let the SVG clip mask hide the out-of-plot part — clamping would draw a
  // bogus flat line pinned to the top/bottom edge instead of the line exiting the frame.
  const refPaths = refs.map((rc) => {
    let d = "";
    rc.points.forEach((p, i) => {
      const px = x(clamp(p.f, F_MIN, F_MAX));
      const py = y(p.db);
      d += `${i ? "L" : "M"}${px.toFixed(2)},${py.toFixed(2)}`;
    });
    return d;
  });

  const phasePath = useMemo(() => {
    if (!phaseCurve) return "";
    const pt = (px: number, deg: number) => `${px.toFixed(2)},${yPhase(deg).toFixed(2)}`;
    let d = "";
    for (let i = 0; i < freqs.length; i++) {
      const u = phaseCurve[i];
      const px = x(freqs[i]);
      if (i > 0) {
        // Crossing a wrap: run the line out to the axis edge where the unwrapped curve passes
        // ±180°, and pick it up again at the opposite edge — a break, not a full-height stroke
        // across the plot, which is what joining the two wrapped points would draw.
        const u0 = phaseCurve[i - 1];
        const k0 = Math.round(u0 / 360);
        const k1 = Math.round(u / 360);
        if (k0 !== k1) {
          const up = k1 > k0;
          const edge = 360 * Math.min(k0, k1) + 180; // the unwrapped value at the crossing
          const px0 = x(freqs[i - 1]);
          const xc = px0 + ((px - px0) * (edge - u0)) / (u - u0);
          d += `L${pt(xc, up ? 180 : -180)}M${pt(xc, up ? -180 : 180)}`;
        }
      }
      d += `${i ? "L" : "M"}${pt(px, wrapDeg(u))}`;
    }
    return d;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseCurve, freqs, phaseRange, PAD.r, H]);

  const dbTicks: number[] = [];
  for (let v = -Math.floor(yMax / step) * step; v <= yMax; v += step) dbTicks.push(v);

  // Phase tick labels — deliberately never at ±phaseRange itself. `yPhase` maps that value to
  // exactly y=0/H (the plot's own top/bottom edge, PAD being zero everywhere in this chart), so
  // a label there has no room for its own glyph height and clips against the edge — reported
  // live as the ±45° label (phaseRange's minimum snap, hence the most common value) being cut
  // off. The `< phaseRange` bound (not `<=`) is what actually fixes it, for any phaseRange: the
  // outermost printed tick always sits one step short of the true edge, same idea as an
  // oscilloscope graticule whose outermost division carries no printed number. Coarser than the
  // dB axis's own step scaling would allow the same 45°-multiple to fall exactly on the boundary
  // again (e.g. a 45° step at phaseRange=90); 30° avoids that for the common 45°/90° ranges and
  // still reads cleanly, coarsening only once the range is wide enough that 30° would crowd it.
  const phaseStep = phaseRange <= 90 ? 30 : phaseRange <= 180 ? 45 : 90;
  const phasePosTicks: number[] = [];
  for (let v = 0; v < phaseRange; v += phaseStep) phasePosTicks.push(v);
  const phaseTicks = [...phasePosTicks.slice(1).reverse().map((v) => -v), ...phasePosTicks];

  // Legend rows: every series, then reference curves, phase, then markers, in draw order.
  type LegendStyle = "solid" | "dashed" | "dotted" | "diamond";
  const legend: { id: string; color: string; label: string; style: LegendStyle; hint?: string }[] = [
    ...series.map((s) => ({ id: s.id, color: s.color, label: s.label, style: (s.muted ? "dashed" : "solid") as LegendStyle })),
    ...refs.map((rc) => ({ id: rc.id, color: rc.color, label: rc.label, style: (rc.solid ? "solid" : "dotted") as LegendStyle, hint: rc.hint })),
    ...(phase ? [{ id: phase.id, color: phase.color, label: phase.label, style: "dashed" as LegendStyle }] : []),
    ...markers.map((m) => ({ id: m.id, color: m.color, label: m.label, style: "diamond" as LegendStyle })),
  ];

  // Phosphor spectrum backdrop: fade the whole canvas a touch, then paint the current spectrum as
  // one column per FFT bin with a bright-at-the-floor gradient. Fade + repaint = persistence — a
  // moving resonance leaves a glowing decaying trail and sustained energy stays lit — the same
  // idea as the level meter, one bar per bin. Imperative, so the SVG doesn't re-render at the
  // spectrum rate. Kept dim (neutral theme colour with a hint of accent tinted in), so it reads
  // as a backdrop and the coloured EQ curves stay legible on top. X = log-Hz; Y = dBFS.
  //
  // Pre-filter view: the capture is the post-EQ output, so subtract the applied filter response
  // (dB) *and* the preamp at each bin's frequency to recover the actual source spectrum — the
  // resonances the EQ is fighting show where they actually are, not flattened by the correction,
  // and Dry's loudness-match preamp doesn't leave a residual level offset. (VU/LUFS keep the raw
  // post-EQ signal; only this display is un-EQ'd.)
  // Render-time values the rAF loop below needs but can't close over directly — the loop is set up
  // once at mount (like Vectorscope's), so anything from props/render has to come through a ref
  // that's refreshed every render, read fresh each frame.
  const specDrawCtx = useRef({ eqBands, preampDb, sampleRate, model, PAD, H, W, specParams });
  specDrawCtx.current = { eqBands, preampDb, sampleRate, model, PAD, H, W, specParams };
  // The spectrum backdrop. Each received payload is drawn as a smooth curve (traceSmooth, spline.ts)
  // through the bins' own values — filled down to the baseline for a dim ambient wash, then stroked
  // again on top at `glowLine` (see the render loop's own comments for why two layers, and why
  // smoothed rather than a per-bin staircase) — into a scratch canvas handed to the shared phosphor
  // accumulator (phosphor.ts), which owns the decay and the composite — the same machinery, same
  // additive blend, the scope views use.
  //
  // This previously kept its own timestamped stamp ring and redrew the whole trail every frame,
  // because an in-place `destination-out` fade can't reach zero: in 8-bit storage it stalls
  // wherever alpha drops below ~0.5/(1-keep) LSB, and a live-tunable `tau` made that trivial to
  // hit — dialing in a long trail meant dialing in a permanent ghost. That turned out to be a
  // property of the *storage*, not of decay-in-place: the WebGL attempt that seemed to prove
  // otherwise had been writing into UNSIGNED_BYTE textures, so its float shader math was rounded
  // straight back into the same trap. Half-float storage removes it, so the ring, its cutoff and
  // capacity constants, and the per-frame history redraw are all gone.
  //
  useEffect(() => {
    const cv = specCanvasRef.current;
    const strokeCv = specStrokeRef.current;
    const strokeCtx = strokeCv?.getContext("2d");
    if (!cv || !strokeCtx) return;
    // Plain additive, same as every scope view — see TAU_REF's own doc above for why this used to
    // be phosphor.ts's `over` blend instead (a backdrop-specific self-limiting compromise) and why
    // that's no longer needed.
    // Linear light: the wash's light adds and decays as light (see PhosphorOptions).
    const phos = createPhosphor(cv, { linearLight: true });
    if (!phos) return;
    let last = performance.now();
    // Each bin's own (x, top-edge y) — the wash fill draws `yScratch` straight; the stroke draws a
    // separately time-smoothed copy of it (`yStrokeSmooth`, below) instead. Computed once per frame
    // so neither redundantly repeats the correction lookup, matching the scope views' own
    // scratch-buffer pattern (e.g. SpectrumScope's vScratch). Fed straight to `traceSmooth`
    // (spline.ts) — a plain per-bin polyline visibly showed the individual FFT bins as a jagged
    // staircase once the stroke below existed to trace it crisply (reported live), most noticeably
    // in the dense top octaves; this is
    // the exact same fix SpectrumScope's own trace already uses on the identical underlying data.
    let xScratch = new Float64Array(0);
    let yScratch = new Float64Array(0);
    // A second, time-smoothed copy of yScratch's values, used only by the stroke below — see its
    // own comment for why. `NaN` marks "not yet initialized" so the first real frame snaps straight
    // to target instead of animating in from zero.
    let yStrokeSmooth = new Float64Array(0).fill(NaN);
    let strokeSmoothH = 0; // the canvas height yStrokeSmooth's pixel values are for
    // The tessellated wash edge and stroke for the GPU path (see `tessellateSmooth`), and the stroke
    // waiting to be overlaid once `commit()` has presented the frame. Grown, never shrunk.
    let washPts = new Float32Array(0);
    let strokePts = new Float32Array(0);
    let pendingStroke: TraceStroke | null = null;
    // Whether the cursor readout was showing last frame — same one-shot-hide idea SpectrumScope's
    // own `cursorShown` uses, so leaving the tube doesn't need a per-frame DOM write to keep
    // confirming it's still hidden.
    let cursorShown = false;
    // The undoing correction curve (filter response + preamp, dB), retargeted through a
    // `FadingCurve` rather than swapped outright when `eqBands`/`preampDb` change — same fix,
    // same reasoning as SpectrumScope's own `CorrCache`: snapping it the instant the EQ changes
    // draws a one-frame jump in the backdrop that isn't in the real (crossfaded) audio at all,
    // see `apo-switch-artifacts` memory, "NOT a bug". This chart's backdrop is the more useful
    // undistort view for dynamic content (music, not a tone), so the same fix matters more here.
    // Read once: `--accent` has one definition, theme or not, and per frame it was a style lookup and
    // a parse up to 240 times a second.
    const acc = accentRgb(cv);
    // The correction the backdrop undid this frame, per bin, for the cursor's readout to undo the
    // same; null when it undid none.
    let shownCorr: Float64Array | null = null;
    let corrCache: FadingCurve | null = null;
    let lastEqBands: Band[] | undefined;
    let lastPreampDb: number | undefined;
    let lastSampleRate: number | undefined;
    let lastModel: ResponseModel | undefined;

    const frameDue = frameGate(); // the optional frame-rate cap (frameLimit.ts)
    const render = (ts: number) => {
      // The frame's own time — rAF's timestamp put on the refresh grid (frameClock.ts) — not when
      // this callback happened to start: the trace's smoothing and dose step by it.
      const now = frameClock.time(ts);
      if (!frameDue(now)) return;
      const dt = Math.max(0, Math.min(0.1, (now - last) / 1000)); // clamp after a tab-switch stall
      last = now;
      const { eqBands, preampDb, sampleRate, model, PAD: vbPad, H: vbH, W: vbW, specParams } = specDrawCtx.current;
      // Drawn in the canvases' own device pixels (see `specRes`): the viewBox layout, scaled onto
      // them — the same box the SVG stretches to, so the two still line up.
      const W = cv.width;
      const H = cv.height;
      const kx = W / vbW;
      const ky = H / vbH;
      const PAD = { l: vbPad.l * kx, r: vbPad.r * kx, t: vbPad.t * ky, b: vbPad.b * ky };
      if (H !== strokeSmoothH) {
        yStrokeSmooth.fill(NaN); // in pixels: a resize snaps to the new scale, not slews to it
        strokeSmoothH = H;
      }
      // On the playout timeline (`spectrumAt`), like SpectrumScope's; the ref until it has one.
      const spectrum = spectrumRef ? (spectrumAt(now) ?? spectrumRef.current) : null;
      // On the GPU (`fillTrace` for the wash, `overlayStroke` for the edge) unless on the 8-bit
      // fallback, which has no GPU path; then Canvas 2D.
      const ctx = phos.strokeTrace ? null : phos.begin();
      pendingStroke = null;
      // Own layer, cleared and fully redrawn every frame — see the stroke's own comment below for
      // why it doesn't run through the phosphor accumulator like the wash does. Unconditional (not
      // only when `spectrum` is present) so a truly empty frame doesn't leave a stale line sitting
      // on screen forever, the way a non-accumulating layer with nothing decaying it otherwise would.
      strokeCtx.clearRect(0, 0, W, H);

      // Redrawn every animation frame now, not only when a new payload lands: commit()'s own
      // dt-scaled dose (phosphor.ts's DOSE_REF_DT) already keeps the per-second brightness
      // independent of how often this runs, so spreading each update's dose over every frame
      // instead of lumping it into one draw per ~60 Hz spectrum event is dose-neutral — it just
      // stops the lump-then-decay cycle a higher-refresh display was showing as visible flicker
      // (reported live, back when this ran the `over` blend with `punch` above 0 — signal jitter
      // was ruled out since it reproduced against a synthetic pure tone too). Same "gentle
      // fade-away" during silence as before: the backend keeps emitting the same idle-decayed
      // spectrum values: we just redraw whichever one is latest every frame now, instead of only on
      // the frame where the object reference first changed.
      if (spectrum && spectrum.db.length >= 2) {
        const n = spectrum.db.length;
        const lnF0 = Math.log(spectrum.f_min);
        const lnF1 = Math.log(spectrum.f_max);
        const binF = (i: number) => Math.exp(lnF0 + (i / (n - 1)) * (lnF1 - lnF0));
        const fx = (i: number) => PAD.l + ((Math.log(binF(i)) - lnMin) / lnSpan) * (W - PAD.l - PAD.r);
        const plotTop = PAD.t;
        const plotBot = H - PAD.b;
        const sy = (db: number) => plotBot - clamp((db - (SPEC_TOP_DB - SPEC_DYN)) / SPEC_DYN, 0, 1) * (plotBot - plotTop);

        // The EQ response at each bin frequency plus the preamp — both subtracted from the
        // (post-EQ) capture to undo everything applied and recover the actual source. `eqBands` is
        // `undefined` only mid self-test (correction fully off, capture as-is since the EQ is
        // changing under it); empty (Dry — no filters, still the loudness-match preamp) still gets
        // the preamp term. Also gated on the live `undistort` toggle (SpecParams) — same "sometimes
        // the post-EQ shape is what's actually wanted" reasoning SpectrumScope's own switch has.
        const undoing = specParams.undistort && eqBands !== undefined;
        let corr: Float64Array | null = null;
        if (undoing) {
          if (
            corrCache === null ||
            corrCache.to.length !== n ||
            lastEqBands !== eqBands ||
            lastPreampDb !== preampDb ||
            lastSampleRate !== sampleRate ||
            // The same bands in another model are a different correction to undo.
            lastModel !== model
          ) {
            const bf = new Float64Array(n);
            for (let i = 0; i < n; i++) bf[i] = binF(i);
            const to = new Float64Array(n);
            if (eqBands.length) {
              const curve = composedCurveDb(undistortable(eqBands), bf, model, sampleRate); // never a high-pass, see `undistortable`
              for (let i = 0; i < n; i++) to[i] = curve[i] + preampDb;
            } else {
              to.fill(preampDb);
            }
            corrCache = retargetFadingCurve(corrCache, to); // handles a length mismatch (a resize) itself
            lastEqBands = eqBands;
            lastPreampDb = preampDb;
            lastSampleRate = sampleRate;
            lastModel = model;
          }
          corr = stepFadingCurve(corrCache, dt * 1000);
        }
        shownCorr = corr;

        const [nr, ng, nb] = SPEC_NEUTRAL;
        // A hint of the accent mixed into the (fixed, theme-independent — see SPEC_NEUTRAL) neutral
        // base — lifts the glow off flat grey without letting it read as another curve. Only for the
        // wash: it's a dim backdrop by design, and gets its real brightness from accumulation over
        // many frames, not from this base colour's own value. The stroke (below) uses `acc` directly,
        // undimmed — see the note above SPEC_NEUTRAL for why sharing this tinted colour didn't work.
        const [r, g, b] = [nr + (acc[0] - nr) * SPEC_TINT, ng + (acc[1] - ng) * SPEC_TINT, nb + (acc[2] - nb) * SPEC_TINT].map(Math.round);
        const [sr, sg, sb] = acc;

        if (xScratch.length < n) {
          xScratch = new Float64Array(n);
          yScratch = new Float64Array(n);
          const grown = new Float64Array(n).fill(NaN);
          grown.set(yStrokeSmooth); // preserve already-settled bins; new ones start at NaN (unset)
          yStrokeSmooth = grown;
        }
        const mode = tiltMode(specParams.tilt);
        const srcDb = mode === "off" ? spectrum.db : spectrum.db_raw;
        const kw = mode === "kweighted" ? kWeightingCurve(n, spectrum.f_min, spectrum.f_max, false) : null;
        for (let i = 0; i < n; i++) {
          let db = undoing ? srcDb[i] - corr![i] : srcDb[i];
          if (kw) db += kw[i];
          xScratch[i] = fx(i);
          yScratch[i] = sy(db);
        }

        // Smoothed copy of yScratch for the stroke only — see STROKE_SMOOTH_TAU's own doc. Plain
        // per-bin exponential decay toward the raw target, dt-scaled the same way every decay in
        // this app is (`exp(-dt/tau)`) so it's frame-rate independent. NaN (unset, a fresh bin) snaps
        // straight to target instead of animating in from zero.
        const strokeK = Math.exp(-dt / STROKE_SMOOTH_TAU);
        for (let i = 0; i < n; i++) {
          yStrokeSmooth[i] = Number.isNaN(yStrokeSmooth[i]) ? yScratch[i] : yScratch[i] + (yStrokeSmooth[i] - yScratch[i]) * strokeK;
        }

        // Ambient wash: the smooth curve (traceSmooth, spline.ts) closed down to the baseline, at a
        // flat, non-gradient alpha — see the backdrop effect's own comment for why a position-graded gradient
        // (in either direction) was the wrong tool here regardless of which end was bright.
        // traceSmooth's own leading `moveTo` becomes this path's true start point, so `closePath`
        // below draws straight back to it — no separate "walk up from the baseline" segment needed.
        const washAlpha = specParams.glowFill;
        if (ctx) {
          ctx.fillStyle = `rgba(${r},${g},${b},${washAlpha})`;
          ctx.beginPath();
          traceSmooth(ctx, xScratch, yScratch, n);
          ctx.lineTo(xScratch[n - 1], plotBot); // down to baseline at the right edge
          ctx.lineTo(xScratch[0], plotBot); // across baseline to the left edge
          ctx.closePath(); // straight line back up to the curve's own start
          ctx.fill(); // full, undiminished alpha — see SPEC_UPDATE_HZ's own doc for why the per-second
          // correction happens in commit()'s float dose math below, not here on the 8-bit canvas (a low
          // ctx.globalAlpha on a smooth gradient visibly dithers in this WebView2 build).
        } else {
          const cap = tessellatedCapacity(n) * 2;
          if (washPts.length < cap) washPts = new Float32Array(cap);
          phos.fillTrace!({ points: washPts, count: tessellateSmooth(xScratch, yScratch, n, washPts), baseY: plotBot, rgb: [r, g, b], alpha: washAlpha });
        }

        // The informative edge: the same smooth curve, stroked at the live-tunable `glowLine` on its
        // own non-accumulating layer (`strokeCtx`) — a stroke is, by construction, drawn at each X's
        // own Y, so it's anchored to that bin's actual value with no gradient needed at all, but it
        // moves with the real signal every ~60 Hz update. Running it through the phosphor accumulator
        // like the wash (tried first) left multiple recent positions smeared together on top of the
        // wash's own trail — reported live as looking wrong once the stroke was actually legible
        // enough to notice. This is meant to read as "where the signal is *right now*", exactly the
        // "constant redraw every frame" case phosphor.ts's own module doc says must live off the
        // accumulator (same reason Vectorscope's resting spot and TimeScope's peak-hold lines do) —
        // the wash is what shows *recent history*, and only it should decay.
        //
        // Draws `yStrokeSmooth`, not the raw `yScratch` the wash uses: with the stroke off the
        // accumulator, it lost a side effect that came along with being on it — recent frames used
        // to blend together there, which incidentally low-pass-filtered small frame-to-frame Y noise
        // for free. Redrawing a fully independent line every frame exposes that noise directly
        // (reported live as jitter). STROKE_SMOOTH_TAU restores just enough of it, but in the
        // geometry the line is built from rather than the pixels — still exactly one crisp line per
        // frame, no accumulation, no smearing of past positions.
        //
        // On the GPU path it can't go on that layer: it's drawn over this frame once `commit()` has
        // presented it (`overlayStroke`, below) — the same thing, outside the accumulator.
        const strokeWidth = Math.max(1, H / SPEC_STROKE_REF_H) * 1.5;
        if (ctx) {
          strokeCtx.strokeStyle = `rgba(${sr},${sg},${sb},${specParams.glowLine})`;
          strokeCtx.lineWidth = strokeWidth;
          strokeCtx.lineJoin = "round";
          strokeCtx.beginPath();
          traceSmooth(strokeCtx, xScratch, yStrokeSmooth, n);
          strokeCtx.stroke();
        } else {
          const cap = tessellatedCapacity(n) * 2;
          if (strokePts.length < cap) strokePts = new Float32Array(cap);
          pendingStroke = {
            points: strokePts,
            count: tessellateSmooth(xScratch, yStrokeSmooth, n, strokePts),
            width: strokeWidth,
            rgb: [sr, sg, sb],
            yBottom: plotBot,
            yTop: plotTop,
            alphaBottom: specParams.glowLine,
            alphaTop: specParams.glowLine,
          };
        }
      }

      // Hover cursor — independent of `spectrum` being present (the frequency axis is worth
      // reading with nothing playing, e.g. lining up a filter by ear against a known Hz), drawn on
      // the same non-accumulating stroke layer as the spectrum's own edge above (already cleared
      // and redrawn every frame). Frequency always shown; the backdrop's own level only when
      // there's live data to read it from — same split SpectrumScope's own cursor makes, see that
      // file's doc for the fuller reasoning. `vx` is the mouse's own viewBox-X position directly
      // (from `hoverRef`, a 0..1 fraction of the SVG's CSS width — exact since
      // `preserveAspectRatio="none"` guarantees a uniform stretch), not round-tripped through `x()`/
      // `invX()`: those are the *outer* render's closures, captured fresh every render but not
      // rebuilt inside this mount-once effect, so reading `PAD`/`W`/`H` directly off
      // `specDrawCtx.current` (already destructured above) here — same as `fx`/`sy` do — is what
      // actually stays correct if `PAD` is ever non-zero again, rather than relying on the (also
      // currently-correct, but not provably-so) captured closures of `x`/`invX`.
      const hoverFrac = hoverRef.current;
      // The correction the cursor's readout undoes at bin `i` (plus `t` of the way to the next):
      // the one the backdrop undid this frame, crossfade and all, never a high-pass (see
      // `undistortable`). It used to compute its own, from every band: under a high-pass the
      // number read ~17 dB above the curve beneath it.
      const corrAt = (i: number, t: number, hz: number): number => {
        if (!specParams.undistort || eqBands === undefined) return 0;
        if (shownCorr && i + 1 <= shownCorr.length) {
          const j = Math.min(shownCorr.length - 1, i + 1);
          return shownCorr[i] * (1 - t) + shownCorr[j] * t;
        }
        const bands = undistortable(eqBands);
        return (bands.length ? composedCurveDb(bands, new Float64Array([hz]), model, sampleRate)[0] : 0) + preampDb;
      };
      if (hoverFrac !== null) {
        let vx = hoverFrac * W;
        let hz = Math.exp(lnMin + ((vx - PAD.l) / (W - PAD.l - PAD.r)) * lnSpan);
        let dbText: string | null = null;
        // Near a real peak, with Shift held, the cursor snaps to it (peakSnap.ts): the line moves
        // onto the peak and the readout shows its refined frequency and true level; without Shift
        // the label only hints that it could. The snap decision reads the
        // uncorrected per-bin peaks; the undistort correction is a smooth EQ curve and cannot
        // move a local maximum within the few bins searched.
        const snap =
          spectrum && spectrum.signal && spectrum.peak_hz?.length === spectrum.peak_db.length
            ? snapBin(
                spectrum.peak_db,
                clamp(((Math.log(hz) - Math.log(spectrum.f_min)) / (Math.log(spectrum.f_max) - Math.log(spectrum.f_min))) * (spectrum.peak_db.length - 1), 0, spectrum.peak_db.length - 1),
              )
            : null;
        const snappable = !!spectrum && snap !== null && spectrum.peak_hz[snap] > 0;
        const snapped = snappable && snapRequested();
        if (spectrum && snap !== null && snapped) {
          hz = spectrum.peak_hz[snap];
          vx = PAD.l + ((Math.log(hz) - lnMin) / lnSpan) * (W - PAD.l - PAD.r);
          dbText = `${(spectrum.peak_db[snap] - corrAt(snap, 0, hz)).toFixed(1)} dB`;
        }
        if (spectrum && snapRequested() && spectrum.peak_db.length >= 3) {
          // Where the snap looks (`snapSpan`): around the pointer, not the snapped line, so it
          // shows why a peak just outside it isn't taken. Bin `i` sits at the spectrum's own log
          // spacing, placed on this chart's axis.
          const n = spectrum.peak_db.length;
          const lnF0 = Math.log(spectrum.f_min);
          const lnF1 = Math.log(spectrum.f_max);
          const pointerHz = Math.exp(lnMin + ((hoverFrac * W - PAD.l) / (W - PAD.l - PAD.r)) * lnSpan);
          const [lo, hi] = snapSpan(n, clamp(((Math.log(pointerHz) - lnF0) / (lnF1 - lnF0)) * (n - 1), 0, n - 1));
          const binX = (i: number) => PAD.l + ((lnF0 + (i / (n - 1)) * (lnF1 - lnF0) - lnMin) / lnSpan) * (W - PAD.l - PAD.r);
          strokeCtx.fillStyle = SNAP_SPAN_COLOR;
          strokeCtx.fillRect(binX(lo), PAD.t, binX(hi) - binX(lo), H - PAD.b - PAD.t);
        }
        strokeCtx.strokeStyle = CURSOR_LINE_COLOR;
        strokeCtx.lineWidth = Math.max(1, H / SPEC_STROKE_REF_H);
        strokeCtx.beginPath();
        strokeCtx.moveTo(vx, PAD.t);
        strokeCtx.lineTo(vx, H - PAD.b);
        strokeCtx.stroke();

        if (dbText === null && spectrum && spectrum.db.length >= 2 && spectrum.signal) {
          // Linear interpolation between the two bins straddling the cursor, on the same
          // undo-corrected values the backdrop itself draws — reads the underlying data directly
          // rather than the cosmetically-smoothed spline traced through it, matching SpectrumScope's
          // identical cursor-readout choice (that file's own doc has the fuller reasoning).
          const n = spectrum.db.length;
          const lnF0 = Math.log(spectrum.f_min);
          const lnF1 = Math.log(spectrum.f_max);
          const fi = clamp(((Math.log(hz) - lnF0) / (lnF1 - lnF0)) * (n - 1), 0, n - 1);
          const i0 = Math.floor(fi);
          const i1 = Math.min(n - 1, i0 + 1);
          const ft = fi - i0;
          // Tilt only ever picks which underlying array to read (db vs. db_raw, see this file's
          // own doc above) — it must never add a weighting curve into the number itself, same as
          // SpectrumScope's own cursor/peak readout (`pScratch`, never K-weighted, only its drawn
          // `vScratch` trace is): the reading has to stay the raw measurement no matter what's
          // drawn on top of it.
          const cursorMode = tiltMode(specParams.tilt);
          const srcDb = cursorMode === "off" ? spectrum.db : spectrum.db_raw;
          const raw = srcDb[i0] * (1 - ft) + srcDb[i1] * ft;
          dbText = `${(raw - corrAt(i0, ft, hz)).toFixed(1)} dB`;
        }
        cursorShown = true;
        if (cursorHzRef.current) cursorHzRef.current.textContent = snapped ? fmtSnappedHz(hz) : fmtReadoutHz(hz);
        if (cursorHintRef.current) cursorHintRef.current.style.visibility = snappable && !snapped ? "visible" : "hidden"; // space always reserved: the label keeps its width
        if (cursorDbRef.current) cursorDbRef.current.textContent = dbText;
        if (cursorElRef.current) {
          // A CSS percentage of the *plot rect*, not of the whole box — matches `vx`'s own PAD.l
          // origin (SpectrumScope's equivalent uses the full box because it has no PAD at all).
          // Not a pixel offset computed from `W`/`H`: this effect mounts once and never re-runs on
          // resize, so a measured pixel value closed over here would go stale the first time the
          // box's actual size changed — a CSS percentage needs no such measurement.
          const plotFrac = (W - PAD.l - PAD.r) > 0 ? (vx - PAD.l) / (W - PAD.l - PAD.r) : 0;
          cursorElRef.current.style.left = `${plotFrac * 100}%`;
          cursorElRef.current.style.opacity = "1";
        }
      } else if (cursorShown) {
        cursorShown = false;
        if (cursorElRef.current) cursorElRef.current.style.opacity = "0";
      }

      // Two independent corrections multiplied into one doseMult: SPEC_DOSE_MULT (see its own doc)
      // pins the total ink laid down per second to what the wash's alpha was tuned against,
      // independent of the display's own render rate; TAU_REF/tau (see its own doc, above) cancels
      // Trail/Glow's steady-state coupling so a longer trail doesn't also silently brighten. Neither
      // is scaled by this frame's `dt` — commit()'s own dose math already accounts for `dt` once;
      // doing so again here previously reintroduced refresh-rate-dependent brightness.
      phos.setTone?.(specParams.saturation, specParams.contrast, specParams.headroom);
      phos.commit(dt, specParams.tau, specParams.tail, SPEC_DOSE_MULT * (TAU_REF / specParams.tau));
      if (pendingStroke) phos.overlayStroke!(pendingStroke);
    };
    const stop = restLoop({
      draw: render,
      canvas: cv,
      quiet: soundQuiet,
      hidden: pageHidden,
      inputs: () => {
        const { eqBands, preampDb, sampleRate, model, specParams, W: vbW, H: vbH } = specDrawCtx.current;
        return [eqBands, preampDb, sampleRate, model, specParams, vbW, vbH, cv.width, cv.height, hoverRef.current, snapRequested()];
      },
      settleMs: () => Math.max(REST_MIN_MS, settleMs(specDrawCtx.current.specParams.tau, specDrawCtx.current.specParams.tail, specDrawCtx.current.specParams.contrast, acc)),
    });
    return () => {
      stop();
      phos.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const legendMarkup = (
    <div className="eq-legend">
      {legend.map((row) => {
        const off = isHidden(row.id);
        return (
          <button
            type="button"
            key={`l${row.id}`}
            className={`eq-legend-item${off ? " off" : ""}`}
            aria-pressed={!off}
            onClick={() => toggle(row.id)}
            title={(row.hint ? `${row.hint}\n` : "") + (off ? t("chart.show", { label: row.label }) : t("chart.hide", { label: row.label }))}
          >
            <svg className="eq-swatch" viewBox="0 0 18 10" width="18" height="10" aria-hidden="true">
              {row.style === "diamond" ? (
                <path d="M9,1.5L13,5L9,8.5L5,5Z" fill={row.color} fillOpacity={0.8} />
              ) : (
                <line
                  x1={1}
                  x2={17}
                  y1={5}
                  y2={5}
                  stroke={row.color}
                  strokeWidth={row.style === "solid" ? 2.4 : row.style === "dotted" ? 1.6 : 1.6}
                  strokeDasharray={row.style === "dotted" ? "1.5 2.5" : row.style === "dashed" ? "4 3" : undefined}
                  strokeLinecap={row.style === "dotted" ? "round" : undefined}
                />
              )}
            </svg>
            <span>{row.label}</span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div className="eq-chart">
    {/* Dark instrument-screen patch, only when there's a backdrop to put on it (matches the tuning
        gear's own `spectrumRef &&` gate below — ImpulseChart, which has no backdrop at all, renders
        this same `.eq-chart-screen` unconditionally instead, see NerdCharts.tsx). Fills the *whole*
        box (plain CSS `inset:0`), not the plot rect — same split SpectrumScope's own `.vs-screen`
        makes: the screen is the container's full bounds, and PAD only insets the *content* drawn
        inside it (gridlines, curves, labels), never the screen's own visible edges. Sizing the screen
        to PAD directly (tried first) meant it could never match the scope tubes' own footprint no
        matter how far PAD shrank, since it was answering a different question — "how much margin
        does the content want" is not "how big is the screen". */}
    {(spectrumRef || screen) && <div className="eq-chart-screen" aria-hidden="true" />}
    {/* phosphor spectrum backdrop — fills the same box as the SVG, at device resolution, behind it */}
    <canvas ref={specCanvasRef} className="eq-spectrum-canvas" width={specRes[0]} height={specRes[1]} aria-hidden="true" />
    {/* Top-edge stroke, its own non-accumulating layer above the wash — see the render effect's own
        comment for why this can't share the phosphor-accumulated canvas above. */}
    <canvas ref={specStrokeRef} className="eq-spectrum-canvas" width={specRes[0]} height={specRes[1]} aria-hidden="true" />
    <svg
      ref={svgRef}
      viewBox={`0 0 ${W} ${H}`}
      // Container-relative (`.eq-chart`'s own JS-owned box, see .chart-wrap's doc in App.css), not
      // the old intrinsic `height:auto` derived from this SVG's own viewBox ratio.
      //
      // `preserveAspectRatio="none"` is REQUIRED, not cosmetic: the spectrum backdrop's canvases
      // (above) share this viewBox's coordinate space, and a canvas always *stretches* its buffer to
      // its CSS box unconditionally. An SVG doesn't — its default `xMidYMid meet` scales to FIT the
      // box preserving the viewBox's own ratio, then centres the result. The two therefore agree
      // only while the box is exactly 720:215, and it isn't: `.chart-wrap` is `box-sizing:border-box`
      // with `padding-top:8px`, so the content box these actually fill is
      // `width x (width*215/720 - 8)` — very slightly wider than the viewBox. The height constraint
      // binds, the SVG scales down ~2.6% and centres, and the leftover box (~13px each side at a
      // typical window width) is space the canvas paints into and the SVG doesn't. That read live as
      // the backdrop being "wider than the curves", symmetric at both edges — unmistakable against
      // pure test tones at 20 Hz/20 kHz, whose spikes sat visibly outside the matching gridlines.
      // With `none` both stretch to the same box by the same rule, at any window size, so they can't
      // drift apart again. (An earlier revision asserted the opposite here — that the ratios
      // "genuinely agree, not just approximately" — which was true of the JS-set *border* box and
      // silently false of the padded content box the elements are actually laid out in.)
      preserveAspectRatio="none"
      style={{ width: "100%", height: "100%", userSelect: "none", touchAction: "none" }}
      role="img"
      aria-label={t("chart.aria")}
      onMouseMove={(e) => {
        const r = svgRef.current!.getBoundingClientRect();
        hoverRef.current = clamp((e.clientX - r.left) / r.width, 0, 1);
        noteShift(e);
      }}
      onMouseLeave={() => {
        hoverRef.current = null;
      }}
      onPointerDown={(e) => {
        // Middle button only (1) — left is node add/remove (onClick, below) and drag (per-node
        // handlers), right is unused/native context menu. `preventDefault` suppresses the OS/
        // browser's own middle-click autoscroll cursor, which would otherwise fire instead — but
        // per the Pointer Events spec, a UA is then also allowed to skip firing the *compatibility*
        // mouse events for the rest of this pointer's gesture, which is exactly what happened here
        // (reported live: the hover-cursor readout, driven by `onMouseMove`, stopped following the
        // mouse for the whole sweep). Fixed by also updating `hoverRef` directly from the pointer
        // handlers below, the same fraction `onMouseMove` itself computes — sweeping shouldn't have
        // to depend on mouse events still firing at all.
        if (e.button !== 1) return;
        e.preventDefault();
        sweepingRef.current = true;
        svgRef.current?.setPointerCapture(e.pointerId);
        const r = svgRef.current!.getBoundingClientRect();
        hoverRef.current = clamp((e.clientX - r.left) / r.width, 0, 1);
        const { vx } = toViewBox(e.clientX, e.clientY);
        onFreqSweep?.(Math.round(clamp(invX(vx), F_MIN, F_MAX)));
      }}
      onPointerMove={(e) => {
        if (!sweepingRef.current) return;
        const r = svgRef.current!.getBoundingClientRect();
        hoverRef.current = clamp((e.clientX - r.left) / r.width, 0, 1);
        const { vx } = toViewBox(e.clientX, e.clientY);
        onFreqSweep?.(Math.round(clamp(invX(vx), F_MIN, F_MAX)));
      }}
      onPointerUp={(e) => {
        if (!sweepingRef.current) return;
        sweepingRef.current = false;
        svgRef.current?.releasePointerCapture(e.pointerId);
        onFreqSweepEnd?.();
      }}
      onPointerCancel={() => {
        if (!sweepingRef.current) return;
        sweepingRef.current = false;
        onFreqSweepEnd?.();
      }}
      onClick={(e) => {
        // Symmetric double-click gestures (detected manually — see lastTap): a second click
        // close to the first (time + screen distance) *and over the same target* → over that
        // node, remove it; over empty space, create a band at the cursor (x → fc, y → gain).
        // The same-target gate stops an empty click then a nearby node click (or vice versa)
        // from being misread as a delete/add.
        if (!nodes || nodes.disabled) return;
        const prev = lastTap.current;
        const isDouble = prev != null && e.timeStamp - prev.t < DBL_MS && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < DBL_DIST;
        if (isDouble && hoverIdx != null && prev!.overIdx === hoverIdx) {
          lastTap.current = null; // consume, so a third click doesn't immediately re-fire
          nodes.onRemove?.(hoverIdx);
          setHoverIdx(null); // the hovered index is about to shift under us
          return;
        }
        if (isDouble && hoverIdx == null && prev!.overIdx == null && nodes.onAdd) {
          lastTap.current = null;
          const { vx, vy } = toViewBox(e.clientX, e.clientY);
          if (vx >= PAD.l && vx <= W - PAD.r && vy >= PAD.t && vy <= H - PAD.b) {
            nodes.onAdd(Math.round(clamp(invX(vx), F_MIN, F_MAX)), Math.round(clamp(invY(vy), -20, 20) * 10) / 10);
          }
          return;
        }
        // First click, timed out, moved too far, or a cross-gesture pair → (re)start from here.
        lastTap.current = { t: e.timeStamp, x: e.clientX, y: e.clientY, overIdx: hoverIdx };
      }}
    >
      <defs>
        <clipPath id={clipId}>
          <rect x={PAD.l} y={PAD.t} width={W - PAD.l - PAD.r} height={H - PAD.t - PAD.b} />
        </clipPath>
      </defs>
      {/* dB gridlines + labels, both drawn ON the dark `.eq-chart-screen` patch now (see its own
          doc) rather than lines-inside-labels-outside — the same "readout printed directly on the
          tube" convention the scope views use (e.g. SpectrumScope's own FREQ_TICKS labels), not a
          chart with an external axis margin. `currentColor` (the theme's --fg) would be almost
          invisible against a guaranteed-dark background in light mode, so both use the accent-tinted-
          on-dark colouring the scope grids already do (e.g. GRID_ALPHA) instead. */}
      {dbTicks.map((db) => (
        <g key={`db${db}`}>
          <line
            x1={PAD.l}
            x2={W - PAD.r}
            y1={y(db)}
            y2={y(db)}
            stroke="var(--accent)"
            strokeOpacity={db === 0 ? 0.4 : 0.16}
          />
          <text x={PAD.l + 5} y={y(db) - 3} textAnchor="start" fontSize="10" fill="var(--accent)" opacity={0.6}>
            {db > 0 ? `+${db}` : db}
          </text>
        </g>
      ))}

      {/* frequency gridlines + labels — same on-tube, accent-coloured treatment as the dB axis above.
          First/last tick (20 Hz/20 kHz) sit exactly on the plot's own left/right edge (GRID_HZ's own
          extremes are F_MIN/F_MAX), so those two anchor start/end instead of centring, the same way
          SpectrumScope's own FREQ_TICKS labels do — a centred label there would overhang past the
          tube's edge into the corner. */}
      {GRID_HZ.map((f) => (
        <g key={`f${f}`}>
          <line x1={x(f)} x2={x(f)} y1={PAD.t} y2={H - PAD.b} stroke="var(--accent)" strokeOpacity={0.16} />
          <text
            x={x(f) + (f === F_MIN ? 3 : f === F_MAX ? -3 : 0)}
            y={H - PAD.b - 5}
            textAnchor={f === F_MIN ? "start" : f === F_MAX ? "end" : "middle"}
            fontSize="10"
            fill="var(--accent)"
            opacity={0.6}
          >
            {fmtHz(f)}
          </text>
        </g>
      ))}

      {/* secondary phase axis (degrees), right side — only when the phase overlay is shown. Moved
          onto the tube like the dB/Hz labels (same reasoning) — still `phase.color` (a fixed,
          caller-supplied hex, not `currentColor`), so no contrast fix was needed there, just the
          position. */}
      {phaseOn && phase && (
        <g>
          {phaseTicks.map((deg) => (
            <text key={deg} x={W - PAD.r - 4} y={yPhase(deg) + 3.5} textAnchor="end" fontSize="10" fill={phase.color} opacity={0.85}>
              {deg > 0 ? `+${deg}` : deg}°
            </text>
          ))}
        </g>
      )}

      {/* plotted curves/refs/phase/markers, clipped to the plot rect so out-of-range parts
          leave the frame instead of flattening against the edge */}
      <g clipPath={`url(#${clipId})`}>
      {/* curves — muted context lines first so the edited/active layer draws on top */}
      {series.map((s, i) =>
        s.muted && !isHidden(s.id) ? (
          <path
            key={`c${s.id}`}
            d={paths[i]}
            fill="none"
            stroke={s.color}
            strokeWidth={1.25}
            strokeOpacity={0.45}
            strokeDasharray="4 3"
            strokeLinejoin="round"
          />
        ) : null,
      )}
      {series.map((s, i) =>
        !s.muted && !isHidden(s.id) ? (
          <path key={`c${s.id}`} d={paths[i]} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" />
        ) : null,
      )}

      {/* reference curves (e.g. AutoEq's ideal correction) — thin dotted context */}
      {refs.map((rc, i) =>
        isHidden(rc.id) ? null : (
          <path
            key={`r${rc.id}`}
            d={refPaths[i]}
            fill="none"
            stroke={rc.color}
            strokeWidth={rc.solid ? 2 : 1.4}
            strokeOpacity={rc.solid ? 1 : 0.7}
            strokeDasharray={rc.solid ? undefined : "1 3"}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ),
      )}

      {/* phase overlay (right axis) — dashed so it doesn't read as a magnitude curve */}
      {phaseOn && phasePath && (
        <path d={phasePath} fill="none" stroke={phase!.color} strokeWidth={1.5} strokeOpacity={0.85} strokeDasharray="6 3" strokeLinejoin="round" />
      )}

      {/* fixed band markers (e.g. the AutoEq fit) as small diamonds */}
      {markers.map((m) =>
        isHidden(m.id)
          ? null
          : m.bands.map((b, i) => {
              const cx = x(clamp(b.freq_hz, F_MIN, F_MAX));
              const cy = y(b.gain_db); // real y; the clip hides an out-of-range diamond
              const r = 3.4;
              return (
                <path
                  key={`m${m.id}-${i}`}
                  d={`M${cx},${cy - r}L${cx + r},${cy}L${cx},${cy + r}L${cx - r},${cy}Z`}
                  fill={m.color}
                  fillOpacity={0.7}
                  stroke="currentColor"
                  strokeOpacity={0.25}
                  style={{ pointerEvents: "none" }}
                />
              );
            }),
      )}
      </g>

      {/* draggable band handles: X = fc, Y = gain, wheel = Q. Hidden entirely when
          disabled (e.g. Dry active) — stale handles from the last slot shouldn't linger. */}
      {nodes && !nodes.disabled && nodes.bands.map((b, i) => {
        // A high-pass has no gain: its node sits on its own corner, -3 dB at Fc for every slope.
        const highPass = b.kind === "HighPass";
        // A tilt's sits on its pivot, where it crosses 0 dB; `gain_db` is its slope in dB/oct.
        const tilt = b.kind === "Tilt";
        const cx = x(clamp(b.freq_hz, F_MIN, F_MAX));
        const cy = y(clamp(highPass ? -3 : tilt ? 0 : b.gain_db, yMin, yMax));
        const active = dragIdx === i || hoverIdx === i || nodes.hoverIdx === i;
        const isNew = nodes.highlightIdx === i;
        // Fixed macro bands (Bass/Treble/Air) ride along at runtime even though the type is
        // Band; they can't be removed, so don't promise it in the tooltip.
        const isFixed = (b as { fixed?: boolean }).fixed === true;
        return (
          <g key={`n${i}`}>
            <title>{isFixed ? t("chart.nodeMacro") : t("chart.nodeEdit")}</title>
            {isNew && (
              <circle cx={cx} cy={cy} r={6} fill="none" stroke={nodes.color} strokeWidth={2} className="eq-node-pulse" />
            )}
            <circle
              cx={cx}
              cy={cy}
              r={active ? 7 : 5.5}
              fill={nodes.color}
              fillOpacity={active ? 0.95 : 0.75}
              stroke="currentColor"
              strokeOpacity={0.35}
              style={{ cursor: nodes.disabled ? "default" : dragIdx === i ? "grabbing" : "grab" }}
              onPointerEnter={() => setHoverIdx(i)}
              onPointerLeave={() => setHoverIdx((h) => (h === i ? null : h))}
              onPointerDown={(e) => {
                if (nodes.disabled) return;
                // Without preventDefault the browser's native selection drag races ours.
                e.preventDefault();
                (e.target as Element).setPointerCapture(e.pointerId);
                tiltDrag.current = tilt ? { db: invY(toViewBox(e.clientX, e.clientY).vy), slope: b.gain_db } : null;
                setDragIdx(i);
              }}
              onPointerMove={(e) => {
                if (dragIdx !== i) return;
                // A missed pointerup would otherwise drag the node on plain hover; if no
                // button is held, end the drag instead.
                if (e.buttons === 0) {
                  try {
                    (e.target as Element).releasePointerCapture(e.pointerId);
                  } catch {
                    /* capture may already be gone */
                  }
                  setDragIdx(null);
                  nodes.onDragEnd?.();
                  return;
                }
                const { vx, vy } = toViewBox(e.clientX, e.clientY);
                const freq_hz = Math.round(clamp(invX(vx), F_MIN, F_MAX));
                if (tilt && tiltDrag.current) {
                  // 8 dB of vertical travel per dB/oct: the full ±3 over about a typical chart's height.
                  const slope = tiltDrag.current.slope + (invY(vy) - tiltDrag.current.db) / 8;
                  nodes.onChange(i, { freq_hz, gain_db: Math.round(clamp(slope, -TILT_MAX_SLOPE, TILT_MAX_SLOPE) * 100) / 100 });
                  return;
                }
                nodes.onChange(i, highPass ? { freq_hz } : { freq_hz, gain_db: Math.round(clamp(invY(vy), -20, 20) * 10) / 10 });
              }}
              onPointerUp={(e) => {
                if (dragIdx !== i) return;
                try {
                  (e.target as Element).releasePointerCapture(e.pointerId);
                } catch {
                  /* capture may already be gone */
                }
                setDragIdx(null);
                nodes.onDragEnd?.();
              }}
              onPointerCancel={() => {
                if (dragIdx !== i) return;
                setDragIdx(null);
                nodes.onDragEnd?.();
              }}
            />
            {active && (
              <text x={cx} y={cy - 11} textAnchor="middle" fontSize="9.5" fill="currentColor" opacity={0.8}>
                {b.freq_hz >= 1000 ? `${(b.freq_hz / 1000).toFixed(2)}k` : b.freq_hz} Hz ·{" "}
                {highPass
                  ? `${b.slope ?? 24} dB/oct`
                  : tilt
                    ? `${b.gain_db > 0 ? "+" : ""}${b.gain_db.toFixed(2)} dB/oct`
                    : `${b.gain_db > 0 ? "+" : ""}${b.gain_db.toFixed(1)} dB · Q ${b.q.toFixed(2)}`}
              </text>
            )}
          </g>
        );
      })}

    </svg>

      {/* Hover-cursor readout: frequency (+ the spectrum backdrop's level, while live) under the
          mouse — same `.ss-cursor` styling and imperative-write pattern as SpectrumScope's own (see
          that component's doc for the fuller reasoning), just living inside this chart's own box
          instead of the caller's — moving it out to App.tsx's target row was tried and reverted:
          this reads as "what's under my cursor *on the chart*", which belongs on the chart itself,
          the same way SpectrumScope's own cursor does. Positioned via `left`% + `opacity`, both
          written from the render loop above. `pointer-events:none` so the label can never steal the
          hover it's reporting. */}
      <div className="ss-cursor" ref={cursorElRef} aria-hidden="true">
        <span ref={cursorHzRef} className="ss-cursor-hz" />
        <span ref={cursorDbRef} className="ss-cursor-db" />
        <span ref={cursorHintRef} className="ss-cursor-hint" style={{ visibility: "hidden" }}>
          ⇧
        </span>
      </div>

      {/* Spectrum-backdrop tuning — only when there's a backdrop to tune (see SpecParams' doc
          comment for why fade/glow are live-adjustable rather than fixed constants). Same
          `.vs-tools`/`.vs-tuning` chrome AND the same default *positioning* (top-right gear,
          top-left panel) as the scope views' own gear-icon panels — no `.eq-chart`-specific
          override needed: `.eq-chart-screen` fills `.eq-chart`'s whole box the same way `.vs-screen`
          fills the scope views' own, so the shared default rules just land correctly here too. (An
          earlier version pushed the gear to top-left instead, to dodge the preamp badge that used to
          float in this same corner — that badge has since moved to App.tsx's target row, so the
          override was removed rather than left as dead, unused CSS.) */}
      {spectrumRef && (
        <div className="vs-tools">
          <button
            type="button"
            className={`vs-tool${specTuning ? " on" : ""}`}
            title={t("scope.tune")}
            aria-pressed={specTuning}
            onClick={() => setSpecTuning((v) => !v)}
          >
            ⚙
          </button>
        </div>
      )}
      {spectrumRef && specTuning && (
        <div className="vs-tuning">
          <div className="vs-tune-head">
            <span className="vs-tune-title">{t("scope.tune")}</span>
            <button type="button" className="vs-tune-reset" onClick={saveSpecDefault}>
              {t("scope.saveDefault")}
            </button>
            <button type="button" className="vs-tune-reset" onClick={resetSpecFactory}>
              {t("scope.reset")}
            </button>
            <button
              type="button"
              className="vs-tune-close"
              title={t("scope.close")}
              aria-label={t("scope.close")}
              onClick={() => setSpecTuning(false)}
            >
              ×
            </button>
          </div>
          {/* `e.currentTarget.value` is read synchronously into a local *before* the functional
              setSpecParams updater, not inside it — a functional updater isn't guaranteed to run
              synchronously with the event, and by the time it does, React has already nulled out
              the synthetic event's currentTarget, throwing on read. The scope views' own tuning
              panels dodge this via a `set(key, value)` helper that captures the value the same
              way, just less visibly; inlined here since there are only a few fields. */}
          <label className="vs-tune-row" title={t("scope.trailHint")}>
            <span className="vs-tune-label">{t("scope.trail")}</span>
            <input
              name="spectrum-trail"
              type="range"
              min={0.1}
              max={2.0}
              step={0.1}
              value={specParams.tau}
              onChange={(e) => {
                const tau = Number(e.currentTarget.value);
                setSpecParams((p) => ({ ...p, tau }));
              }}
            />
            <b>{specParams.tau.toFixed(2)}</b>
          </label>
          <label className="vs-tune-row" title={t("scope.tailHint")}>
            <span className="vs-tune-label">{t("scope.tail")}</span>
            <input
              name="spectrum-tail"
              type="range"
              min={1}
              max={64}
              step={1}
              value={specParams.tail}
              onChange={(e) => {
                const tail = Number(e.currentTarget.value);
                setSpecParams((p) => ({ ...p, tail }));
              }}
            />
            <b>{specParams.tail.toFixed(0)}</b>
          </label>
          <label className="vs-tune-row" title={t("scope.glowLineHint")}>
            <span className="vs-tune-label">{t("scope.glowLine")}</span>
            <input
              name="spectrum-glow-line"
              type="range"
              min={0.01}
              max={1}
              step={0.01}
              value={specParams.glowLine}
              onChange={(e) => {
                const glowLine = Number(e.currentTarget.value);
                setSpecParams((p) => ({ ...p, glowLine }));
              }}
            />
            <b>{specParams.glowLine.toFixed(2)}</b>
          </label>
          <label className="vs-tune-row" title={t("scope.glowFillHint")}>
            <span className="vs-tune-label">{t("scope.glowFill")}</span>
            <input
              name="spectrum-glow-fill"
              type="range"
              min={0.01}
              max={1}
              step={0.01}
              value={specParams.glowFill}
              onChange={(e) => {
                const glowFill = Number(e.currentTarget.value);
                setSpecParams((p) => ({ ...p, glowFill }));
              }}
            />
            <b>{specParams.glowFill.toFixed(2)}</b>
          </label>
          <label className="vs-tune-row" title={t("scope.saturationHint")}>
            <span className="vs-tune-label">{t("scope.saturation")}</span>
            <input
              name="spectrum-saturation"
              type="range"
              min={0}
              max={10}
              step={0.1}
              value={specParams.saturation}
              onChange={(e) => {
                const saturation = Number(e.currentTarget.value);
                setSpecParams((p) => ({ ...p, saturation }));
              }}
            />
            <b>{specParams.saturation.toFixed(1)}</b>
          </label>
          <label className="vs-tune-row" title={t("scope.contrastHint")}>
            <span className="vs-tune-label">{t("scope.contrast")}</span>
            <input
              name="spectrum-contrast"
              type="range"
              min={1}
              max={3}
              step={0.05}
              value={specParams.contrast}
              onChange={(e) => {
                const contrast = Number(e.currentTarget.value);
                setSpecParams((p) => ({ ...p, contrast }));
              }}
            />
            <b>{specParams.contrast.toFixed(2)}</b>
          </label>
          <label className="vs-tune-row" title={t("scope.headroomHint")}>
            <span className="vs-tune-label">{t("scope.headroom")}</span>
            <input
              name="spectrum-headroom"
              type="range"
              min={0.5}
              max={16}
              step={0.1}
              value={specParams.headroom}
              onChange={(e) => {
                const headroom = Number(e.currentTarget.value);
                setSpecParams((p) => ({ ...p, headroom }));
              }}
            />
            <b>{specParams.headroom.toFixed(2)}</b>
          </label>
          <div className="vs-tune-sep" />
          <label className="vs-tune-row vs-tune-check" title={t("scope.undistortHintSpectrum")}>
            <span className="vs-tune-label">{t("scope.undistort")}</span>
            <input
              name="spectrum-undistort"
              type="checkbox"
              checked={specParams.undistort}
              onChange={(e) => {
                const undistort = e.currentTarget.checked;
                setSpecParams((p) => ({ ...p, undistort }));
              }}
            />
          </label>
          <div className="vs-tune-row vs-tune-check" title={t("scope.tiltHint")}>
            <span className="vs-tune-label">{t("scope.tilt")}</span>
            <div className="pl-toggle vs-tune-seg">
              <button
                type="button"
                className={tiltMode(specParams.tilt) === "off" ? "on" : ""}
                title={t("scope.tiltOff")}
                aria-label={t("scope.tiltOff")}
                onClick={() => setSpecParams((p) => ({ ...p, tilt: "off" }))}
              >
                <TiltGlyph mode="off" />
              </button>
              <button
                type="button"
                className={tiltMode(specParams.tilt) === "rta" ? "on" : ""}
                title={t("scope.tiltRta")}
                aria-label={t("scope.tiltRta")}
                onClick={() => setSpecParams((p) => ({ ...p, tilt: "rta" }))}
              >
                <TiltGlyph mode="rta" />
              </button>
              <button
                type="button"
                className={tiltMode(specParams.tilt) === "kweighted" ? "on" : ""}
                title={t("scope.tiltKweighted")}
                aria-label={t("scope.tiltKweighted")}
                onClick={() => setSpecParams((p) => ({ ...p, tilt: "kweighted" }))}
              >
                <TiltGlyph mode="kweighted" />
              </button>
            </div>
          </div>
          {onFftSizeChange && <FftSizeRow fftSize={fftSize} sampleRate={sampleRate} onChange={onFftSizeChange} />}
          <FrameCapRow />
        </div>
      )}

      {/* legend — below the plot; click a chip to hide/show. Portaled into `legendHost` (a
          full-width host below the chart+meters row) when given, else rendered inline. */}
      {legendPortal(legendMarkup, legendHost)}
    </div>
  );
}

/** Render `markup` into `host` via a portal when a host is provided, else inline. */
function legendPortal(markup: ReactNode, host?: HTMLElement | null) {
  return host ? createPortal(markup, host) : markup;
}
