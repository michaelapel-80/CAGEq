import { useEffect, useRef, useState } from "react";
import { FrameCapRow, frameGate } from "./frameLimit";
import { frameClock } from "./frameClock";
import { useTranslation } from "react-i18next";
import { listen, emit } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { type Band, type FadingInverse, type ResponseModel, retargetFadingInverse, stepFadingInverse } from "./biquad";
import { scopeReader, soundQuiet } from "./streams";
import { pageHidden } from "./pageHidden";
import { restLoop } from "./restLoop";
import type { ScopeReader } from "./scopeClock";
import { useHdrScreen } from "./hdrScreen";
import { GAIN_SMOOTH_S, PEAK_REPORT_MS, PeakFinder, PeakReport } from "./gainRider";
import { reportScopePeak, ScopeGainTool, watchScopeGain } from "./scopeGain";
import { accentRgb, backdropRgb, createPhosphor, retuneForRelativeContrast, settleMs, windowDoseMult } from "./phosphor";
import { foldSegments, LANCZOS_A, LANCZOS_TAPS, lanczosAt, lanczosRow, MAX_PIECES, PIECE_PX } from "./beamPath";
import { type ParamsMigration, useTunableParams } from "./useTunableParams";
import { APP_ZOOM_EVENT, beamScale, noteScopeTube } from "./appZoom";

/** A stereo vectorscope window from the loopback (see cageq-monitor `ScopeUpdate`): interleaved
 *  `l0, r0, l1, r1, …` sample pairs (≈ -1..1) in capture order, a signal flag, and the mix rate. */
/** Mirror of cageq-monitor's `ScopeUpdate` (documented there). `t0`/`sent`: 100 ns units of the
 *  performance counter, 0 when unknown. */
export type ScopeData = { xy: number[]; signal: boolean; rate: number; t0: number; sent: number };

/** The active EQ cascade, broadcast by the main window (App) so a scope view can inverse-filter the
 *  post-EQ loopback back to the pre-EQ source image (the "undistort" mode) — shared with TimeScope,
 *  which broadcasts/consumes the identical `scope-eq` event for its own undistort toggle. */
/** `model`: the effective model `filters` are realised in — the same bands in another model are a
 *  different correction to undo, so every consumer retargets on a change of it too. */
export type ScopeEq = { filters: Band[]; preampDb: number; model: ResponseModel };

// The scope's dark "instrument screen" backdrop is a CSS background on .vs-screen (theme-independent).
// The trace lives on a **transparent** canvas over it, whose persistence is owned by the shared
// half-float accumulator in phosphor.ts — see there for why an in-place `destination-out` fade (what
// this used for a long time) leaves a permanent ghost at long trail settings, and what else was
// tried before landing on that. Consequence worth knowing: the Trail slider's whole range is
// genuinely usable now, where it used to be short-end-only.
//
// The graticule must NOT be drawn into the trail canvas, because the accumulator composites
// additively: static, redrawn every frame, it would stack toward white. It has its own canvas below.

/** How the two channels map to the screen:
 *  - `xy`: raw X-Y (L→horizontal, R→vertical, mono = 45° diagonal — the view oscilloscope-music is
 *    authored for).
 *  - `rotated`: turned so mono is vertical, anti-phase horizontal. The whole signal square fits,
 *    standing on its corner, so it is only 1/√2 the size of X-Y.
 *  - `folded`: rotated, with the lower half turned onto the upper (`foldSegments`), at X-Y's
 *    scale: a half circle √2 as wide as X-Y's square, so at the default scale the tube cuts off its
 *    sides about where the L and R axes meet it. What that loses is side ((L − R) / 2) above
 *    −3 dBFS, which no normal mix has; mono and either channel alone always fit. */
const GEOMETRIES = ["xy", "rotated", "folded"] as const;
type Geometry = (typeof GEOMETRIES)[number];
/** How far below the middle zero sits when folded, in tube radii: centres the arc's height of √2. */
const FOLDED_ZERO = Math.SQRT1_2;
const GEOMETRY_LABELS: Record<Geometry, string> = { xy: "scope.geometryXy", rotated: "scope.geometryRotated", folded: "scope.geometryFolded" };

