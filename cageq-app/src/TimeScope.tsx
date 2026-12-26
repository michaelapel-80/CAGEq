import { useEffect, useRef, useState } from "react";
import { FrameCapRow, frameCap, frameGate, onFrameCap } from "./frameLimit";
import { useTranslation } from "react-i18next";
import { listen, emit } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { scopeReader, soundQuiet, workerRing } from "./streams";
import { onPageHidden, pageHidden } from "./pageHidden";
import { useHdrScreen } from "./hdrScreen";
import { reportScopePeak, ScopeGainTool, watchScopeGain } from "./scopeGain";
import { accentRgb, backdropRgb, retuneForRelativeContrast } from "./phosphor";
import { ROLL_MS_PER_DIV_STEPS } from "./rollScope";
import { type ParamsMigration, useTunableParams } from "./useTunableParams";
import { APP_ZOOM_EVENT, beamScale, noteScopeTube } from "./appZoom";
import type { ScopeEq } from "./Vectorscope";
import { DIVISIONS, laneLayout, MS_PER_DIV_STEPS, type Params, REF_SIZE, startTimeScopeRender, type TimeScopeState } from "./timeScopeRender";
import type { TimeScopeWorkerIn, TimeScopeWorkerOut } from "./timeScopeWorker";

// glow/beam/bloom/haze/saturation/contrast/headroom/bloomWhite/speedDim: tuned live on the GPU beam
// in linear light (see PhosphorOptions' `linearLight`, `Phosphor.setTone`). Saturation lets a dense
// trace's slow points roll off rather than standing out as dots. speedDim 1, the real beam's: it
// was 0.75 to keep dense content a readable stroke rather than a speckle (see where it's applied),
// which the triggered trace's easing (SUBSTEP_HZ's doc) now does better.
// triggerFilterHz 120: a lower cutoff locks more steadily (fewer harmonics to hop between), but
// also follows fewer and slower edges — under deep bass the picture changes only once per long
// period. It was 120 once because low cutoffs stopped triggering at all (the filtered waveform
// shrinks, and near-DC content held it clear of the zero level); the AC-coupled level
// (scopeTrigger.ts) removed that and it went to 60. Back at 120, live, since the triggered trace
// eases between pictures (SUBSTEP_HZ's doc): mostly smoother, and the easing makes the occasional
// hop to the next harmonic far less jarring. Triggers reliably down to the knob's 20 Hz minimum.
//
// trailTau/tail/glow: the Fast preset's values. The steady trigger leaves no smear for a trail to
// hide, so an instant, unsmeared trace is the better first view; the former defaults live on as
// the Smooth preset.
const ROLL_GLOW_DEFAULT = 2.0;
const DEFAULTS: Params = {
  trailTau: 0.01,
  tail: 9,
  glow: 0.8,
  glowHdr: 0.8,
  beam: 0.6,
  bloom: 0.35,
  haze: 0.1,
  saturation: 6.0,
  contrast: 1.4,
  headroom: 8.0,
  bloomWhite: 0.25,
  hdr: true,
  hdrPeak: 4,
  speedDim: 1.0,
  ease: 4,
  undistort: true,
  msPerDivIdx: 4, // 5 ms/div × 10 = 50 ms
  trigger: true,
  rollMsPerDivIdx: 2, // 200 ms/div × 10 = 2 s
  // Roll's own Glow, far above the trace's: a column spreads one beam's energy over the whole height
  // the signal covers, where the triggered trace concentrates it on a line that's also drawn over
  // itself frame after frame (persistence).
  rollGlow: ROLL_GLOW_DEFAULT,
  triggerFilterHz: 120,
  // The 2nd-order Butterworth: locks onto the fundamental of harmonic-rich music most steadily.
  // Tones far above the knob are better with 1 or off (scopeTrigger.ts's TriggerSlope).
  triggerSlope: 2,
  mode: "mix",
};
// Curated Trail/Tail/Glow combinations — see SpectrumScope's own PRESETS doc for the full
// reasoning (shared verbatim: the Trail/Glow orthogonality fix keeps *steady-state* brightness
// independent of trailTau in theory, but live tuning showed glow still needs its own adjustment
// per preset). Here, "distribution" mainly pays off in free-run mode on dense/non-periodic
// material, where a long window overlays many cycles into a waveform-density cloud rather than one
// blurred average trace — the preset that gains most from linear light, its faint density no
// longer crushed to black. All three tuned live in linear light. In button order, shortest
// persistence first.
//
// Smooth and Distribution have a glow of their own for HDR: the one that brings the brightest 1% of
// the lit trace to about the default 4x peak (measured on the light itself, with music and noise), so
// the rest spreads out below it. Not as much of the trace above the peak as `glow` puts above white in
// SDR: that takes 3.0 and 16, where the phosphor saturates, and it was one near-white patch again.
// Distribution stays a little under that (6 would reach it): it lights whole patches rather than a thin
// line, which was uncomfortably bright.
const PRESETS = {
  fast: { trailTau: 0.01, tail: 9, glow: 0.8, glowHdr: 0.8 },
  smooth: { trailTau: 0.02, tail: 12, glow: 0.8, glowHdr: 1.6 },
  distribution: { trailTau: 0.8, tail: 64, glow: 4.0, glowHdr: 5.0 },
} satisfies Record<string, Pick<Params, "trailTau" | "tail" | "glow" | "glowHdr">>;
// Stored settings from before the GPU beam's linear light (v1): glow, bloom and haze meant
// something else there (energy shown as an encoded value, a thresholded bloom), so they take the
// new defaults rather than carrying numbers over that no longer mean the same. The rest (trail,
// beam, timebase, trigger) keeps its meaning. Version 2: contrast relative to the trace's colour —
// linear-light settings (v1) brought along by retuneForRelativeContrast. Version 3: HDR has its own
// glow, starting at the one there was.
const TIMESCOPE_PARAMS_MIGRATION: ParamsMigration = {
  version: 3,
  migrate: (stored, from) => {
    const s =
      from < 1
        ? { ...stored, glow: DEFAULTS.glow, bloom: DEFAULTS.bloom, haze: DEFAULTS.haze }
        : from < 2
          ? retuneForRelativeContrast(stored, DEFAULTS.contrast)
          : stored;
    return "glow" in s ? { ...s, glowHdr: s.glow } : s;
  },
};
const PRESET_LABELS: Record<keyof typeof PRESETS, string> = { fast: "scope.presetFast", smooth: "scope.presetSmooth", distribution: "scope.presetDistribution" };
/** localStorage keys: the detached time scope's own L/R vs mixdown and speed dimming (see `popMode`). */
const POPOUT_MODE_KEY = "cageq-timescope-popout-mode";
const POPOUT_SPEED_DIM_KEY = "cageq-timescope-popout-speed-dim";
// The pop-out's speed dimming, its own setting: the real beam's, as the inline default
// (DEFAULTS.speedDim) is now too. That one was below 1 while a short tube packed dense content into
// a speckle, until the triggered trace's easing took that over.
const POPOUT_SPEED_DIM_DEFAULT = 1;
const readStored = <T,>(key: string, parse: (v: string | null) => T, fallback: T): T => {
  try {
    return parse(localStorage.getItem(key));
  } catch {
    return fallback;
  }
};
const writeStored = (key: string, v: string) => {
  try {
    localStorage.setItem(key, v);
  } catch {
    // Not remembered, still applied.
  }
};
const GRID_ALPHA = 0.22;
const DIV_LINE_ALPHA = GRID_ALPHA * 0.6; // division ticks read as finer/subtler than the lane centrelines

