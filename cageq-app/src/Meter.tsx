import { useEffect, useRef, useState } from "react";
import { FrameCapRow, frameGate } from "./frameLimit";
import { frameClock } from "./frameClock";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { meterStream, scopeReader, soundQuiet, type MeterData } from "./streams";
import { pageHidden } from "./pageHidden";
import { REST_MIN_MS, restLoop } from "./restLoop";
import type { ScopeReader } from "./scopeClock";
import { accentRgb, createPhosphor, createPhosphorColumn, excitationShowing, retuneForRelativeContrast, settleMs, windowDoseMult } from "./phosphor";
import { LANCZOS_A, LANCZOS_TAPS, lanczosAt, lanczosRow } from "./beamPath";
import { type ParamsMigration, useTunableParams } from "./useTunableParams";
import { APP_ZOOM_EVENT } from "./appZoom";

/**
 * Post-EQ output meter, laid out vertically to sit beside the chart (no vertical growth, so
 * it can be on by default). Subscribes to the backend's `monitor` events (WASAPI loopback on the
 * selected render endpoint — already post-EQ) and shows two bars:
 *   • Level (dBFS): a WebGL phosphor beam (see below) + peak (amber) and true-RMS (neutral) marks.
 *   • LUFS: BS.1770 momentary fill + short-term mark — makes the auto-LUFS preamp match visible.
 * Independent of the custom-APO work. Mounting starts capture, unmounting stops it.
 */

// Payload shape (`MeterData`, mirroring cageq-monitor's MeterUpdate) lives in streams.ts, which
// owns the channel-based transport — see there for why channels, not `listen` events.

// Level bar scale (dBFS). Must match the backend's own range (BAR_MIN_DB) so the peak/RMS marks
// line up with the beam.
const LEVEL_MIN_DB = -40;
// LUFS bar scale — momentary/short-term music loudness lives comfortably inside this.
const LUFS_MIN = -40;
const pctOf = (v: number, min: number) => Math.max(0, Math.min(100, ((v - min) / -min) * 100));
const fmt = (v: number) => (v > 0 ? "+" : "") + v.toFixed(1);
// The bars update every event (~60 fps); the numeric readouts refresh slower so digits are readable.
const NUMS_INTERVAL_MS = 200;
// A vertical marker's `bottom`, clamped so a 2px line at the top edge isn't cropped.
const mark = (pct: number) => `clamp(0px, ${pct}%, calc(100% - 2px))`;
// Extra top inset (px) for the bars so they clear the Apply button above the column without
// pushing the layout down. The bars just get shorter; their bottom stays on the chart's X axis.
const BAR_TOP_GAP = 14;

// Level bar: Vectorscope's own connected, velocity-bucketed beam trace (see Vectorscope.tsx's
// mechanism doc), collapsed from its 2D X-Y goniometer down to 1D — X pinned at the bar's centre (a
// thick stroke fills the width on its own), only Y (the sample's instantaneous dB height) varies.
// Worked out and calibrated in cageq-app/spike/meter.html (removed after 0.25.2, still in git) — see
// that file's header for the full history (three revisions: wrong comparison, no connected beam, velocity
// measured in the wrong domain, a tau/glow mismatch) and for the direct verification that the
// initially-stripy look was a synthetic-test-tone artifact (a single perfectly periodic wave
// revisiting the same discrete heights every cycle), not a flaw in this mechanism.
//
// Live-tunable (on-screen panel, same `useTunableParams` persistence the scopes use) rather than
// hardcoded: deliberately NOT shared with Vectorscope's own tuned Params/defaults even though it's
// the identical mechanism — this panel runs at audio-sample rate against a much denser trace than
// Vectorscope's 2D per-hop batches, so a tau/glow calibrated for one badly miscalibrates the other.
type Params = {
  trailTau: number; // phosphor decay time constant (s)
  tail: number; // multiplies trailTau for *faint* content only — the long afterglow (see phosphor.ts)
  glow: number; // beam current: the energy each sample deposits (see BEAM_ENERGY)
  beamWidth: number; // fraction of the bar's own (backing-store) width the stroke fills
  saturation: number; // the phosphor's saturation (phosphor.ts's setTone) — 0 = linear
  contrast: number; // the display response, intensity^contrast (phosphor.ts's setTone) — 1 = linear
  headroom: number; // how far past the display's white the phosphor saturates (phosphor.ts's setTone) — 1 = at white
};
// Live-tuned for linear light (PhosphorOptions' `linearLight`) and the tone stage.
// glow and headroom (and the presets' glow) scaled by 0.815 when contrast became relative to the
// trace's colour (contrastRetuneScale at contrast 2.2), so the tuned look stays as it was.
// Contrast then lowered to 1.4 (live): the bar's top edge on music is the faint light of the
// fewest, highest peaks, and at 2.2 the response crushed it — the bar read soft and low there.
const DEFAULTS: Params = { trailTau: 0.3, tail: 6, glow: 0.0041, beamWidth: 1.0, saturation: 1.0, contrast: 1.4, headroom: 0.81 };
// The factor glow's default moved by with linear light (0.002 -> 0.0041). The Canvas 2D fallback,
// still drawing encoded values, divides it back out, so it keeps the look it had.
const LINEAR_GLOW_SCALE = 0.0041 / 0.002;
/** Version 1: `glow` on the GPU beam's scale (see TAU_REF's doc). Every release before it shipped
 *  0.21 for the Canvas 2D beam, so an older stored glow is scaled by the same 0.002 / 0.21 the
 *  default moved by, keeping someone's preference relative to the default — but only from the old
 *  slider's range (it started at 0.02): anything lower was already set on the new scale (a build
 *  in between) and must not be scaled twice. Version 2: linear light — glow takes the new default,
 *  as the scopes' did (a build in between stored linear-light values as version 1 too, so scaling
 *  could hit a value twice). Version 3: contrast relative to the trace's colour — linear-light
 *  settings (v2) brought along by retuneForRelativeContrast. */