/** Live-tunable render parameters (adjustable in the on-screen panel so tuning isn't a recompile). */
type Params = {
  trailTau: number; // phosphor decay time constant (s) — time-based, so the trail is refresh-independent
  tail: number; // multiplies trailTau for *faint* content only — the long afterglow (see phosphor.ts)
  glow: number; // beam current: the energy the beam deposits per unit of time (see BEAM_ENERGY)
  beam: number; // beam line width, in reference px (scaled by the tube size)
  radiusFrac: number; // full-scale ring radius as a fraction of the half-size
  gridAlpha: number; // graticule brightness
  bloom: number; // tight-radius glow intensity (phosphor.ts's bloomIntensity) — 0 = off
  haze: number; // broad, faint glow intensity (phosphor.ts's bloomWide) — 0 = off; a genuinely
  //               wider/softer halo than `bloom`, not the same effect at a bigger radius, see
  //               phosphor.ts's own "Bloom" doc. Both are whole-frame, not per-primitive, so a
  //               beam standing still blooms by the same modest amount as the moving trace instead
  //               of ballooning (see phosphor.ts's own `commit()` doc for why that distinction matters)
  saturation: number; // the phosphor's saturation (phosphor.ts's setTone) — 0 = linear
  contrast: number; // the display response, intensity^contrast (phosphor.ts's setTone) — 1 = linear
  headroom: number; // how far past the display's white the phosphor saturates (phosphor.ts's setTone) — 1 = at white
  bloomWhite: number; // the bloom's colour, 0 the beam's hue to 1 white (phosphor.ts's setTone)
  hdr: boolean; // on an HDR screen, show light above white (hdrScreen.ts)
  hdrPeak: number; // how far above, times white (phosphor.ts's setCeiling)
  geometry: Geometry;
  invert: boolean; // undistort: inverse-filter the loopback back to the pre-EQ source image
  labels: boolean; // the graticule's L/R/M/S letters
};
// Curated Trail/Tail/Glow combinations — see SpectrumScope's own PRESETS doc for the full
// reasoning (shared verbatim: the Trail/Glow orthogonality fix keeps *steady-state* brightness
// independent of trailTau in theory, but live tuning showed glow still needs its own adjustment
// per preset). Here, "distribution" reads as a stereo-image density cloud instead of the usual
// dwelling point/curve. Numbers below are a starting point for live tuning, not the final word.
const PRESETS: Record<"fast" | "distribution", { trailTau: number; tail: number; glow: number }> = {
  fast: { trailTau: 0.03, tail: 3, glow: 0.80 },
  distribution: { trailTau: 0.8, tail: 6, glow: 1.22 },
};
// Live-tuned for linear light (PhosphorOptions' `linearLight`) and the tone stage.
const DEFAULTS: Params = {
  trailTau: 0.06,
  tail: 2,
  glow: 0.80,
  beam: 0.6,
  radiusFrac: 0.48,
  gridAlpha: 0.22,
  bloom: 0.4,
  haze: 0.4,
  saturation: 1.0,
  contrast: 2.2,
  headroom: 1.8,
  bloomWhite: 0.2,
  hdr: true,
  hdrPeak: 4,
  geometry: "xy",
  invert: true,
  labels: true,
};
// The Canvas 2D fallback still draws at alpha = glow, as before linear light: scaled back by the
// factor glow's default moved by (0.32 -> 0.8), so it keeps the look it had.
const FALLBACK_GLOW_SCALE = 0.32 / 0.8;
// Stored settings from before linear light (v1): glow, bloom and haze meant something else there
// (encoded values, a thresholded bloom), so they take the new defaults. Version 2: contrast
// relative to the trace's colour — linear-light settings (v1) brought along by
// retuneForRelativeContrast. Version 3: `geometry`, which was a `rotate` switch.
const VECTORSCOPE_PARAMS_MIGRATION: ParamsMigration = {
  version: 3,
  migrate: (stored, from) => ({
    ...(from < 1
      ? { ...stored, glow: DEFAULTS.glow, bloom: DEFAULTS.bloom, haze: DEFAULTS.haze }
      : from < 2
        ? retuneForRelativeContrast(stored, DEFAULTS.contrast)
        : stored),
    geometry: stored.rotate === true ? "rotated" : "xy",
  }),
};
const LABEL_ALPHA = 0.5;
const REF_SIZE = 512; // beam width is authored against this tube size, then scaled
const SQRT2 = Math.SQRT2;
// Brightness quantisation for velocity glow (batched strokes, not per-segment) — the per-bucket draw
// loop is the only cost that scales with this: one beginPath()+stroke() call per bucket (reused
// typed-array buffers, not a fresh Path2D — see the render loop's own doc), gated to the ~60Hz real
// scope-window rate, not every rAF frame (see the render loop's own doc). Had been
// raised to 64 after removing beam blanking's hard cutoff exposed visible banding at the
// bright/first-draw end, before the phosphor trail's own accumulation across frames smooths it out —
// but "raising it is cheap" was asserted, never measured, and 64 non-trivial stroke() calls a
// busy/dynamic signal spreads across (vs. mostly-empty ones for a slow/uniform-velocity one) turned
// out to be the real cost behind reports of the view bogging down on busy content. Lowered back to
// the original 16 and confirmed live both ways: the reported slowdown is gone, and banding on
// genuinely dynamic audio (the failure mode 64 existed to fix) is not noticeably worse.
const VEL_BUCKETS = 16;
const VEL_FLOOR = 0.05; // dimmest a fast segment goes (keeps sharp transitions faintly visible)
const VEL_REF_RATE = 48000; // the velocity glow judges beam speed in *time*; the per-sample segment
//   length is scaled to this rate so a given speed reads the same at 44.1/48/96/192 kHz.
// The Canvas 2D fallback's velocity glow: segments shorter than this (reference px) draw full-
// bright, longer ones dim as ~1/length. The GPU beam has no such knob — see BEAM_ENERGY.
const FALLBACK_FOCUS = 8;
// The beam, as a CRT's: a fixed current, so it deposits the same energy per unit of time, spread
// over however far it travels — a fast stroke lights each pixel less, a dwell more, so a point's
// brightness is the time the beam spends there, whatever the frequency. (The earlier model drew
// segments up to the focus length at full brightness and only dimmed longer ones, so slow,
// bass-heavy figures laid down ~4x less light than busy material.) Per sample: glow x BEAM_ENERGY
// x tube size x VEL_REF_RATE / rate — the same at any tube size and any sample rate. First set so
// that glow kept its total brightness on busy material (0.0087, measured offline), then lowered on a
// live retune to what glow 0.2 gave, so the default stays the 0.32 v0.19.0 shipped (and the presets
// keep their relative meaning). Slow, dwelling figures read brighter than before — the physical part.
const BEAM_ENERGY = 0.0054;
// Shortest segment drawn: a beam standing still still deposits its energy, just on a tiny stretch.
const MIN_SEG_PX = 0.05;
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
// shrinks `glow` by trailTau/TAU_REF — here, 0.08/1 = 12.5x. That shrunk value is what gets drawn
// onto the 8-bit 2D scratch canvas for each velocity bucket (glow * b/(VEL_BUCKETS-1)) *before*
// doseMult's float-precision correction ever applies — the dimmest active buckets round to just 0 or
// 1 out of 255, so segments landing there flip unpredictably between invisible and (once
// dose-multiplied back up) suddenly fully saturated. Reported live as reproducible, sharply-banded
// "teeth" on periodic content — the same segment lands in the same now-miscalibrated bucket every
// cycle. 100ms shrinks `glow` by only 0.08/0.1 = 0.8x here (i.e. barely at all, close to its
// original magnitude), staying comfortably clear of that quantisation cliff while still being a
// fixed, non-arbitrary reference. DEFAULTS.glow below is `old_glow * old_trailTau / TAU_REF`
// (0.40 * 0.08 / 0.1 = 0.32), chosen so the shipped default renders identically to before the
// original decoupling change — only the number's meaning moved, twice now.
const TAU_REF = 0.1;


/**
 * Stereo vectorscope (X-Y goniometer) — the loopback's left channel against its right, drawn
 * as a **connected beam trace** (consecutive samples joined, like a CRT beam) with phosphor
 * persistence: fade-then-draw on rAF turns motion into a glowing, decaying figure. Continuous lines
 * (not decimated dots) are what render oscilloscope-music Lissajous shapes. Purely a monitor.
 *
 * Two stacked canvases over the dark backdrop: a **static** graticule and the **trace** (whose
 * persistence phosphor.ts owns). Keeping the graticule off the trace canvas is what stops it
 * accumulating into it — see the file-level note above.
 *
 * Always sized by measuring its own container (`ResizeObserver`, both inline and in the pop-out
 * window) rather than a fixed prop — `.vectorscope-wrap:not(.fill)` is `height:100%;
 * aspect-ratio:1` in CSS (App.css), matching `.chart-wrap`'s own `aspect-ratio:720/215` so the
 * tube's row-height agrees with whatever the Eq/Impulse views' viewBox-scaled SVGs render at,
 * instead of a hardcoded height drifting from their width-driven one and shifting the layout on
 * every chart-view switch. `onPopOut`, when given, shows a button to detach the scope into its
 * own larger window.
 */