/**
 * Time-domain scope (v2, with triggering): the loopback's L/R
 * channels plotted against time, stacked in two lanes (L on top, R on bottom), each with its own
 * zero-centreline, phosphor-style persistence. `trigger` off is roll mode (rollScope.ts): a slow
 * sweep, 0.5–10 s across, scrolling with the newest audio at the right edge, drawn as the beam's
 * dwell per pixel column. (It replaced free-running — the newest ms/div × DIVISIONS redrawn each
 * frame — which on real mixes only ever read as a soft, sliding blur.) `trigger` on searches a zero-phase lowpass-filtered mono
 * version of the signal (HF-reject trigger coupling — the display itself stays full-bandwidth) for
 * the most recent rising crossing of its own local mean (AC trigger coupling, so a near-DC offset
 * can't hold the waveform clear of the level; see scopeTrigger.ts) within `TRIGGER_SEARCH_MS`,
 * anchoring the display window there
 * instead; no qualifying edge in range falls back to the same free-running position (the auto-
 * trigger/timeout behaviour, for free — no separate timer needed since the search is itself bounded
 * to a fixed lookback each frame). Best on bass/kick-heavy or genuinely periodic (oscilloscope-
 * music) material; broadband, transient-heavy passages may still drift between frames.
 *
 * Deliberately does *not* auto-flag clipping (a v1 threshold highlight was tried and dropped): the
 * headroom pre-gain already keeps normal operation away from true digital clipping, streaming
 * loudness normalization mostly erases what "hot" means by the time a listener hears it, and a
 * fixed |sample| threshold can't tell real clipping from a squarish kick transient sitting near
 * full-scale — a false-positive machine, not a useful indicator. Eyeballing flat-topping yourself
 * is still exactly what this view is for; it just shouldn't pretend to automate it.
 *
 * Sits to the left of the vectorscope in the scope chart view — same instrument row, same
 * "loopback monitor" family, sharing its `scope` event stream, its `scope-eq`-driven undistort
 * (inverse-filter cascade), and viewer-count gating with Vectorscope.
 */