const METER_PARAMS_MIGRATION: ParamsMigration = {
  version: 3,
  migrate: (stored, from) =>
    from < 2 ? { ...stored, glow: DEFAULTS.glow } : from < 3 ? retuneForRelativeContrast(stored, 2.2) : stored, // 2.2: the default v2 had
};
// Trail/Glow orthogonality: at steady state (a dose landing every `dtSinceTrace` seconds, decaying
// at `exp(-dt/trailTau)` between doses), accumulated brightness is approximately
// `dose_per_second * trailTau` (see phosphor.ts's DOSE_REF_FPS doc for the same derivation) — so
// *only* moving Trail longer measurably brightens a steady/dwelling signal even with Glow untouched,
// reported live on the scope views as the two sliders reading as coupled rather than independent
// controls (persistence length vs. brightness, which is what they're meant to be) — the same
// mechanism applies here. `TAU_REF / trailTau` in doseMult below cancels that trailTau term.
// Anchored at a real 100 ms, not at this view's own (arbitrary, prone to drifting with the next
// re-tune) default trailTau: with that anchor, `glow` reads as "steady-state brightness units per
// 100 ms of persistence" — a fixed, physically meaningful reference instead of an implementation
// detail.
//
// First attempt anchored at a full second (TAU_REF=1) — see Vectorscope.tsx's identical doc for why
// that shrinks `glow` enough (this view's own trailTau/TAU_REF ratio) to hit 8-bit canvas
// quantisation banding on the dimmest velocity buckets, reported live as reproducible, sharply-banded
// artifacts on periodic content. 100ms keeps `glow` a similar order of magnitude to its original
// value here (trailTau=0.3 is already close to it) while still being a fixed, non-arbitrary
// reference. DEFAULTS.glow below is `old_glow * old_trailTau / TAU_REF` (0.07 * 0.3 / 0.1 = 0.21),
// chosen so the shipped default renders identically to before the original decoupling change — only
// the number's meaning moved, twice now. Then lowered to 0.002 for the GPU beam (`addSegments`), which
// adds every pass of the beam where the Canvas 2D one counted a speed band's overlaps once: the beam
// retraces the same column many times per window — every zero crossing sweeps it down to the floor
// and back — so the bottom of the bar collects far more passes than the rest and blew out at the
// old value. Tuned live. Stored settings from before are brought along by `METER_PARAMS_MIGRATION`.
const TAU_REF = 0.1;
// The beam, as a CRT's: a fixed current, so every sample interval deposits the same energy,
// spread over however far the beam travels on screen in that interval — a fast pass covers more
// height and lights each pixel less. A height's brightness is then the time the level spends
// there, whatever the frequency: a faster signal passes more often, but each pass is that much
// fainter. (The earlier model gave every segment the same brightness per pixel, a velocity dimming
// that almost never engaged at real audio speeds, so a longer, faster pass deposited more: over the
// same second at the same level, a 5 kHz sine laid down 21x the light of a 100 Hz one; now within
// 1%.) Movement is judged on screen, on the dB axis, not in linear amplitude: a zero crossing
// sweeps the lower range fast, so it gets little light per pixel — no longer a blown-out floor.
//
// Energy per sample = glow x BEAM_ENERGY x bar height x VEL_REF_RATE / rate: the same signal reads
// the same at any bar height, and the current is per unit of time, not per sample, so a 96 kHz
// stream (twice the samples) doesn't read twice as bright. First set so that glow 0.002, tuned live on the earlier model, deposited the same total
// on music-like material (0.034); that earlier tuning had leaned low to keep high-frequency content
// from blowing out, which this model no longer needs, so raised 1.4x on a live retune (to what glow
// 0.0028 gave). Kept in this constant rather than the default, so the default stayed the 0.002 that
// v0.19.0 shipped and stored settings kept their meaning (until linear light — see LINEAR_GLOW_SCALE).
const BEAM_ENERGY = 0.048;
// Each sample interval is cut into pieces in amplitude, each mapped to dB, because the level's path
// between two samples is curved on a dB axis: drawn as one straight segment, a step toward a zero
// crossing spread its energy evenly down the lower range, which with only ~10 samples per cycle at
// 5 kHz flattened the bottom of the profile. The pieces follow the band-limited signal the samples
// stand for (beamPath.ts), not straight lines in amplitude between them: in the treble the waveform's
// peaks fall between samples, where the beam dwells, and straight lines cut them off. Measured
// against the signal at 64x, the bar's profile (through a 21 px spot, shorter than the default
// beam's): straight lines 20%, 57%, 76% off for sines at 5, 10, 15 kHz and 7% on noise;
// reconstructed 2.5-4%, and 0.8%.
// A piece per PIECE_PX of on-screen travel, at least MIN_PIECES (a peak between two samples at the
// same level travels nowhere between their endpoints), at most MAX_PIECES. Following the path
// through each zero crossing to the floor changed none of that measurably, so it doesn't.
const PIECE_PX = 4;
const MIN_PIECES = 4;
const MAX_PIECES = 32;
// The peak mark reads the true peak (the backend's follower: instant attack, hold, release) but only
// falls once the phosphor has: it stays on the highest light still on screen (PhosphorColumn), so it
// can't drop past a trace it's supposed to top. The trail is the slower of the two by seconds (a
// -6 dB tone cut to -20: the follower at -20 after ~1 s, the -6 dB light visible for ~2 s), and a
// fixed longer hold would be wrong for most material, since how long a level's light lasts depends
// on how much it got. "Still on screen": at PEAK_LIT_LEVEL, encoded, about where it disappears
// against the bar's background. Falls at no more than PEAK_FALL_DB_PER_SEC, the follower's own
// release: the last light of a level goes out all at once, and the mark shouldn't jump with it.
const PEAK_LIT_LEVEL = 6 / 255;
const PEAK_FALL_DB_PER_SEC = 20;
// A level's light has a soft top edge, which fades row by row: resting right on it, the mark crept a
// pixel at a time (2-3 px in the second after a short beep at contrast 2.2). So it stays where it is
// until the light under it is all but gone (PEAK_HOLD_LEVEL), then falls in one go and follows the
// edge until the next peak. Never more than PEAK_HOLD_DB above the light still showing, or a lower
// level carrying on underneath would be read too high for longer: with this, the mark leaves at
// most 0.2-0.3 s later than without (simulated, contrast 1.4 and 2.2).
const PEAK_HOLD_LEVEL = 2 / 255;
const PEAK_HOLD_DB = 0.75;
// Shortest segment drawn: a beam standing still still deposits its energy, just on a tiny stretch.
const MIN_SEG_PX = 0.05;
const toDbLin = (lin: number) => (lin > 0 ? 20 * Math.log10(lin) : -Infinity);