export function Vectorscope({
  fill = false,
  onPopOut,
}: {
  fill?: boolean;
  onPopOut?: () => void;
}) {
  const { t } = useTranslation();
  const wrapRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLCanvasElement>(null);
  const trailRef = useRef<HTMLCanvasElement>(null);
  // This view's cursor on the scope playout clock (scopeClock.ts), read by the rAF loop: each frame
  // takes the audio played since the last one — a ref, so the stream never re-renders React.
  const readerRef = useRef<ScopeReader | null>(null);
  const { params, setParams, saveAsDefault, resetToFactory, savedDefault, clearSavedDefault, atSavedDefault } = useTunableParams("cageq-vectorscope-params", DEFAULTS, VECTORSCOPE_PARAMS_MIGRATION);
  const [tuning, setTuning] = useState(false);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  // The square tube side, in CSS px — the container's min side, measured directly (both inline,
  // where CSS already constrains the wrap to a square, and in the pop-out window, where it's
  // genuinely free-form). `min(width,height)` is a defensive floor: the inline wrap should already
  // report a square box via `aspect-ratio:1`, but this stays correct even if that ever drifts.
  const [side, setSide] = useState(215);
  const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
  // Pop-out (`fill`) only, and only when the trace is drawn with Canvas 2D: cap the canvas
  // backing-store resolution at whatever the pop-out window's own *actual* default size (760x800 —
  // see App.tsx's `openScopeWindow`) first measures as, rather than letting it keep growing if the
  // user maximizes or drags the window bigger, e.g. to a 4K display — CSS still stretches the same
  // backing store to fill a larger box (a bit blurrier at large sizes), trading that for keeping
  // draw cost bounded regardless of window size. Removing beam blanking (see git history) draws
  // meaningfully more per frame now — a busy signal at an unconstrained 4K+ resolution could no
  // longer keep up. The GPU trace (`addSegments`) doesn't need it: its CPU cost doesn't grow with
  // the size at all (measured at 3200x3200: 240 fps, ~19% of a core, where Canvas 2D managed 191 fps
  // at ~89%), and the GPU's own per-pixel passes stayed light there (~19% 3D-engine load against ~10%
  // at the default size), so it runs at full resolution. The inline (non-`fill`) view is unaffected:
  // it's already bounded by the app's own fixed layout. Captured from the ResizeObserver's own first
  // real callback below, NOT derived from `side`'s initial (215) state during the first render — that
  // fallback is a generic placeholder for every use of this component, nowhere near the pop-out's own
  // true default box, and locking onto it made the tube blurry even at the pop-out's actual default
  // size (reported live).
  const maxFillResRef = useRef<number | null>(null);
  // The tube's on-screen side, for the render loop's beam width (`beamScale`).
  const sideRef = useRef(215);
  const fillRef = useRef(fill);
  fillRef.current = fill;
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const s = Math.max(80, Math.floor(Math.min(r.width, r.height)));
      setSide(s);
      sideRef.current = s;
      if (!fill) noteScopeTube(s);
      if (fill && maxFillResRef.current === null) maxFillResRef.current = Math.round(s * dpr);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // Also on a zoom change, which resizes the box on screen without firing the observer (appZoom.ts).
    window.addEventListener(APP_ZOOM_EVENT, measure);
    return () => {
      ro.disconnect();
      window.removeEventListener(APP_ZOOM_EVENT, measure);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fill]);
  const rawRes = Math.round(side * dpr);
  // Whether the trace is on the GPU: whether the GPU offers the path (set once the phosphor
  // exists, below).
  const [gpuTraceOk, setGpuTraceOk] = useState(false);
  // On an HDR screen the trace is shown with light above white (phosphor.ts's setCeiling).
  const hdrAvailable = useHdrScreen() && gpuTraceOk;
  const hdrAvailableRef = useRef(false);
  hdrAvailableRef.current = hdrAvailable;
  const capped = fill && !gpuTraceOk && maxFillResRef.current !== null;
  const res = capped ? Math.min(rawRes, maxFillResRef.current!) : rawRes; // canvas backing-store resolution

  // The active EQ cascade (for undistort) + the built, crossfading inverse cascade. Rebuilt by
  // the rAF loop when the filters/rate change; state persists across frames. `null` until the
  // first EQ arrives.
  const eqRef = useRef<ScopeEq>({ filters: [], preampDb: 0, model: "Rbj" }); // placeholder until the first `scope-eq` arrives
  const invRef = useRef<FadingInverse | null>(null);
  const gainRef = useRef(1); // the one set
  const drawnGainRef = useRef(1); // following it (GAIN_SMOOTH_S)
  const peakReportRef = useRef(new PeakReport(PEAK_REPORT_MS));
  const peakFinderRef = useRef(new PeakFinder());
  useEffect(() => watchScopeGain((gain) => (gainRef.current = gain)), []);

  // Own the loopback scope-stream subscription (samples, a Channel-backed bus — see streams.ts
  // for why not `listen` events) + the `scope-eq` broadcast (cascade; a real event, it only fires
  // on EQ changes). Both exist only while this view is mounted (inline or pop-out), so nothing
  // touches React elsewhere. On mount we ask the main window to (re)send the cascade, since
  // events aren't retained. In the pop-out window this subscription is also what registers that
  // webview's own scope channel with the backend.
  useEffect(() => {
    let active = true;
    const { reader, release: unsubScope } = scopeReader();
    readerRef.current = reader;
    let unlistenEq: (() => void) | undefined;
    void (async () => {
      unlistenEq = await listen<ScopeEq>("scope-eq", (e) => {
        if (active) eqRef.current = e.payload;
      });
      if (active) void emit("scope-eq-request");
    })();
    return () => {
      active = false;
      unsubScope();
      unlistenEq?.();
    };
  }, []);

  // Register as a scope viewer so the backend emits the scope stream (gated to when a view is
  // open). The inline view registers itself; the pop-out window's count is managed by the main
  // window (App) via the window's lifecycle, since a closed OS window may not run React cleanup.
  useEffect(() => {
    if (fill) return;
    void invoke("set_scope_viewer", { active: true });
    return () => void invoke("set_scope_viewer", { active: false });
  }, [fill]);

  // Static graticule — drawn on its own canvas, so it never accumulates under the fading trace.
  // Redrawn only when the size or a graticule-affecting parameter changes.
  useEffect(() => {
    const cv = gridRef.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    const S = cv.width;
    const c = S / 2;
    const R = S * params.radiusFrac;
    ctx.clearRect(0, 0, S, S);
    const [ar, ag, ab] = accentRgb(cv);

    ctx.strokeStyle = `rgba(${ar},${ag},${ab},${params.gridAlpha})`;
    ctx.lineWidth = Math.max(1, S / REF_SIZE);
    ctx.beginPath();
    if (params.geometry === "folded") {
      // Side along the baseline, one channel alone along a diagonal, mono straight up. The arc is
      // mono at 0 dBFS; one channel alone is at 0 dBFS at its tick. The whole half circle, cut off by
      // the tube like the trace: a smaller scale brings its sides back.
      const y = c + R * FOLDED_ZERO;
      const d = R / SQRT2;
      const tick = R * 0.02;
      ctx.arc(c, y, R * SQRT2, Math.PI, 0);
      ctx.closePath();
      ctx.moveTo(c, y);
      ctx.lineTo(c, y - R * SQRT2);
      for (const side of [-1, 1]) {
        ctx.moveTo(c, y);
        ctx.lineTo(c + side * R, y - R);
        ctx.moveTo(c + side * (d - tick), y - d - tick);
        ctx.lineTo(c + side * (d + tick), y - d + tick);
      }
    } else {
      ctx.arc(c, c, R, 0, Math.PI * 2);
      ctx.moveTo(c, c - R);
      ctx.lineTo(c, c + R);
      ctx.moveTo(c - R, c);
      ctx.lineTo(c + R, c);
    }
    if (params.geometry === "xy") {
      // Raw X-Y: mono runs the 45° diagonal — draw it as a guide — and anti-phase (side) the
      // other one, which also balances the graticule (the rotated view's cross is the same pair
      // of axes, turned).
      const d = R / SQRT2;
      ctx.moveTo(c - d, c + d);
      ctx.lineTo(c + d, c - d);
      ctx.moveTo(c - d, c - d);
      ctx.lineTo(c + d, c + d);
    }
    ctx.stroke();

    if (!params.labels) return;
    ctx.fillStyle = `rgba(${ar},${ag},${ab},${LABEL_ALPHA})`;
    ctx.font = `${Math.round(S * 0.045)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (params.geometry === "folded") {
      // Above the arc, where there's room.
      const y = c + R * FOLDED_ZERO;
      ctx.fillText("M", c, y - R * 1.5);
      ctx.fillText("L", c - R * 0.93, y - R * 1.16);
      ctx.fillText("R", c + R * 0.93, y - R * 1.16);
    } else if (params.geometry === "rotated") {
      ctx.fillText("M", c, c - R * 0.9);
      ctx.fillText("L", c - R * 0.6, c - R * 0.6);
      ctx.fillText("R", c + R * 0.6, c - R * 0.6);
    } else {
      ctx.fillText("L", c - R * 0.88, c - R * 0.1); // Left channel → left end of the horizontal axis
      ctx.fillText("R", c + R * 0.1, c - R * 0.88);
      // M and S on the diagonals, at the same distance from the centre as L and R.
      const d = (R * Math.hypot(0.88, 0.1)) / SQRT2;
      ctx.fillText("M", c + d, c - d);
      ctx.fillText("S", c - d, c - d);
    }
  }, [res, params.geometry, params.radiusFrac, params.gridAlpha, params.labels]);

  // The trace: this frame's beam is drawn into a scratch 2D canvas and handed to the phosphor
  // accumulator, which owns the decay and the additive composite (see phosphor.ts — half-float
  // storage, so the trail actually reaches zero instead of stalling at a permanent ghost the way
  // an in-place 8-bit `destination-out` fade does at long trail settings).
  useEffect(() => {
    const cv = trailRef.current;
    if (!cv) return;
    // Linear light: the beam's energy model only reads right if half the energy shows as half the
    // light (see PhosphorOptions).
    const phos = createPhosphor(cv, { linearLight: true });
    if (!phos) return;
    setGpuTraceOk(phos.addSegments !== undefined);
    // See SpectrumScope.tsx's identical log — diagnosing a machine-specific "one view reads darker
    // than the others" report by checking whether any view silently fell back off the GPU
    // half-float accumulator (phosphor.ts's `precise`).
    if (!phos.precise) console.warn("[Vectorscope] phosphor fell back to the 8-bit canvas accumulator (no half-float GPU support)");
    const [ar, ag, ab] = accentRgb(cv);
    // The tube's colour, for the halo over it on an HDR canvas. Looked up again now and then: the theme
    // can change while this runs.
    let backdrop = backdropRgb(cv);
    let backdropAt = 0;

    let last = performance.now();
    // Per-velocity-bucket segment buffers, reused across frames — replaces a fresh `Path2D` per
    // bucket (VEL_BUCKETS) per scope window (~60/s from the backend). Path2D has no reset/clear
    // method, so the original code had no way to reuse the objects themselves; these plain
    // typed-array buffers sidestep that by storing each segment's (prevX,prevY)-(px,py) endpoints
    // directly and replaying them through `ctx.beginPath()`/`moveTo`/`lineTo`/`stroke()` at draw
    // time instead, which draws identically (same calls, same order, just not wrapped in a Path2D
    // object first). Only grown when a scope window brings more samples than any seen before (tied
    // to the device rate / SCOPE_MAX_POINTS, effectively fixed for a session), never shrunk —
    // `bucketCount[b]` (reset to 0 every window) bounds how much of each buffer is actually read, so
    // stale tail contents are harmless. Same fix as Meter.tsx's identical pattern (see that file's
    // own doc for why per-window allocation churn is worth avoiding — V8 accounts a typed array's
    // backing store as external memory, a trigger for full mark-compact GCs) — here it only matters
    // while this view is actually open, not always-on like the meter.
    let bucketCap = 0;
    const bucketX0: Float64Array[] = Array.from({ length: VEL_BUCKETS }, () => new Float64Array(0));
    const bucketY0: Float64Array[] = Array.from({ length: VEL_BUCKETS }, () => new Float64Array(0));
    const bucketX1: Float64Array[] = Array.from({ length: VEL_BUCKETS }, () => new Float64Array(0));
    const bucketY1: Float64Array[] = Array.from({ length: VEL_BUCKETS }, () => new Float64Array(0));
    const bucketCount = new Int32Array(VEL_BUCKETS);
    // The GPU path's segments instead (see `addSegments`): x0, y0, x1, y1, alpha each, in drawing
    // order. Grown like the bucket buffers, never shrunk.
    let segData = new Float32Array(0);
    // The beam's path, carried from frame to frame (the clock's slices continue each other): beam
    // positions for the reconstruction (beamPath.ts), the interval from histX/Y[j] to [j + 1] drawn
    // once its LANCZOS_A taps either side are in — so the last LANCZOS_A intervals of a frame wait
    // for the next (a twelfth of a millisecond at 48 kHz), and the path runs on across frames with
    // no seam. `nextJ`: the next interval to draw. A run starts (after a break in the stream, or a
    // change in how positions map to the screen — `histKey`) with its first position held
    // LANCZOS_A − 1 times before it, as the reconstruction's padding. Grown, never shrunk.
    let histX = new Float32Array(0);
    let histY = new Float32Array(0);
    let histN = 0;
    let nextJ = 0;
    let histKey = "";
    // The fallback's last position, carried the same way.
    let prevX = NaN;
    let prevY = NaN;
    // The one segment of a beam standing still at zero — see the idle branch.
    const restSeg = new Float32Array(5);


    const frameDue = frameGate(); // the optional frame-rate cap (frameLimit.ts)
    const render = (ts: number) => {
      // The frame's own time — rAF's timestamp, when the frame began, put on the refresh grid
      // (frameClock.ts) — not when this callback happened to start running: that varies by however
      // long the frame's earlier work took, and the playout clock (scopeClock.ts) ties motion to it.
      const now = frameClock.time(ts);
      if (!frameDue(now)) return;
      const dt = Math.max(0, Math.min(0.1, (now - last) / 1000)); // clamp after a tab-switch stall
      last = now;
      const p = paramsRef.current;

      const S = cv.width;
      const c = S / 2;
      const R = S * p.radiusFrac;
      const turned = p.geometry !== "xy";
      const folded = p.geometry === "folded";
      const scale = p.geometry === "rotated" ? R / SQRT2 : R;
      const cy = folded ? c + R * FOLDED_ZERO : c; // zero's height
      // The width it has inline at the design size, however much bigger the tube is on screen — a
      // maximised window, or the detached one (see `beamScale`).
      const lineWidth = Math.max(0.6, p.beam * (S / REF_SIZE) * beamScale(fillRef.current, sideRef.current));

      // 1) Start this frame's trace on a cleared scratch canvas. The decay of everything before it
      //    is the accumulator's job, applied in commit() at the end of the frame. On the GPU path
      //    (`addSegments`) there's no canvas to start: a frame that draws nothing leaves an empty
      //    trace either way.
      const gpu = phos.addSegments !== undefined;
      const ctx = gpu ? null : phos.begin();

      // Undistort: (re)build the inverse cascade when the filters/rate change or the mode turns on,
      // then run each sample back through it to recover the pre-EQ source image. State persists
      // across frames (the stream is contiguous at ≤48 kHz), so the inverse IIR stays settled.
      // Retargeting crossfades from whatever was running rather than snapping (`FadingInverse` in
      // biquad.ts): an instant swap applies the *new* inverse to samples that are still the *old*
      // filter's real output, a discontinuity a snapshot recording proved isn't in the real
      // (crossfaded) audio at all — see `apo-switch-artifacts` memory, "NOT a bug".
      const eq = eqRef.current;
      // This frame's audio (scopeClock.ts): the samples played since the last frame.
      const take = readerRef.current?.take(now) ?? { slices: [], state: "idle" as const, rate: 48000 };
      const rate = take.rate > 0 ? take.rate : 48000;
      if (p.invert) {
        const prev = invRef.current;
        if (prev === null || prev.filtersRef !== eq.filters || prev.model !== eq.model || prev.rate !== rate) {
          invRef.current = retargetFadingInverse(prev, eq.filters, eq.preampDb, eq.model, rate);
        }
      } else {
        invRef.current = null; // dropped while off; turning back on starts a fresh cascade, no crossfade to a mode that wasn't running
      }
      const iv = invRef.current;
      // Undistort still runs with an empty cascade when there's a preamp to undo — e.g. Dry, which
      // has no EQ but carries the loudness-match gain; without this its excursion wouldn't
      // match A/B (whose preamp the inverse also removes) — or while fading out a departing
      // cascade that had either.
      const undistort = iv !== null && (iv.to.coeffs.length > 0 || iv.to.gain !== 1 || iv.from !== null);
      // The GPU beam's energy per sample (see BEAM_ENERGY).
      const energy = p.glow * BEAM_ENERGY * S * (VEL_REF_RATE / rate);

      // 2) The trace. The beam is always somewhere, depositing the same energy per unit of time (see
      //    BEAM_ENERGY): spread thin while it moves fast, concentrated where it dwells — so a beam
      //    standing still (DC, or digital silence while audio plays) burns a bright dot by itself,
      //    with no separate spot drawn on top. (The Canvas 2D fallback grades by velocity buckets
      //    instead — VEL_BUCKETS stroke calls, not one per segment.)
      let doseMult = 1; // see the fresh-trace branch below for why this isn't always 1
      // The gain comes after undistort, and without it too (scopeGain.tsx).
      const gainTo = gainRef.current;
      const gainStep = 1 / (rate * GAIN_SMOOTH_S);
      let gain = drawnGainRef.current;
      const peakFinder = peakFinderRef.current;
      peakFinder.start(rate);
      const fresh = take.slices;
      const idle = take.state === "idle";
      if (idle) peakFinder.reset(); // what's left of the last stream isn't the next one's
      // A new run of the path when positions stop mapping to the screen as they did.
      const key = `${S}:${scale}:${p.geometry}:${undistort}`;
      if (key !== histKey || idle) {
        histKey = key;
        histN = 0;
        prevX = NaN;
        prevY = NaN;
      }
      if (idle) {
        // Silence: the beam rests at zero. The backend sends no samples while the endpoint is
        // silent, so deposit what a stream of zero samples would have — this frame's worth of them,
        // at one point — with a frame's dose (see the fresh-trace branch): the samples bring the
        // time, as real ones do.
        if (dt > 0) {
          doseMult = windowDoseMult(dt, p.trailTau, TAU_REF);
          if (ctx) {
            ctx.fillStyle = `rgba(${ar},${ag},${ab},${p.glow * FALLBACK_GLOW_SCALE})`;
            ctx.fillRect(c - lineWidth / 2, cy - lineWidth / 2, lineWidth, lineWidth);
          } else {
            restSeg.set([c, cy, c + MIN_SEG_PX, cy, (energy * rate * dt) / MIN_SEG_PX]);
            phos.addSegments!({ data: restSeg, count: 1, width: lineWidth, rgb: [ar, ag, ab], round: true });
          }
        }
      } else if (fresh.length > 0) {
        // The samples played since the last frame, traced once. One dose per frame, however many
        // samples it brings: the beam's light comes per sample (BEAM_ENERGY), so they bring their
        // own time — see phosphor.ts's `windowDoseMult`. With TAU_REF/p.trailTau, the Trail/Glow
        // orthogonality fix (TAU_REF's doc).
        doseMult = windowDoseMult(dt, p.trailTau, TAU_REF);
        // Full-bright segment length (px), scaled to a reference rate: at a higher rate the beam
        // moves less per sample, so shrink the threshold to match → the velocity glow tracks beam
        // *speed* (px/s), not px/sample, and the intensity no longer jumps with the sample rate.
        const kRef = FALLBACK_FOCUS * (S / REF_SIZE) * (VEL_REF_RATE / rate);
        let total = 0;
        for (const sl of fresh) total += sl.n;
        if (gpu && histX.length < histN + total + LANCZOS_TAPS) {
          const grownX = new Float32Array(2 * (histN + total + LANCZOS_TAPS));
          const grownY = new Float32Array(grownX.length);
          grownX.set(histX.subarray(0, histN));
          grownY.set(histY.subarray(0, histN));
          histX = grownX;
          histY = grownY;
        }
        let segCount = 0;
        if (!gpu && bucketCap < total) {
          bucketCap = total;
          for (let b = 0; b < VEL_BUCKETS; b++) {
            bucketX0[b] = new Float64Array(bucketCap);
            bucketY0[b] = new Float64Array(bucketCap);
            bucketX1[b] = new Float64Array(bucketCap);
            bucketY1[b] = new Float64Array(bucketCap);
          }
        }
        bucketCount.fill(0);
        for (const sl of fresh) {
          // A break in the stream: the path starts again (see histX).
          if (!sl.contiguous) {
            histN = 0;
            prevX = NaN;
            prevY = NaN;
          }
          for (let i = 0; i < sl.n; i++) {
            let l = sl.l[sl.start + i];
            let r = sl.r[sl.start + i];
            if (undistort) {
              [l, r] = stepFadingInverse(iv!, l, r);
            }
            peakFinder.add(Math.max(Math.abs(l), Math.abs(r)));
            gain += (gainTo - gain) * gainStep;
            l *= gain;
            r *= gain;
            const xp = turned ? (r - l) / SQRT2 : l; // rotate −45°: L→up-left, R→up-right, mono→up
            const yp = turned ? (l + r) / SQRT2 : r;
            const px = c + xp * scale;
            const py = cy - yp * scale; // canvas y is down
            if (gpu) {
              if (histN === 0) {
                for (let k = 0; k < LANCZOS_A - 1; k++) {
                  histX[k] = px;
                  histY[k] = py;
                }
                histN = LANCZOS_A - 1;
                nextJ = LANCZOS_A - 1;
              }
              histX[histN] = px;
              histY[histN] = py;
              histN++;
            } else if (!Number.isNaN(prevX)) {
              const dx = px - prevX;
              const dy = py - prevY;
              const dist = Math.sqrt(dx * dx + dy * dy);
              const f = dist <= kRef ? 1 : Math.max(VEL_FLOOR, kRef / dist); // ~1/velocity, floored
              let b = (f * VEL_BUCKETS) | 0;
              if (b >= VEL_BUCKETS) b = VEL_BUCKETS - 1;
              const seg = bucketCount[b]++;
              bucketX0[b][seg] = prevX;
              bucketY0[b][seg] = prevY;
              bucketX1[b][seg] = px;
              bucketY1[b][seg] = py;
            }
            prevX = px;
            prevY = py;
          }
        }
        drawnGainRef.current = gain;
        const report = peakReportRef.current.push(peakFinder.peak(), gainTo, now);
        if (report !== null) {
          peakFinder.reset();
          reportScopePeak(report);
        }
        if (!ctx) {
          // The beam's path between samples is the band-limited signal's (beamPath.ts), both axes
          // being band-limited signals: a piece per PIECE_PX of travel, each sample's energy
          // (BEAM_ENERGY) split evenly over its pieces and spread over each one's own length.
          let j = nextJ;
          let x0 = histX[j];
          let y0 = histY[j];
          for (; j + LANCZOS_A <= histN - 1; j++) {
            const xEnd = histX[j + 1];
            const yEnd = histY[j + 1];
            const n = Math.min(MAX_PIECES, Math.max(1, Math.ceil(Math.hypot(xEnd - x0, yEnd - y0) / PIECE_PX)));
            if (5 * (segCount + n) > segData.length) {
              const grown = new Float32Array(Math.max(2 * segData.length, 5 * (segCount + n), 5 * total));
              grown.set(segData.subarray(0, 5 * segCount));
              segData = grown;
            }
            const pieceEnergy = energy / n;
            for (let k = 1; k <= n; k++) {
              let x1 = xEnd;
              let y1 = yEnd;
              if (k < n) {
                const row = lanczosRow(k / n);
                x1 = lanczosAt(histX, j - LANCZOS_A, row);
                y1 = lanczosAt(histY, j - LANCZOS_A, row);
              }
              const dist = Math.hypot(x1 - x0, y1 - y0);
              const o = 5 * segCount++;
              segData[o] = x0;
              segData[o + 1] = y0;
              segData[o + 2] = dist < MIN_SEG_PX ? x0 + MIN_SEG_PX : x1;
              segData[o + 3] = y1;
              segData[o + 4] = pieceEnergy / Math.max(MIN_SEG_PX, dist);
              x0 = x1;
              y0 = y1;
            }
          }
          nextJ = j;
          // Drop what no interval still to come reads.
          const d = nextJ - (LANCZOS_A - 1);
          if (d > 0) {
            histX.copyWithin(0, d, histN);
            histY.copyWithin(0, d, histN);
            histN -= d;
            nextJ -= d;
          }
          if (folded) {
            // After the path is worked out: the reconstruction needs it in one piece.
            if (segData.length < 10 * segCount) {
              const grown = new Float32Array(10 * segCount);
              grown.set(segData.subarray(0, 5 * segCount));
              segData = grown;
            }
            segCount = foldSegments(segData, segCount, c, cy, MIN_SEG_PX);
          }
        }
        if (!ctx) {
          // Fully additive: every segment adds its energy, also where segments cross. The 2D path
          // below combines segments within a bucket once (one stroked path each) and adds only
          // across buckets. The spot is round (TraceSegments' `round`): it sums exactly at a bend,
          // and a beam standing still burns a dot, not a hairline.
          phos.addSegments!({ data: segData, count: segCount, width: lineWidth, rgb: [ar, ag, ab], round: true });
        } else {
          ctx.globalCompositeOperation = "lighter";
          ctx.lineWidth = lineWidth;
          // Butt (not round) caps: consecutive samples that land in different velocity buckets are
          // stroked separately, and round caps at their shared point would overlap and add into a
          // bright dot at every such sample. Flat caps meet at the point instead of stacking.
          ctx.lineCap = "butt";
          // Brightness ∝ velocity factor, from `glow/VEL_BUCKETS` at the fastest bucket up to the full
          // `glow` at the slowest — never exactly zero, so the fastest beam movement stays faintly
          // visible instead of being blanked outright. A hard blanking cutoff (skipping the fastest
          // bucket(s) entirely) was tried, to fight burn-in under the old 8-bit phosphor accumulator's
          // decay-stall bug (a fast-beam line that never fully faded) — dropped now that half-float
          // storage fixed that stall at its source (see phosphor.ts), and with only VEL_BUCKETS
          // buckets to tune a cutoff across, it wasn't worth keeping as a tunable either.
          if (folded) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(0, 0, S, cy);
            ctx.clip();
          }
          for (let b = 0; b < VEL_BUCKETS; b++) {
            const count = bucketCount[b];
            if (count === 0) continue;
            ctx.strokeStyle = `rgba(${ar},${ag},${ab},${((p.glow * (b + 1)) / VEL_BUCKETS) * FALLBACK_GLOW_SCALE})`;
            const x0 = bucketX0[b];
            const y0 = bucketY0[b];
            const x1 = bucketX1[b];
            const y1 = bucketY1[b];
            ctx.beginPath();
            for (let i = 0; i < count; i++) {
              ctx.moveTo(x0[i], y0[i]);
              ctx.lineTo(x1[i], y1[i]);
            }
            ctx.stroke();
            if (!folded) continue;
            // The lower half, clipped off above, turned onto the upper (see foldSegments).
            ctx.beginPath();
            for (let i = 0; i < count; i++) {
              ctx.moveTo(2 * c - x0[i], 2 * cy - y0[i]);
              ctx.lineTo(2 * c - x1[i], 2 * cy - y1[i]);
            }
            ctx.stroke();
          }
          if (folded) ctx.restore();
        }
      }

      // 3) Hand the frame's trace to the accumulator — it decays the history and adds this on top.
      phos.setTone?.(p.saturation, p.contrast, p.headroom, p.bloomWhite);
      phos.setCeiling?.(hdrAvailableRef.current && p.hdr ? p.hdrPeak : 1, hdrAvailableRef.current ? backdrop : null);
      phos.commit(dt, p.trailTau, p.tail, doseMult, p.bloom, p.haze);
    };
    // The tube's colour, which the theme can change, also while the loop rests: looked at now and then.
    const lookAtBackdrop = () => {
      const now = performance.now();
      if (now - backdropAt < 500) return backdrop;
      backdropAt = now;
      const bg = backdropRgb(cv);
      if (bg.some((v, i) => v !== backdrop[i])) backdrop = bg;
      return backdrop;
    };
    const stop = restLoop({
      draw: render,
      canvas: cv,
      quiet: soundQuiet,
      hidden: pageHidden,
      inputs: () => [paramsRef.current, hdrAvailableRef.current, lookAtBackdrop(), cv.width, beamScale(fillRef.current, sideRef.current)],
      settleMs: () => settleMs(paramsRef.current.trailTau, paramsRef.current.tail, paramsRef.current.contrast, [ar, ag, ab]),
    });
    return () => {
      stop();
      phos.dispose(); // frees the GL textures/programs; a leaked context would survive the unmount
    };
  }, []);

  const set = <K extends keyof Params>(k: K, v: Params[K]) => setParams((prev) => ({ ...prev, [k]: v }));
  const CONTROLS: { key: keyof Params; label: string; hint: string; min: number; max: number; step: number }[] = [
    { key: "trailTau", label: t("scope.trail"), hint: t("scope.trailHint"), min: 0.02, max: 2.0, step: 0.01 },
    { key: "tail", label: t("scope.tail"), hint: t("scope.tailHint"), min: 1, max: 64, step: 1 },
    { key: "glow", label: t("scope.glow"), hint: t("scope.glowHint"), min: 0.02, max: 10, step: 0.02 },
    { key: "beam", label: t("scope.beam"), hint: t("scope.beamHint"), min: 0.1, max: 5, step: 0.05 },
    { key: "radiusFrac", label: t("scope.scale"), hint: t("scope.scaleHint"), min: 0.3, max: 0.5, step: 0.01 },
    { key: "gridAlpha", label: t("scope.grid"), hint: t("scope.gridHint"), min: 0, max: 0.5, step: 0.02 },
    { key: "bloom", label: t("scope.bloom"), hint: t("scope.bloomHint"), min: 0, max: 2, step: 0.05 },
    { key: "haze", label: t("scope.haze"), hint: t("scope.hazeHint"), min: 0, max: 4, step: 0.05 },
    { key: "saturation", label: t("scope.saturation"), hint: t("scope.saturationHint"), min: 0, max: 10, step: 0.1 },
    { key: "contrast", label: t("scope.contrast"), hint: t("scope.contrastHint"), min: 1, max: 3, step: 0.05 },
    { key: "headroom", label: t("scope.headroom"), hint: t("scope.headroomHint"), min: 0.5, max: 16, step: 0.1 },
    { key: "bloomWhite", label: t("scope.bloomWhite"), hint: t("scope.bloomWhiteHint"), min: 0, max: 1, step: 0.05 },
    ...(hdrAvailable ? [{ key: "hdrPeak" as const, label: t("scope.hdrPeak"), hint: t("scope.hdrPeakHint"), min: 1, max: 8, step: 0.1 }] : []),
  ];

  // Inline (not fill): `.vectorscope-wrap:not(.fill)` is already an exact CSS square
  // (`height:100%; aspect-ratio:1`), so "100%" here matches it precisely — no rounding from the
  // JS-measured `side`, which stays floored-to-integer for the canvas backing-store resolution
  // only. Fill (pop-out window): the wrap genuinely isn't square, so the tube needs the measured
  // pixel size to center correctly within it.
  const canvasStyle = fill ? ({ width: `${side}px`, height: `${side}px` } as const) : ({ width: "100%", height: "100%" } as const);
  return (
    <div className={`vectorscope-wrap${fill ? " fill" : ""}`} ref={wrapRef}>
      <div className="vs-screen" style={canvasStyle}>
        <canvas ref={gridRef} className="vectorscope-canvas vs-grid" width={res} height={res} style={canvasStyle} aria-hidden="true" />
        <canvas ref={trailRef} className="vectorscope-canvas vs-trail" width={res} height={res} style={canvasStyle} aria-hidden="true" />
        <ScopeGainTool />
        <div className="vs-tools">
          {onPopOut && (
            <button type="button" className="vs-tool" title={t("scope.popOut")} onClick={onPopOut}>
              ⤢
            </button>
          )}
          <button
            type="button"
            className={`vs-tool${tuning ? " on" : ""}`}
            title={t("scope.tune")}
            aria-pressed={tuning}
            onClick={() => setTuning((v) => !v)}
          >
            ⚙
          </button>
        </div>
        {tuning && (
          <div className="vs-tuning">
            <div className="vs-tune-head">
              <span className="vs-tune-title">{t("scope.tune")}</span>
              {/* While the Saved preset is showing, saving again would change nothing: the button
                  offers to delete it instead (see useTunableParams). */}
              <button
                type="button"
                className="vs-tune-reset"
                title={atSavedDefault ? t("scope.deleteDefaultHint") : undefined}
                onClick={atSavedDefault ? clearSavedDefault : saveAsDefault}
              >
                {t(atSavedDefault ? "scope.deleteDefault" : "scope.saveDefault")}
              </button>
              <button type="button" className="vs-tune-reset" onClick={resetToFactory}>
                {t("scope.reset")}
              </button>
              <button type="button" className="vs-tune-close" title={t("scope.close")} aria-label={t("scope.close")} onClick={() => setTuning(false)}>
                ×
              </button>
            </div>
            {CONTROLS.map((cc) => {
              const dp = cc.step >= 1 ? 0 : cc.step >= 0.1 ? 1 : cc.step >= 0.01 ? 2 : 3;
              return (
                <label key={cc.key} className="vs-tune-row" title={cc.hint}>
                  <span className="vs-tune-label">{cc.label}</span>
                  <input
                    name={`vectorscope-${cc.key}`}
                    type="range"
                    min={cc.min}
                    max={cc.max}
                    step={cc.step}
                    disabled={cc.key === "hdrPeak" && !params.hdr}
                    value={params[cc.key] as number}
                    onChange={(e) => set(cc.key, Number(e.currentTarget.value) as Params[typeof cc.key])}
                  />
                  <b>{(params[cc.key] as number).toFixed(dp)}</b>
                </label>
              );
            })}
            <div className="vs-tune-row vs-tune-check" title={t("scope.presetHint")}>
              <span className="vs-tune-label">{t("scope.preset")}</span>
              <div className="pl-toggle vs-tune-seg">
                <button
                  type="button"
                  className={
                    params.trailTau === PRESETS.fast.trailTau && params.tail === PRESETS.fast.tail && params.glow === PRESETS.fast.glow ? "on" : ""
                  }
                  onClick={() => setParams((prev) => ({ ...prev, ...PRESETS.fast }))}
                >
                  {t("scope.presetFast")}
                </button>
                <button
                  type="button"
                  className={
                    params.trailTau === PRESETS.distribution.trailTau &&
                    params.tail === PRESETS.distribution.tail &&
                    params.glow === PRESETS.distribution.glow
                      ? "on"
                      : ""
                  }
                  onClick={() => setParams((prev) => ({ ...prev, ...PRESETS.distribution }))}
                >
                  {t("scope.presetDistribution")}
                </button>
                {savedDefault && (
                  <button
                    type="button"
                    className={atSavedDefault ? "on" : ""}
                    title={t("scope.presetSavedHint")}
                    onClick={() => setParams(savedDefault)}
                  >
                    {t("scope.presetSaved")}
                  </button>
                )}
              </div>
            </div>
            <div className="vs-tune-sep" />
            <div className="vs-tune-row vs-tune-check" title={t("scope.geometryHint")}>
              <span className="vs-tune-label">{t("scope.geometry")}</span>
              <div className="pl-toggle vs-tune-seg">
                {GEOMETRIES.map((g) => (
                  <button key={g} type="button" className={params.geometry === g ? "on" : ""} aria-pressed={params.geometry === g} onClick={() => set("geometry", g)}>
                    {t(GEOMETRY_LABELS[g])}
                  </button>
                ))}
              </div>
            </div>
            <label className="vs-tune-row vs-tune-check" title={t("scope.labelsHint")}>
              <span className="vs-tune-label">{t("scope.labels")}</span>
              <input name="vectorscope-labels" type="checkbox" checked={params.labels} onChange={(e) => set("labels", e.currentTarget.checked)} />
            </label>
            <label className="vs-tune-row vs-tune-check" title={t("scope.undistortHint")}>
              <span className="vs-tune-label">{t("scope.undistort")}</span>
              <input name="vectorscope-invert" type="checkbox" checked={params.invert} onChange={(e) => set("invert", e.currentTarget.checked)} />
            </label>
            {hdrAvailable && (
              <label className="vs-tune-row vs-tune-check" title={t("scope.hdrHint")}>
                <span className="vs-tune-label">{t("scope.hdr")}</span>
                <input name="vectorscope-hdr" type="checkbox" checked={params.hdr} onChange={(e) => set("hdr", e.currentTarget.checked)} />
              </label>
            )}
            <FrameCapRow />
          </div>
        )}
      </div>
    </div>
  );
}