export function TimeScope({
  fill = false,
  onPopOut,
}: {
  /** The detached window's view (ScopeWindow): fills it, and leaves counting it as a scope viewer
   *  to the main window, as Vectorscope's `fill` does. */
  fill?: boolean;
  /** Shows a button that detaches the time scope into its own window. */
  onPopOut?: () => void;
} = {}) {
  const { t } = useTranslation();
  const wrapRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLCanvasElement>(null);
  // Where the trace's canvases go (made in the render effect, see there), under the toolbar.
  const screenRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  // The render loop (timeScopeRender.ts), in its worker or on this page, once it's running; and
  // what it was last handed, for the start.
  const rendererRef = useRef<{ set(patch: Partial<TimeScopeState>): void } | null>(null);
  const beamRef = useRef(1);
  const sizeRef = useRef({ w: 0, h: 0 });
  const { params, setParams, saveAsDefault, resetToFactory, savedDefault, clearSavedDefault, atSavedDefault } = useTunableParams("cageq-timescope-params", DEFAULTS, TIMESCOPE_PARAMS_MIGRATION);
  const [tuning, setTuning] = useState(false);
  // L/R (two half-height lanes) vs mixdown (one full-height lane, mono sum) — mixdown trades
  // channel separation for 2x the vertical scale, handy when you just want to see how hot/quiet
  // the signal is rather than compare channels. A quick toggle, not a tuning-panel knob — flipped
  // often enough to want single-click access. Inline it's an ordinary `params.mode` field (see
  // Params' own doc), saved/reset alongside everything else; the pop-out keeps its own
  // (POPOUT_MODE_KEY), L/R unless changed there: it has the room the inline tube lacks, which is
  // what mixdown's doubled scale is for. Speed dimming likewise (POPOUT_SPEED_DIM_KEY); everything
  // else is shared with the inline view.
  const [popMode, setPopMode] = useState<Params["mode"]>(() => readStored(POPOUT_MODE_KEY, (v) => (v === "mix" ? "mix" : "lr"), "lr"));
  const [popSpeedDim, setPopSpeedDim] = useState(() =>
    readStored(
      POPOUT_SPEED_DIM_KEY,
      (v) => {
        const x = v === null ? NaN : Number(v);
        return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : POPOUT_SPEED_DIM_DEFAULT;
      },
      POPOUT_SPEED_DIM_DEFAULT,
    ),
  );
  // What this view draws and its panel shows: the shared params, with the pop-out's own on top.
  const view: Params = fill ? { ...params, mode: popMode, speedDim: popSpeedDim } : params;
  const mode = view.mode;
  const paramsRef = useRef(view);
  paramsRef.current = view;
  // On an HDR screen the trace is shown with light above white (phosphor.ts's setCeiling).
  const hdrScreen = useHdrScreen();
  const hdrRef = useRef(hdrScreen);
  hdrRef.current = hdrScreen;
  const backdropRef = useRef<[number, number, number]>([0, 0, 0]);

  // Width tracks the flex row's leftover space (not square, unlike the vectorscope); height tracks
  // `.chart-wrap`'s own `aspect-ratio:720/215` (App.css) via the same wrapper's rendered box, so
  // this instrument's height agrees with the Eq/Impulse views' viewBox-scaled SVGs instead of
  // drifting from a hardcoded value and shifting the layout on every chart-view switch.
  const [width, setWidth] = useState(320);
  const [height, setHeight] = useState(215);
  // The tube's on-screen height, for the render loop's beam width (`beamScale`).
  const tubeRef = useRef(215);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setWidth(Math.max(80, Math.floor(r.width)));
      setHeight(Math.max(60, Math.floor(r.height)));
      if (r.height > 0) tubeRef.current = r.height;
      if (!fill && r.height > 0) noteScopeTube(r.height);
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
  }, [fill]);
  const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
  const resW = Math.round(width * dpr);
  const resH = Math.round(height * dpr);
  sizeRef.current = { w: resW, h: resH };

  // The active EQ cascade, for undistort: the render loop builds its own inverse from it (see
  // Vectorscope's identical structure).
  const gainRef = useRef(1);
  const eqRef = useRef<ScopeEq>({ filters: [], preampDb: 0, model: "Rbj" }); // placeholder until the first `scope-eq` arrives

  // Own the scope-stream + `scope-eq` subscriptions — independent of the vectorscope's, so either
  // can be open alone. The sample stream is a Channel-backed bus (streams.ts — not `listen`
  // events, whose per-event webview eval churned WebView2's memory at 60 fps); `scope-eq` stays a
  // real event, it only fires on EQ changes. `set_scope_viewer` is a shared count (see
  // Vectorscope/App) gating whether the backend produces scope data at all.
  useEffect(() => {
    let active = true;
    let unlistenEq: (() => void) | undefined;
    void (async () => {
      unlistenEq = await listen<ScopeEq>("scope-eq", (e) => {
        if (!active) return;
        eqRef.current = e.payload;
        rendererRef.current?.set({ eq: e.payload });
      });
      if (active) void emit("scope-eq-request");
    })();
    // The pop-out's count is the main window's to keep (see Vectorscope's identical rule): this
    // window's own cleanup may not run when its OS window is destroyed.
    if (!fill) void invoke("set_scope_viewer", { active: true });
    return () => {
      active = false;
      unlistenEq?.();
      if (!fill) void invoke("set_scope_viewer", { active: false });
    };
  }, [fill]);

  // Static graticule: a centreline per lane (+ the divider between them, in L/R mode). Redrawn on
  // resize or a mode switch (the lane layout itself changes).
  useEffect(() => {
    const cv = gridRef.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    const W = cv.width;
    const H = cv.height;
    ctx.clearRect(0, 0, W, H);
    const [ar, ag, ab] = accentRgb(cv);
    ctx.strokeStyle = `rgba(${ar},${ag},${ab},${GRID_ALPHA})`;
    ctx.lineWidth = Math.max(1, H / REF_SIZE);
    ctx.beginPath();
    if (mode === "lr") {
      ctx.moveTo(0, H / 2); // lane divider
      ctx.lineTo(W, H / 2);
    }
    for (const lane of laneLayout(mode, H)) {
      ctx.moveTo(0, lane.cy);
      ctx.lineTo(W, lane.cy);
    }
    ctx.stroke();
    // Time divisions — the classic scope graticule (see ms/div in the tuning panel). Fixed count
    // (DIVISIONS), independent of the actual ms/div value: only the *labelled* span changes with
    // that slider, the grid itself doesn't need to know it. Subtler than the lane centrelines.
    ctx.strokeStyle = `rgba(${ar},${ag},${ab},${DIV_LINE_ALPHA})`;
    ctx.beginPath();
    for (let i = 1; i < DIVISIONS; i++) {
      const x = (i / DIVISIONS) * W;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, H);
    }
    ctx.stroke();
    ctx.fillStyle = `rgba(${ar},${ag},${ab},0.5)`;
    ctx.font = `${Math.round(H * 0.05)}px system-ui, sans-serif`;
    ctx.textBaseline = "middle";
    for (const lane of laneLayout(mode, H)) if (lane.label) ctx.fillText(lane.label, 6, lane.cy - lane.amp * 0.55);
  }, [resW, resH, mode]);

  // The trace: drawn by timeScopeRender.ts, in a render worker where the stream can be had there
  // (timeScopeWorker.ts), so nothing on this page's main thread can cost it a frame; on this page
  // otherwise, as before. Its two canvases are made here rather than rendered by React: a canvas
  // hands its drawing over to a worker only once (`transferControlToOffscreen`), and React would
  // keep the same element across StrictMode's remount, or go on setting its size.
  useEffect(() => {
    const screen = screenRef.current;
    if (!screen) return;
    const accent = accentRgb(screen);
    backdropRef.current = backdropRgb(screen);
    const state = (): TimeScopeState => ({ params: paramsRef.current, eq: eqRef.current, gain: gainRef.current, beamScale: beamRef.current, width: sizeRef.current.w, height: sizeRef.current.h, hdrScreen: hdrRef.current, backdrop: backdropRef.current });
    let active = true;
    let canvases: HTMLCanvasElement[] = [];
    let stop = () => {};
    // The peak-hold lines get their own layer above the trail: they're redrawn at a constant alpha
    // every frame, and the trail accumulates *additively*, so drawing them into it would stack them
    // toward white instead of holding steady (see phosphor.ts's closing note).
    const makeCanvases = () => {
      for (const c of canvases) c.remove();
      canvases = ["vs-peak", "vs-trail"].map((cls) => {
        const c = document.createElement("canvas");
        c.className = `vectorscope-canvas ${cls}`;
        c.style.width = "100%";
        c.style.height = "100%";
        c.setAttribute("aria-hidden", "true");
        screen.insertBefore(c, toolsRef.current);
        return c;
      });
      return { peakCv: canvases[0], trailCv: canvases[1] };
    };
    // On this page: the same loop, reading this window's playout clock (streams.ts).
    const onPage = () => {
      if (!active) return;
      stop();
      const { peakCv, trailCv } = makeCanvases();
      const { reader, release } = scopeReader();
      const r = startTimeScopeRender({ trail: trailCv, peak: peakCv, take: (now) => reader.take(now), quiet: soundQuiet, hidden: pageHidden, accent, frameDue: frameGate(), onPeak: reportScopePeak }, state());
      rendererRef.current = r;
      stop = () => {
        r?.stop();
        release();
      };
    };
    const inWorker = (ring: ArrayBuffer) => {
      const { peakCv, trailCv } = makeCanvases();
      const worker = new Worker(new URL("./timeScopeWorker.ts", import.meta.url), { type: "module" });
      stop = () => worker.terminate(); // until it's set up below: should that throw, `onPage` stops it
      const trail = trailCv.transferControlToOffscreen();
      const peak = peakCv.transferControlToOffscreen();
      const init: TimeScopeWorkerIn = { type: "init", trail, peak, ring, accent, frameCap: frameCap(), hidden: pageHidden(), state: state() };
      worker.postMessage(init, [trail, peak, ring]);
      // A worker that can't draw: on this page instead, on new canvases (these were handed over).
      let gaveUp = false;
      const giveUp = (why: string) => {
        if (gaveUp) return;
        gaveUp = true;
        console.warn(`[TimeScope] render worker: ${why}; drawing on the page instead`);
        onPage();
      };
      worker.onmessage = (e: MessageEvent<TimeScopeWorkerOut>) => {
        if (e.data.type === "warn") console.warn(e.data.text);
        else if (e.data.type === "peak") reportScopePeak(e.data.peak);
        else giveUp(e.data.why);
      };
      worker.onerror = (e) => giveUp(e.message || "failed to load");
      const post = (m: TimeScopeWorkerIn) => worker.postMessage(m);
      rendererRef.current = { set: (patch) => post({ type: "set", patch }) };
      const offCap = onFrameCap((cap) => post({ type: "frameCap", cap }));
      const offHidden = onPageHidden(() => post({ type: "hidden", hidden: pageHidden() }));
      stop = () => {
        offCap();
        offHidden();
        worker.terminate();
      };
    };
    const canWorker = typeof OffscreenCanvas !== "undefined" && "transferControlToOffscreen" in HTMLCanvasElement.prototype;
    if (!canWorker) onPage();
    else
      void workerRing("scope").then((ring) => {
        if (!active) return;
        if (!ring) return onPage();
        try {
          inWorker(ring);
        } catch (e) {
          console.warn(`[TimeScope] render worker: ${String(e)}; drawing on the page instead`);
          onPage();
        }
      });
    return () => {
      active = false;
      rendererRef.current = null;
      stop();
      for (const c of canvases) c.remove();
    };
  }, []);
  // What the loop draws from, handed over as it changes.
  useEffect(() => {
    rendererRef.current?.set({ params: view });
  }, [view]);
  useEffect(() => {
    rendererRef.current?.set({ width: resW, height: resH });
  }, [resW, resH]);
  useEffect(() => {
    rendererRef.current?.set({ hdrScreen });
  }, [hdrScreen]);
  useEffect(
    () =>
      watchScopeGain((gain) => {
        gainRef.current = gain;
        rendererRef.current?.set({ gain });
      }),
    [],
  );
  // The beam's scale (appZoom.ts): it moves with the app's zoom, and in the pop-out with the inline
  // tube's size, noted by the main window — looked at a few times a second rather than every frame.
  // With it the tube's colour, which the theme can change.
  useEffect(() => {
    const check = () => {
      const bg = screenRef.current && backdropRgb(screenRef.current);
      if (bg?.some((v, i) => v !== backdropRef.current[i])) {
        backdropRef.current = bg;
        rendererRef.current?.set({ backdrop: bg });
      }
      const b = beamScale(fill, tubeRef.current);
      if (b === beamRef.current) return;
      beamRef.current = b;
      rendererRef.current?.set({ beamScale: b });
    };
    check();
    const id = setInterval(check, 250);
    return () => clearInterval(id);
  }, [fill]);

  const set = <K extends keyof Params>(k: K, v: Params[K]) => setParams((prev) => ({ ...prev, [k]: v }));
  const setPopModeStored = (next: Params["mode"]) => {
    setPopMode(next);
    writeStored(POPOUT_MODE_KEY, next);
  };
  const setPopSpeedDimStored = (next: number) => {
    setPopSpeedDim(next);
    writeStored(POPOUT_SPEED_DIM_KEY, String(next));
  };
  const toggleMode = () => {
    const next = mode === "lr" ? "mix" : "lr";
    if (fill) setPopModeStored(next);
    else set("mode", next);
  };
  const setNum = (k: NumKey, v: number) => {
    if (fill && k === "speedDim") setPopSpeedDimStored(v);
    else if (k === "triggerSlope") set(k, v === 0 || v === 1 ? v : 2);
    else set(k, v);
  };
  // In the pop-out, Reset also puts its own settings back to theirs.
  const reset = () => {
    resetToFactory();
    if (fill) {
      setPopModeStored("lr");
      setPopSpeedDimStored(POPOUT_SPEED_DIM_DEFAULT);
    }
  };
  // The glow in use: the slider and the presets' highlight are about this one (see PRESETS).
  const glowKey = hdrScreen && params.hdr ? "glowHdr" : "glow";
  type NumKey = "trailTau" | "tail" | "glow" | "glowHdr" | "rollGlow" | "beam" | "bloom" | "haze" | "saturation" | "contrast" | "headroom" | "bloomWhite" | "speedDim" | "triggerFilterHz" | "triggerSlope" | "ease" | "hdrPeak";
  const CONTROLS: { key: NumKey; label: string; hint: string; min: number; max: number; step: number }[] = [
    { key: "trailTau", label: t("scope.trail"), hint: t("scope.trailHint"), min: 0.01, max: 2.0, step: 0.01 },
    { key: "tail", label: t("scope.tail"), hint: t("scope.tailHint"), min: 1, max: 64, step: 1 },
    { key: glowKey, label: t("scope.glow"), hint: t(hdrScreen ? "scope.glowHintHdr" : "scope.glowHint"), min: 0.02, max: 12, step: 0.02 },
    { key: "beam", label: t("scope.beam"), hint: t("scope.beamHint"), min: 0.1, max: 8, step: 0.05 },
    { key: "bloom", label: t("scope.bloom"), hint: t("scope.bloomHint"), min: 0, max: 2, step: 0.05 },
    { key: "haze", label: t("scope.haze"), hint: t("scope.hazeHint"), min: 0, max: 4, step: 0.05 },
    { key: "saturation", label: t("scope.saturation"), hint: t("scope.saturationHint"), min: 0, max: 10, step: 0.1 },
    { key: "contrast", label: t("scope.contrast"), hint: t("scope.contrastHint"), min: 1, max: 3, step: 0.05 },
    { key: "headroom", label: t("scope.headroom"), hint: t("scope.headroomHint"), min: 0.5, max: 16, step: 0.1 },
    { key: "bloomWhite", label: t("scope.bloomWhite"), hint: t("scope.bloomWhiteHint"), min: 0, max: 1, step: 0.05 },
    { key: "speedDim", label: t("scope.speedDim"), hint: t("scope.speedDimHint"), min: 0, max: 1, step: 0.05 },
    { key: "triggerFilterHz", label: t("scope.trigFilter"), hint: t("scope.trigFilterHint"), min: 20, max: 1000, step: 10 },
    { key: "triggerSlope", label: t("scope.trigSlope"), hint: t("scope.trigSlopeHint"), min: 0, max: 2, step: 1 },
    { key: "ease", label: t("scope.ease"), hint: t("scope.easeHint"), min: 0, max: 60, step: 1 },
    ...(hdrScreen ? [{ key: "hdrPeak" as const, label: t("scope.hdrPeak"), hint: t("scope.hdrPeakHint"), min: 1, max: 8, step: 0.1 }] : []),
  ];
  const rolling = !params.trigger;
  const msPerDiv = rolling
    ? (ROLL_MS_PER_DIV_STEPS[params.rollMsPerDivIdx] ?? ROLL_MS_PER_DIV_STEPS[0])
    : (MS_PER_DIV_STEPS[params.msPerDivIdx] ?? MS_PER_DIV_STEPS[0]);
  // What roll mode doesn't use: the trail and its presets (a moving picture, no persistence), the
  // trigger's, and the trace's own shaping (speed dimming — see rollScope.ts).
  const ROLL_UNUSED: NumKey[] = ["trailTau", "tail", "speedDim", "triggerFilterHz", "triggerSlope", "ease"];
  // Glow is roll's own there (see DEFAULTS.rollGlow), on a range to match.
  const controls = rolling
    ? CONTROLS.filter((c) => !ROLL_UNUSED.includes(c.key)).map((c) => (c.key === glowKey ? { ...c, key: "rollGlow" as const, hint: t("scope.glowHint"), max: 40, step: 0.1 } : c))
    : CONTROLS;

  return (
    <div className={`timescope-wrap${fill ? " fill" : ""}`} ref={wrapRef}>
      {/* width/height here are CSS "100%" (matching the wrap exactly, sub-pixel precise) — the
          JS-measured `width`/`resW`/`resH` state feeds only the canvas backing-store *resolution*
          attributes below, never the display size. A JS-measured, floored pixel value here would
          drift by up to 1px from the wrap's true (CSS-computed) height and show up as exactly the
          kind of small persistent misalignment against EqChart's own height:auto SVG sizing. */}
      <div className="vs-screen" style={{ width: "100%", height: "100%" }} ref={screenRef}>
        <canvas
          ref={gridRef}
          className="vectorscope-canvas vs-grid"
          width={resW}
          height={resH}
          style={{ width: "100%", height: "100%" }}
          aria-hidden="true"
        />
        {/* The peak-lines and trace canvases go here, made by the render effect (see there). */}
        <div className="vs-tools" ref={toolsRef}>
          {onPopOut && (
            <button type="button" className="vs-tool" title={t("scope.popOut")} onClick={onPopOut}>
              ⤢
            </button>
          )}
          <button
            type="button"
            className="vs-tool vs-tool-text"
            title={mode === "lr" ? t("scope.toMixTitle") : t("scope.toLrTitle")}
            onClick={toggleMode}
          >
            {mode === "lr" ? t("scope.modeLr") : t("scope.modeMix")}
          </button>
          <button
            type="button"
            className={`vs-tool vs-tool-text${params.trigger ? " on" : ""}`}
            title={params.trigger ? t("scope.toRollTitle") : t("scope.toTrigTitle")}
            aria-pressed={params.trigger}
            onClick={() => set("trigger", !params.trigger)}
          >
            {params.trigger ? t("scope.modeTrig") : t("scope.modeRoll")}
          </button>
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
        <ScopeGainTool />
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
              <button type="button" className="vs-tune-reset" onClick={reset}>
                {t("scope.reset")}
              </button>
              <button type="button" className="vs-tune-close" title={t("scope.close")} aria-label={t("scope.close")} onClick={() => setTuning(false)}>
                ×
              </button>
            </div>
            <label
              className="vs-tune-row"
              title={
                rolling
                  ? t("scope.rollPerDivHint", { total: (msPerDiv * DIVISIONS) / 1000 })
                  : t("scope.msPerDivHint", { total: (msPerDiv * DIVISIONS).toFixed(1) })
              }
            >
              <span className="vs-tune-label">{t("scope.msPerDiv")}</span>
              <input
                name="ms-per-div"
                type="range"
                min={0}
                max={(rolling ? ROLL_MS_PER_DIV_STEPS : MS_PER_DIV_STEPS).length - 1}
                step={1}
                value={rolling ? params.rollMsPerDivIdx : params.msPerDivIdx}
                onChange={(e) => set(rolling ? "rollMsPerDivIdx" : "msPerDivIdx", Number(e.currentTarget.value))}
              />
              <b>{msPerDiv < 1 ? msPerDiv.toFixed(1) : msPerDiv}</b>
            </label>
            {!rolling && (
            <div className="vs-tune-row vs-tune-check" title={t("scope.presetHintTime")}>
              <span className="vs-tune-label">{t("scope.preset")}</span>
              <div className="pl-toggle vs-tune-seg">
                {(Object.keys(PRESETS) as (keyof typeof PRESETS)[]).map((key) => {
                  const pr = PRESETS[key];
                  const on = params.trailTau === pr.trailTau && params.tail === pr.tail && params[glowKey] === pr[glowKey];
                  return (
                    <button key={key} type="button" className={on ? "on" : ""} onClick={() => setParams((prev) => ({ ...prev, ...pr }))}>
                      {t(PRESET_LABELS[key])}
                    </button>
                  );
                })}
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
            )}
            {controls.map((cc) => (
              <label key={cc.key} className="vs-tune-row" title={cc.hint}>
                <span className="vs-tune-label">{cc.label}</span>
                <input
                  name={`scope-${cc.key}`}
                  type="range"
                  min={cc.min}
                  max={cc.max}
                  step={cc.step}
                  value={view[cc.key]}
                  // The cutoff does nothing with the filter off, nor the peak with HDR off.
                  disabled={(cc.key === "triggerFilterHz" && view.triggerSlope === 0) || (cc.key === "hdrPeak" && !view.hdr)}
                  onChange={(e) => setNum(cc.key, Number(e.currentTarget.value))}
                />
                <b>
                  {cc.key === "triggerSlope"
                    ? view.triggerSlope === 0
                      ? t("scope.trigSlopeOff")
                      : 12 * view.triggerSlope // dB/oct, bare like every other row's value (the hint says the unit)
                    : view[cc.key].toFixed(cc.step >= 1 ? 0 : cc.step >= 0.1 ? 1 : cc.step >= 0.01 ? 2 : 3)}
                </b>
              </label>
            ))}
            <div className="vs-tune-sep" />
            <label className="vs-tune-row vs-tune-check" title={t("scope.undistortHint")}>
              <span className="vs-tune-label">{t("scope.undistort")}</span>
              <input name="scope-undistort" type="checkbox" checked={params.undistort} onChange={(e) => set("undistort", e.currentTarget.checked)} />
            </label>
            {hdrScreen && (
              <label className="vs-tune-row vs-tune-check" title={t("scope.hdrHint")}>
                <span className="vs-tune-label">{t("scope.hdr")}</span>
                <input name="scope-hdr" type="checkbox" checked={params.hdr} onChange={(e) => set("hdr", e.currentTarget.checked)} />
              </label>
            )}
            <FrameCapRow />
          </div>
        )}
      </div>
    </div>
  );
}