// The 8-bit Canvas 2D fallback can't express the energy model (per-pixel alpha above 1, exact
// sums), so it keeps the earlier one: velocity buckets, each segment at a brightness falling with
// its speed in linear amplitude past FALLBACK_FOCUS.
const VEL_BUCKETS = 16;
const VEL_FLOOR = 0.05;
const VEL_REF_RATE = 48000;
// Linear amplitude has no natural "pixels" — this is the arbitrary (but fixed) convention: a full
// -1..1 swing spans one bar-height's worth of "distance" for velocity purposes.
const LIN_DIST_SCALE = 420;
const FALLBACK_FOCUS = 90;


export function Meter({
  deviceId,
  plotBox,
  onSampleRate,
}: {
  deviceId: string;
  /** Rendered chart plot-area box (px) so the bars match the chart's Y extent (top gridline → X
   *  axis) instead of stretching past it. Null until measured → bars just fill the column. */
  plotBox: { top: number; height: number } | null;
  /** Reports the endpoint's mix sample rate (Hz, null when unknown) — the header shows it. Called
   *  only when the value changes, so it never re-renders the parent at the meter's 60 fps. */
  onSampleRate?: (hz: number | null) => void;
}) {
  const { t } = useTranslation();
  // `live` used to be derived inline from a `bar` state object holding the *whole* latest
  // MeterData, replaced on every single backend tick (~60 Hz — MeterUpdate's own emit cadence).
  // That object is a fresh JSON-parse every time, so its reference is never `===` the previous
  // one even when nothing meaningful changed, which meant React's own same-value bail-out for
  // `useState` could never kick in — `setBar` forced a full re-render of this component 60 times
  // a second, confirmed live in the profiler as ~24% of total render time versus ~0% for the
  // canvas beam painter it sits next to. The RMS/peak/LUFS marks (the only things that actually
  // read those fast-changing numbers) now update via direct DOM writes on refs instead — the same
  // "ref, not state, so the stream drives things without re-rendering React" pattern `scopeRef`
  // below already uses for the canvas. `live` itself is now real state again, but only set on an
  // actual signal on/off transition (`liveRef` below), which is rare — so it costs nothing extra.
  const [live, setLive] = useState(false);
  const liveRef = useRef(false); // last value handed to setLive — guards against a redundant call every tick
  const rmsMarkRef = useRef<HTMLElement | null>(null);
  const peakMarkRef = useRef<HTMLElement | null>(null);
  const peakDbRef = useRef(-Infinity); // the backend's follower, read by the beam's rAF loop (see PEAK_LIT_LEVEL)
  const lufsFillRef = useRef<HTMLElement | null>(null);
  const lufsMarkRef = useRef<HTMLElement | null>(null);
  const [nums, setNums] = useState<MeterData | null>(null); // throttled: readouts
  const [err, setErr] = useState<string | null>(null);
  const lastNums = useRef(0);
  const lastRate = useRef<number | null>(null);
  const { params, setParams, saveAsDefault, resetToFactory } = useTunableParams("cageq-meter-params", DEFAULTS, METER_PARAMS_MIGRATION);
  const [tuning, setTuning] = useState(false);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  useEffect(() => {
    lastRate.current = null; // a new session may report a different (or the same) rate — re-emit it
    liveRef.current = false; // a new session starts idle regardless of the last one's final state
    const unsub = meterStream.subscribe((update) => {
      const isLive = update.signal === true;
      if (isLive !== liveRef.current) {
        liveRef.current = isLive;
        setLive(isLive);
      }
      // Imperative mark positions, every tick, bypassing React entirely — these elements only
      // exist in the DOM while `live` (see the JSX below), so a null ref here just means "not
      // mounted yet" (the very tick `live` flips true, before React has committed that render) —
      // harmless, the next tick a few ms later catches up.
      if (rmsMarkRef.current) rmsMarkRef.current.style.bottom = mark(pctOf(update.rms_db, LEVEL_MIN_DB));
      peakDbRef.current = isLive ? update.peak_db : -Infinity;
      if (lufsFillRef.current) lufsFillRef.current.style.height = `${pctOf(update.short_term_lufs, LUFS_MIN)}%`;
      if (lufsMarkRef.current) lufsMarkRef.current.style.bottom = mark(pctOf(update.momentary_lufs, LUFS_MIN));
      const rate = update.sample_rate || null;
      if (rate !== lastRate.current) {
        lastRate.current = rate;
        onSampleRate?.(rate);
      }
      const now = performance.now();
      if (now - lastNums.current >= NUMS_INTERVAL_MS) {
        lastNums.current = now;
        setNums(update);
      }
    });
    // Pairs this effect's start with its own cleanup's stop, so a stop that the IPC layer happens to
    // deliver after the *next* effect's start can't kill that newer monitor (see `MonitorState`).
    const session = crypto.randomUUID();
    (async () => {
      try {
        await invoke("start_monitor", { device: deviceId || null, session });
        setErr(null);
      } catch (e) {
        setErr(String(e));
      }
    })();
    return () => {
      unsub();
      onSampleRate?.(null); // monitor is stopping — the header rate is no longer live
      invoke("stop_monitor", { session }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId]);

  // Level bar's beam canvas — sized by measuring its own container, matching Vectorscope's own
  // ResizeObserver + devicePixelRatio convention (the bar's height is dynamic, driven by `plotBox`
  // above, so a fixed canvas size isn't an option).
  // The bars (and the beam's canvas) are only there without an error: an error replaces the whole
  // meter, and the elements that come back afterwards are new ones. The effects that hold them
  // run again for those; with no dependency they stayed on the old, detached ones, and the beam
  // stayed blank after a device that failed to open was followed by one that didn't.
  const hasBars = err === null;
  const levelBarRef = useRef<HTMLDivElement | null>(null);
  const beamCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [beamSize, setBeamSize] = useState({ w: 34, h: 100 });
  useEffect(() => {
    const el = levelBarRef.current;
    if (!el) return;
    const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
    const measure = () => {
      const r = el.getBoundingClientRect();
      setBeamSize({ w: Math.max(1, Math.round(r.width * dpr)), h: Math.max(1, Math.round(r.height * dpr)) });
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // Also on a zoom change, which resizes the box on screen without firing the observer (appZoom.ts).
    window.addEventListener(APP_ZOOM_EVENT, measure);
    return () => {
      ro.disconnect();
      window.removeEventListener(APP_ZOOM_EVENT, measure);
    };
  }, [hasBars]);

  // This view's cursor on the scope playout clock (scopeClock.ts), read by the beam's rAF loop: each
  // frame takes the audio played since the last one — a ref, so the stream never re-renders React.
  const readerRef = useRef<ScopeReader | null>(null);
  useEffect(() => {
    const { reader, release } = scopeReader();
    readerRef.current = reader;
    return () => {
      readerRef.current = null;
      release();
    };
  }, []);

  // Register as a scope "viewer" — the same shared counter TimeScope/Vectorscope use (see
  // cageq-monitor's ScopeViewers doc) so the loopback accumulates and emits the raw `xy` stream
  // continuously while this meter is mounted, which is always (this component is "always on" per
  // the doc above) rather than only while an actual scope view happens to be open.
  useEffect(() => {
    void invoke("set_scope_viewer", { active: true });
    return () => void invoke("set_scope_viewer", { active: false });
  }, []);

  // The beam: this frame's raw samples are drawn into a scratch 2D canvas and handed to the
  // phosphor accumulator, which owns the decay and additive composite (see phosphor.ts).
  useEffect(() => {
    const cv = beamCanvasRef.current;
    if (!cv) return;
    // Linear light: the beam's energy model only reads right if half the energy shows as half the
    // light (see PhosphorOptions).
    const phos = createPhosphor(cv, { linearLight: true });
    if (!phos) return;
    // See Vectorscope.tsx's identical log — diagnosing a machine-specific "one view reads darker
    // than the others" report by checking whether any view silently fell back off the GPU
    // half-float accumulator (phosphor.ts's `precise`).
    if (!phos.precise) console.warn("[Meter] phosphor fell back to the 8-bit canvas accumulator (no half-float GPU support)");
    const [ar, ag, ab] = accentRgb(cv);
    // The GPU path's light, for the peak mark. The 2D fallback's mark is just the backend's follower.
    const column = phos.addSegments ? createPhosphorColumn([ar, ag, ab]) : null;
    let peakDb = -Infinity; // where the mark is
    let peakFalling = false; // left its peak (PEAK_HOLD_LEVEL)
    let peakShown = false;

    let last = performance.now();

    // Per-velocity-bucket segment buffers, reused across frames — replaces a fresh `Path2D` per
    // bucket (16) per scope window (~60/s from the backend). Path2D has no reset/clear method, so
    // the original code had no way to reuse the objects themselves; these plain typed-array buffers
    // sidestep that by storing the (cx, prevY)-(cx, y) endpoints directly and replaying them through
    // `ctx.beginPath()`/`moveTo`/`lineTo`/`stroke()` at draw time instead, which draws identically
    // (same calls, same order, just not wrapped in a Path2D object first). Only grown when a scope
    // window brings more samples than any seen before (tied to the device rate / SCOPE_MAX_POINTS,
    // effectively fixed for a session), never shrunk — `bucketCount[b]` (reset to 0 every frame)
    // bounds how much of each buffer is actually read, so stale tail contents are harmless. This is
    // the always-on twin of TimeScope's identical typed-array reuse fix (see that file's own doc for
    // why per-window allocation churn is worth avoiding — V8 accounts a typed array's backing store
    // as external memory, a trigger for full mark-compact GCs).
    let bucketCap = 0;
    const bucketY0: Float64Array[] = Array.from({ length: VEL_BUCKETS }, () => new Float64Array(0));
    const bucketY1: Float64Array[] = Array.from({ length: VEL_BUCKETS }, () => new Float64Array(0));
    const bucketCount = new Int32Array(VEL_BUCKETS);
    // The GPU path's segments instead (see `addSegments`): x0, y0, x1, y1, alpha each. Grown like
    // the bucket buffers, never shrunk.
    let segData = new Float32Array(0);
    // The beam's mono levels for the reconstruction (beamPath.ts), carried from frame to frame as
    // Vectorscope's path is (see its `histX`): the interval from levels[j] to [j + 1] drawn once its
    // taps either side are in, `nextJ` the next one, a run starting with its first level held
    // LANCZOS_A − 1 times. Grown, never shrunk.
    let levels = new Float32Array(0);
    let levelN = 0;
    let nextJ = 0;
    // The fallback's last level and its y, carried the same way (`prevH`: the bar height it's for).
    let prevY = NaN;
    let prevLin = NaN;
    let prevH = 0;

    // The 16 `rgba(...)` stroke-colour strings, one per bucket — depend only on the (fixed) accent
    // colour and `p.glow`, so they're rebuilt only when `glow` actually changes (a tuning-panel
    // drag) instead of every window (~60/s): a template-literal rebuild is a fresh string plus
    // float-to-string formatting each time, for a value that's usually identical frame to frame.
    let strokeCacheGlow = NaN;
    const strokeStyles: string[] = new Array(VEL_BUCKETS);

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

      let doseMult = 1; // see the fresh-trace branch below for why this isn't always 1
      // On the GPU path (`addSegments`) there's no canvas to start: a frame that draws nothing
      // leaves an empty trace either way.
      const gpu = phos.addSegments !== undefined;
      column?.setRows(cv.height);
      const lineWidth = Math.max(1, cv.width * p.beamWidth);
      const ctx = gpu ? null : phos.begin();
      // This frame's audio (scopeClock.ts): the samples played since the last frame.
      const take = readerRef.current?.take(now) ?? { slices: [], state: "idle" as const, rate: 48000 };
      const fresh = take.slices;
      if (take.state === "idle" || prevH !== cv.height) {
        levelN = 0;
        prevLin = NaN;
        prevH = cv.height;
      }
      // None (silence, or a late window) draws nothing: the accumulator's own decay fades the trail.
      if (fresh.length > 0) {
        // The samples played since the last frame, traced once. One dose per frame, however many
        // samples it brings: the beam's light comes per sample (BEAM_ENERGY), so they bring their
        // own time — see phosphor.ts's `windowDoseMult`. With TAU_REF/p.trailTau, the Trail/Glow
        // orthogonality fix (TAU_REF's doc).
        doseMult = windowDoseMult(dt, p.trailTau, TAU_REF);
        const W = cv.width;
        const cx = W / 2;
        const rate = take.rate > 0 ? take.rate : 48000;
        const kRef = FALLBACK_FOCUS * (VEL_REF_RATE / rate);
        const barH = cv.height;
        const energy = p.glow * BEAM_ENERGY * barH * (VEL_REF_RATE / rate);
        // On-screen y of a level: the bar's dB scale, not clamped at its floor — quieter content
        // runs off the bottom (down to one bar height below it) instead of piling up on the edge.
        const yOf = (lin: number) => (1 - Math.max(-1, Math.min(1, (toDbLin(Math.abs(lin)) - LEVEL_MIN_DB) / -LEVEL_MIN_DB))) * barH;
        const onScreen = (y: number) => Math.min(barH, Math.max(0, y));
        // Upper bounds on what this frame could need — grown only when more arrive than any buffer
        // seen so far (see the buffers' own doc above).
        let total = 0;
        for (const sl of fresh) total += sl.n;
        const intervals = total + LANCZOS_TAPS;
        if (gpu && segData.length < intervals * MAX_PIECES * 5) segData = new Float32Array(intervals * MAX_PIECES * 5);
        if (gpu && levels.length < levelN + total + LANCZOS_TAPS) {
          const grown = new Float32Array(2 * (levelN + total + LANCZOS_TAPS));
          grown.set(levels.subarray(0, levelN));
          levels = grown;
        }
        let segCount = 0;
        const hang = lineWidth / 2; // see the spot's note below
        if (!gpu && bucketCap < total) {
          bucketCap = total;
          for (let b = 0; b < VEL_BUCKETS; b++) {
            bucketY0[b] = new Float64Array(bucketCap);
            bucketY1[b] = new Float64Array(bucketCap);
          }
        }
        bucketCount.fill(0);
        for (const sl of fresh) {
          // A break in the stream: the path starts again.
          if (!sl.contiguous) {
            levelN = 0;
            prevLin = NaN;
          }
          for (let i = 0; i < sl.n; i++) {
            const lin = (sl.l[sl.start + i] + sl.r[sl.start + i]) / 2; // mono downmix, matching the backend's own convention
            const db = toDbLin(Math.abs(lin));
            const frac = Math.max(0, Math.min(1, (db - LEVEL_MIN_DB) / -LEVEL_MIN_DB));
            const y = (1 - frac) * cv.height; // canvas y=0 (top) = 0 dBFS, matching the bar's own scale
            if (gpu) {
              if (levelN === 0) {
                for (let k = 0; k < LANCZOS_A - 1; k++) levels[k] = lin;
                levelN = LANCZOS_A - 1;
                nextJ = LANCZOS_A - 1;
              }
              levels[levelN++] = lin;
            } else if (!Number.isNaN(prevLin)) {
              const dist = Math.abs(lin - prevLin) * LIN_DIST_SCALE;
              const f = dist <= kRef ? 1 : Math.max(VEL_FLOOR, kRef / dist); // ~1/velocity, floored
              let b = (f * VEL_BUCKETS) | 0;
              if (b >= VEL_BUCKETS) b = VEL_BUCKETS - 1;
              const c = bucketCount[b]++;
              bucketY0[b][c] = prevY;
              bucketY1[b][c] = y;
            }
            prevY = y;
            prevLin = lin;
          }
        }
        if (!ctx) {
          // Each interval's energy, in pieces along the reconstructed path (see BEAM_ENERGY,
          // PIECE_PX), each spread over its own on-screen length.
          let j = nextJ;
          for (; j + LANCZOS_A <= levelN - 1; j++) {
            const ya = yOf(levels[j]);
            const yb = yOf(levels[j + 1]);
            const n = Math.min(MAX_PIECES, Math.max(MIN_PIECES, Math.ceil(Math.abs(onScreen(yb) - onScreen(ya)) / PIECE_PX)));
            let y0 = ya;
            for (let k = 1; k <= n; k++) {
              const y1 = k === n ? yb : yOf(lanczosAt(levels, j - LANCZOS_A, lanczosRow(k / n)));
              const len = Math.max(MIN_SEG_PX, Math.abs(y1 - y0));
              const o = 5 * segCount++;
              segData[o] = cx;
              segData[o + 1] = y0 + hang;
              segData[o + 2] = cx;
              segData[o + 3] = (Math.abs(y1 - y0) < MIN_SEG_PX ? y0 + MIN_SEG_PX : y1) + hang;
              segData[o + 4] = energy / n / len;
              column?.deposit(segData[o + 1], segData[o + 3], segData[o + 4]);
              y0 = y1;
            }
          }
          nextJ = j;
          // Drop what no interval still to come reads.
          const d = nextJ - (LANCZOS_A - 1);
          if (d > 0) {
            levels.copyWithin(0, d, levelN);
            levelN -= d;
            nextJ -= d;
          }
        }
        if (!ctx) {
          // Fully additive: every pass adds its energy (see BEAM_ENERGY). The 2D path below
          // combines a speed bucket's overlaps once (one stroked path per bucket) and adds only
          // across buckets.
          // The beam's spot is round: as tall as the beam is wide (the Beam setting), so a turning
          // point of the waveform lights a soft band at its level rather than a one-pixel line.
          // That matters on dynamic content: each new peak lands a little higher or lower than the
          // last (a decaying note drops a fraction of a dB per cycle), and with too short a spot
          // those dwell lines stack up as stripes. Measured on a re-struck bass note with a kick
          // and a chord, small-scale ripple in the bar: ~5% with no spot, ~3.7% with a 3.6 px one,
          // ~1.2% at the bar's full width (the default beam). A steady signal never showed it — its
          // turning points all sit at one level.
          // The spot hangs below the level instead of centring on it (`hang`): this bar's top edge
          // is a reading, and half a spot above the level is 1.5 dB above the peak mark at the
          // default beam, on a typical bar. The light lands that much lower, its shape unchanged.
          phos.addSegments!({ data: segData, count: segCount, width: lineWidth, rgb: [ar, ag, ab], spot: lineWidth });
        } else {
          ctx.globalCompositeOperation = "lighter";
          ctx.lineWidth = lineWidth;
          // Flat (not round) caps: consecutive samples landing in different velocity buckets are
          // stroked separately, and round caps at their shared point would overlap and add into a
          // bright dot at every such sample — see Vectorscope's identical note.
          ctx.lineCap = "butt";
          if (strokeCacheGlow !== p.glow) {
            strokeCacheGlow = p.glow;
            for (let b = 0; b < VEL_BUCKETS; b++) strokeStyles[b] = `rgba(${ar},${ag},${ab},${(p.glow * b) / (VEL_BUCKETS - 1) / LINEAR_GLOW_SCALE})`;
          }
          // Beam blanking: brightness ∝ velocity factor, reaching zero at the fastest bucket (a beam
          // moving too fast to expose the phosphor draws nothing) — skip bucket 0.
          for (let b = 1; b < VEL_BUCKETS; b++) {
            const count = bucketCount[b];
            if (count === 0) continue;
            ctx.strokeStyle = strokeStyles[b];
            ctx.beginPath();
            const y0 = bucketY0[b];
            const y1 = bucketY1[b];
            for (let i = 0; i < count; i++) {
              ctx.moveTo(cx, y0[i]);
              ctx.lineTo(cx, y1[i]);
            }
            ctx.stroke();
          }
          ctx.globalCompositeOperation = "source-over";
        }
      }

      phos.setTone?.(p.saturation, p.contrast, p.headroom);
      phos.commit(dt, p.trailTau, p.tail, doseMult);
      column?.commit(dt, p.trailTau, p.tail, doseMult, p.saturation, p.headroom, lineWidth);

      const topRow = (level: number) => (column ? column.top(excitationShowing(level, p.contrast, [ar, ag, ab])) : -1);
      const litRow = topRow(PEAK_LIT_LEVEL);
      const target = Math.max(peakDbRef.current, litRow < 0 ? -Infinity : (litRow / cv.height) * LEVEL_MIN_DB);
      if (target >= peakDb) {
        if (target > peakDb) peakFalling = false;
        peakDb = target;
      } else {
        if (!peakFalling) {
          // The row the mark rests on (the small slack: a whole row, give or take rounding).
          const row = Math.ceil((peakDb / LEVEL_MIN_DB) * cv.height - 1e-6);
          const held = topRow(PEAK_HOLD_LEVEL);
          peakFalling = peakDb - target > PEAK_HOLD_DB || held < 0 || held > row;
        }
        if (peakFalling) peakDb = Math.max(target, peakDb - PEAK_FALL_DB_PER_SEC * dt);
      }
      const el = peakMarkRef.current;
      if (el) {
        // Outlives `live` while there's still light to top.
        const shown = peakDb > LEVEL_MIN_DB || liveRef.current;
        if (shown !== peakShown) {
          peakShown = shown;
          el.style.display = shown ? "" : "none";
        }
        if (shown) el.style.bottom = mark(pctOf(peakDb, LEVEL_MIN_DB));
      }
    };
    const stop = restLoop({
      draw: render,
      canvas: cv,
      quiet: soundQuiet,
      hidden: pageHidden,
      inputs: () => [paramsRef.current, cv.width, cv.height],
      settleMs: () => Math.max(REST_MIN_MS, settleMs(paramsRef.current.trailTau, paramsRef.current.tail, paramsRef.current.contrast, [ar, ag, ab])),
    });
    return () => {
      stop();
      phos.dispose(); // frees the GL textures/programs; a leaked context would survive the unmount
    };
  }, [hasBars]);

  if (err) return <div className="meter meter-err">{t("meter.unavailable", { error: err })}</div>;

  const showNums = live && nums != null;

  const num = (v: number | undefined) => (showNums && v != null ? fmt(v) : "—");

  const set = <K extends keyof Params>(k: K, v: Params[K]) => setParams((prev) => ({ ...prev, [k]: v }));
  // `log`: the slider moves through the range by equal ratios instead of equal steps — for a range
  // spanning a few hundred times, where a linear slider spends nearly all its travel on the top end.
  // Its value is rounded to three significant digits rather than to `step`, which a fixed step
  // couldn't do evenly across such a range (unused for it).
  const CONTROLS: { key: keyof Params; label: string; hint: string; min: number; max: number; step: number; log?: boolean }[] = [
    { key: "trailTau", label: t("scope.trail"), hint: t("scope.trailHint"), min: 0.02, max: 0.6, step: 0.01 },
    { key: "tail", label: t("scope.tail"), hint: t("scope.tailHint"), min: 1, max: 48, step: 1 },
    // Far below the other views' range: the additive beam deposits many passes per window (see DEFAULTS).
    { key: "glow", label: t("scope.glow"), hint: t("scope.glowHint"), min: 0.0002, max: 0.05, step: 0, log: true },
    { key: "beamWidth", label: t("scope.beam"), hint: t("scope.beamHint"), min: 0.1, max: 1, step: 0.05 },
    { key: "saturation", label: t("scope.saturation"), hint: t("scope.saturationHint"), min: 0, max: 10, step: 0.1 },
    { key: "contrast", label: t("scope.contrast"), hint: t("scope.contrastHint"), min: 1, max: 3, step: 0.05 },
    { key: "headroom", label: t("scope.headroom"), hint: t("scope.headroomHint"), min: 0.5, max: 16, step: 0.1 },
  ];

  return (
    <div className={`meter${live ? "" : " meter-idle"}`}>
      <div className="vs-tools">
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
        <div className="vs-tuning meter-tuning">
          <div className="vs-tune-head">
            <span className="vs-tune-title">{t("scope.tune")}</span>
            <button type="button" className="vs-tune-reset" onClick={saveAsDefault}>
              {t("scope.saveDefault")}
            </button>
            <button type="button" className="vs-tune-reset" onClick={resetToFactory}>
              {t("scope.reset")}
            </button>
            <button type="button" className="vs-tune-close" title={t("scope.close")} aria-label={t("scope.close")} onClick={() => setTuning(false)}>
              ×
            </button>
          </div>
          {CONTROLS.map((cc) => {
            const dp = cc.step >= 1 ? 0 : cc.step >= 0.1 ? 1 : cc.step >= 0.01 ? 2 : cc.step >= 0.001 ? 3 : 4;
            // A log slider runs 0..LOG_STEPS over ln(min)..ln(max); its value is rounded to `step`.
            const LOG_STEPS = 400;
            const span = Math.log(cc.max / cc.min);
            const fromSlider = (v: number) => (cc.log ? Number((cc.min * Math.exp((v / LOG_STEPS) * span)).toPrecision(3)) : v);
            const toSlider = (x: number) => (cc.log ? (Math.log(Math.max(x, cc.min) / cc.min) / span) * LOG_STEPS : x);
            return (
              <label key={cc.key} className="vs-tune-row" title={cc.hint}>
                <span className="vs-tune-label">{cc.label}</span>
                <input
                  name={`meter-${cc.key}`}
                  type="range"
                  min={cc.log ? 0 : cc.min}
                  max={cc.log ? LOG_STEPS : cc.max}
                  step={cc.log ? 1 : cc.step}
                  value={toSlider(params[cc.key])}
                  onChange={(e) => set(cc.key, fromSlider(Number(e.currentTarget.value)))}
                />
                <b>{cc.log ? String(params[cc.key]) : params[cc.key].toFixed(dp)}</b>
              </label>
            );
          })}
          <div className="vs-tune-sep" />
          {/* Restarts Integrated/Loudness Range/Peak Max only — momentary/short-term keep
              running (it's a full ebur128 reset under the hood, see `reset_lufs_meter`'s own doc,
              but that only matters for the three fields here that actually hold state across
              ticks). Lives in this tuning panel — the meter column itself has no room to spare
              for a labeled control, and a bare icon glyph there turned out too small to notice. */}
          <div className="vs-tune-row vs-tune-check" title={t("meter.resetTitle")}>
            <span className="vs-tune-label">{t("meter.resetLabel")}</span>
            <button type="button" className="vs-tune-reset" onClick={() => void invoke("reset_lufs_meter")}>
              {t("meter.resetButton")}
            </button>
          </div>
          <FrameCapRow />
        </div>
      )}
      <div
        className="meter-bars"
        style={
          plotBox
            ? { flex: "none", marginTop: `${plotBox.top + BAR_TOP_GAP}px`, height: `${Math.max(20, plotBox.height - BAR_TOP_GAP)}px` }
            : undefined
        }
      >
        <div className="vbar-group" title={t("meter.levelTitle")}>
          <div className="vbar" ref={levelBarRef} aria-hidden="true">
            <canvas ref={beamCanvasRef} className="vbar-beam" width={beamSize.w} height={beamSize.h} />
            <i className="vbar-ticks" />
            {live && <i ref={rmsMarkRef} className="vbar-rms" />}
            <i ref={peakMarkRef} className="vbar-peak" style={{ display: "none" }} />
          </div>
          <span className="vbar-cap">dBFS</span>
        </div>
        <div className="vbar-scale" aria-hidden="true">
          <div className="vbar-scale-track">
            {[0, -10, -20, -30, -40].map((db) => (
              <span key={db} style={{ bottom: `${pctOf(db, LEVEL_MIN_DB)}%` }}>
                {db}
              </span>
            ))}
          </div>
          <span className="vbar-cap">dB</span>
        </div>
        <div className="vbar-group" title={t("meter.lufsTitle")}>
          <div className="vbar" aria-hidden="true">
            {/* Height set by the stream, also while not `live`: after a stream just ends, it falls to
                nothing over the short-term window's 3 s. */}
            <i ref={lufsFillRef} className="vbar-lufs" style={{ height: "0%" }} />
            <i className="vbar-ticks" />
            {live && <i ref={lufsMarkRef} className="vbar-lufs-m" />}
          </div>
          <span className="vbar-cap">LUFS</span>
        </div>
      </div>
      <div
        className="meter-read"
        title={t("meter.readoutTitle")}
        style={
          // Pins the readout to exactly where the bars visually end — the same
          // plotBox.top/height JS already uses to size `.meter-bars` itself (see its own inline
          // style above; BAR_TOP_GAP cancels out: marginTop + height = plotBox.top + plotBox.height).
          // Deliberately not CSS `top:100%`: that resolves against `.meter`'s own *rendered* flex
          // box, which isn't reliably the bars' bottom edge — `.meter`/`.meter-bars` both carry
          // `flex:1 1 auto` and can grow to fill leftover cross-axis space handed down from
          // `.chart-row`'s `align-items:stretch`, so "100% of .meter" silently drifted below the
          // bars' actual bottom instead of sitting flush against it.
          plotBox ? { top: `${plotBox.top + plotBox.height}px` } : undefined
        }
      >
        {/* One tooltip on the whole grid (`meter.readoutTitle`), not one per cell — seven cells
            packed this tight meant the mouse could barely cross the readout without a native
            tooltip popping up and covering the very numbers it was meant to explain. */}
        <span className="mr-k">pk</span>
        <span className={`mr-v${showNums && nums!.peak_db > 0 ? " mr-over" : ""}`}>{num(nums?.peak_db)}</span>
        <span className="mr-k">M</span>
        <span className="mr-v">{num(nums?.momentary_lufs)}</span>
        <span className="mr-k">rms</span>
        <span className="mr-v">{num(nums?.rms_db)}</span>
        <span className="mr-k">S</span>
        <span className="mr-v">{num(nums?.short_term_lufs)}</span>
        <span className="mr-k">I</span>
        <span className="mr-v">{num(nums?.integrated_lufs)}</span>
        <span className="mr-k">LRA</span>
        <span className="mr-v">{num(nums?.loudness_range)}</span>
        <span className="mr-k">pkMax</span>
        <span className={`mr-v${showNums && nums!.true_peak_max_db > 0 ? " mr-over" : ""}`}>{num(nums?.true_peak_max_db)}</span>
        {/* The grid's own trailing empty slot (7 pairs don't fill the last row's 4 cells) — a much
            more discoverable spot than burying this in the tuning panel (still there too, for
            anyone who goes looking there instead). */}
        <button
          type="button"
          className="mr-reset"
          title={t("meter.resetTitle")}
          aria-label={t("meter.resetButton")}
          onClick={() => void invoke("reset_lufs_meter")}
        >
          ↺
        </button>
      </div>
    </div>
  );
}
