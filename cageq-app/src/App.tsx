import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { useTranslation, Trans } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { listen, emit } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { openUrl } from "@tauri-apps/plugin-opener";
import { LANGS, setLang, type LangCode } from "./i18n";
import { loudnessDb } from "./kWeighting";
import { Band, composedCurveDb, expandHighPass, expandTilts, highPassFc, HP_DEFAULT, logGrid, type ResponseModel, TILT_HI_HZ, TILT_LO_HZ, TILT_MAX_SLOPE } from "./biquad";
import { EqChart, EQ_V_INSET_FRAC, Marker, PHASE_COLOR, PhaseCurve, RefCurve, Series, SpectrumData, SPEC_FFT_DEFAULT, snapFftSize } from "./EqChart";
import { ImpulseChart } from "./NerdCharts";
import { appZoom, fitAppToWindow } from "./appZoom";
import { GAIN_MAX, GAIN_MIN, ToneGrid } from "./ToneGrid";
import { ScrubNumber } from "./ScrubNumber";
import { Meter } from "./Meter";
import { spectrumStream } from "./streams";
import { useChangesBlocked } from "./engineWatch";
import { Vectorscope } from "./Vectorscope";
import { TimeScope } from "./TimeScope";
import { SpectrumScope } from "./SpectrumScope";
import ApoSetup, { computeEngineReason, eqInSignalPath, type ApoSetupStatus } from "./ApoSetup";
import { ExportDialog } from "./ExportDialog";
import { ToneProbe, ToneToggle } from "./ToneProbe";
import { tone } from "./toneStore";
import "./App.css";

type Headphone = { source: string; form_factor: string; name: string; path: string; rig: string };
type Target = { name: string; path: string };
type AudioDevice = { id: string; name: string; eqapo_pattern: string; eqapo_enabled: boolean };
type ApplyResult = {
  hash: string;
  device: string;
  cageq_path: string;
  cageq_text: string;
  preamp_db: number;
  clipping_warning: boolean;
  filters: Band[]; // bands written (AutoEq fit + custom) — drawn by the chart
  reference_curve: { f: number; db: number }[]; // ideal-correction overlay (empty for Dry)
  g_target_db: number; // loudness target the curve wants
  g_max_peak_db: number; // composed-curve peak
  model: ResponseModel; // the *effective* model `filters` are realised in — what every curve must be drawn in
};
// The filter-model toggle's state (`get_response_model` / `set_response_model`): the user's
// preference, what is actually applied, and whether the current backend can realise the matched
// model at all (Equalizer APO cannot — it designs its own RBJ filters).
type ResponseModelState = { preference: ResponseModel; effective: ResponseModel; available: boolean };
type ResponseModelUpdate = { state: ResponseModelState; applied: ApplyResult | null };
type Status = {
  startup: string;
  config_dir: string;
  config_source: string;
};
// `invoke("status")` returns a fresh object every call, so a naive `setStatus(await invoke(...))`
// on the 3s poll below re-renders the whole (large) App tree every 3s even when nothing in it
// actually changed — measured live in the profiler as a recurring >25ms render against ~1ms
// normal ones. `Status` is flat primitives, so a field-by-field compare is cheap and lets the
// poll's `setStatus` call return the *same* object when unchanged, which React treats as a no-op.
function statusEqual(a: Status, b: Status): boolean {
  return (
    a.startup === b.startup &&
    a.config_dir === b.config_dir &&
    a.config_source === b.config_source
  );
}
/** A handler with one identity for the component's lifetime that always runs the latest `fn`:
 *  passed to a memoized child (ToneGrid) so the app's every re-render doesn't hand it new
 *  functions and defeat the memo. Updated after commit, not during render: a transition's render
 *  can be thrown away, and its closure must not become the live one. */
function useStableHandler<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}
const noop = () => {};
type LoudnessMode = "Comparison" | "FinalVolume";
type LoudnessSettings = { base_pregain_db: number; isp_headroom_db: number; mode: LoudnessMode };
type LoudnessUpdate = { settings: LoudnessSettings; applied: ApplyResult | null };
type SlotName = "A" | "B" | "Dry";
// Mirrors biquad's FilterKind. "Bandpass" only ever appears in the isolate *result* (drawn on
// the chart), never as an editable band — the grid cycles Peaking/LowShelf/HighShelf/Tilt.
type FilterKind = "Peaking" | "LowShelf" | "HighShelf" | "Bandpass" | "Tilt" | "HighPass";
// `slope` (dB/oct): a HighPass band only. See biquad.ts's `Band`.
type CustomFilter = { kind: FilterKind; freq_hz: number; gain_db: number; q: number; slope?: number; fixed?: boolean; enabled?: boolean; macro?: string };
// Custom EQ is split into three per-slot **stages** — organizational groups of bands
// that all sum into the one biquad cascade (EqAPO flattens everything; the Rust core still
// receives a single combined list, so it's unchanged). Each stage toggles on/off as a whole.
// The fixed Bass/Treble/Air macros live in `tone`.
type StageId = "fit" | "content" | "tone";
type Stage = { enabled: boolean; bands: CustomFilter[] };
type Stages = { fit: Stage; content: Stage; tone: Stage };
// `flat: true` means the slot opted out of AutoEq's fit entirely ("flat start") —
// no measurement, no optimizer, the Fit/Content/Tone stages are the whole correction.
// `measurementPath`/`targetPath` are left whatever they last were (not cleared) so
// toggling back to AutoEq restores the picker instead of losing the pick.
// `infrasoundAck`: the user dismissed the infrasound notice for this document (absent = not).
type SlotInputs = { model: string; measurementPath: string; targetPath: string; flat: boolean; stages: Stages; infrasoundAck?: boolean };
type Selection = { headphone: string | null; target: string | null };
// A slot's last computed fit, persisted so launch can write cageq.txt immediately without
// waiting on the ~1–2 s cold AutoEq fit (launch-from-cache). Exactly the fields the
// core needs to seed a slot and compose the preamp: the composed bands + the two curve
// quantities (+ the chart reference). The fit is deterministic in its inputs, so the
// cached bands equal a fresh fit's; a background re-fit warms the backend's fit cache.
// `model`: what the fit was computed in — absent in blobs saved before the model existed (RBJ).
type PersistedFit = { device: string; filters: Band[]; g_target_db: number; g_max_peak_db: number; reference_curve: { f: number; db: number }[]; model?: ResponseModel };
// Resume blob (UI-owned shape; the backend stores/returns it verbatim).
type Resume = {
  activeSlot: SlotName;
  deviceId: string;
  slots: { A: SlotInputs | null; B: SlotInputs | null };
  fits?: { A: PersistedFit | null; B: PersistedFit | null };
  activeStage?: StageId; // which stage tab was last selected (defaults to fit on first run)
  slotPreset?: { A: LoadedRef | null; B: LoadedRef | null }; // which preset each slot was loaded from
};

// Tone layer — three always-present **fixed** grid bands (0 dB by default,
// non-removable, type locked), the classic warmth/brightness/air triad. They replace the
// old separate macro sliders; everything else is a normal, removable band.
//   • Bass   — LowShelf 105 Hz  (AutoEq's own constant): warmth / body.
//   • Treble — HighShelf 4 kHz: brightness / presence. Deliberately NOT AutoEq's 10 kHz
//     ("air") shelf — 10 kHz is barely a loudness event; 4 kHz sits at the K-weighting
//     peak, so it's the impactful control and the match responds to it.
//   • Air    — HighShelf 12 kHz: the subtle top-octave sparkle the 4 kHz Treble gives up.
//     Splitting it off lets Treble stay impactful without reaching into the harsh
//     presence region, and gives "air" back as its own taste control.
// Each carries a frontend-only `macro` id so the grid can label the two high-shelves
// apart (Treble vs Air) and a restart-restore can re-seed the right band by identity.
const macroBass = (gain_db = 0): CustomFilter => ({ kind: "LowShelf", freq_hz: 105, gain_db, q: 0.7, fixed: true, macro: "Bass" });
const macroTreble = (gain_db = 0): CustomFilter => ({ kind: "HighShelf", freq_hz: 4000, gain_db, q: 0.7, fixed: true, macro: "Treble" });
const macroAir = (gain_db = 0): CustomFilter => ({ kind: "HighShelf", freq_hz: 12000, gain_db, q: 0.7, fixed: true, macro: "Air" });
/** A fresh tone layer: the three 0 dB macro bands (level-neutral). */
const defaultTone = (): CustomFilter[] => [macroBass(), macroTreble(), macroAir()];

/** Guarantee the three fixed macros are present (0 dB if absent), preserving any existing
 *  gain/Fc/Q/bypass — by `macro` id, or by shape for pre-Air saved slots (no id). Keeps
 *  non-fixed bands. Applied when loading tone from persisted/slot data. */
function ensureMacros(cf: CustomFilter[]): CustomFilter[] {
  const find = (macro: string, kind: FilterKind, freq: number) =>
    cf.find((f) => f.fixed && (f.macro === macro || (!f.macro && f.kind === kind && Math.abs(f.freq_hz - freq) < 1000)));
  const seed = (fresh: CustomFilter, found?: CustomFilter): CustomFilter =>
    found ? { ...fresh, gain_db: found.gain_db, freq_hz: found.freq_hz, q: found.q, enabled: found.enabled } : fresh;
  return [
    seed(macroBass(), find("Bass", "LowShelf", 105)),
    seed(macroTreble(), find("Treble", "HighShelf", 4000)),
    seed(macroAir(), find("Air", "HighShelf", 12000)),
    ...cf.filter((f) => !f.fixed),
  ];
}

// --- Stages -----------------------------------------------------------
// Three fixed, well-named stages (deliberately not user-definable — arbitrary stages lose
// the semantic grouping that's their whole point, and EqAPO sums them anyway). Order is
// display-only; the summed response is order-independent.
const STAGE_ORDER: StageId[] = ["fit", "content", "tone"];
// Stage display labels/hints are localized — see the `stageLabel`/`stageHint` helpers (i18n keys
// `stages.<id>.label` / `.hint`). The ids (fit/content/tone) stay English internally.

/** A fresh three-stage set: Fit/Content empty, Tone seeded with the 0 dB fixed macros. */
const defaultStages = (): Stages => ({
  fit: { enabled: true, bands: [] },
  content: { enabled: true, bands: [] },
  tone: { enabled: true, bands: defaultTone() },
});

/** A tilt saved before the constant-slope tilt (0.22) was two complementary shelves at its `freq_hz`:
 *  `gain_db` was the span between its two plateaus and `q` the shelves' Q. A tilt now has no Q (0 —
 *  which is how the old ones are told apart) and `gain_db` is its slope in dB/oct. Converted to the
 *  slope that spans the same `gain_db` across 20 Hz – 20 kHz, so the response's extremes are kept
 *  and only its shape between them changes. */
function migrateTilt<B extends { kind: FilterKind; gain_db: number; q: number }>(b: B): B {
  if (b.kind !== "Tilt" || !(b.q > 0)) return b;
  const slope = b.gain_db / Math.log2(TILT_HI_HZ / TILT_LO_HZ);
  return { ...b, gain_db: Math.round(Math.max(-TILT_MAX_SLOPE, Math.min(TILT_MAX_SLOPE, slope)) * 100) / 100, q: 0 };
}
/** Whether a cached fit's filter list still holds a pre-0.22 tilt (see {@link migrateTilt}): the
 *  backend would read its span as a slope, so such a fit is dropped and recomputed instead. */
const hasLegacyTilt = (bands: Band[]) => bands.some((b) => b.kind === "Tilt" && b.q > 0);

/** Coerce a persisted/partial stage set to the full shape: all three present, Tone's fixed
 *  macros guaranteed. Used on every load from slot / preset / resume data. */
function normalizeStages(raw?: Partial<Stages> | null): Stages {
  const stage = (s: Partial<Stage> | undefined, isTone: boolean): Stage => ({
    enabled: s?.enabled ?? true,
    bands: (isTone ? ensureMacros(s?.bands ?? defaultTone()) : (s?.bands ?? [])).map(migrateTilt),
  });
  return { fit: stage(raw?.fit, false), content: stage(raw?.content, false), tone: stage(raw?.tone, true) };
}

/** Deterministic JSON with object keys sorted recursively (arrays keep their order). So the
 *  same *values* always produce the same string regardless of key insertion order — which
 *  differs between a fresh in-memory object and one reparsed from the persisted resume blob
 *  (serde may reorder map keys). Lets a stored signature compare by value, not by text. */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  // Undefined-valued keys are skipped, as JSON.stringify skips them: the persisted blob never has
  // them, so a field cleared in memory (a band leaving HighPass drops `slope`) must sign the same.
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(",")}}`;
}

/** A stable fingerprint of a slot's *document* (model + measurement + target + all stages),
 *  used to tell whether the editor has diverged from the preset last loaded into a slot
 *  (the "dirty" flag). Compared against the sig captured at load time — see `slotPreset`.
 *  Canonical (sorted-key) so it survives a persist→reload round-trip unchanged. */
const presetSig = (model: string, measurementPath: string, targetPath: string, flat: boolean, stages: Stages, infrasoundAck = false) =>
  // `infrasoundAck` only when set, so a document without it signs exactly as before it existed.
  stableStringify({ model, measurementPath, targetPath, flat, stages, infrasoundAck: infrasoundAck || undefined });

/** Which preset (or archived version) a slot was last loaded from, plus the document sig at
 *  load time — so the slot can show the preset name and flag divergence. Persisted in the resume
 *  blob; `sig` is the clean baseline for the dirty check. `at` identifies *which* version was
 *  loaded — `"head"` for the preset's current state, or an archived version's own timestamp —
 *  rather than caching its vN label: the label is position-based (v1, v2, …) and every other
 *  version's position shifts whenever one is deleted, so a cached string goes stale the moment
 *  that happens elsewhere. The label is derived live from `library` at render time instead (see
 *  `presetVerLabel`), so it always matches what the versions list itself shows. */
type LoadedRef = { id: string; name: string; at?: number | "head"; sig: string };

/** The custom bands actually written: every enabled stage's enabled bands, in stage order —
 *  what rides to the backend (appended to the AutoEq fit) and drives the policy. */
/** A high-pass band leaves here as its second-order sections (`expandHighPass`): the backend, the
 *  applied filter list it hands back, and so `totalBandsUsed` all count sections, which is what
 *  CAGEq's own APO actually runs. */
const appliedBands = (st: Stages): Band[] =>
  expandHighPass(STAGE_ORDER.flatMap((id) => (st[id].enabled ? st[id].bands.filter((b) => b.enabled !== false) : [])));

/** Mirrors `MAX_BANDS` in `cageq-apo/src/dsp.rs` — CAGEq's own APO holds coefficients in a
 *  fixed-size array and refuses anything past this, silently as far as this app used to be
 *  concerned: the config file has no write-time cap, so an oversized correction wrote to disk
 *  without complaint and then failed invisibly the next time anything tried to load or push it
 *  (the live push's own refusal was discarded, and a load failure inside audiodg never crosses
 *  back to the app at all). The
 *  EqAPO backend has no equivalent limit, so this only bites once CAGEq's own APO is the active
 *  backend — exactly the case that's now reachable without a restart. Checked client-side
 *  instead: refusing to add a band that would exceed it here is the only place in the whole
 *  chain that can actually explain *why* to the user, rather than a correction that quietly
 *  stops taking effect somewhere the app can never see.
 *
 *  Update if `MAX_BANDS` ever changes — no shared source of truth between Rust and TS here,
 *  same as `DRY_FADE_MS`/`RAMP_MS`'s own cross-file duplication elsewhere in this codebase.
 *  Doubled to 64 alongside the Rust constant, to give `SlotAssignment`'s `Fc`-limited slot
 *  reuse headroom (a slot held back from an unrelated band doesn't shrink the real band count,
 *  but does use up array space until something close enough reclaims it). */
/** How far a measured layout height (CSS px) may move before the chart-size state follows it.
 *  Those heights are on-screen rects divided by the app's zoom, and Chromium snaps each zoom's layout
 *  to device pixels, so the same layout reads a few thousandths of a pixel apart at neighbouring
 *  zooms. Followed exactly, that closed a loop with the fit-to-window zoom (appZoom.ts), which
 *  depends on these heights: live, the zoom flipped between 1.41297 and 1.41298 forever, and every
 *  flip forced a full-page relayout and repaint (~17 fps at 4K, mostly CPU raster). Half a pixel
 *  is far above that noise and far below anything visible. */
const LAYOUT_DEADBAND_PX = 0.5;
function settled(prev: number | null, next: number | null): boolean {
  return prev !== null && next !== null && Math.abs(next - prev) < LAYOUT_DEADBAND_PX;
}

const MAX_BANDS = 64;

/** Gain at 16 Hz (dB, preamp excluded) above which the infrasound notice suggests a high-pass.
 *  Below it the lift is small next to the ordinary level variation of real content; at it, the
 *  typical AutoEq bass shelf on an open-back (+4-6 dB carried down to DC) is caught. */
const INFRASOUND_HINT_DB = 3;

// "flat start": a synthetic option folded into the header's measurement `<select>`
// rather than a separate control, so it's selectable regardless of what's in (or not in) the
// Headphone box — including an unmatched or empty model, exactly the case it exists for. Never
// sent anywhere as a real measurement path; the select's own onChange translates it to/from the
// `flat` boolean that actually crosses to the backend (see `writeFit`).
const FLAT_MEASUREMENT = "__flat__";

/** Solo: which band, in which stage, is soloed (hear only it, within its stage). */
type Solo = { stage: StageId; idx: number };
// The Q of EqChart's middle-mouse "frequency finder" sweep's bandpass — "relatively high" per the
// feature's own ask, narrow enough to isolate a single resonance while sweeping without being
// fiddly to land on by ear. No principled ideal value; retune freely if it doesn't feel right.
const SWEEP_Q = 8;
// The band the tone probe's boost / cut buttons insert: narrow (about a third of an octave
// wide), and a modest ±3 dB to start from — the point is to dial it in by ear from there.
const TONE_BAND_Q = 5;
const TONE_BAND_GAIN_DB = 3;
/** A press near an existing narrow peak adds to it rather than stacking a second band on top:
 *  within this many octaves of the tone, and at least this Q (a broad band there is shaping
 *  something else, so the press gets a band of its own). */
const TONE_MERGE_OCT = 1 / 6;
const TONE_MERGE_MIN_Q = 2;
/** Apply a solo to a stage set for the *applied* cascade only — never mutates the stored bands.
 *  Forces the soloed band's stage on and every other band in that stage off; other stages are
 *  untouched. The loudness match then recomputes the preamp for the reduced cascade (auto-gain). */
function soloStages(stages: Stages, solo: Solo | null): Stages {
  if (!solo) return stages;
  const st = stages[solo.stage];
  if (!st || solo.idx < 0 || solo.idx >= st.bands.length) return stages;
  return {
    ...stages,
    [solo.stage]: { enabled: true, bands: st.bands.map((b, i) => ({ ...b, enabled: i === solo.idx })) },
  };
}

/** Migrate a slot's inputs to the stages shape — new blobs already carry `stages`; a
 *  pre-stages blob had a single `customFilters` list, which becomes the Tone stage. */
function migrateInputs(inp: Partial<SlotInputs> & { customFilters?: CustomFilter[] }): SlotInputs {
  const stages = inp.stages
    ? normalizeStages(inp.stages)
    : normalizeStages({ tone: { enabled: true, bands: inp.customFilters ?? defaultTone() } });
  return {
    model: inp.model ?? "",
    measurementPath: inp.measurementPath ?? "",
    targetPath: inp.targetPath ?? "",
    flat: inp.flat ?? false, // older blobs predate "flat start" — always AutoEq-origin
    stages,
    infrasoundAck: inp.infrasoundAck,
  };
}

/** Migrate the saved library to the stages shape: pre-stages templates carried
 *  `customFilters` (→ a Tone-stage template), presets carried `customFilters` (→ all
 *  stages with just Tone filled). New-shape entries pass through normalized. */
type LegacyTemplate = { id: string; name: string; stage?: StageId; bands?: CustomFilter[]; customFilters?: CustomFilter[] };
type LegacyPreset = {
  id: string; name: string; model: string; measurementPath: string; targetPath: string; flat?: boolean;
  stages?: Partial<Stages>; customFilters?: CustomFilter[]; infrasoundAck?: boolean;
  versions?: (Partial<PresetState> & { at?: number })[];
};
function normalizeLibrary(lib: { templates?: LegacyTemplate[]; presets?: LegacyPreset[] } | null): Library {
  const templates: FilterTemplate[] = (lib?.templates ?? []).map((t) =>
    t.stage
      ? { id: t.id, name: t.name, stage: t.stage, bands: (t.bands ?? []).map(migrateTilt) }
      : { id: t.id, name: t.name, stage: "tone", bands: ensureMacros(t.customFilters ?? []).map(migrateTilt) },
  );
  const presets: UserPreset[] = (lib?.presets ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    model: p.model,
    measurementPath: p.measurementPath,
    targetPath: p.targetPath,
    flat: p.flat ?? false, // older presets predate "flat start" — always AutoEq-origin
    stages: p.stages ? normalizeStages(p.stages) : normalizeStages({ tone: { enabled: true, bands: p.customFilters ?? defaultTone() } }),
    infrasoundAck: p.infrasoundAck,
    versions: (p.versions ?? []).map((v) => ({
      at: v.at ?? 0,
      model: v.model ?? p.model,
      measurementPath: v.measurementPath ?? p.measurementPath,
      targetPath: v.targetPath ?? p.targetPath,
      flat: v.flat ?? p.flat ?? false,
      stages: normalizeStages(v.stages),
      infrasoundAck: v.infrasoundAck,
    })),
  }));
  return { presets, templates };
}

// Preset export/import: the whole library (session presets with their versions, plus the
// user's filter templates) in one file, to move it to another machine or take it along for a
// demo. The library's own shape, tagged so an import can tell a CAGEq preset file from any
// other JSON and refuse one written by a newer, incompatible CAGEq.
const LIBRARY_FILE_FORMAT = "cageq-presets";
const LIBRARY_FILE_VERSION = 1;

function libraryFileText(lib: Library, appVersion: string): string {
  return JSON.stringify(
    { format: LIBRARY_FILE_FORMAT, version: LIBRARY_FILE_VERSION, app: appVersion, exported: new Date().toISOString(), presets: lib.presets, templates: lib.templates },
    null,
    2,
  );
}

/** A preset file's library (normalized like a stored one, so older shapes migrate the same
 *  way), or why it can't be used. */
function parseLibraryFile(text: string): Library | "notPresets" | "newer" {
  let o: { format?: unknown; version?: unknown; presets?: unknown; templates?: unknown };
  try {
    o = JSON.parse(text);
  } catch {
    return "notPresets";
  }
  if (o?.format !== LIBRARY_FILE_FORMAT || typeof o.version !== "number") return "notPresets";
  if (o.version > LIBRARY_FILE_VERSION) return "newer";
  return normalizeLibrary({
    presets: Array.isArray(o.presets) ? (o.presets as LegacyPreset[]) : [],
    templates: Array.isArray(o.templates) ? (o.templates as LegacyTemplate[]) : [],
  });
}

/** Add `incoming` to `current` without touching anything already there. An entry whose content
 *  matches one already present (ignoring id and name) is skipped — re-importing the same file, or
 *  importing back what came from here, adds nothing, even after a clash renamed it on the way in.
 *  Everything else is added: under a fresh id if its id is taken, and as "Name (2)" if its name
 *  is (names are what the list shows and what a save finds a preset by). */
function mergeLibrary(current: Library, incoming: Library): { library: Library; presets: number; templates: number } {
  const body = <T extends { id: string; name: string }>(e: T) => stableStringify({ ...e, id: undefined, name: undefined });
  const add = <T extends { id: string; name: string }>(have: T[], incoming: T[]): [T[], number] => {
    const out = [...have];
    let added = 0;
    for (const e of incoming) {
      if (out.some((h) => body(h) === body(e))) continue;
      const taken = (n: string) => out.some((h) => h.name.toLowerCase() === n.toLowerCase());
      let name = e.name;
      for (let k = 2; taken(name); k++) name = `${e.name} (${k})`;
      out.push({ ...e, id: out.some((h) => h.id === e.id) ? crypto.randomUUID() : e.id, name });
      added++;
    }
    return [out, added];
  };
  const [presets, np] = add(current.presets, incoming.presets);
  const [templates, nt] = add(current.templates, incoming.templates);
  return { library: { presets, templates }, presets: np, templates: nt };
}

// Presets are bass/treble/air gain triples applied to the three fixed macro bands;
// picking one resets the tone to exactly those three bands at the given gains.
// `name` is the stable identity (feeds the curated template id, persisted); `key` is its i18n
// label key — so the display name localizes without changing the id.
const TONE_PRESETS: { name: string; key: string; bass: number; treble: number; air: number }[] = [
  { name: "Flat", key: "flat", bass: 0, treble: 0, air: 0 },
  { name: "Bass boost", key: "bassBoost", bass: 6, treble: 0, air: 0 },
  { name: "Treble boost", key: "trebleBoost", bass: 0, treble: 5, air: 0 },
  { name: "Airy", key: "airy", bass: 0, treble: 0, air: 5 },
  { name: "V-shape", key: "vShape", bass: 5, treble: 4, air: 2 },
  { name: "Warm", key: "warm", bass: 4, treble: -3, air: -3 },
  { name: "Bright", key: "bright", bass: -2, treble: 4, air: 3 },
];
// name → i18n label key, for translating the curated templates' display names.
const TONE_PRESET_KEY: Record<string, string> = Object.fromEntries(TONE_PRESETS.map((p) => [p.name, p.key]));

// Preset library. Two kinds, deliberately different in scope:
//   • FilterTemplate — one **stage's** bands; loading drops them into that stage only.
//   • UserPreset     — a full setup (measurement + target + all stages); loading replaces all.
// Both persist in settings.json's opaque `library` blob (get_library/set_library), the
// same UI-owned-blob treatment as the resume state — no per-field Rust change.
type FilterTemplate = { id: string; name: string; stage: StageId; bands: CustomFilter[] };
// The loadable payload shared by a preset and its archived versions (everything a full load needs).
type PresetState = { model: string; measurementPath: string; targetPath: string; flat: boolean; stages: Stages; infrasoundAck?: boolean };
// A past state of a preset, kept when the user explicitly saves a new version. `at` = timestamp.
type PresetVersion = PresetState & { at: number };
// A UserPreset is its *current* state plus a linear history of explicitly-saved previous versions
// (versioning). Newest archived version is last. Loading a version drops it into the active
// slot like a preset — the built-in level-matched A/B does the actual comparison.
type UserPreset = { id: string; name: string; versions?: PresetVersion[] } & PresetState;
type Library = { presets: UserPreset[]; templates: FilterTemplate[] };

// The curated (built-in, read-only) filter templates: the classic tone shapes as the three
// fixed macro bands, all tagged to the Tone stage. A full session preset is inherently
// user-specific (it names a headphone), so there are no curated ones.
const CURATED_TEMPLATES: FilterTemplate[] = TONE_PRESETS.map((p) => ({
  id: `curated:${p.name}`,
  name: p.name,
  stage: "tone",
  bands: [macroBass(p.bass), macroTreble(p.treble), macroAir(p.air)],
}));

// Replace the entry sharing `entry.id`, or append it if new — so editing a saved item
// stays in place (no duplicate) while a fresh save lands at the end.
function upsert<T extends { id: string }>(list: T[], entry: T): T[] {
  return list.some((e) => e.id === entry.id) ? list.map((e) => (e.id === entry.id ? entry : e)) : [...list, entry];
}

// Centre frequency of the widest empty gap between existing bands, in *log* space (matching
// the chart's log axis) — with the 20 Hz–20 kHz edges as virtual neighbours so a lone band
// still gets a sensible slot. Used by the Add button so a new band never lands on a node.
function widestGapHz(bands: { freq_hz: number }[]): number {
  if (bands.length === 0) return 1000;
  const pts = [Math.log10(20), ...bands.map((b) => Math.log10(b.freq_hz)), Math.log10(20000)].sort((a, b) => a - b);
  let best = -1;
  let mid = Math.log10(1000);
  for (let i = 1; i < pts.length; i++) {
    const gap = pts[i] - pts[i - 1];
    if (gap > best) {
      best = gap;
      mid = (pts[i] + pts[i - 1]) / 2;
    }
  }
  return Math.round(10 ** mid);
}

// The IEC power glyph (line through an open arc) for the per-stage enable toggle — the app
// has no icon font, so it's inline SVG; inherits colour via currentColor.
const PowerGlyph = () => (
  <svg viewBox="0 0 16 16" width="17" height="17" aria-hidden="true">
    <path d="M8 3 L8 8.6" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
    <path d="M5.1 5.3 A4.4 4.4 0 1 0 10.9 5.3" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
  </svg>
);

// oratory1990 is the common reference measurement — default to it when a model has it.
const measurementRank = (h: Headphone) => (h.source === "oratory1990" ? 0 : 1);
// Slot A = goldenrod, Slot B = blue, Dry = neutral.
const SLOT_COLOR: Record<SlotName, string> = { A: "#daa520", B: "#3b82f6", Dry: "#9ca3af" };
const SLOT_ORDER: SlotName[] = ["A", "B", "Dry"]; // A-S-D keyboard order
// Distinct from the slot colours (A gold, B blue, Dry grey) and the ref purple: Fit cyan,
// Content pink, Tone green. (Content was amber — too close to Slot A's goldenrod.)
const STAGE_COLOR: Record<StageId, string> = { fit: "#0ea5e9", content: "#ec4899", tone: "#16a34a" };
// The read-only AutoEq-fit stage: a muted slate, distinct from the three editable stage hues —
// it isn't yours to tune, it's what AutoEq computed.
const AUTOEQ_COLOR = "#8b93a7";
const REF_COLOR = "#a855f7"; // AutoEq's ideal-correction reference (target the fit chases)
const RAW_COLOR = "#94a3b8"; // the raw headphone measurement (nerd overlay)
const TARGET_COLOR = "#7dd3fc"; // the target curve — pale blue, à la AutoEq (nerd overlay)

// Self-test verdict — **delta method**. We measure the loopback with the correction applied and
// again with it bypassed (Dry), and compare their *difference*: delta = corrected − dry. That delta
// is the EQ's own transfer function, because everything common to both captures — the pink source's
// imperfect flatness, any foreign config.txt filters, fixed system coloration — cancels exactly. So
// the leftover is purely CAGEq's contribution, which we correlate against the applied EQ curve.
type SelfTestVerdict =
  // `deviceColorDb` (on pass/mismatch, where a real Dry capture exists) is how far the Dry pink
  // noise deviates from flat — the device's *own* processing, which the delta method cancels. See
  // dry-flatness below.
  | { kind: "pass"; r: number; deviceColorDb?: number }
  | { kind: "fail" }
  | { kind: "mismatch"; r: number; deviceColorDb?: number }
  | { kind: "nosignal" }
  | { kind: "inconclusive" }
  // CAGEq's own engine is the active backend, our own test signal is playing through the device,
  // and yet its control channel is missing ("no_channel": Windows never loaded the engine for this
  // output) or its frame counter isn't advancing ("stalled"). Decided before the spectra are
  // compared at all: the loopback would otherwise report either nothing applied, or, on devices
  // with processing of their own (common on Bluetooth headphones), something unrelated shaping
  // the output, both less clear than the engine's own state.
  // "wrong_slot": the channel is missing because CAGEq is attached in a slot Windows doesn't run
  // on this device (a combined Bluetooth device attached in EFX); the Engine panel moves it.
  | { kind: "engine"; channel: "no_channel" | "stalled" | "wrong_slot" };
// Residual RMS of `y` after removing its best-fit line vs `x` — i.e. how much the curve deviates
// from a straight (tilted) line. Used to judge Dry-pink flatness: a broadband tilt/gain is allowed
// (source slope, device volume), but spectral shaping (peaks/dips/roll-off) shows up in the residual.
function flatnessResidual(x: number[], y: number[]): number {
  const n = x.length;
  if (n < 3) return 0;
  const mx = x.reduce((a, v) => a + v, 0) / n;
  const my = y.reduce((a, v) => a + v, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let k = 0; k < n; k++) {
    const dx = x[k] - mx;
    sxx += dx * dx;
    sxy += dx * (y[k] - my);
  }
  const slope = sxx > 0 ? sxy / sxx : 0;
  let ss = 0;
  for (let k = 0; k < n; k++) {
    const resid = y[k] - my - slope * (x[k] - mx);
    ss += resid * resid;
  }
  return Math.sqrt(ss / n);
}
/** Dry-pink deviation (dB RMS) above which the device is likely applying its own processing.
 *  An estimate — tune against known-transparent vs known-colouring (enhancements-on) devices. */
const DEVICE_COLOR_DB = 1.2;
type SelfTestState = { phase: "warn" } | { phase: "running" } | { phase: "done"; verdict: SelfTestVerdict };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Average `frames`' per-bin dB into one Float64Array (empty → zeros). */
function avgSpectrum(frames: SpectrumData[], n: number): Float64Array {
  const a = new Float64Array(n);
  if (frames.length === 0) return a;
  for (const f of frames) for (let i = 0; i < n; i++) a[i] += f.db[i];
  for (let i = 0; i < n; i++) a[i] /= frames.length;
  return a;
}

function selfTestVerdict(corrected: SpectrumData[], dry: SpectrumData[], bands: Band[], model: ResponseModel, fs?: number): SelfTestVerdict {
  // No (or barely any) captured frames ⇒ the loopback produced nothing — e.g. the device was
  // disabled/removed mid-test and the capture is stuck reopening. That's no-signal, not "too flat".
  if (corrected.length < 3 || dry.length < 3) return { kind: "nosignal" };
  const N = corrected[0].db.length;
  const Lc = avgSpectrum(corrected, N);
  const Ld = avgSpectrum(dry, N);
  const { f_min, f_max } = corrected[0];
  const freqs = new Float64Array(N);
  for (let i = 0; i < N; i++) freqs[i] = f_min * (f_max / f_min) ** (i / (N - 1));
  const C = composedCurveDb(bands, freqs, model, fs); // expected EQ magnitude at each bin (at the device rate)
  // Trust only bins with real energy in *both* captures (pink well above the display floor).
  const idx: number[] = [];
  for (let i = 0; i < N; i++) if (Lc[i] > -90 && Ld[i] > -90) idx.push(i);
  // Too few live bins ⇒ the test signal never really reached the loopback (wrong/muted/disabled
  // device) — that's "nothing vs nothing", not evidence the EQ is broken. Report it as such.
  if (idx.length < N / 2) return { kind: "nosignal" };
  const D = idx.map((i) => Lc[i] - Ld[i]); // measured EQ transfer function (dB)
  const Ci = idx.map((i) => C[i]);
  const n = idx.length;
  const meanD = D.reduce((a, v) => a + v, 0) / n; // constant offset (preamp difference) — irrelevant to shape
  const meanC = Ci.reduce((a, v) => a + v, 0) / n;
  let sDD = 0, sCC = 0, sDC = 0;
  for (let k = 0; k < n; k++) {
    const d = D[k] - meanD;
    const c = Ci[k] - meanC;
    sDD += d * d;
    sCC += c * c;
    sDC += d * c;
  }
  const stdD = Math.sqrt(sDD / n); // how much the measured EQ effect actually varies (dB RMS)
  const stdC = Math.sqrt(sCC / n); // how much the correction predicts
  // Dry-flatness: the generated pink reads flat in the log spectrum, so a *transparent* device
  // returns a flat Dry capture. Its deviation from flat (residual after a linear fit, so a tilt or
  // broadband gain doesn't count) is the device's own processing — the thing the delta method
  // cancels and can't see. Surfaced as an advisory alongside the EQ verdict.
  const deviceColorDb = flatnessResidual(idx.map((i) => Math.log(freqs[i])), idx.map((i) => Ld[i]));
  // NOTE: thresholds are estimates; want a little live tuning against known-good/known-broken setups.
  if (stdC < 1.5) return { kind: "inconclusive" }; // correction too flat to measure against
  if (stdD < 0.8) return { kind: "fail" }; // corrected ≈ dry → CAGEq's config isn't reaching the output
  const r = sDC / (Math.sqrt(sDD * sCC) || 1);
  // stdD can sit below stdC because the 120-bin spectrum smooths sharp high-Q filters, so allow that.
  if (r > 0.75 && stdD > 0.5 * stdC) return { kind: "pass", r, deviceColorDb };
  return { kind: "mismatch", r, deviceColorDb };
}

// The base pre-gain field, deliberately isolated from App state. Holding an arrow updates only this
// component's local value — the whole-App re-render (chart + meters + grid) that `loudness` state
// would trigger on every step is what stalled the UI thread. It commits to the parent (which owns
// the backend apply) only when you settle (debounced) or on blur/Enter. `value` re-syncs the local
// value on an *external* change (addHeadroom, restore) but ignores the echo of our own commit.
function PreampField({
  value,
  disabled,
  ariaLabel,
  onCommit,
}: {
  value: number;
  disabled: boolean;
  ariaLabel: string;
  onCommit: (db: number) => void;
}) {
  const [local, setLocal] = useState(value);
  const localRef = useRef(local);
  localRef.current = local;
  const lastCommit = useRef(value);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    if (value !== lastCommit.current) {
      setLocal(value);
      lastCommit.current = value;
    }
  }, [value]);
  const schedule = (delay: number) => {
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      lastCommit.current = localRef.current;
      onCommit(localRef.current);
    }, delay);
  };
  return (
    <ScrubNumber
      value={local}
      min={-40}
      max={0}
      mode="add"
      arrowStep={1}
      decimals={0}
      disabled={disabled}
      name="headroom"
      ariaLabel={ariaLabel}
      style={{ width: "2em", textAlign: "right" }}
      onInput={(v) => {
        setLocal(v);
        schedule(180);
      }}
      onCommit={(v) => {
        setLocal(v);
        schedule(0);
      }}
    />
  );
}

function App() {
  // i18n aliased to `tr` (App.tsx already uses `t` as a lambda param for templates/targets).
  const { t: tr, i18n } = useTranslation();
  // Localized display helpers for the identity-keyed enums (stage/slot stay English ids internally).
  const stageLabel = (id: StageId) => tr(`stages.${id}.label`);
  const stageHint = (id: StageId) => tr(`stages.${id}.hint`);
  const slotLabel = (s: SlotName) => tr(`slots.${s}`);
  const [status, setStatus] = useState<Status | null>(null);
  const [headphones, setHeadphones] = useState<Headphone[]>([]);
  const [targets, setTargets] = useState<Target[]>([]);
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [deviceId, setDeviceId] = useState("");
  // True when the last session's output device isn't currently active (e.g. unplugged) and we fell
  // back to another endpoint on launch — surfaced as a hint, cleared once the user picks a device.
  const [resumeDeviceMissing, setResumeDeviceMissing] = useState(false);
  const [query, setQuery] = useState(""); // headphone-model search / selected model name
  const [measurementPath, setMeasurementPath] = useState(""); // chosen measurement (source) path
  const [targetPath, setTargetPath] = useState("");
  // "flat start": skip AutoEq's fit entirely for the active slot. `measurementPath`/
  // `targetPath` are left as whatever they were so toggling back to AutoEq restores the pick.
  const [flat, setFlat] = useState(false);
  const [infrasoundAck, setInfrasoundAck] = useState(false); // see SlotInputs.infrasoundAck
  const [stages, setStages] = useState<Stages>(defaultStages()); // the three per-slot filter stages
  // A band's Fc is being changed and not confirmed yet: the grid keeps its columns where they are.
  const [fcMoving, setFcMoving] = useState(false);
  const [activeStage, setActiveStage] = useState<StageId>("fit"); // which stage the grid/chart edits (restored from resume)
  // Read-only "AutoEq fit" tab in the band section: shows the automatic parametric fit (not one
  // of the editable stages). A view flag, not a StageId, so `stages[activeStage]` stays valid and
  // the chart's drag nodes keep tracking the last editable stage underneath.
  const [autoEqView, setAutoEqView] = useState(false);
  // A just-added band, born highlighted so it's never hunted for. The chart always pulses its
  // node; `focusGrid` additionally scrolls the grid column in and enters its Fc edit mode —
  // set only for the keyboard/Add path, so a mouse double-click on the chart isn't yanked off
  // the chart into the grid. `nonce` re-fires the effects even when the storage idx repeats.
  const [newBand, setNewBand] = useState<{ stage: StageId; idx: number; nonce: number; focusGrid: boolean } | null>(null);
  const newBandNonce = useRef(0);
  // Cross-view hover link: the storage index of the band the pointer is over in *either* the
  // chart or the grid, so the other view highlights the matching node/column (null = none).
  const [hoverBand, setHoverBand] = useState<number | null>(null);
  // Force light/dark to override the system preference. `auto` follows the OS. Persisted across
  // reloads; applied as a `data-theme` attribute the CSS keys off. A fresh install starts dark: the
  // instruments are tuned for it, and on the light theme's softer tube backdrop their faint light
  // (haze, tails, the EQ fill) washes out. Every install that has run before already has the key
  // (the effect below writes it on first run, `auto` included), so this changes no one's choice.
  const [theme, setTheme] = useState<"auto" | "light" | "dark">(
    () => (localStorage.getItem("cageq-theme") as "auto" | "light" | "dark" | null) ?? "dark",
  );
  useEffect(() => {
    const el = document.documentElement;
    if (theme === "auto") el.removeAttribute("data-theme");
    else el.setAttribute("data-theme", theme);
    localStorage.setItem("cageq-theme", theme);
  }, [theme]);
  const cycleTheme = () => setTheme((t) => (t === "auto" ? "light" : t === "light" ? "dark" : "auto"));
  // Spectrum analyzer window size — lifted out of SpectrumScope's own per-view tune-panel state
  // because it runs backend-side, on the one shared monitor (cageq-monitor's `Spectrum`), so two
  // open spectrum views would otherwise show inconsistent control state while only one is actually
  // in effect. Live-adjustable without restarting the monitor: `fftSize` reconfigures the running `Spectrum` in place (see
  // `Spectrum::reconfigure`'s own doc for why a window-size change never needs to reopen the WASAPI
  // session). Fires its own Tauri command directly from the setter's effect below, independent of Meter's start/stop lifecycle.
  const [specFftSize, setSpecFftSize] = useState<number>(() => {
    const stored = localStorage.getItem("cageq-spec-fft-size");
    return stored === null ? SPEC_FFT_DEFAULT : snapFftSize(Number(stored));
  });
  useEffect(() => {
    localStorage.setItem("cageq-spec-fft-size", String(specFftSize));
    invoke("set_spectrum_fft_size", { fftSize: specFftSize }).catch(() => {});
  }, [specFftSize]);
  // Live post-EQ spectrum (loopback FFT) drawn on the chart. The Meter component owns start/stop
  // of the capture; here we just subscribe to the spectrum stream it produces (a Channel-backed
  // bus, see streams.ts — not `listen` events, whose per-event webview eval churned WebView2's
  // memory at this rate). A ref, not state: this arrives at up to ~60 fps for as long as the app
  // is open, and `setState` would re-render the *entire* App tree (every panel, the grid, the
  // library) on every frame indefinitely — real, continuous work that a plain function component
  // doesn't skip just because its own JSX output doesn't end up changing. EqChart reads the ref
  // itself via its own rAF loop (the same pattern the scopes use), so arrival never
  // touches React at all.
  const spectrumRef = useRef<SpectrumData | null>(null);
  // The selected output's live mix sample rate (Hz), reported by the loopback monitor (read-only
  // format display). Null when monitoring isn't running yet. Shown next to the device picker.
  const [sampleRate, setSampleRate] = useState<number | null>(null);
  useEffect(() => spectrumStream.subscribe((s) => (spectrumRef.current = s)), []);
  const chartWrapRef = useRef<HTMLDivElement>(null);
  // `.chart-wrap`'s own height, in real pixels — the single source of truth every chart view
  // (Eq/Impulse/Spectrum/Scope) fills identically via plain `width:100%;height:100%` (App.css).
  // Measured near the return, see that effect's own doc for why this replaced CSS `aspect-ratio`
  // as the *primary* mechanism (aspect-ratio stays in App.css as a same-formula fallback only).
  const [chartWrapHeight, setChartWrapHeight] = useState<number | null>(null);
  // The combined chart-row + legend area's total rendered height, captured whenever Eq/Impulse
  // (SVG-based) is showing and reused to size Spectrum/Scope's canvas-based views to the exact same
  // pixel height — see its measuring effect below chartWrapHeight's. `.chart-wrap`'s own height is now
  // JS-pinned (chartWrapHeight, above) identically for every view, so this is no longer covering
  // *that* — it's now solely reconciling `.chart-legend-host` below it (a sibling of chart-row, not
  // nested in chart-wrap): Eq's legend is a variable number of toggle chips that can wrap to a
  // second line, while Spectrum/Scope never portal anything into that host at all, so their own
  // natural height there would otherwise differ from Eq's real one and visibly jump on switch.
  //
  // Stored as the part *above* the chart's own height (the legend row and its spacing), not as
  // the absolute total: an absolute measured in Eq went stale when the width changed while
  // Spectrum/Scope showed (a maximise there), so those views kept the old size until the next
  // visit to Eq, and the content height, and with it the fit-to-window zoom, changed on switch.
  // `chartWrapHeight + chartAreaExtra` follows every width change in every view.
  const chartAreaRef = useRef<HTMLDivElement>(null);
  const [chartAreaExtra, setChartAreaExtra] = useState<number | null>(null);
  // The chart legend renders (via portal) into this full-width host *below* the chart-row, so its
  // toggle chips can use the whole width (incl. under the meters) instead of the chart's column —
  // long (localized) labels then have room. State (not a ref) so the portal target triggers a
  // render once mounted. Both the freq and time charts target it, keeping the chart-row height
  // identical across the domain swap.
  const [legendHost, setLegendHost] = useState<HTMLDivElement | null>(null);
  // Undo/redo (v1): a single stack of whole-`stages` snapshots for the *current* slot, reset on
  // slot switch (deliberately not per-slot — a history that changes meaning when you switch slots
  // is more confusing than useful). Snapshots are the immutable `stages` object, so they cost
  // nothing to keep. `historyBaseline` holds the pre-gesture state so a whole drag/scrub becomes
  // one entry; `commitToken` bumps at each commit boundary to trigger the seal effect below.
  const [undoStack, setUndoStack] = useState<Stages[]>([]);
  const [redoStack, setRedoStack] = useState<Stages[]>([]);
  const [commitToken, setCommitToken] = useState(0);
  const historyBaseline = useRef<Stages | null>(null);
  const [showAllStages, setShowAllStages] = useState(false); // library filter: templates of all stages vs the active one
  // The chart area shows one of four mutually-exclusive views (a single segmented control), named
  // for what each one actually shows rather than a Frequency/Time domain axis that stopped fitting
  // once there were two live-monitoring views alongside the two filter-design ones (spectrum's own
  // name used to be "monitor", left over from when it was literally EqChart with every curve
  // stripped — it's a dedicated CRT-style analyzer now, not a stripped-down chart):
  //   eq       — magnitude curves + spectrum backdrop (the default, editable)
  //   impulse  — impulse-response decay
  //   spectrum — clean live FFT spectrum analyzer, no filter curves
  //   scope    — stereo vectorscope (X-Y goniometer) + time-domain trace of the live loopback
  // Whether the spectrum view's frequency axis is linear (its own setting), for the tone's probe line.
  const [specLinear, setSpecLinear] = useState(false);
  const [chartView, setChartView] = useState<"eq" | "impulse" | "spectrum" | "scope">("eq");
  const impulseView = chartView === "impulse";
  const spectrumView = chartView === "spectrum";
  const scopeView = chartView === "scope";
  const [rawCurve, setRawCurve] = useState<{ f: number; db: number }[] | null>(null); // raw measured FR (nerd overlay)
  const [targetCurve, setTargetCurve] = useState<{ f: number; db: number }[] | null>(null); // the target curve (nerd overlay)
  const [result, setResult] = useState<ApplyResult | null>(null);
  const [modelState, setModelState] = useState<ResponseModelState | null>(null);
  const [modelBusy, setModelBusy] = useState(false);
  // The model every curve is drawn in: the one the last apply was *realised* in, falling back to
  // the core's effective model before anything has been applied. Never the bare preference.
  const drawModel: ResponseModel = result?.model ?? modelState?.effective ?? "Rbj";
  const [loudness, setLoudness] = useState<LoudnessSettings | null>(null);
  const [confirmFinalVolume, setConfirmFinalVolume] = useState(true); // ask before switching into Final volume
  const [pendingFinal, setPendingFinal] = useState<{ next: LoudnessSettings; jump: number } | null>(null);
  const [dontAskAgain, setDontAskAgain] = useState(false);
  // Preset library + the inline save form and a generic confirm dialog (reused for
  // the "overwrite existing?" prompt, mirroring the destructive-slot-action confirm).
  const [library, setLibrary] = useState<Library>({ presets: [], templates: [] });
  const [saveForm, setSaveForm] = useState<{ kind: "preset" | "template"; name: string; error: boolean } | null>(null);
  // Inline rename of a saved preset/template row (id + edited name). Committed on Enter/blur.
  const [renaming, setRenaming] = useState<{ kind: "preset" | "template"; id: string; name: string } | null>(null);
  const [expandedPreset, setExpandedPreset] = useState<string | null>(null); // which preset's version history is open
  const [presetSave, setPresetSave] = useState<UserPreset | null>(null); // the preset whose save dialog is open
  // What the last preset export/import did — or why it failed — shown briefly in the presets
  // panel. Failures included: they are about one file the user picked, not a state of the app,
  // so they must not outstay the moment the way the global error line does.
  const [libraryNote, setLibraryNote] = useState<{ text: string; error: boolean } | null>(null);
  useEffect(() => {
    if (!libraryNote) return;
    const t = window.setTimeout(() => setLibraryNote(null), libraryNote.error ? 9000 : 6000);
    return () => window.clearTimeout(t);
  }, [libraryNote]);
  const [exportOpen, setExportOpen] = useState(false); // mobile-export dialog open for the active slot
  const [confirmBox, setConfirmBox] = useState<{ message: string; confirmLabel: string; onConfirm: () => void } | null>(null);
  const [selfTest, setSelfTest] = useState<SelfTestState | null>(null); // output self-test
  // Solo: hear only one band within its stage (transient — never edits stored bands). A ref
  // mirror lets writeFit read the live value, and it auto-clears on any edit / slot / stage change.
  const [solo, setSolo] = useState<Solo | null>(null);
  const soloRef = useRef<Solo | null>(null);
  soloRef.current = solo;
  // Isolate: audition one (peaking) band's region — a bandpass, everything else off. A separate
  // apply path (the `isolate` command writes a bandpass-only config); mutually exclusive with solo.
  const [isolate, setIsolate] = useState<Solo | null>(null);
  const isolateRef = useRef<Solo | null>(null);
  isolateRef.current = isolate;
  // Frequency finder: EqChart's middle-mouse sweep — the same bandpass-audition idea as
  // isolate, but for an ad-hoc frequency under the cursor instead of an existing band, so there's
  // no `Solo{stage,idx}` to key off. No `useState` mirror (unlike solo/isolate above): nothing in
  // the UI reacts to sweep being active — no band row to highlight, since there's no band — it only
  // ever needs to be read from the throttled apply loop below, so a plain ref is enough.
  const sweepFreqRef = useRef<number | null>(null);
  // Tunable tone (toneStore.ts): whether it plays — subscribed to on its own, so a scrub's
  // per-frame frequency changes don't re-render App — and the band it follows, if any. Following
  // means the band's Fc edits retune it; a hand retune on the probe drops the link. Like solo, a
  // band index, so it's dropped on any structural edit (dropAudition) and on a stage switch.
  const toneOn = useSyncExternalStore(tone.subscribe, () => tone.get().on);
  const [toneLink, setToneLink] = useState<Solo | null>(null);
  const toneLinkRef = useRef<Solo | null>(null);
  toneLinkRef.current = toneLink;
  const unlinkTone = () => {
    if (toneLinkRef.current == null) return;
    toneLinkRef.current = null;
    setToneLink(null);
  };
  // Finding #1: active directives in config.txt outside CAGEq's block that stack on top of every
  // correction (e.g. EqAPO's fresh-install default preamp/example filters). Detected once after
  // load; surfaced passively (never a first-run modal) as a line + reversible review panel.
  const [foreignConfig, setForeignConfig] = useState<string[] | null>(null);
  const [foreignReview, setForeignReview] = useState<null | "review" | "done">(null);
  const [foreignDismissed, setForeignDismissed] = useState(false);
  // One-time "try CAGEq's own engine" nudge while Equalizer APO is the active backend, PLUS the
  // "your CAGEq engine build is stale" banner below — both read `apoDeviceStatus`, a second,
  // the status ApoSetup fetches and reports through `onStatus` (one fetch per device switch),
  // so it's known without the dialog open (see ApoSetup.tsx's own doc).
  // `computeEngineReason` is the shared, exported logic so nothing here ever drifts from what
  // the Engine trigger's own colour means. `apoNudgeDismissed` is `null` until both the
  // persisted dismissal and a fresh status have loaded, so that banner never flashes on for one
  // frame before either is known.
  const [apoNudgeDismissed, setApoNudgeDismissed] = useState<boolean | null>(null);
  const [apoDeviceStatus, setApoDeviceStatus] = useState<ApoSetupStatus | null>(null);
  // Stale-DLL notice is session-only, not permanent like the nudge above: staying on an old
  // build matters again every launch (a shipped fix silently not applying), where the nudge is
  // a one-time preference that deserves to be dropped once declined.
  const [apoStaleDismissed, setApoStaleDismissed] = useState(false);
  const [exposedDismissed, setExposedDismissed] = useState(false); // this session only: it comes back until repaired
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupRuns, setSetupRuns] = useState(0);
  // App version (from tauri.conf.json via getVersion) — shown in the footer so a deployed build is
  // identifiable ("I'm on vX"). The single authoritative product version.
  const [appVersion, setAppVersion] = useState("");
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {});
  }, []);
  const [activeSlot, setActiveSlot] = useState<SlotName>("A");
  // The slot asked for last, which `activeSlot` follows later: after the writes a switch waits for,
  // and then as a transition. `switchSlot` goes by this one, or a switch back in between was taken
  // for the slot already shown and dropped.
  const requestedSlotRef = useRef<SlotName>("A");
  const enteredSlotRef = useRef<SlotName>("A"); // the slot `switchSlot` last really went to
  // Drop a stale cross-view highlight when the underlying band list changes out from under a
  // still pointer (stage tab switch, slot change) — no pointerleave fires in that case.
  useEffect(() => setHoverBand(null), [activeStage, activeSlot]);
  // Last-applied inputs per editable slot (for display + reloading the controls).
  const [slotInputs, setSlotInputs] = useState<Record<"A" | "B", SlotInputs | null>>({ A: null, B: null });
  // Which preset (or archived version) was last loaded into each editable slot, with the
  // document sig captured at load time — so each slot can show its loaded preset name and a
  // "dirty" marker once the editor diverges from it. Persisted in the resume blob (below), so
  // the attribution — and any unsaved-edit dirty state — survives a restart. `ver` is the tag.
  const [slotPreset, setSlotPreset] = useState<Record<"A" | "B", LoadedRef | null>>({ A: null, B: null });
  // Last computed fit per editable slot, persisted into the resume blob so the next launch
  // writes EQ immediately from cache instead of waiting on a cold fit.
  const [slotFits, setSlotFits] = useState<Record<"A" | "B", PersistedFit | null>>({ A: null, B: null });
  // Which editable slots have a fit cached in the backend *this session*. After a
  // restart-restore the frontend has each slot's inputs but the backend cache is empty,
  // so switching to a not-yet-hydrated slot must re-fit rather than a pure re-write.
  const [hydrated, setHydrated] = useState<Record<"A" | "B", boolean>>({ A: false, B: false });
  // Gate resume-persistence until the initial restore has run, so we don't overwrite the
  // saved session with fresh defaults on the very first render.
  const [restored, setRestored] = useState(false);
  const [libraryRead, setLibraryRead] = useState(false); // the saved presets have been read
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  // Fit-to-window scaling (appZoom.ts): on every window resize, and again when the layout's height
  // changes for good — once loading ends, once there's a correction to draw, and once the chart's
  // height (`chartWrapHeight`, React state, so a render behind a width change) has caught up with
  // the layout width the fit measured at. Stable: at the design width it stops changing. Not on
  // every content change: a notice appearing would otherwise rescale the whole app under the pointer.
  const appRef = useRef<HTMLElement | null>(null);
  const hasResult = result !== null;
  useLayoutEffect(() => {
    const app = appRef.current;
    if (!app) return;
    const fit = () => fitAppToWindow(app);
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [loading, hasResult, chartWrapHeight, chartAreaExtra]);
  const [applying, setApplying] = useState(false);

  // Fit `inp` into `slot` via the backend and record it (cached bands, hydrated flag).
  // The single place a slot is (re)fitted; callers set `result` from the return value.
  async function writeFit(slot: "A" | "B", inp: SlotInputs, dev: AudioDevice): Promise<ApplyResult> {
    // Solo: while a band is soloed, the *applied* cascade is the soloed view (auto-gain via the
    // match), but we still store the real `inp` — solo is a monitoring state, not an edit.
    const soloing = soloRef.current != null;
    const applied = await invoke<ApplyResult>("apply", {
      device: dev.eqapo_pattern, // the EqAPO-matchable device pattern, not the headphone
      // Flat start: no measurement to fit, so no target either — a target is
      // meaningless without a measurement to compensate against.
      headphone: inp.flat ? null : inp.measurementPath,
      target: inp.flat ? null : inp.targetPath || null,
      slot,
      // Every enabled stage's enabled bands, summed into one list. Bypassed bands and
      // disabled stages stay in the UI but are excluded from what's written.
      customFilters: appliedBands(soloStages(inp.stages, soloRef.current)),
    });
    setSlotInputs((prev) => ({ ...prev, [slot]: inp }));
    setHydrated((prev) => ({ ...prev, [slot]: true }));
    // Remember the composed fit so the next launch can restore this slot from cache — but not
    // the soloed cascade; keep the real cached fit so a solo can't leak into the persisted slot.
    if (!soloing)
      setSlotFits((prev) => ({
        ...prev,
        [slot]: {
          device: applied.device,
          filters: applied.filters,
          g_target_db: applied.g_target_db,
          g_max_peak_db: applied.g_max_peak_db,
          reference_curve: applied.reference_curve,
          model: applied.model,
        },
      }));
    return applied;
  }

  useEffect(() => {
    // Headphone/target catalogue: on first launch (or a stale cache) this fetches the AutoEq
    // index over the network, several seconds. Kicked off immediately but deliberately NOT
    // awaited inline below — nothing on the resume-from-cache fast path (seed_slot/
    // activate_slot) actually needs it, so blocking `loading` on it would keep a returning user
    // with a cached correction staring at a spinner for no reason EqChart cares about. Populated
    // in the background whenever it resolves; the one place that still genuinely needs it
    // (no-resume fallback, below) awaits the same promise directly rather than re-requesting it.
    const catalogue = Promise.all([
      invoke<{ headphones: Headphone[] }>("list_headphones"),
      invoke<{ targets: Target[] }>("list_targets"),
    ]);
    catalogue
      .then(([hp, tg]) => {
        setHeadphones(hp.headphones);
        setTargets(tg.targets);
      })
      .catch((e) => setError(String(e)));

    (async () => {
      try {
        // First, and on its own: the presets don't depend on the backend having started, and must
        // not be saved again (as an empty library) if anything below fails.
        const lib = await invoke<Parameters<typeof normalizeLibrary>[0]>("get_library");
        if (lib) setLibrary(normalizeLibrary(lib));
        setLibraryRead(true);
      } catch (e) {
        setError(String(e));
      }
      let sessionRead = false; // the saved session is in this component's state
      try {
        setStatus(await invoke<Status>("status"));
        setLoudness(await invoke<LoudnessSettings>("get_loudness"));
        setModelState(await invoke<ResponseModelState>("get_response_model"));
        setConfirmFinalVolume(await invoke<boolean>("get_confirm_final_volume"));
        setApoNudgeDismissed(await invoke<boolean>("get_apo_nudge_dismissed"));
        // Local WASAPI enumeration (`list_render_devices`), not a sidecar call — safe to await
        // directly rather than folding into `catalogue` above.
        const dev = await invoke<AudioDevice[]>("list_devices");
        setDevices(dev);
        // Prefer a device EqAPO is actually installed on, so the default selection works.
        const initial = dev.find((d) => d.eqapo_enabled) ?? dev[0];

        // Resume: restore the last session and re-apply the active slot, so the app
        // matches reality on launch without a manual "Apply". Falls back to the older
        // selection-only restore when there's no resume blob (clean install / first run
        // after the feature landed).
        const resume = await invoke<Resume | null>("get_resume");
        const rdev = resume?.deviceId ? dev.find((d) => d.id === resume.deviceId) : undefined;
        const useDev = rdev ?? initial;
        setDeviceId(useDev?.id ?? "");
        // Last session's output isn't in the active list (e.g. unplugged) but others are, so we
        // silently fell back to `useDev` — flag it so the user knows their device is missing.
        if (resume?.deviceId && !rdev && useDev) setResumeDeviceMissing(true);

        const activeSlotName = resume?.activeSlot ?? "A";
        const activeInp = resume && resume.activeSlot !== "Dry" ? resume.slots?.[resume.activeSlot] : null;
        if (resume?.slots) {
          setSlotInputs({ A: resume.slots.A ?? null, B: resume.slots.B ?? null });
          setActiveSlot(activeSlotName);
          requestedSlotRef.current = enteredSlotRef.current = activeSlotName;
        }
        if (resume?.slotPreset) setSlotPreset({ A: resume.slotPreset.A ?? null, B: resume.slotPreset.B ?? null });
        if (resume?.activeStage) setActiveStage(resume.activeStage); // else stays "fit"

        // Launch-from-cache: seed each slot's persisted fit into the backend so both
        // slots are hydrated (A/B switching is instant) and the active one can be written
        // *immediately*, skipping the ~1–2 s cold AutoEq fit. Falls back to a fresh fit
        // below when a slot has no cached fit (older resume blob / first run after update).
        const cached = resume?.fits;
        const fits = cached && {
          A: cached.A && !hasLegacyTilt(cached.A.filters) ? cached.A : null,
          B: cached.B && !hasLegacyTilt(cached.B.filters) ? cached.B : null,
        };
        if (fits && useDev) setSlotFits({ A: fits.A ?? null, B: fits.B ?? null });
        // Everything the resume blob holds is back in state: from here on saving it loses nothing,
        // whatever fails below.
        sessionRead = true;
        if (useDev) await invoke("set_device", { device: useDev.eqapo_pattern });
        if (fits && useDev) {
          for (const s of ["A", "B"] as const) {
            const f = fits[s];
            if (!f) continue;
            await invoke("seed_slot", {
              slot: s,
              device: f.device,
              filters: f.filters,
              gTargetDb: f.g_target_db,
              gMaxPeakDb: f.g_max_peak_db,
              referenceCurve: f.reference_curve,
              model: f.model ?? "Rbj",
            });
            setHydrated((prev) => ({ ...prev, [s]: true }));
          }
        }
        const activeFit = activeSlotName !== "Dry" ? fits?.[activeSlotName] : null;

        if (resume && activeInp && useDev) {
          // Load the active slot's inputs into the controls. migrateInputs upgrades a
          // pre-stages blob (single customFilters → Tone stage) and backfills fixed macros.
          const inp = migrateInputs(activeInp);
          setQuery(inp.model);
          setMeasurementPath(inp.measurementPath);
          setTargetPath(inp.targetPath);
          setFlat(inp.flat);
          setInfrasoundAck(inp.infrasoundAck ?? false);
          setStages(inp.stages);
          try {
            if (activeFit) {
              // Fast path: the active slot was just seeded → write it from cache (instant),
              // then warm the backend's fit cache in the background so the first tone edit
              // doesn't pay the cold fit. The warm is fire-and-forget (no write, no race).
              // Nothing to warm for a flat slot — there's no measurement fit to pre-cache.
              const applied = await invoke<ApplyResult>("activate_slot", { slot: activeSlotName });
              setResult(applied);
              if (!inp.flat)
                void invoke("warm_fit", {
                  device: useDev.eqapo_pattern,
                  headphone: inp.measurementPath,
                  target: inp.targetPath || null,
                }).catch(() => {});
            } else {
              // No cached fit for the active slot: re-fit + write as before.
              setResult(await writeFit(activeSlotName as "A" | "B", inp, useDev));
            }
          } catch (e) {
            setError(String(e));
          }
        } else {
          // No resume (or active slot was empty/Dry): pre-fill the pickers from the older
          // last-selection, Harman as the default target. Genuinely needs the catalogue to
          // validate/search against — the one place in this effect that has no way around
          // waiting on the catalogue (there's no cached correction to show early here anyway).
          const [hp, tg] = await catalogue;
          const sel = await invoke<Selection>("get_selection");
          const savedHp = sel.headphone ? hp.headphones.find((h) => h.path === sel.headphone) : undefined;
          if (savedHp) {
            setQuery(savedHp.name);
            setMeasurementPath(savedHp.path);
          }
          const savedTarget = sel.target && tg.targets.some((t) => t.path === sel.target) ? sel.target : undefined;
          // The plain "Harman over-ear 2018" — matched exactly. (A `$`-anchored regex also matched
          // lab-prefixed variants like "crinacle … Harman over-ear 2018", which sort first and won.)
          const harman =
            tg.targets.find((t) => t.name.toLowerCase() === "harman over-ear 2018") ??
            tg.targets.find((t) => /^harman over-ear 2018\b/i.test(t.name));
          setTargetPath(savedTarget ?? harman?.path ?? tg.targets[0]?.path ?? "");

          // Dry has no "inputs" of its own (the branch above never runs for it), but it still
          // needs `result` set from the actual applied (pass-through) state — every instrument
          // besides the meters reads off `result`, so without this it stays empty until the
          // user happens to touch a slot (which is what switchSlot's own activate_slot call,
          // below, does for every OTHER path that changes the active slot).
          if (resume?.activeSlot === "Dry" && useDev) {
            try {
              setResult(await invoke<ApplyResult>("activate_slot", { slot: "Dry" }));
            } catch (e) {
              setError(String(e));
            }
          }
        }
      } catch (e) {
        setError(String(e));
      } finally {
        // From here on, session changes persist to the resume blob — unless it was never read, when
        // saving would replace it with this launch's empty defaults.
        setRestored(sessionRead);
        setLoading(false);
      }
    })();
  }, []);

  // Persist the resume blob whenever the editable session changes (debounced).
  // Gated on `restored` so the initial defaults don't clobber the saved session first.
  useEffect(() => {
    if (!restored) return;
    const id = window.setTimeout(() => {
      const resume: Resume = {
        activeSlot,
        deviceId,
        slots: { A: slotInputs.A, B: slotInputs.B },
        fits: { A: slotFits.A, B: slotFits.B }, // persist the fits for launch-from-cache
        activeStage,
        slotPreset: { A: slotPreset.A, B: slotPreset.B }, // which preset each slot was loaded from
      };
      invoke("set_resume", { resume }).catch(() => {});
    }, 400);
    return () => window.clearTimeout(id);
  }, [restored, activeSlot, deviceId, slotInputs, slotFits, activeStage, slotPreset]);

  // Persist the preset library (saved presets + filter templates) on change, same
  // debounce as the resume blob, gated on having read it.
  useEffect(() => {
    if (!libraryRead) return;
    const id = window.setTimeout(() => {
      invoke("set_library", { library }).catch(() => {});
    }, 400);
    return () => window.clearTimeout(id);
  }, [libraryRead, library]);

  // Poll status so the fail-safe banner reflects live watchdog health (trip/recover). Skips the
  // state update (and so the re-render) when the poll comes back identical to what's already
  // shown — see `statusEqual`'s own doc for why that matters here specifically.
  useEffect(() => {
    const id = setInterval(() => {
      invoke<Status>("status")
        .then((next) => setStatus((prev) => (prev && statusEqual(prev, next) ? prev : next)))
        .catch(() => {});
      // The effective filter model can change without any action here: the status poll above is
      // what lets the app swap backends mid-session (CAGEq's APO <-> Equalizer APO), and a swap can
      // take the matched model away (or give it back). Only replaced when it actually differs.
      invoke<ResponseModelState>("get_response_model")
        .then((next) =>
          setModelState((prev) =>
            prev && prev.preference === next.preference && prev.effective === next.effective && prev.available === next.available ? prev : next,
          ),
        )
        .catch(() => {});
    }, 3000);
    return () => clearInterval(id);
  }, []);

  // Measurement nerd overlays: fetch the raw + target curves when the measurement or
  // target changes (they share the dBr reference). Cleared on Dry / no measurement / flat
  // start — a flat slot has no measurement to chart, so this would just be a doomed RPC.
  // Kept per (measurement, target), so switching between slots that share them hands the state
  // the very same arrays and React skips the render: a fresh copy of identical curves re-rendered
  // the whole app once more after every slot switch.
  const curveCache = useRef(new Map<string, { raw: { f: number; db: number }[]; target: { f: number; db: number }[] | null }>());
  useEffect(() => {
    if (activeSlot === "Dry" || flat || !measurementPath) {
      setRawCurve(null);
      setTargetCurve(null);
      return;
    }
    const key = `${measurementPath}\n${targetPath}`;
    const cached = curveCache.current.get(key);
    if (cached) {
      setRawCurve(cached.raw);
      setTargetCurve(cached.target);
      return;
    }
    let cancelled = false;
    invoke<{ raw_curve: { f: number; db: number }[]; target_curve: { f: number; db: number }[] }>("measurement_curves", {
      headphone: measurementPath,
      target: targetPath || null,
    })
      .then((r) => {
        const entry = { raw: r.raw_curve, target: r.target_curve?.length ? r.target_curve : null };
        curveCache.current.set(key, entry);
        if (curveCache.current.size > 8) curveCache.current.delete(curveCache.current.keys().next().value!);
        if (cancelled) return;
        setRawCurve(entry.raw);
        setTargetCurve(entry.target);
      })
      .catch(() => {
        if (cancelled) return;
        setRawCurve(null);
        setTargetCurve(null);
      });
    return () => {
      cancelled = true;
    };
  }, [measurementPath, targetPath, flat, activeSlot]);

  // Persist a loudness change; the backend re-applies the current config so the
  // shown preamp/config updates live (applied is null when nothing is applied yet).
  // A model or loudness change makes the core rewrite the active slot's correction, which ends an
  // isolate or sweep audition: its bandpass is written directly, past the slot cache. Called once
  // such a write has happened, so the UI says the audition is over instead of still showing it.
  // Re-sending the audition afterwards was tried and left an audible gap. Solo needs nothing: it
  // goes through the slot's own request, which the core writes again with the change.
  function endDirectAudition() {
    if (isolateRef.current == null && sweepFreqRef.current == null) return;
    isolateRef.current = null;
    setIsolate(null);
    sweepFreqRef.current = null; // EqChart's later pointer-up then finds no sweep and does nothing
  }

  async function updateLoudness(next: LoudnessSettings) {
    setLoudness(next); // optimistic
    try {
      setError("");
      const update = await invoke<LoudnessUpdate>("set_loudness", { settings: next });
      setLoudness(update.settings); // clamped/authoritative value from the backend
      if (update.applied) {
        endDirectAudition();
        setResult(update.applied);
      }
    } catch (e) {
      setError(String(e));
    }
  }

  // The pre-gain field is a ScrubNumber (like the band fields), so ↑/↓ are handled in JS on a
  // read-only text input — no native spinner racing the controlled value. It updates the local
  // value at once (responsive) and commits the backend on a **coalescing** throttle that mirrors
  // the tone `requestApply`: at most one set_loudness in flight, latest value wins, and the
  // response updates only `result` (the chart), never the field — so a held arrow can't be
  // clobbered. `loudnessRef` feeds the apply the latest settings without a stale closure.
  const loudnessRef = useRef(loudness);
  loudnessRef.current = loudness;
  // Commit a settled headroom-slider change (PreampField owns the live editing + debounce, so
  // this only fires when the user settles). One slider slot edits `base_pregain_db` in
  // Comparison and `isp_headroom_db` in FinalVolume — two independent numbers for two
  // unrelated purposes (see `LoudnessSettings`'s own doc in cageq-core), routed by whichever
  // mode is active right now, not by anything the caller passes in. Updates App state once and
  // applies; the response updates the chart (`result`), never the field.
  function commitHeadroomField(db: number) {
    const base = loudnessRef.current;
    if (!base) return;
    const clamped = Math.max(-40, Math.min(0, Math.round(db)));
    const next: LoudnessSettings =
      base.mode === "Comparison" ? { ...base, base_pregain_db: clamped } : { ...base, isp_headroom_db: clamped };
    setLoudness(next);
    loudnessRef.current = next;
    invoke<LoudnessUpdate>("set_loudness", { settings: next })
      .then((update) => {
        setError("");
        if (update.applied) {
          endDirectAudition();
          setResult(update.applied);
        }
      })
      .catch((e) => setError(String(e)));
  }

  // Route mode/pre-gain changes; gate a switch to Final volume behind the confirm
  // dialog, but only when it's actually a volume increase and the confirm is enabled.
  async function requestLoudness(next: LoudnessSettings) {
    const goingFinal = next.mode === "FinalVolume" && loudness?.mode !== "FinalVolume";
    if (goingFinal && confirmFinalVolume) {
      try {
        const jump = await invoke<number | null>("preview_loudness", { settings: next });
        if (jump != null && jump > 0.5) {
          setDontAskAgain(false);
          setPendingFinal({ next, jump });
          return;
        }
      } catch {
        /* preview failed — fall through to a direct (still ramped) apply */
      }
    }
    await updateLoudness(next);
  }

  async function confirmFinal() {
    const p = pendingFinal;
    setPendingFinal(null);
    if (!p) return;
    if (dontAskAgain) {
      setConfirmFinalVolume(false);
      await invoke("set_confirm_final_volume", { enabled: false });
    }
    await updateLoudness(p.next);
  }

  // Warping-corrected filters on/off. The core re-fits both slots for the new effective model
  // (instant when that model's fit is cached, a few seconds cold) and rewrites the active one;
  // the result carries the model it was realised in, which is what the chart then draws.
  async function toggleResponseModel(matched: boolean) {
    setModelBusy(true);
    try {
      const update = await invoke<ResponseModelUpdate>("set_response_model", { model: matched ? "AnalogMatched" : "Rbj" });
      setModelState(update.state);
      if (update.applied) {
        endDirectAudition();
        setResult(update.applied);
        await syncSlotFits();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setModelBusy(false);
    }
  }

  // Pull both slots' fits back from the core into the launch cache. A model change (toggle
  // or backend swap) re-fits *every* slot in the core, but a write reports only the active one —
  // so without this the other slot would be persisted with the previous model's bands, and
  // restored as those bands realised in the new model (a fit restored from cache is never
  // re-fitted until edited). A soloed active slot keeps its entry, as in writeFit: the core then
  // holds the soloed view, which must not leak into the persisted slot.
  async function syncSlotFits() {
    const fits = await invoke<Record<"A" | "B", PersistedFit | null>>("slot_fits");
    const soloing = soloRef.current != null;
    setSlotFits((prev) => ({
      A: (soloing && activeSlot === "A") || !fits.A ? prev.A : fits.A,
      B: (soloing && activeSlot === "B") || !fits.B ? prev.B : fits.B,
    }));
  }

  async function toggleConfirmFinalVolume(enabled: boolean) {
    setConfirmFinalVolume(enabled);
    await invoke("set_confirm_final_volume", { enabled });
  }

  // Clipping "add headroom": the base pre-gain that just clears the ceiling is
  // `-g_target - g_max_peak` (below that, the loudness match binds again); round
  // down to the nearest 3 dB for a bit of margin, clamped to the input's -40..0 range.
  const headroomPregain =
    result && loudness ? Math.max(-40, Math.floor((-result.g_target_db - result.g_max_peak_db) / 3) * 3) : null;
  function addHeadroom() {
    if (!loudness || headroomPregain == null) return;
    void updateLoudness({ ...loudness, base_pregain_db: headroomPregain }); // a drop → direct write, no ramp
  }

  // Group measurements by model name, so the same model measured by several sources
  // is one model with several measurements (not N merged rows). oratory1990 first.
  const byModel = useMemo(() => {
    const m = new Map<string, Headphone[]>();
    for (const h of headphones) {
      const arr = m.get(h.name);
      if (arr) arr.push(h);
      else m.set(h.name, [h]);
    }
    for (const arr of m.values())
      arr.sort((a, b) => measurementRank(a) - measurementRank(b) || a.source.localeCompare(b.source));
    return m;
  }, [headphones]);

  // Model names matching the search (capped so 2000+ models stay responsive).
  const modelMatches = useMemo(() => {
    if (query.length < 2) return [];
    const q = query.toLowerCase();
    return [...byModel.keys()].filter((n) => n.toLowerCase().includes(q)).slice(0, 200);
  }, [query, byModel]);

  // Measurements available for the currently-selected model (empty until one is picked).
  const measurements = byModel.get(query) ?? [];

  // Picking a model auto-selects its default (oratory1990-first) measurement, and — since
  // that's a real intent to use AutoEq — drops out of flat start if it was on. An unmatched/
  // empty model leaves `flat` alone: typing a headphone AutoEq doesn't recognize is exactly
  // the case flat start exists for, so it shouldn't get silently cancelled by the typing itself.
  function onModelInput(value: string) {
    setQuery(value);
    const ms = byModel.get(value);
    if (ms) {
      setMeasurementPath(ms[0].path);
      setFlat(false);
      setInfrasoundAck(false); // a different headphone's fit: let the notice judge it afresh
    } else {
      setMeasurementPath("");
    }
  }

  /** `auto` = triggered by a live tone edit: no button spinner, no error nagging. */
  async function apply(auto = false) {
    if (activeSlot === "Dry") return; // Dry is a fixed reference, not editable
    if (!flat && !measurementPath) {
      if (!auto) setError(tr("errors.pickHeadphone"));
      return;
    }
    const dev = devices.find((d) => d.id === deviceId);
    if (!dev) {
      if (!auto) setError(tr("errors.pickDevice"));
      return;
    }
    try {
      setError("");
      inFlight.current = true;
      if (!auto) setApplying(true);
      const inp: SlotInputs = { model: query, measurementPath, targetPath, flat, stages, infrasoundAck };
      const slot = activeSlot as "A" | "B";
      const applied = await writeFit(slot, inp, dev);
      // Only if it's still the active slot: a switch can land while this is in flight.
      if (activeSlotRef.current === slot) setResult(applied);
      if (!auto) setStatus(await invoke<Status>("status"));
    } catch (e) {
      setError(String(e));
      if (!auto) setResult(null);
    } finally {
      inFlight.current = false;
      if (!auto) setApplying(false);
    }
  }

  // Isolate write: a bandpass-only config at the band's current Fc/Q. In-flight-guarded like
  // apply() so it shares the coalescing throttle below — the backend reads the isolated device from
  // the slot cache, so no headphone/target args are needed.
  async function applyIsolate(freqHz: number, q: number) {
    try {
      inFlight.current = true;
      setResult(await invoke<ApplyResult>("isolate", { freqHz, q }));
    } catch (e) {
      setError(String(e));
    } finally {
      inFlight.current = false;
    }
  }

  // --- live tone editing -----------------------------------------------------
  // Tone changes auto-apply so they're audible immediately. A coalescing throttle
  // keeps a drag streaming updates (rather than only firing when you let go) without
  // flooding IPC; the Core separately enforces the >=15 ms write spacing.
  const inFlight = useRef(false);
  const applyTimer = useRef<number | null>(null);
  const activeSlotRef = useRef(activeSlot);
  activeSlotRef.current = activeSlot;
  /** Wait for a write already in flight, then run one still queued, now. A slot switch and
   *  [`realCorrection`] both need the backend settled first: a queued edit is the slot's own
   *  (cancelled, it would be lost), and one in flight would land after them. */
  async function settleApplies() {
    while (inFlight.current) await new Promise((r) => setTimeout(r, 10));
    if (applyTimer.current != null) {
      clearTimeout(applyTimer.current);
      applyTimer.current = null;
      autoApplyRef.current();
      while (inFlight.current) await new Promise((r) => setTimeout(r, 10));
    }
  }
  const autoApplyRef = useRef<() => void>(() => {});

  // Refreshed every render so a queued timer never fires against stale state. While a band is
  // isolated the queued write is a bandpass re-write at its *latest* Fc/Q (so a drag sweeps it),
  // routed through the same throttle as a normal apply — one write in flight, drag frames fold.
  // Checked before isolate: sweeping already clears isolate/solo on start (see onFreqSweep), so the
  // two are never both set, but sweep is the more "live, right now" of the two if that ever changed.
  autoApplyRef.current = () => {
    if (inFlight.current) {
      requestApply(60); // a write is in progress — retry shortly
      return;
    }
    const sweepFreq = sweepFreqRef.current;
    if (sweepFreq != null) {
      void applyIsolate(sweepFreq, SWEEP_Q);
      return;
    }
    const iso = isolateRef.current;
    if (iso) {
      const band = stages[iso.stage]?.bands[iso.idx];
      if (band) {
        void applyIsolate(band.freq_hz, band.q);
        return;
      }
    }
    void apply(true);
  };

  function requestApply(delay = 60) {
    if (applyTimer.current != null) return; // fold into the already-scheduled write
    applyTimer.current = window.setTimeout(() => {
      applyTimer.current = null;
      autoApplyRef.current();
    }, delay);
  }

  // Solo — toggle "hear only this band" for the active stage. Setting `solo` re-applies the
  // soloed cascade; toggling off re-applies the normal one. Only on A/B (Dry isn't editable).
  const toggleSolo = (idx: number) => {
    if (dryActive) return;
    isolateRef.current = null;
    setIsolate(null); // solo and isolate are mutually exclusive audition modes
    const cur = soloRef.current;
    const next = cur && cur.stage === activeStage && cur.idx === idx ? null : { stage: activeStage, idx };
    soloRef.current = next; // writeFit reads this immediately; the delayed apply picks it up
    setSolo(next);
    requestApply(0);
  };
  // Isolate — toggle a bandpass audition of one band's region (peaking bands only; a bandpass
  // is meaningless for a shelf). Writes a bandpass-only config via the `isolate` command; toggling
  // off (or any auto-clear) re-applies the normal cascade. Mutually exclusive with solo.
  const toggleIsolate = (idx: number) => {
    if (dryActive) return;
    const band = stages[activeStage].bands[idx];
    if (!band || band.kind !== "Peaking") return;
    const cur = isolateRef.current;
    if (cur && cur.stage === activeStage && cur.idx === idx) {
      clearIsolate();
      return;
    }
    soloRef.current = null;
    setSolo(null); // mutual exclusion
    isolateRef.current = { stage: activeStage, idx };
    setIsolate({ stage: activeStage, idx });
    setError("");
    requestApply(0); // autoApplyRef sees isolateRef → writes the bandpass (throttled, coalesced)
  };
  // Auto-clear the transient audition modes and restore the normal cascade. No-ops when inactive;
  // the re-apply folds into an edit's own apply when one is already queued.
  // The correction itself, with any audition ended and written over: what gets exported or
  // self-tested. While a band is soloed or isolated, `result` is the audition (one band, or a
  // bandpass), and clearing it only schedules the rewrite, so reading `result` straight after
  // still gave the audition: an export of the wrong EQ, a self-test of the wrong curve.
  async function realCorrection(): Promise<ApplyResult | null> {
    const auditioning = soloRef.current != null || isolateRef.current != null || sweepFreqRef.current != null;
    if (!auditioning) return result;
    dropAudition();
    await settleApplies();
    const dev = devices.find((d) => d.id === deviceId);
    if (!dev || (activeSlot !== "A" && activeSlot !== "B")) return null;
    const inp: SlotInputs = { model: query, measurementPath, targetPath, flat, stages, infrasoundAck };
    inFlight.current = true;
    try {
      const applied = await writeFit(activeSlot, inp, dev);
      setResult(applied);
      return applied;
    } catch (e) {
      setError(String(e));
      return null;
    } finally {
      inFlight.current = false;
    }
  }
  async function openExport() {
    const correction = await realCorrection();
    if (correction?.filters.length) setExportOpen(true);
  }

  const clearSolo = () => {
    if (soloRef.current == null) return;
    soloRef.current = null;
    setSolo(null);
    requestApply(0);
  };
  const clearIsolate = () => {
    if (isolateRef.current == null) return;
    isolateRef.current = null;
    setIsolate(null);
    requestApply(0); // overwrite the bandpass config with the real cascade
  };
  // EqChart's own middle-mouse "frequency finder" — see EqChart.tsx's `onFreqSweep` doc for the
  // gesture. `starting` distinguishes the initial press (mutual exclusion with solo/isolate, plus
  // an immediate untimed write so the audio catches up as fast as isolate's own toggle does) from a
  // drag continuing an already-active sweep (just the coalescing throttle, same as a node drag).
  const onFreqSweep = (freqHz: number) => {
    if (dryActive) return; // Dry has no device/fit context for `isolate` to key off (see applyIsolate)
    const starting = sweepFreqRef.current == null;
    sweepFreqRef.current = freqHz;
    if (starting) {
      soloRef.current = null;
      setSolo(null);
      isolateRef.current = null;
      setIsolate(null); // mutual exclusion, same as toggleIsolate
      setError("");
      requestApply(0);
    } else {
      requestApply(70); // same coalescing cadence as a node drag (updateFilter's own delay)
    }
  };
  const onFreqSweepEnd = () => {
    if (sweepFreqRef.current == null) return;
    sweepFreqRef.current = null;
    requestApply(0); // overwrite the bandpass config with the real cascade
  };
  // Exit any audition *without* re-applying — for structural edits (add/remove/load/undo/toggleStage)
  // that already fire their own apply; nulling the refs first makes that apply write the normal
  // cascade. The reset is driven imperatively from each handler rather than a `stages`-watching
  // effect, so editing the audition band itself (which also changes `stages`) can't trip it.
  const dropAudition = () => {
    if (soloRef.current) {
      soloRef.current = null;
      setSolo(null);
    }
    if (isolateRef.current) {
      isolateRef.current = null;
      setIsolate(null);
    }
    // A sweep in progress is rare here (a structural edit's own trigger is a keyboard shortcut
    // like undo firing while the middle button is still held — the only way both can be true at
    // once), but cheap to also cover: EqChart's own onPointerUp still fires normally afterward and
    // calls onFreqSweepEnd, which would otherwise write a now-pointless extra bandpass reapply.
    sweepFreqRef.current = null;
    unlinkTone(); // the tone keeps playing where it is; band indices may have shifted under it
  };
  // A stage-tab switch exits the audition (the band isn't visible in another stage) and restores
  // the normal cascade — the one auto-exit that isn't already covered by an edit's own apply.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    clearSolo();
    clearIsolate();
    unlinkTone();
  }, [activeStage]);
  // The tone follows the output device, and a stopped tone follows no band.
  useEffect(() => {
    tone.setDevice(deviceId || null);
  }, [deviceId]);
  useEffect(() => {
    if (!toneOn) unlinkTone();
  }, [toneOn]);

  // --- undo/redo history --------------------------------------------------------------------
  // Remember the state *before* the current gesture (the first edit since the last commit); a
  // no-op if a gesture is already in progress, so a 200-frame drag captures one baseline.
  const captureBaseline = () => {
    if (historyBaseline.current === null) historyBaseline.current = stages;
  };
  // Mark a commit boundary (gesture end / discrete action). The seal effect turns the captured
  // baseline into an undo entry — done in an effect, not here, so it reads the settled `stages`.
  const commitHistory = () => {
    setCommitToken((t) => t + 1);
    setFcMoving(false);
  };
  // Left alone when already empty: a fresh [] every slot switch re-rendered the whole app a second
  // time right after the switch's own render, costing the scopes a frame at high refresh rates.
  const resetHistory = () => {
    setUndoStack((u) => (u.length ? [] : u));
    setRedoStack((r) => (r.length ? [] : r));
    historyBaseline.current = null;
    setFcMoving(false);
  };
  // Seal a completed gesture into the undo stack. Keyed on commitToken (NOT stages) so it fires
  // only at commit boundaries, never on the throttled inputs mid-drag; `stages` here is the
  // settled post-gesture value. Skips no-op commits (baseline === result) so undo always does
  // something visible. Clears redo — a fresh edit forks the timeline.
  useEffect(() => {
    if (commitToken === 0) return;
    const base = historyBaseline.current;
    historyBaseline.current = null;
    if (base && JSON.stringify(base) !== JSON.stringify(stages)) {
      setUndoStack((u) => [...u, base].slice(-50));
      setRedoStack([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commitToken]);
  // Switching the editable slot swaps the whole document — start its history fresh (covers both
  // switchSlot and copySlot, which both change activeSlot). Runs on mount too (harmless: empty).
  // The tone's band link goes too: its index would point at whatever band the new document has
  // there (stage-tab switches unlink the same way, above).
  useEffect(() => {
    resetHistory();
    unlinkTone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSlot]);

  const undo = () => {
    if (activeSlot === "Dry" || undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    historyBaseline.current = null; // the restore itself must not seal a new entry
    setFcMoving(false);
    dropAudition();
    setRedoStack((r) => [...r, stages].slice(-50));
    setUndoStack((u) => u.slice(0, -1));
    setStages(prev);
    requestApply(0);
  };
  const redo = () => {
    if (activeSlot === "Dry" || redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    historyBaseline.current = null;
    setFcMoving(false);
    dropAudition();
    setUndoStack((u) => [...u, stages].slice(-50));
    setRedoStack((r) => r.slice(0, -1));
    setStages(next);
    requestApply(0);
  };

  // Switch the active comparison slot. A hydrated A/B (fit cached this session) and Dry
  // write instantly (pure re-write, no re-fit); a slot whose inputs were restored from a
  // previous session but not yet fitted this session is re-fitted on first switch; an
  // empty A/B just becomes the editable target.
  async function switchSlot(slot: SlotName) {
    if (slot === requestedSlotRef.current) return;
    requestedSlotRef.current = slot;
    // A drag's last write for the slot being left lands before the switch, not after it (where it
    // made the old slot's correction the written one again, and showed it labelled as the new).
    await settleApplies();
    if (requestedSlotRef.current !== slot) return; // switched on again meanwhile
    // Back before it was ever left: its controls still hold everything, edits in flight included.
    if (enteredSlotRef.current === slot) return;
    // Leaving a soloed slot: restore its *normal* cascade first (the backend slot cache is soloed),
    // so switching back later re-writes the real correction, not the solo.
    if (soloRef.current) {
      soloRef.current = null;
      setSolo(null);
      await apply(true);
    }
    // Isolate writes directly (doesn't touch the slot cache), so just drop the state — activating
    // the target slot below overwrites the bandpass config with that slot's real correction.
    if (isolateRef.current) {
      isolateRef.current = null;
      setIsolate(null);
    }
    const raw = slot !== "Dry" ? slotInputs[slot] : null;
    const s = raw && migrateInputs(raw); // upgrade pre-stages blob + backfill macros
    // The controls follow as a transition, so React renders them in a task of their own after
    // this one has sent the switch: in the key's own task the render (~3 ms) plus the send held
    // the main thread past a 240 Hz frame, and the scopes, drawn on it, visibly skipped one.
    enteredSlotRef.current = slot;
    startTransition(() => {
      setActiveSlot(slot);
      if (s) {
        setQuery(s.model);
        setMeasurementPath(s.measurementPath);
        setTargetPath(s.targetPath);
        setFlat(s.flat);
        setInfrasoundAck(s.infrasoundAck ?? false);
        setStages(s.stages);
      }
    });
    if (slot !== "Dry") {
      if (!s) return; // empty slot: nothing written yet, user will configure + apply
      if (!hydrated[slot]) {
        // Restored-but-not-fitted this session — re-fit it (a one-time cost per slot).
        const dev = devices.find((d) => d.id === deviceId);
        if (dev) {
          try {
            setError("");
            setApplying(true);
            // In flight like any other write, so a switch away waits for it: landing after that
            // one, it made this slot the one playing again under the other's controls.
            inFlight.current = true;
            const applied = await writeFit(slot, s, dev);
            if (requestedSlotRef.current === slot) setResult(applied);
          } catch (e) {
            setError(String(e));
          } finally {
            inFlight.current = false;
            setApplying(false);
          }
          return;
        }
      }
    }
    try {
      setError("");
      const applied = await invoke<ApplyResult>("activate_slot", { slot });
      // With the controls (above): an urgent update here could render ahead of that transition,
      // the new slot's result under the old slot's controls for a frame.
      startTransition(() => setResult(applied));
    } catch (e) {
      setError(String(e));
    }
  }

  // Copy one editable slot onto the other and make it active — a starting point for
  // a variant (the target's cageq.txt is identical until you tweak it).
  async function copySlot(from: "A" | "B", to: "A" | "B") {
    const raw = slotInputs[from];
    const src = raw && migrateInputs(raw);
    if (!src) {
      setError(tr("errors.slotEmpty", { from }));
      return;
    }
    try {
      setError("");
      dropAudition(); // switching to the copy replaces the document — exit any solo/isolate
      const applied = await invoke<ApplyResult>("copy_slot", { from, to });
      setSlotInputs((prev) => ({ ...prev, [to]: src }));
      // The fit goes with the inputs: left behind, the target showed (and persisted, and replayed
      // at the next launch) its old correction's AutoEq bands under the copied controls.
      setSlotFits((prev) => ({ ...prev, [to]: prev[from] }));
      setSlotPreset((prev) => ({ ...prev, [to]: prev[from] })); // carry the source's preset attribution
      setHydrated((prev) => ({ ...prev, [to]: true }));
      setActiveSlot(to);
      requestedSlotRef.current = enteredSlotRef.current = to;
      setQuery(src.model);
      setMeasurementPath(src.measurementPath);
      setTargetPath(src.targetPath);
      setFlat(src.flat);
      setInfrasoundAck(src.infrasoundAck ?? false);
      setStages(src.stages);
      setResult(applied);
    } catch (e) {
      setError(String(e));
    }
  }

  async function changeDevice(id: string) {
    setDeviceId(id);
    setResumeDeviceMissing(false); // the user has now made an explicit choice
    const dev = devices.find((d) => d.id === id);
    if (dev) await invoke("set_device", { device: dev.eqapo_pattern });
  }

  // Detach a scope into its own resizable window (index.html#scope or #timescope → ScopeWindow).
  // The loopback monitor keeps running here; the scope stream reaches every window, so the new one
  // just listens. Focuses an existing one instead of spawning a duplicate. Each window's label is
  // also its route, and needs listing in the `scope` capability (src-tauri/capabilities).
  const openVectorscopeWindow = () =>
    openScopeWindow("scope", "CAGEq — Vectorscope", { width: 760, height: 800, minWidth: 320, minHeight: 320 });
  // Wide, like the instrument: the inline one sits at the chart's 720:215.
  const openTimeScopeWindow = () =>
    openScopeWindow("timescope", "CAGEq — Oscilloscope", { width: 1200, height: 460, minWidth: 480, minHeight: 240 });
  async function openScopeWindow(
    label: string,
    title: string,
    size: { width: number; height: number; minWidth: number; minHeight: number },
  ) {
    const existing = await WebviewWindow.getByLabel(label);
    if (existing) {
      await existing.setFocus();
      return;
    }
    const w = new WebviewWindow(label, { url: `index.html#${label}`, title, ...size, resizable: true });
    // Count the pop-out as a scope viewer for its whole lifetime (so the backend emits the scope
    // stream) and release it on close — tracked here, in the always-alive main window, because the
    // pop-out's own React cleanup may not run when its OS window is destroyed. Counted optimistically
    // (the window object exists); released on destroy or a creation error, once.
    void invoke("set_scope_viewer", { active: true });
    let counted = true;
    const release = () => {
      if (counted) {
        counted = false;
        void invoke("set_scope_viewer", { active: false });
      }
    };
    w.once("tauri://destroyed", release);
    w.once("tauri://error", (e) => {
      setError(String(e.payload));
      release();
    });
  }

  // Open the test-tone generator into its own window (index.html#tone → ToneWindow) — no
  // viewer-refcounting needed here unlike the scope pop-out: playback state lives entirely in the
  // backend's TestSignalState, not a stream subscription this window needs counted. Focuses the
  // existing one instead of spawning a duplicate.
  async function openToneWindow() {
    const existing = await WebviewWindow.getByLabel("tone");
    if (existing) {
      await existing.setFocus();
      return;
    }
    const w = new WebviewWindow("tone", {
      url: "index.html#tone",
      title: "CAGEq — Test Tone Generator",
      width: 420,
      height: 620,
      minWidth: 360,
      minHeight: 480,
      resizable: true,
    });
    w.once("tauri://error", (e) => setError(String(e.payload)));
  }

  // Finding #1: detect foreign config.txt directives once the backend is up (read-only).
  useEffect(() => {
    if (loading) return;
    invoke<string[]>("config_foreign_directives").then(setForeignConfig).catch(() => {});
  }, [loading]);

  // Comment out the foreign directives (reversible) so only CAGEq's correction applies.
  async function commentOutForeign() {
    try {
      setError("");
      await invoke("disable_foreign_config");
      setForeignConfig([]); // now none active
      setForeignReview("done");
    } catch (e) {
      setError(String(e));
    }
  }
  // Undo the comment-out, restoring the original directives.
  async function restoreForeign() {
    try {
      setError("");
      await invoke("restore_foreign_config");
      setForeignConfig(await invoke<string[]>("config_foreign_directives"));
      setForeignReview(null);
    } catch (e) {
      setError(String(e));
    }
  }

  // Jump to the modern Windows Sound settings for the selected output so the user can change
  // its playback format there (CAGEq only reads the sample rate, never sets the format). The
  // backend picks the right deep-link (default device → its properties page, else the device list).
  const openOutputSettings = () => {
    void invoke("open_output_settings", { device: deviceId || null }).catch((e) => setError(String(e)));
  };
  // Compact local ISO timestamp for a saved preset version (YYYY-MM-DD HH:MM — unambiguous across
  // locales and aligns cleanly in the list); legacy/migrated versions have at=0 → "—".
  const fmtWhen = (at: number) => {
    if (at <= 0) return "—";
    const d = new Date(at);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  // Output self-test: play pink noise (through EqAPO) and check the loopback spectrum's shape
  // matches the applied correction — proving the EQ actually reaches the output. Runs entirely off
  // the current correction (no config change); the backend only plays the signal.
  async function runSelfTest() {
    if (!result || dryActive || (activeSlot !== "A" && activeSlot !== "B")) return;
    // An active solo/isolate audition writes its own bandpass-only config directly to the
    // backend (bypassing the slot cache — see `toggleIsolate`'s own doc), so the loopback
    // capture below would measure that audition instead of `bands`. Every other structural
    // action in this file (addFilter, undo, switchSlot, ...) exits the audition first for the
    // same reason. `realCorrection` ends it and waits for the real cascade to be written, and
    // tests that: `result` is still the audition until the rewrite lands.
    const current = await realCorrection();
    if (!current) return;
    const bands = current.filters;
    const originalSlot = activeSlot; // restored after the Dry reference capture
    // Pre-check: if the correction is too flat there's no shape to measure — don't bother playing.
    const grid = new Float64Array(120);
    for (let i = 0; i < 120; i++) grid[i] = 20 * 1000 ** (i / 119); // 20 Hz … 20 kHz
    const gc = composedCurveDb(bands, grid, drawModel, sampleRate ?? undefined);
    let mean = 0;
    for (const v of gc) mean += v;
    mean /= gc.length;
    let varSum = 0;
    for (const v of gc) varSum += (v - mean) ** 2;
    if (Math.sqrt(varSum / gc.length) < 1.5) {
      setSelfTest({ phase: "done", verdict: { kind: "inconclusive" } });
      return;
    }
    // Capture the loopback spectrum for `ms`, after `settleMs` for the config change to take hold.
    const capture = async (settleMs: number, ms: number): Promise<SpectrumData[]> => {
      await sleep(settleMs);
      const frames: SpectrumData[] = [];
      const un = spectrumStream.subscribe((s) => frames.push(s));
      try {
        await sleep(ms);
      } finally {
        un(); // always detach — an exception here must not leave this pushing into `frames` forever
      }
      return frames;
    };
    setSelfTest({ phase: "running" });
    let switched = false; // true while the applied config is temporarily forced to Dry
    try {
      setError("");
      tone.setLocked(true); // no tone may replace the noise mid-capture
      await invoke("start_test_signal", { device: deviceId || null });
      tone.replaced(); // the one test-signal slot now holds the self-test's noise
      // 1) measure the current correction, 2) bypass to Dry and measure the reference, 3) restore.
      const corrected = await capture(500, 1500); // fade-in + settle, then capture
      // With CAGEq's own engine active, the test signal has been playing through the device for
      // two seconds by now, so the engine must have a live channel with an advancing frame
      // counter. Each read samples the counter for ~80 ms; a few tries ride out a single
      // unlucky window. `live_channel` is null whenever Equalizer APO is the backend.
      const endpoint = selectedDevice?.eqapo_pattern ?? null;
      if (endpoint !== null) {
        let channel: string | null = null;
        let wrongSlot = false;
        for (let i = 0; i < 3 && channel !== "processing"; i++) {
          const st = await invoke<ApoSetupStatus>("apo_setup_status", { endpoint });
          channel = st.live_channel;
          wrongSlot = st.wrong_slot.includes(endpoint);
          if (channel === null) break;
        }
        if (channel === "no_channel" || channel === "stalled") {
          setSelfTest({ phase: "done", verdict: { kind: "engine", channel: wrongSlot ? "wrong_slot" : channel } });
          return;
        }
      }
      if (corrected.length < 3) {
        // Loopback produced nothing (device disabled/removed) — don't bother toggling Dry.
        setSelfTest({ phase: "done", verdict: { kind: "nosignal" } });
        return;
      }
      await invoke("activate_slot", { slot: "Dry" });
      switched = true;
      const dry = await capture(600, 1500); // EqAPO reload/crossfade + spectrum smoothing settle
      await invoke("activate_slot", { slot: originalSlot });
      switched = false;
      setSelfTest({ phase: "done", verdict: selfTestVerdict(corrected, dry, bands, drawModel, sampleRate ?? undefined) });
    } catch (e) {
      setError(String(e));
      setSelfTest(null);
    } finally {
      if (switched) await invoke("activate_slot", { slot: originalSlot }).catch(() => {}); // never leave Dry applied
      await invoke("stop_test_signal", { owner: "self_test" }).catch(() => {});
      tone.setLocked(false);
    }
  }

  // Tone editing — every change auto-applies (throttled). Edits target the *active
  // stage's* band list (the grid + chart nodes show only that stage); indices are into it.
  const setStageBands = (stage: StageId, updater: (bands: CustomFilter[]) => CustomFilter[]) =>
    setStages((st) => ({ ...st, [stage]: { ...st[stage], bands: updater(st[stage].bands) } }));
  // Mark a freshly-appended band (its storage index is the pre-append length) so the chart
  // pulses it — and, when `focusGrid`, the grid reveals + edit-focuses it. Auto-clears below.
  const markNewBand = (idx: number, focusGrid: boolean) => {
    newBandNonce.current += 1;
    setNewBand({ stage: activeStage, idx, nonce: newBandNonce.current, focusGrid });
  };
  // Checked before either add path below appends one more band. `totalBandsUsed` is declared
  // further down (it needs `stages` and the slot's fit, computed later in this same render),
  // but a closure over a `const` from later in an enclosing scope only needs it to exist by the
  // time the closure actually *runs* — a later click, never during this render itself.
  const atMaxBands = () => totalBandsUsed >= MAX_BANDS;
  // Double-click on the chart: create a peaking band exactly at the cursor (x → fc, y → gain),
  // so it lands where you're looking rather than at a fixed 1 kHz you then have to find. Mouse
  // path → pulse only, no grid focus-steal (you stay on the chart to drag/wheel it).
  const addFilterAt = (freq_hz: number, gain_db: number) => {
    if (atMaxBands()) {
      setError(tr("errors.tooManyBands", { max: MAX_BANDS }));
      return;
    }
    captureBaseline();
    dropAudition(); // a new band is a structural change — exit any solo/isolate
    const idx = stages[activeStage].bands.length;
    setStageBands(activeStage, (cf) => [...cf, { kind: "Peaking", freq_hz, gain_db, q: 1 }]);
    markNewBand(idx, false);
    requestApply(0);
    commitHistory();
  };
  // The Add button (keyboard/discoverability path): drop a flat band into the widest empty
  // gap between existing bands (in log-frequency), so it never lands on top of a neighbour,
  // and open its Fc for typing straight away (keyboard-first).
  const addFilter = () => {
    if (atMaxBands()) {
      setError(tr("errors.tooManyBands", { max: MAX_BANDS }));
      return;
    }
    captureBaseline();
    dropAudition(); // a new band is a structural change — exit any solo/isolate
    const bands = stages[activeStage].bands;
    const idx = bands.length;
    setStageBands(activeStage, (cf) => [...cf, { kind: "Peaking", freq_hz: widestGapHz(bands), gain_db: 0, q: 1 }]);
    markNewBand(idx, true);
    requestApply(0);
    commitHistory();
  };
  // The infrasound notice's "Add high-pass": a high-pass at its defaults, into the Fit stage —
  // pads, seal, the headphone itself, which is what protecting its driver is about — or the
  // first enabled stage if Fit is switched off, so the band takes effect. Shown on its tab.
  const addInfrasoundHighPass = () => {
    if (atMaxBands()) {
      setError(tr("errors.tooManyBands", { max: MAX_BANDS }));
      return;
    }
    const stage = STAGE_ORDER.find((id) => stages[id].enabled) ?? "fit";
    const target: StageId = stages.fit.enabled ? "fit" : stage;
    captureBaseline();
    dropAudition();
    const idx = stages[target].bands.length;
    setStageBands(target, (cf) => [...cf, { kind: "HighPass", ...HP_DEFAULT, gain_db: 0, q: Math.SQRT1_2 }]);
    setAutoEqView(false);
    setActiveStage(target);
    newBandNonce.current += 1;
    setNewBand({ stage: target, idx, nonce: newBandNonce.current, focusGrid: false });
    requestApply(0);
    commitHistory();
  };
  // The tone probe's boost / cut: a narrow band at the tone's frequency in the active stage, which
  // the tone then follows, so it can be dialled in by ear with the tone sitting on it. Pressed
  // again near a narrow peak that's already there (the one the tone follows, or the nearest within
  // TONE_MERGE_OCT), it steps that band's gain instead, so repeated presses don't stack bands.
  const insertToneBand = (sign: 1 | -1) => {
    if (dryActive || autoEqView) return;
    const hz = tone.get().hz;
    const bands = stages[activeStage].bands;
    const link = toneLinkRef.current;
    const usable = (f: CustomFilter | undefined): f is CustomFilter => !!f && f.kind === "Peaking" && !f.fixed && f.enabled !== false;
    let merge = link && link.stage === activeStage && usable(bands[link.idx]) ? link.idx : -1;
    if (merge < 0) {
      let best = TONE_MERGE_OCT;
      bands.forEach((f, i) => {
        const oct = Math.abs(Math.log2(f.freq_hz / hz));
        if (usable(f) && f.q >= TONE_MERGE_MIN_Q && oct <= best) {
          best = oct;
          merge = i;
        }
      });
    }
    if (merge >= 0) {
      const band = bands[merge];
      const gain_db = Math.max(GAIN_MIN, Math.min(GAIN_MAX, Math.round((band.gain_db + TONE_BAND_GAIN_DB * sign) * 10) / 10));
      updateFilter(merge, { gain_db }, 0);
      toneLinkRef.current = { stage: activeStage, idx: merge };
      setToneLink({ stage: activeStage, idx: merge });
      tone.retune(band.freq_hz);
      return;
    }
    if (atMaxBands()) {
      setError(tr("errors.tooManyBands", { max: MAX_BANDS }));
      return;
    }
    captureBaseline();
    dropAudition();
    const idx = bands.length;
    const freq_hz = Math.round(hz);
    setStageBands(activeStage, (cf) => [...cf, { kind: "Peaking", freq_hz, gain_db: TONE_BAND_GAIN_DB * sign, q: TONE_BAND_Q }]);
    markNewBand(idx, false);
    toneLinkRef.current = { stage: activeStage, idx };
    setToneLink({ stage: activeStage, idx });
    requestApply(0);
    commitHistory();
  };
  // A band strip's T: put the tone on that band (starting it if it's off) and follow its Fc;
  // pressed again, stop the tone.
  const toggleToneLink = (idx: number) => {
    const band = stages[activeStage].bands[idx];
    if (!band || tone.get().locked) return;
    const cur = toneLinkRef.current;
    if (tone.get().on && cur && cur.stage === activeStage && cur.idx === idx) {
      tone.stop();
      return;
    }
    toneLinkRef.current = { stage: activeStage, idx };
    setToneLink({ stage: activeStage, idx });
    if (tone.get().on) tone.retune(band.freq_hz);
    else tone.start(deviceId || null, band.freq_hz);
  };
  const updateFilter = (i: number, patch: Partial<CustomFilter>, delay = 0) => {
    captureBaseline();
    const iso = isolateRef.current;
    const sol = soloRef.current;
    const editingIso = iso != null && iso.stage === activeStage && iso.idx === i;
    const editingSolo = sol != null && sol.stage === activeStage && sol.idx === i;
    setStageBands(activeStage, (cf) => cf.map((f, j) => (j === i ? { ...f, ...patch } : f)));
    const link = toneLinkRef.current;
    if (patch.freq_hz != null && link != null && link.stage === activeStage && link.idx === i) tone.retune(patch.freq_hz);
    if (editingIso || editingSolo) {
      // Editing the audition band itself keeps it alive: the throttled apply re-reads the isolated
      // band's latest Fc/Q (sweeps the bandpass) or re-applies the soloed cascade with the edit.
      requestApply(delay);
    } else {
      // Editing any *other* band exits the audition and returns to the normal cascade.
      if (sol || iso) dropAudition();
      requestApply(delay);
    }
    // delay 0 is the final/commit call (scrub release, blur, Enter, kind cycle, bypass toggle);
    // delay 70 is a live throttled input mid-drag, which must not seal a history entry.
    if (delay === 0) commitHistory();
    else if (patch.freq_hz != null) setFcMoving(true);
  };
  const removeFilter = (i: number) => {
    // The fixed Bass/Treble/Air macros are never removable (the grid hides their ✕; the
    // chart's double-click-to-remove would otherwise slip past that). Guard at the source.
    if (stages[activeStage].bands[i]?.fixed) return;
    captureBaseline();
    dropAudition(); // removing a band shifts indices — exit any solo/isolate
    setStageBands(activeStage, (cf) => cf.filter((_, j) => j !== i));
    setNewBand(null); // storage indices shift on removal — drop any stale highlight
    requestApply(0);
    commitHistory();
  };
  // The grid's handlers, stable for its memo (see `useStableHandler`).
  const gridSolo = useStableHandler(toggleSolo);
  const gridIsolate = useStableHandler(toggleIsolate);
  const gridTone = useStableHandler(toggleToneLink);
  const gridInput = useStableHandler((i: number, patch: Partial<CustomFilter>) => updateFilter(i, patch, 70));
  const gridCommit = useStableHandler((i: number, patch: Partial<CustomFilter>) => updateFilter(i, patch, 0));
  const gridAdd = useStableHandler(addFilter);
  const gridRemove = useStableHandler(removeFilter);
  // The born-highlighted state is a one-shot cue: let the pulse play, then clear it (also
  // avoids a stale index lingering after later edits/reorders).
  useEffect(() => {
    if (!newBand) return;
    const t = window.setTimeout(() => setNewBand(null), 1500);
    return () => window.clearTimeout(t);
  }, [newBand]);
  // Enable/disable a whole stage — a big tonal jump the morph smooths.
  const toggleStage = (id: StageId) => {
    captureBaseline();
    dropAudition(); // enabling/disabling a stage changes the cascade — exit any solo/isolate
    setStages((st) => ({ ...st, [id]: { ...st[id], enabled: !st[id].enabled } }));
    requestApply(0);
    commitHistory();
  };
  // --- Preset library: load / save / delete -----------------------------
  // Loading always targets the *active* slot (disabled on Dry). A filter template drops its
  // bands into *its* stage (and switches to that tab); a full preset replaces measurement +
  // target + all stages.
  const loadTemplate = (t: FilterTemplate) => {
    if (activeSlot === "Dry") return;
    captureBaseline(); // dropping a template's bands into a stage is one undoable step
    dropAudition();
    const bands = t.stage === "tone" ? ensureMacros(t.bands) : t.bands;
    setStages((st) => ({ ...st, [t.stage]: { enabled: true, bands } }));
    setActiveStage(t.stage);
    requestApply(0);
    commitHistory();
  };
  // Loads a preset *or* one of its archived versions (both are PresetState) into the active slot.
  // `ref` carries the parent preset's identity + which version, so the slot can show what's
  // loaded and flag divergence (dirty). The sig is captured from the exact normalized state applied.
  const loadPreset = (p: PresetState, ref?: { id: string; name: string; at?: number | "head" }) => {
    if (activeSlot === "Dry") return;
    dropAudition();
    const stages = normalizeStages(p.stages);
    setQuery(p.model);
    setMeasurementPath(p.measurementPath);
    setTargetPath(p.targetPath);
    setFlat(p.flat);
    setInfrasoundAck(p.infrasoundAck ?? false);
    setStages(stages);
    requestApply(0);
    // A full preset swaps measurement + target + all stages — a new document, not an edit; undo
    // can't half-restore those (they're outside history), so start fresh rather than mislead.
    resetHistory();
    if (activeSlot === "A" || activeSlot === "B")
      setSlotPreset((sp) => ({
        ...sp,
        [activeSlot]: ref ? { ...ref, sig: presetSig(p.model, p.measurementPath, p.targetPath, p.flat, stages, p.infrasoundAck) } : null,
      }));
  };
  // Re-anchor the active slot's loaded-preset attribution to a freshly saved state (so a
  // save/overwrite clears the dirty flag and updates the vN tag). Uses the current editor
  // state as the new clean baseline. Always the preset's head — a save/overwrite/version-save
  // always writes (or promotes the editor state to) the head.
  const setActiveSlotLoaded = (id: string, name: string) => {
    if (activeSlot !== "A" && activeSlot !== "B") return;
    setSlotPreset((sp) => ({ ...sp, [activeSlot]: { id, name, at: "head", sig: presetSig(query, measurementPath, targetPath, flat, stages, infrasoundAck) } }));
  };
  // The other editable slot, if any (null on Dry, which has no `slotPreset` entry at all).
  const siblingSlot = (): "A" | "B" | null => (activeSlot === "A" ? "B" : activeSlot === "B" ? "A" : null);
  // A save/overwrite/version-save only ever re-anchors the *active* slot (setActiveSlotLoaded,
  // above) — but if the sibling slot has the very same preset loaded `at: "head"`, its content
  // didn't change, only the library did, so its ref needs correcting too or it silently
  // misrepresents what's actually loaded there (reported live: saving a new version of a preset
  // loaded in both slots bumped the vN *label* shown on both, since the label is computed live
  // from the library — `presetVerLabel`, below — but only the saving slot's actual content
  // moved; the other slot kept showing the old content under the new, wrong version number, with
  // no dirty flag). Two different corrections depending on what the save actually did to the old
  // head:
  //   - `archivedAt` (saveNewVersion): the old head was preserved as that exact archived version,
  //     so the sibling's `sig` (still that content) is still valid — just redirect `at` off
  //     `"head"` onto the archived timestamp so `presetVerLabel` reports the older vN instead.
  //   - omitted (commitSave/overwritePresetInPlace): the old head was overwritten in place with
  //     no archived copy — the sibling's content is now orphaned relative to the library, so
  //     there's nothing valid to redirect `at` to. Refresh its `sig` to the *new* head's instead,
  //     leaving `at: "head"` — `slotDirty`, below, then correctly flags it as diverged,
  //     the same way editing away from a loaded preset in the active slot already does.
  const reconcileSiblingSlot = (id: string, archivedAt?: number) => {
    const other = siblingSlot();
    const ref = other && slotPreset[other];
    if (!other || !ref || ref.id !== id || ref.at !== "head") return;
    setSlotPreset((sp) => ({
      ...sp,
      [other]: archivedAt != null ? { ...ref, at: archivedAt } : { ...ref, sig: presetSig(query, measurementPath, targetPath, flat, stages, infrasoundAck) },
    }));
  };

  // Save the current controls as a preset or template. Empty name → inline field error.
  // A name collision with the user's own entry of the same kind asks before overwriting
  // (replacing that entry in place, same id), so re-saving a tweaked preset doesn't spawn
  // a confusing duplicate; curated built-ins live in a separate namespace and never collide.
  function commitSave() {
    if (!saveForm) return;
    const name = saveForm.name.trim();
    if (!name) return setSaveForm({ ...saveForm, error: true });
    const kind = saveForm.kind;
    // A template collides only with an own template of the same name *in the same stage*
    // (a "Warm" Fit and a "Warm" Tone template are distinct); a preset collides by name.
    const existing =
      kind === "preset"
        ? library.presets.find((p) => p.name.toLowerCase() === name.toLowerCase())
        : library.templates.find((t) => t.stage === activeStage && t.name.toLowerCase() === name.toLowerCase());
    const id = existing?.id ?? crypto.randomUUID();
    // Overwriting an existing preset by name keeps its version history.
    const existingVersions = kind === "preset" ? (existing as UserPreset | undefined)?.versions : undefined;
    const write = () => {
      setLibrary((lib) =>
        kind === "preset"
          ? { ...lib, presets: upsert(lib.presets, { id, name, model: query, measurementPath, targetPath, flat, stages, infrasoundAck, versions: existingVersions }) }
          : { ...lib, templates: upsert(lib.templates, { id, name, stage: activeStage, bands: stages[activeStage].bands }) },
      );
      if (kind === "preset") {
        reconcileSiblingSlot(id);
        setActiveSlotLoaded(id, name);
      }
      setSaveForm(null);
    };
    if (existing) {
      setConfirmBox({
        message:
          kind === "preset"
            ? tr("dialog.overwritePreset", { name })
            : tr("dialog.overwriteTemplate", { stage: stageLabel(activeStage), name }),
        confirmLabel: tr("dialog.overwrite"),
        onConfirm: write,
      });
    } else {
      write();
    }
  }

  // Overwrite an existing saved entry in place with the *current* controls (same id +
  // name) — the per-row "update" button, so tweaking a loaded preset and saving it back
  // doesn't mean retyping the name. Confirms first (reusing the overwrite dialog).
  // Overwrite the preset's current state in place with the editor state (no new history entry) —
  // the "Overwrite current" choice of the save dialog. Preserves the version history.
  const overwritePresetInPlace = (p: UserPreset) => {
    setLibrary((lib) => ({
      ...lib,
      presets: upsert(lib.presets, { id: p.id, name: p.name, model: query, measurementPath, targetPath, flat, stages, infrasoundAck, versions: p.versions }),
    }));
    reconcileSiblingSlot(p.id);
    setActiveSlotLoaded(p.id, p.name);
  };

  // Preset versioning — explicit only. "Save version" archives the preset's *current stored*
  // state into its history and advances the preset to the current editor state, so refining →
  // save-version keeps the prior state to A/B against. Capped; nothing is captured automatically.
  const MAX_VERSIONS = 10;
  const saveNewVersion = (p: UserPreset) => {
    // Hoisted rather than called inline inside the updater below: `reconcileSiblingSlot` needs
    // the exact same timestamp the archived version is actually saved under, not a second,
    // independently-timed `Date.now()` call that could disagree by a millisecond and never match
    // (`presetVerLabel`'s `versions.findIndex(v => v.at === ref.at)` needs an exact hit).
    const archivedAt = Date.now();
    setLibrary((lib) => ({
      ...lib,
      presets: upsert(lib.presets, {
        id: p.id,
        name: p.name,
        model: query,
        measurementPath,
        targetPath,
        flat,
        stages,
        infrasoundAck,
        versions: [
          ...(p.versions ?? []),
          { at: archivedAt, model: p.model, measurementPath: p.measurementPath, targetPath: p.targetPath, flat: p.flat, stages: p.stages, infrasoundAck: p.infrasoundAck },
        ].slice(-MAX_VERSIONS),
      }),
    }));
    // The sibling slot (if it had this same preset's head loaded) still shows that exact prior
    // state, which is now archived at `archivedAt` rather than gone — redirect it there instead
    // of leaving it claiming `"head"` (see reconcileSiblingSlot's own doc for the bug this fixes).
    reconcileSiblingSlot(p.id, archivedAt);
    // The prior stored head becomes a version and the editor state becomes the new head, clean.
    setActiveSlotLoaded(p.id, p.name);
  };
  // Delete asks first — same confirm overlay as the other destructive actions (deletePreset et al).
  const deleteVersion = (p: UserPreset, idx: number) =>
    setConfirmBox({
      message: tr("dialog.deleteVersion", { name: p.name, ver: `v${idx + 1}` }),
      confirmLabel: tr("dialog.delete"),
      onConfirm: () =>
        setLibrary((lib) => ({
          ...lib,
          presets: lib.presets.map((x) => (x.id === p.id ? { ...x, versions: (x.versions ?? []).filter((_, i) => i !== idx) } : x)),
        })),
    });
  // Delete the preset's *newest* version — the head — reverting it to the most recent archived
  // version, which becomes the new head. The counterpart to "save version" (which pushes the old
  // head onto the stack); this pops it back off. Only offered when there's a prior version to
  // fall back to — with none, "deleting the newest version" is deleting the whole preset, which
  // the row's own trash button already does.
  const deleteHeadVersion = (p: UserPreset) => {
    const versions = p.versions ?? [];
    if (versions.length === 0) return;
    const prev = versions[versions.length - 1];
    setConfirmBox({
      message: tr("dialog.deleteHeadVersion", { name: p.name, ver: `v${versions.length + 1}`, prevVer: `v${versions.length}` }),
      confirmLabel: tr("dialog.delete"),
      onConfirm: () =>
        setLibrary((lib) => ({
          ...lib,
          presets: lib.presets.map((x) =>
            x.id === p.id
              ? { id: x.id, name: x.name, model: prev.model, measurementPath: prev.measurementPath, targetPath: prev.targetPath, flat: prev.flat, stages: prev.stages, infrasoundAck: prev.infrasoundAck, versions: versions.slice(0, -1) }
              : x,
          ),
        })),
    });
  };
  // A template row's "update" saves the current bands of *that template's* stage.
  const updateTemplate = (t: FilterTemplate) =>
    setConfirmBox({
      message: tr("dialog.updateTemplate", { stage: stageLabel(t.stage), name: t.name }),
      confirmLabel: tr("dialog.overwrite"),
      onConfirm: () =>
        setLibrary((lib) => ({ ...lib, templates: upsert(lib.templates, { id: t.id, name: t.name, stage: t.stage, bands: stages[t.stage].bands }) })),
    });

  // Preset export/import (see `libraryFileText`). The file dialogs and the file I/O are the
  // backend's; this side only builds and merges the library. A short confirmation line in the
  // presets panel reports what happened, since a save dialog closing says nothing on its own.
  const exportLibrary = async () => {
    try {
      if (await invoke<boolean>("export_library_file", { contents: libraryFileText(library, appVersion) }))
        setLibraryNote({ text: tr("presets.exported", { presets: library.presets.length, templates: library.templates.length }), error: false });
    } catch (e) {
      setLibraryNote({ text: String(e), error: true });
    }
  };
  const importLibrary = async () => {
    try {
      const text = await invoke<string | null>("import_library_file");
      if (text == null) return; // cancelled
      const parsed = parseLibraryFile(text);
      if (parsed === "notPresets" || parsed === "newer") {
        setLibraryNote({ text: tr(parsed === "newer" ? "presets.importNewer" : "presets.importNotPresets"), error: true });
        return;
      }
      const merged = mergeLibrary(library, parsed);
      setLibrary(merged.library);
      setLibraryNote({
        text:
          merged.presets + merged.templates === 0
            ? tr("presets.importedNothing")
            : tr("presets.imported", { presets: merged.presets, templates: merged.templates }),
        error: false,
      });
    } catch (e) {
      setLibraryNote({ text: String(e), error: true });
    }
  };

  // Delete asks first — same confirm overlay as the other destructive actions.
  const deletePreset = (p: UserPreset) =>
    setConfirmBox({
      message: tr("dialog.deletePreset", { name: p.name }),
      confirmLabel: tr("dialog.delete"),
      onConfirm: () => setLibrary((lib) => ({ ...lib, presets: lib.presets.filter((x) => x.id !== p.id) })),
    });
  const deleteTemplate = (t: FilterTemplate) =>
    setConfirmBox({
      message: tr("dialog.deleteTemplate", { name: t.name }),
      confirmLabel: tr("dialog.delete"),
      onConfirm: () => setLibrary((lib) => ({ ...lib, templates: lib.templates.filter((x) => x.id !== t.id) })),
    });

  // Inline rename: write the trimmed name back to the matching entry (empty name = cancel),
  // preserving the id so the row stays put and its persisted identity is unchanged.
  const commitRename = () => {
    if (!renaming) return;
    const name = renaming.name.trim();
    const { kind, id } = renaming;
    if (name)
      setLibrary((lib) =>
        kind === "preset"
          ? { ...lib, presets: lib.presets.map((x) => (x.id === id ? { ...x, name } : x)) }
          : { ...lib, templates: lib.templates.map((x) => (x.id === id ? { ...x, name } : x)) },
      );
    setRenaming(null);
  };

  // A/S/D switch slots, W toggles loudness mode — but not while typing in a field
  // (blind-comparison shortcuts).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // The self-test compares two recordings: a switch or an undo in between would spoil it.
      if (selfTest?.phase === "running") return;
      const el = document.activeElement as HTMLElement | null;
      // Undo/redo first, and only blocked by a genuine *text-editing* field (so its native
      // text-undo wins). A range fader keeps focus after a drag but isn't text — undo must still
      // work there (that was the "Ctrl+Z does nothing after a slider drag" bug).
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && (k === "z" || k === "y")) {
        const type = el?.tagName === "INPUT" ? ((el as HTMLInputElement).type || "text").toLowerCase() : "";
        const inTextField =
          !!el &&
          (el.tagName === "TEXTAREA" ||
            el.isContentEditable ||
            (el.tagName === "INPUT" && !["range", "checkbox", "radio", "button", "submit", "reset", "file", "color"].includes(type)));
        if (inTextField) return;
        e.preventDefault();
        if (k === "y" || e.shiftKey) redo();
        else undo();
        return;
      }
      // Plain-letter slot/loudness shortcuts: not Ctrl+A and the like, and suppressed whenever any
      // form field has focus.
      if (mod || e.altKey || e.shiftKey) return;
      if (el && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return;
      // `k`, not `e.key`: that is a capital letter while Caps Lock is on.
      if (k === "a") switchSlot("A");
      else if (k === "s") switchSlot("B");
      else if (k === "d") switchSlot("Dry");
      else if (k === "w" && loudness)
        requestLoudness({ ...loudness, mode: loudness.mode === "Comparison" ? "FinalVolume" : "Comparison" });
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const selectedDevice = devices.find((d) => d.id === deviceId);
  const dryActive = activeSlot === "Dry";
  // Whether what's actually running matches what the editor shows. `result.device` only ever
  // updates on a genuine apply (`activate_slot`/`apply_to_slot`) — switching devices
  // (`set_device`) deliberately writes nothing on its own, so `result` still names whatever
  // device the *last* apply targeted, stale the moment a different device gets selected. This
  // is the only signal telling you the chart's correction isn't live yet — covers first run
  // (`result` is null until the first apply) and a device switch alike. Dry excluded: its
  // scoping already updates the moment a device is picked, and there's no correction to apply
  // in the same sense.
  const notYetApplied = !dryActive && (!result || result.device !== selectedDevice?.eqapo_pattern);

  // Re-fetched whenever the selected device changes (not polled) — cheap, no-elevation, same
  // as ApoSetup's own read, just independently so neither banner below needs that component
  // open to know whether to show at all.
  useEffect(() => {
    const endpoint = selectedDevice?.eqapo_pattern ?? null;
    if (endpoint === null) {
      setApoDeviceStatus(null);
      return;
    }
    // Fetched by ApoSetup (mounted whenever there's a device to pick) and reported here through
    // its `onStatus`: fetching here as well sent every device switch twice, the two answers
    // landing in either order.
  }, [selectedDevice?.eqapo_pattern]);

  const engineReason =
    selectedDevice !== undefined
      ? computeEngineReason(apoDeviceStatus, selectedDevice.eqapo_enabled, selectedDevice.eqapo_pattern)
      : null;

  const showExposed = !exposedDismissed && (apoDeviceStatus?.exposed.length ?? 0) > 0;
  /** One engine setup step straight from a notice, without the Engine dialog. */
  async function runEngineSetup(action: "repair" | "register") {
    setSetupBusy(true);
    setError("");
    try {
      await invoke("apo_setup_run", { action }); // declining the prompt isn't an error
      setApoDeviceStatus(await invoke<ApoSetupStatus>("apo_setup_status", { endpoint: selectedDevice?.eqapo_pattern ?? null }));
    } catch (e) {
      setError(String(e));
    } finally {
      setSetupBusy(false);
      setSetupRuns((n) => n + 1);
    }
  }

  const showApoNudge = apoNudgeDismissed === false && engineReason === "eqapo";

  // Whether the capture the instruments read has `result`'s correction in it: an engine running on
  // this device (see `eqInSignalPath`) and the correction applied to this device, not just fitted
  // or applied to the one selected before. When it's not, there is nothing to undistort — the
  // capture already is the pre-EQ signal — and inverting the correction anyway showed badly wrong
  // readings (no engine attached, or a device switch before the first apply).
  const eqLive =
    selectedDevice !== undefined &&
    eqInSignalPath(apoDeviceStatus, selectedDevice.eqapo_enabled, selectedDevice.eqapo_pattern) &&
    !notYetApplied;

  const changesBlocked = useChangesBlocked(
    eqLive && apoDeviceStatus?.active_backend_is_apo ? selectedDevice.eqapo_pattern : null,
  );

  const dismissApoNudge = () => {
    setApoNudgeDismissed(true); // optimistic — this is a one-way, best-effort preference, not a critical write
    void invoke("set_apo_nudge_dismissed").catch(() => {});
  };

  // "Your build is stale" banner — the engine setup's dll_current, surfaced here rather than
  // left to the trigger's tooltip: a colour-coded button that still looks perfectly settled
  // (orange, `engineReason === "apo"`) is not where anyone goes looking for a warning. Only
  // shown while CAGEq's own engine is actually the one running (a registered-but-inactive stale
  // DLL isn't processing anything right now, so it isn't urgent the same way).
  const apoStale =
    !apoStaleDismissed && engineReason === "apo" && apoDeviceStatus !== null &&
    apoDeviceStatus.dll_present && !apoDeviceStatus.dll_current;

  const dismissApoStale = () => {
    setApoStaleDismissed(true); // session-only — see the state's own doc for why this isn't persisted
  };
  // Whether `result.filters` currently IS the isolate bandpass audition, rather than the
  // real applied correction — see `excludeFromScale` below and `FilterKind`'s doc (Bandpass only
  // ever appears here). Shared by every place that would otherwise try to *invert* the cascade.
  const isolateAudition = !dryActive && (result?.filters.some((b) => b.kind === "Bandpass") ?? false);

  // Broadcast the active EQ cascade to any scope view (inline or the detached window) so its
  // inverse-filter ("undistort") mode can recover the pre-EQ image. Dry → no filters (already
  // pristine). Emitted on change, and replayed on request when a scope window mounts and asks.
  // Dry has no EQ to invert, but it DOES carry a preamp (the loudness match in Comparison
  // mode), so undistort must undo it too — else Dry's scope excursion wouldn't match A/B's.
  //
  // Isolate is treated the same as Dry here — filters withheld, preamp still passed — and for a
  // different reason than the chart's Y-scale fix above: this isn't about misleading magnitudes,
  // it's that *inverting* the audition bandpass is dangerous. The bandpass exists to attenuate
  // everything outside one narrow band hard, on purpose; its inverse is a matching hard *boost*
  // out there. Undistort would run every scope's raw samples (or the FFT/backdrop's dB curve)
  // through that boost, and there's no music left out there to recover — only whatever noise floor
  // survived the attenuation, now amplified back up to fill the display. The other three views
  // (Vectorscope, TimeScope, SpectrumScope) all read this same broadcast, so gating it once here
  // covers all of them; EqChart's backdrop takes eqBands as a direct prop and is gated the same
  // way where it's passed, below.
  //
  // With no correction live on the device (`eqLive`) there's nothing to undo, preamp included.
  const scopeEq = {
    filters: !eqLive || dryActive || isolateAudition ? [] : result?.filters ?? [],
    preampDb: eqLive ? result?.preamp_db ?? 0 : 0,
    model: drawModel,
  };
  useEffect(() => {
    if (!result || !modelState || modelBusy || isolateAudition || result.model === modelState.effective) return;
    // `activate_slot` on the slot already active is a pure rewrite that returns the current state.
    invoke<ApplyResult>("activate_slot", { slot: activeSlot })
      .then((applied) => {
        setResult(applied);
        return syncSlotFits(); // the swap re-fitted both slots, not just this one
      })
      .catch((e) => setError(String(e)));
    // Only a change of the effective model is a reason to refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelState?.effective]);

  const scopeEqRef = useRef(scopeEq);
  scopeEqRef.current = scopeEq;
  useEffect(() => {
    void emit("scope-eq", scopeEqRef.current);
  }, [result, dryActive, eqLive]);
  useEffect(() => {
    let un: (() => void) | undefined;
    void (async () => {
      un = await listen("scope-eq-request", () => void emit("scope-eq", scopeEqRef.current));
    })();
    return () => un?.();
  }, []);

  // Has a slot's document diverged from the preset last loaded into it? For the active slot the
  // live editor is the source of truth; an inactive slot compares its last-applied snapshot.
  const slotDirty = (s: "A" | "B") => {
    const ref = slotPreset[s];
    if (!ref) return false;
    if (s === activeSlot) return presetSig(query, measurementPath, targetPath, flat, stages, infrasoundAck) !== ref.sig;
    const inp = slotInputs[s];
    return !inp || presetSig(inp.model, inp.measurementPath, inp.targetPath, inp.flat, inp.stages, inp.infrasoundAck) !== ref.sig;
  };
  // The vN label for a loaded ref, derived live from the current library instead of a cached
  // string — position-based labels (v1, v2, …) shift whenever *any* version of that preset is
  // added or deleted, so a value captured at load time goes stale the moment that happens. Null
  // when the preset (or, for an archived load, that specific version) no longer exists.
  const presetVerLabel = (ref: LoadedRef): string | null => {
    const p = library.presets.find((x) => x.id === ref.id);
    if (!p) return null;
    const versions = p.versions ?? [];
    if (ref.at === "head") return `v${versions.length + 1}`;
    if (ref.at == null) return null; // legacy resume blob from before `at` existed
    const idx = versions.findIndex((v) => v.at === ref.at);
    return idx === -1 ? null : `v${idx + 1}`;
  };

  // `.chart-wrap`'s own height, derived from its own rendered WIDTH alone — the single, always-
  // active source of truth every chart view fills identically (see App.css's `.chart-wrap` doc for
  // the full "why": this replaces CSS `aspect-ratio` as the primary mechanism, since aspect-ratio on
  // a plain box is only a *default* for auto-sizing that in-flow content could grow past, which is
  // what once caused a runaway-expansion bug). Derived from width only,
  // never from any view's own content, so nothing rendered inside `.chart-wrap` can grow it — by
  // construction, not by convention.
  //
  // Observes `.chart-wrap` itself, unlike chartAreaExtra below (which needs a *child* `<svg>`
  // that gets swapped out on every chartView change, hence its dependency array) — this
  // box is stable across all four views and only unmounts with `result`, so it doesn't need to
  // re-subscribe on chartView/dryActive/loading. `useLayoutEffect`, not `useEffect`: commits before
  // the browser paints, so there's no visible frame where this hasn't run yet. Not the whole safety
  // net on its own, though — `.chart-wrap`'s own `aspect-ratio:720/215` CSS fallback computes this
  // exact same number, so the browser already paints the correct final height even before this
  // effect's first run; the two are provably identical (same ratio, same width), never "wrong then
  // corrected". Not rounded, to match: CSS `aspect-ratio` doesn't round either. A change under
  // `LAYOUT_DEADBAND_PX` is ignored, though: zoom snapping alone moves the measurement that much,
  // and following it looped with the fit-to-window zoom (see the constant).
  useLayoutEffect(() => {
    const el = chartWrapRef.current;
    if (!el) return;
    // On-screen width back to `.app`'s own units (appZoom.ts): the height is set as a CSS length.
    // A zoom change alone leaves the layout width, and so this, unchanged.
    const measure = () => {
      const w = el.getBoundingClientRect().width / appZoom();
      const h = w > 0 ? w * (215 / 720) : null;
      setChartWrapHeight((prev) => (settled(prev, h) ? prev : h));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [!!result]);

  // Align the vertical meter bars to the chart's *plot area* (top gridline → X axis): EqChart's
  // plot rect is inset top/bottom by EQ_V_INSET_FRAC of its height (imported, not a second copy of
  // the fraction). Both the Eq and the Impulse SVG fill `.chart-wrap` at 100% height, so the plot
  // area follows from `chartWrapHeight` directly. This used to be measured from the SVG, which
  // exists only in those two views, so Spectrum/Scope kept a frozen value: a window resized while
  // they showed left the bars at the old height, taller than the chart, stretching the row.
  const plotBox = useMemo(() => {
    if (chartWrapHeight === null) return null;
    const inset = EQ_V_INSET_FRAC * chartWrapHeight;
    return { top: inset, height: chartWrapHeight - 2 * inset };
  }, [chartWrapHeight]);

  // "Measure the real thing, remember it", one level above the chart's own height: capture the
  // combined chart-row + legend area's total height whenever it's SVG-driven, so Spectrum/Scope can
  // be forced to that exact pixel value (below) instead of the panel's total height drifting by
  // however many px the legend's real (possibly multi-line) content differs from a fixed guess.
  useEffect(() => {
    const svg = chartWrapRef.current?.querySelector("svg");
    const el = chartAreaRef.current;
    if (!svg || !el) return;
    const measure = () => {
      const wrap = chartWrapRef.current;
      if (!wrap) return;
      // CSS units, see chartWrapHeight.
      const h = el.getBoundingClientRect().height / appZoom();
      const chart = wrap.getBoundingClientRect().height / appZoom();
      if (h > 0 && chart > 0) setChartAreaExtra((prev) => (settled(prev, h - chart) ? prev : h - chart));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartView, dryActive, loading, !!result]);

  // The active stage's bands (the grid/nodes edit these) and the full applied custom set.
  const activeBands = stages[activeStage].bands;
  const appliedCustom = useMemo(() => appliedBands(stages), [stages]);
  // One high-pass per slot, any stage: a second one only stacks slope onto the first, at up to
  // four more of the engine's slots. The grid stops offering the kind while one exists.
  const highPassInSlot = STAGE_ORDER.some((id) => stages[id].bands.some((b) => b.kind === "HighPass"));
  // One tilt per stage: each costs up to six biquads, and two would only add up to one anyway.
  const tiltInStage = (id: StageId) => stages[id].bands.some((b) => b.kind === "Tilt");
  // Infrasound notice: the applied correction's gain at 16 Hz, against the rest of the curve (the
  // preamp is a level for everything, not a lift of the infrasound). Keyed on the gain rather than
  // on the headphone type, which nothing here knows: an AutoEq fit for an open-back typically
  // lifts it +4-6 dB through its bass shelf, and a hand-made bass boost does the same.
  const infrasoundDb = useMemo(
    () => (result && !dryActive && !isolateAudition ? composedCurveDb(result.filters, new Float64Array([16]), drawModel, sampleRate ?? undefined)[0] : 0),
    [result, dryActive, isolateAudition, drawModel, sampleRate],
  );
  const showInfrasoundHint = infrasoundDb > INFRASOUND_HINT_DB && !highPassInSlot && !infrasoundAck && !autoEqView;
  // "Not now" is part of the slot's document: kept in its inputs (so the resume state has it at
  // once, not only after the next apply) and saved with a preset like everything else.
  const dismissInfrasoundHint = () => {
    setInfrasoundAck(true);
    if (activeSlot === "A" || activeSlot === "B")
      setSlotInputs((prev) => (prev[activeSlot] ? { ...prev, [activeSlot]: { ...prev[activeSlot]!, infrasoundAck: true } } : prev));
  };
  // Library filtering: templates for the active stage unless "show all" is on; curated
  // shapes are all Tone-staged, so they only show on the Tone tab (or with show-all).
  const visibleTemplates = showAllStages ? library.templates : library.templates.filter((t) => t.stage === activeStage);
  const showCurated = showAllStages || activeStage === "tone";

  // The active slot's cached composed fit. Slot-synced: it indexes straight off `activeSlot`, so
  // it's already correct in the same paint as a slot switch — unlike the live `result`, which
  // arrives a beat later once activate_slot / the re-fit resolves.
  const activeFit = activeSlot === "A" || activeSlot === "B" ? slotFits[activeSlot] : null;

  // The active slot's composed bands split into its AutoEq fit and the custom tail. The backend
  // appends the (summed) custom filters after the AutoEq bands, so the fit is everything before
  // that tail. Drawn as fixed diamonds; the tone bands stay draggable. Sourced from the cached
  // fit first so the read-only AutoEq stage doesn't flash a wrong-length slice of the *previous*
  // slot's `result` during a switch (result lags `stages`/`appliedCustom` by a beat); falls back
  // to the live `result` only for a slot with no cached fit yet.
  const autoEqSource = activeFit?.filters ?? (result && !dryActive ? result.filters : null);
  const autoEqBands = useMemo(() => {
    if (dryActive || !autoEqSource) return [];
    const n = Math.max(0, autoEqSource.length - appliedCustom.length);
    return autoEqSource.slice(0, n);
  }, [autoEqSource, appliedCustom, dryActive]);
  // Drop the read-only AutoEq view when there's nothing to show (Dry, or no fit yet) so its tab
  // never lingers active over an empty grid.
  useEffect(() => {
    if (autoEqBands.length === 0) setAutoEqView(false);
  }, [autoEqBands.length]);
  // Tab count comes straight from the same slot-synced source, so it renders in the same paint.
  const autoEqCount = autoEqBands.length;
  // What the active slot would actually carry if applied right now — AutoEq's own fit plus every
  // enabled custom band across all three stages. Reacts to *any* way `stages` can change
  // (the Add button, a template/preset load, a stage toggle, undo/redo, resume restore), not
  // just the single-band add path — a preset stacked onto a slot that already has bands, or two
  // presets loaded into different stages in a row, reaches MAX_BANDS just as easily as clicking
  // Add repeatedly, and none of those other paths went through `addFilter`'s own guard.
  // A tilt counts as the shelves it expands to (up to six), which is what CAGEq's APO runs.
  const totalBandsUsed = autoEqCount + expandTilts(appliedCustom).length;

  // Presets list alphabetically rather than in `library.presets`' own order (append-on-create,
  // stable-in-place on update via `upsert` — see there), which put a freshly-saved preset at the
  // bottom instead of somewhere findable. A sorted *view*, not a resort of the stored order: `id`
  // stays the identity `upsert` keys on, so save/rename/update logic is untouched, only the list's
  // presentation changes. `localeCompare` with the active UI language, not `<`, so accented names
  // (ä/ö/ü and friends) sort where a human expects rather than by raw code point.
  const sortedPresets = useMemo(
    () => [...library.presets].sort((a, b) => a.name.localeCompare(b.name, i18n.language)),
    [library.presets, i18n.language],
  );

  // In Comparison mode, hold the chart's Y-scale steady across A/B switches by flooring it at the
  // larger of both editable slots' curve ranges — otherwise switching to the flatter slot rescales
  // the graph, which is jarring when A/B-ing. Only in Comparison (where A/B are meant to be read
  // against each other); Final volume auto-ranges per slot. It's a floor, so a live edit still grows
  // the scale as needed.
  const comparisonSpan = useMemo(() => {
    if (loudness?.mode !== "Comparison") return undefined;
    const freqs = logGrid(240, 20, 20000);
    let m = 0;
    for (const s of ["A", "B"] as const) {
      const fit = slotFits[s];
      if (!fit) continue;
      const floorHz = highPassFc(fit.filters); // a high-pass's stopband doesn't set the scale (see highPassFc)
      composedCurveDb(fit.filters, freqs, fit.model ?? "Rbj", sampleRate ?? undefined).forEach((v, k) => {
        if (freqs[k] >= floorHz) m = Math.max(m, Math.abs(v));
      });
    }
    return m > 0 ? Math.max(6, Math.ceil(m + 1)) : undefined;
  }, [loudness?.mode, slotFits, sampleRate]);

  // Chart: only the *active* slot's total (drawing every slot at once crowded the
  // legend once the per-stage lines were added — the A/B comparison is primarily by ear).
  // Plus a line per enabled stage — the active stage prominent (it carries the drag nodes),
  // the others muted context. Stable ids so legend toggles survive switching slots/stages.
  const chartSeries: Series[] = useMemo(() => {
    if (!result) return [];
    const out: Series[] = [
      {
        id: `slot-${activeSlot}`,
        bands: result.filters,
        color: SLOT_COLOR[activeSlot],
        label: slotLabel(activeSlot),
        // Whenever `result.filters` IS the isolate bandpass audition (deep attenuation
        // outside the audited band), it shouldn't drive the Y auto-range — that would blow the
        // axis out to the audition's scale rather than the applied filter's, misrepresenting it
        // at a glance. The stage line for the band's own stage (drawn below, unaffected by
        // isolate) still sets a true range from the real bands.
        //
        // Deliberately keyed off `result.filters` itself (Bandpass only ever appears there — see
        // FilterKind's doc), not off the `isolate` toggle state: turning isolate off flips that
        // state synchronously, but the throttled re-apply that overwrites `result` with the real
        // cascade lands later, async. Keying off the toggle left a real gap — a frame or more
        // where `result` was still the bandpass but the flag had already gone false — during
        // which the exact blowout this exists to prevent flashed on screen. Keying off the data
        // instead means the flag can never be stale: it's derived from the very bands the curve
        // is about to be drawn from.
        excludeFromScale: isolateAudition,
      },
    ];
    if (!dryActive) {
      // Draw every enabled, non-empty stage — the SAME set regardless of which tab is active.
      // (Previously the active stage was special-cased and drawn even when empty, so e.g. an
      // empty Content stage appeared only on its own tab: the inconsistency.) The active stage
      // is prominent; the others are muted context.
      for (const id of STAGE_ORDER) {
        const st = stages[id];
        const bands = st.bands.filter((b) => b.enabled !== false);
        if (st.enabled && bands.length) {
          out.push({ id: `stage-${id}`, bands, color: STAGE_COLOR[id], label: stageLabel(id), muted: id !== activeStage });
        }
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, activeSlot, dryActive, stages, activeStage, i18n.language]);

  const chartMarkers: Marker[] = useMemo(
    // Off by default — a nerd overlay revealed from the legend.
    () => (autoEqBands.length ? [{ id: "autoeq", bands: autoEqBands, color: SLOT_COLOR[activeSlot], label: tr("chart.autoeq"), defaultHidden: true }] : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [autoEqBands, activeSlot, i18n.language],
  );

  // The correction to the selected target the active slot's fit chases (AutoEq's
  // equalization curve), drawn level-matched to the applied curve: shifted by the loudness gap
  // between the two, in the same K-weighted pink-noise model auto-gain uses. Auto-gain already
  // removes that gap from what is heard, so the chart removes it too and leaves only the shapes
  // to compare; a mostly subtractive correction otherwise sits well below it. The reference moves,
  // not the applied curve, so the curve being edited and its drag nodes stay put. Evaluated on the
  // reference's own points. Held through an isolate audition, whose bandpass is not the
  // correction.
  const targetEqShift = useRef(0);
  const targetEqPoints = useMemo(() => {
    const ref = result?.reference_curve;
    if (!result || !ref?.length) return null;
    if (!isolateAudition) {
      const freqs = Float64Array.from(ref, (p) => p.f);
      const applied = composedCurveDb(result.filters, freqs, drawModel, sampleRate ?? undefined);
      targetEqShift.current = loudnessDb(freqs, applied) - loudnessDb(freqs, ref.map((p) => p.db));
    }
    const shift = targetEqShift.current;
    return ref.map((p) => ({ f: p.f, db: p.db + shift }));
  }, [result, isolateAudition, drawModel, sampleRate]);

  // The AutoEq curve should hug the target EQ; the gap is the residual the parametric fit
  // couldn't capture. Off for Dry.
  const chartRefs: RefCurve[] = useMemo(() => {
    if (dryActive) return [];
    const out: RefCurve[] = [];
    if (targetEqPoints)
      out.push({ id: "ideal", points: targetEqPoints, color: REF_COLOR, label: tr("chart.targetEq"), hint: tr("chart.targetEqHint"), defaultHidden: true });
    // Target + raw measurement — nerd overlays, off by default (share the dBr reference).
    if (targetCurve?.length)
      out.push({ id: "target", points: targetCurve, color: TARGET_COLOR, label: tr("chart.target"), defaultHidden: true });
    if (rawCurve?.length)
      out.push({ id: "raw", points: rawCurve, color: RAW_COLOR, label: tr("chart.raw"), defaultHidden: true });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetEqPoints, dryActive, rawCurve, targetCurve, i18n.language]);

  // Phase of the applied filter chain, on the secondary axis — a nerd overlay, off by default.
  const chartPhase: PhaseCurve | undefined = useMemo(
    () => (!dryActive && result ? { id: "phase", bands: result.filters, color: PHASE_COLOR, label: tr("chart.phase"), defaultHidden: true } : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [result, dryActive, i18n.language],
  );

  // Startup banner — the verdicts only matter until the user applies something
  // (they describe the state at launch). No watchdog/sidecar states any more: nothing
  // to recover from or retry, since the app doesn't spawn a sidecar at all.
  const banner = (() => {
    if (!status) return null;
    if (!result && status.startup === "SafeStateStillActive")
      return { critical: false, text: tr("banner.safeState") };
    if (!result && status.startup === "ExternallyModified")
      return { critical: false, text: tr("banner.externallyModified") };
    return null;
  })();

  return (
    <main className="app" ref={appRef}>
      {pendingFinal && (
        <div
          onClick={() => setPendingFinal(null)}
          style={{
            position: "fixed",
            inset: 0,
            background: "#0006",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10,
          }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <p style={{ marginTop: 0 }}>
              <Trans i18nKey="dialog.finalTitle" values={{ jump: pendingFinal.jump.toFixed(1) }} components={[<b />, <b />]} />
            </p>
            <label style={{ fontSize: "0.85em", display: "block", margin: "0.6em 0" }}>
              <input name="dont-ask-again" type="checkbox" checked={dontAskAgain} onChange={(e) => setDontAskAgain(e.currentTarget.checked)} />{" "}
              {tr("dialog.dontAskAgain")}
            </label>
            <div className="row" style={{ justifyContent: "flex-end", gap: "0.5em" }}>
              <button type="button" onClick={() => setPendingFinal(null)}>
                {tr("dialog.cancel")}
              </button>
              <button type="button" onClick={confirmFinal}>
                {tr("dialog.switchFinal")}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmBox && (
        <div
          onClick={() => setConfirmBox(null)}
          style={{ position: "fixed", inset: 0, background: "#0006", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 10 }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <p style={{ marginTop: 0 }}>{confirmBox.message}</p>
            <div className="row" style={{ justifyContent: "flex-end", gap: "0.5em" }}>
              <button type="button" onClick={() => setConfirmBox(null)}>
                {tr("dialog.cancel")}
              </button>
              <button
                type="button"
                onClick={() => {
                  confirmBox.onConfirm();
                  setConfirmBox(null);
                }}
              >
                {confirmBox.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {presetSave && (
        <div
          onClick={() => setPresetSave(null)}
          style={{ position: "fixed", inset: 0, background: "#0006", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 10 }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <p style={{ marginTop: 0, fontWeight: 600 }}>{tr("dialog.savePresetTitle", { name: presetSave.name })}</p>
            <p style={{ fontSize: "0.85em", opacity: 0.75 }}>{tr("dialog.savePresetHint")}</p>
            {/* Stacked, full-width: three verbose choices (esp. in German) wrap badly side by side. */}
            <div style={{ display: "flex", flexDirection: "column", gap: "0.4em", marginTop: "0.8em" }}>
              <button
                type="button"
                onClick={() => {
                  saveNewVersion(presetSave);
                  setExpandedPreset(presetSave.id); // reveal the freshly-archived version
                  setPresetSave(null);
                }}
              >
                {tr("dialog.saveNewVersion")}
              </button>
              <button
                type="button"
                onClick={() => {
                  overwritePresetInPlace(presetSave);
                  setPresetSave(null);
                }}
              >
                {tr("dialog.overwriteCurrent")}
              </button>
              <button type="button" onClick={() => setPresetSave(null)}>
                {tr("dialog.cancel")}
              </button>
            </div>
          </div>
        </div>
      )}

      {exportOpen && result && (
        <ExportDialog
          filters={result.filters}
          model={drawModel}
          sampleRate={sampleRate ?? undefined}
          name={(activeSlot !== "Dry" ? slotPreset[activeSlot]?.name : undefined) ?? (flat ? undefined : query || undefined)}
          onClose={() => setExportOpen(false)}
        />
      )}

      {selfTest && (
        <div
          onClick={() => selfTest.phase !== "running" && setSelfTest(null)}
          style={{ position: "fixed", inset: 0, background: "#0006", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 10 }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            {selfTest.phase === "warn" && (
              <>
                <p style={{ marginTop: 0, fontWeight: 600 }}>{tr("selfTest.warnTitle")}</p>
                <p style={{ fontSize: "0.9em" }}>{tr("selfTest.warnBody", { device: selectedDevice?.name ?? "" })}</p>
                <div className="row" style={{ justifyContent: "flex-end", gap: "0.5em" }}>
                  <button type="button" onClick={() => setSelfTest(null)}>
                    {tr("selfTest.cancel")}
                  </button>
                  <button type="button" onClick={runSelfTest}>
                    {tr("selfTest.run")}
                  </button>
                </div>
              </>
            )}
            {selfTest.phase === "running" && (
              <>
                <p style={{ margin: 0 }}>{tr("selfTest.running")}</p>
                <p style={{ margin: "0.5em 0 0", fontSize: "0.8em", opacity: 0.7 }}>{tr("selfTest.rawNote")}</p>
              </>
            )}
            {selfTest.phase === "done" &&
              (() => {
                const v = selfTest.verdict;
                const pct = v.kind === "pass" || v.kind === "mismatch" ? Math.round(Math.max(0, v.r) * 100) : 0;
                const titleKey =
                  v.kind === "pass"
                    ? "passTitle"
                    : v.kind === "fail"
                      ? "failTitle"
                      : v.kind === "mismatch"
                        ? "mismatchTitle"
                        : v.kind === "nosignal"
                          ? "nosignalTitle"
                          : v.kind === "engine"
                            ? `engine_${v.channel}Title`
                            : "inconclusiveTitle";
                const textKey = v.kind === "engine" ? `engine_${v.channel}` : v.kind;
                const color = v.kind === "pass" ? "#16a34a" : v.kind === "fail" || v.kind === "engine" ? "#c0392b" : "#b8860b";
                return (
                  <>
                    <p style={{ marginTop: 0, color, fontWeight: 600 }}>{tr(`selfTest.${titleKey}`)}</p>
                    <p style={{ fontSize: "0.9em", whiteSpace: "pre-line" }}>{tr(`selfTest.${textKey}`, { r: pct, device: selectedDevice?.name ?? "" })}</p>
                    {(v.kind === "pass" || v.kind === "mismatch") && (v.deviceColorDb ?? 0) > DEVICE_COLOR_DB && (
                      <p style={{ fontSize: "0.85em", color: "#b8860b", marginTop: "-0.3em" }}>
                        {tr("selfTest.deviceColor", { db: (v.deviceColorDb ?? 0).toFixed(1) })}
                      </p>
                    )}
                    <div className="row" style={{ justifyContent: "flex-end", gap: "0.5em" }}>
                      {v.kind !== "pass" && (
                        <button type="button" onClick={() => setSelfTest({ phase: "warn" })}>
                          {tr("selfTest.retry")}
                        </button>
                      )}
                      <button type="button" onClick={() => setSelfTest(null)}>
                        {tr("selfTest.close")}
                      </button>
                    </div>
                  </>
                );
              })()}
          </div>
        </div>
      )}

      {foreignReview && (
        <div
          onClick={() => setForeignReview(null)}
          style={{ position: "fixed", inset: 0, background: "#0006", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 10 }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            {foreignReview === "review" ? (
              <>
                <p style={{ marginTop: 0, fontWeight: 600 }}>{tr("foreignConfig.reviewTitle")}</p>
                <p style={{ fontSize: "0.9em" }}>{tr("foreignConfig.reviewBody")}</p>
                <pre
                  style={{
                    maxHeight: "9em",
                    overflow: "auto",
                    fontSize: "0.8em",
                    background: "color-mix(in srgb, var(--fg) 8%, transparent)",
                    padding: "0.5em 0.7em",
                    borderRadius: 5,
                    whiteSpace: "pre-wrap",
                    margin: "0.5em 0",
                  }}
                >
                  {foreignConfig?.join("\n")}
                </pre>
                <div className="row" style={{ justifyContent: "flex-end", gap: "0.5em" }}>
                  <button type="button" onClick={() => setForeignReview(null)}>
                    {tr("foreignConfig.cancel")}
                  </button>
                  <button type="button" onClick={commentOutForeign}>
                    {tr("foreignConfig.commentOut")}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p style={{ marginTop: 0, color: "#16a34a", fontWeight: 600 }}>{tr("foreignConfig.doneTitle")}</p>
                <p style={{ fontSize: "0.9em" }}>{tr("foreignConfig.doneBody")}</p>
                <div className="row" style={{ justifyContent: "flex-end", gap: "0.5em" }}>
                  <button type="button" onClick={restoreForeign}>
                    {tr("foreignConfig.undo")}
                  </button>
                  <button type="button" onClick={() => setForeignReview(null)}>
                    {tr("foreignConfig.close")}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {banner && (
        <div
          style={{
            border: `1px solid ${banner.critical ? "#c0392b" : "#b8860b"}`,
            background: banner.critical ? "#c0392b18" : "#b8860b14",
            color: banner.critical ? "#c0392b" : "#8a6d00",
            borderRadius: 6,
            padding: "0.6em 0.8em",
            margin: "0 0 0.8em",
            fontSize: "0.9em",
          }}
        >
          {banner.critical ? "⛔ " : "⚠ "}
          {banner.text}
        </div>
      )}

      {/* ---- header: the "set once per session" inputs ---- */}
      <header className="app-header">
        {/* Wordmark: headphone-band-over-EQ-bars glyph (currentColor so it tracks the theme) +
            "Eq" set lighter/dimmer so the EQ part reads as its own token — no gap, no colour. */}
        <span className="brand">
          <svg className="brand-glyph" viewBox="0 0 64 64" role="img" aria-label="CAGEq logo">
            <path d="M13 36 C13 1 51 1 51 36" fill="none" stroke="currentColor" strokeOpacity={0.55} strokeWidth={2.4} strokeLinecap="round" />
            <rect x="9.5" y="31" width="7" height="17" rx="3.5" fill="currentColor" fillOpacity={0.55} />
            <rect x="47.5" y="31" width="7" height="17" rx="3.5" fill="currentColor" fillOpacity={0.55} />
            <g fill="currentColor">
              <rect x="19" y="26" width="3.5" height="21" rx="1.75" />
              <rect x="26.5" y="21" width="3.5" height="37" rx="1.75" />
              <rect x="41.5" y="24" width="3.5" height="23" rx="1.75" />
            </g>
            <rect x="34" y="32" width="3.5" height="26" rx="1.75" fill="#f4b73f" />
          </svg>
          <h1>
            CAG<span className="wordmark-eq">Eq</span>
          </h1>
        </span>
        {!loading && (
          <>
            <span className="row" style={{ gap: "0.4em" }}>
              <label htmlFor="device-select" style={{ fontSize: "0.85em", opacity: 0.75 }}>
                {tr("header.output")}
              </label>
              {devices.length === 0 ? (
                <span className="dev-none" title={tr("header.noDeviceTitle")}>
                  <span aria-hidden>⚠</span> {tr("header.noDevice")}
                </span>
              ) : (
                <>
                  {/* Whether a filter actually reaches this device is the Engine button's job to
                      show (it's colored red when nothing is attached) — this list stays plain
                      names so picking a long-unused device doesn't widen the row and wrap it. */}
                  <select id="device-select" value={deviceId} onChange={(e) => changeDevice(e.currentTarget.value)}>
                    {devices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                  {/* Setup for CAGEq's own audio engine — a small trigger
                      next to the device it's scoped to, opening a pop-up rather than sitting
                      inline as a permanent panel. The Windows Sound settings deep-link lives
                      inside that same dialog now too: the resampler turned out clean and most
                      Bluetooth devices don't offer a rate choice anyway, so it wasn't worth a
                      second permanent icon in the header. */}
                  <ApoSetup
                    endpointId={selectedDevice?.eqapo_pattern ?? null}
                    endpointName={selectedDevice?.name ?? null}
                    eqapoEnabled={selectedDevice?.eqapo_enabled ?? false}
                    sampleRate={sampleRate}
                    onOpenOutputSettings={openOutputSettings}
                    onStatus={setApoDeviceStatus}
                    setupRuns={setupRuns}
                  />
                </>
              )}
            </span>
            <form
              className="row"
              style={{ gap: "0.4em" }}
              onSubmit={(e) => {
                e.preventDefault();
                apply();
              }}
            >
              <label htmlFor="model-input" style={{ fontSize: "0.85em", opacity: 0.75 }}>{tr("header.headphone")}</label>
              <input
                id="model-input"
                name="model-query"
                list="model-list"
                value={query}
                onChange={(e) => onModelInput(e.currentTarget.value)}
                placeholder={tr("header.searchPlaceholder", { count: byModel.size })}
                size={1}
                style={{ width: "13em", minWidth: 0 }}
                disabled={dryActive}
              />
              <datalist id="model-list">
                {modelMatches.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              <label htmlFor="measurement-select" style={{ fontSize: "0.85em", opacity: 0.75 }}>{tr("header.measurement")}</label>
              {/* "flat start" folded in as the select's own first option — see
                  FLAT_MEASUREMENT's doc — rather than a separate control, so it costs no extra
                  header width and stays reachable whatever the Headphone box currently holds. */}
              <select
                id="measurement-select"
                name="measurement"
                value={flat ? FLAT_MEASUREMENT : measurementPath}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  if (v === FLAT_MEASUREMENT) {
                    setFlat(true);
                  } else {
                    setFlat(false);
                    setMeasurementPath(v);
                  }
                }}
                disabled={dryActive}
                title={flat ? tr("header.flatHint") : tr("header.measurementTitle")}
              >
                <option value={FLAT_MEASUREMENT}>{tr("header.flatOption")}</option>
                {measurements.length === 0 ? (
                  <option value="" disabled>
                    {query ? tr("header.modelNotFound") : tr("header.pickModel")}
                  </option>
                ) : (
                  measurements.map((m) => (
                    <option key={m.path} value={m.path}>
                      {tr("header.measBy", { source: m.source })}
                      {m.rig ? tr("header.measOnRig", { rig: m.rig }) : ""}
                    </option>
                  ))
                )}
              </select>
            </form>
          </>
        )}
        <select
          name="language"
          className="lang-select"
          value={i18n.language.startsWith("de") ? "de" : "en"}
          onChange={(e) => setLang(e.currentTarget.value as LangCode)}
          title={tr("lang.label")}
          aria-label={tr("lang.label")}
        >
          {LANGS.map((l) => (
            <option key={l.code} value={l.code} title={l.label}>
              {l.code.toUpperCase()}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="theme-toggle"
          onClick={cycleTheme}
          title={tr("theme.title", { mode: tr(`theme.${theme}`) })}
          aria-label={tr("theme.aria", { mode: tr(`theme.${theme}`) })}
        >
          {/* Per-glyph sizing: ⏾ renders noticeably larger than ◐/☀ in most fonts, so scale it back
              to match the optical size of the other two. */}
          <span className="theme-glyph" style={theme === "dark" ? { fontSize: "0.8em" } : undefined}>
            {theme === "auto" ? "◐" : theme === "light" ? "☀" : "⏾"}
          </span>
        </button>
      </header>

      {!loading && resumeDeviceMissing && (
        <p style={{ color: "#b8860b", fontSize: "0.85em", margin: "0 0 0.8em" }}>
          ⚠ {tr("app.deviceUnavailable", { device: selectedDevice?.name ?? "" })}
        </p>
      )}

      {/* Finding #1: passive (never modal) notice when foreign config.txt filters stack on top of
          CAGEq — only once a correction is applied, and dismissable per session. */}
      {!loading && result && foreignConfig && foreignConfig.length > 0 && !foreignDismissed && (
        <p style={{ color: "#b8860b", fontSize: "0.85em", margin: "0 0 0.8em", display: "flex", alignItems: "center", gap: "0.5em", flexWrap: "wrap" }}>
          <span>⚠ {tr("foreignConfig.notice", { count: foreignConfig.length })}</span>
          <button type="button" onClick={() => setForeignReview("review")} style={{ fontSize: "0.85em" }}>
            {tr("foreignConfig.review")}
          </button>
          <button type="button" onClick={() => setForeignDismissed(true)} style={{ fontSize: "0.85em" }}>
            {tr("foreignConfig.dismiss")}
          </button>
        </p>
      )}

      {/* One-time-ever nudge (not per-session, unlike the notice above) toward CAGEq's own
          engine while Equalizer APO is the active backend — shown once, dismissed for good.
          No "try it" button here: the Engine trigger in the header, right above this, already
          is that action, now visibly blue for exactly this state — a second button doing the
          same thing would just be clutter. `--accent`, not the amber warning colour: this is a
          suggestion, not a problem to fix. */}
      {!loading && showApoNudge && (
        <p style={{ color: "var(--accent)", fontSize: "0.85em", margin: "0 0 0.8em", display: "flex", alignItems: "center", gap: "0.5em", flexWrap: "wrap" }}>
          <span>💡 {tr("apoSetup.tryNudge")}</span>
          <button type="button" onClick={dismissApoNudge} style={{ fontSize: "0.85em" }}>
            {tr("apoSetup.tryNudgeDismiss")}
          </button>
        </p>
      )}

      {/* Security: an earlier version left a device's settings open to every program. Updating the
          app can't fix that (it has no administrator rights), so it has to ask. With its own button,
          unlike the notices around it: it concerns people who no longer use the engine, too. */}
      {!loading && showExposed && (
        <p style={{ color: "#b8860b", fontSize: "0.85em", margin: "0 0 0.8em", display: "flex", alignItems: "center", gap: "0.5em", flexWrap: "wrap" }}>
          <span>⚠ {tr("apoSetup.exposed")}</span>
          <button type="button" disabled={setupBusy || !apoDeviceStatus?.helper_available} onClick={() => void runEngineSetup("repair")} title={tr("apoSetup.uacHint")} style={{ fontSize: "0.85em" }}>
            {setupBusy ? tr("apoSetup.working") : tr("apoSetup.repair")}
          </button>
          <button type="button" onClick={() => setExposedDismissed(true)} style={{ fontSize: "0.85em" }}>
            {tr("apoSetup.repairLater")}
          </button>
        </p>
      )}

      {/* Stale-DLL notice — pulled out here instead of left as the trigger's tooltip text: the
          Engine button still reads as its normal settled orange while stale (see engineReason's
          own doc — "apo" covers both, deliberately, since it IS running), so a tooltip nobody
          hovers was effectively invisible. Amber, same as foreignConfig's notice below: this is
          a real "you're not on the build you shipped" fact, not a mere suggestion. */}
      {!loading && apoStale && (
        <p style={{ color: "#b8860b", fontSize: "0.85em", margin: "0 0 0.8em", display: "flex", alignItems: "center", gap: "0.5em", flexWrap: "wrap" }}>
          <span>⚠ {tr("apoSetup.staleNotice")}</span>
          <button type="button" disabled={setupBusy || !apoDeviceStatus?.helper_available} onClick={() => void runEngineSetup("register")} title={tr("apoSetup.uacHint")} style={{ fontSize: "0.85em" }}>
            {setupBusy ? tr("apoSetup.working") : tr("apoSetup.updateNow")}
          </button>
          <button type="button" onClick={dismissApoStale} style={{ fontSize: "0.85em" }}>
            {tr("apoSetup.staleDismiss")}
          </button>
        </p>
      )}

      {/* The engine is running but ignores what's applied. No dismiss button: it's about what you
          hear, and goes away by itself once changes arrive again. */}
      {!loading && changesBlocked !== null && (
        <p style={{ color: "#b8860b", fontSize: "0.85em", margin: "0 0 0.8em" }} title={changesBlocked}>
          ⚠ {tr("apoSetup.changesBlocked")}
        </p>
      )}

      {/* "Not applied yet" notice — no dismiss button, deliberately: this isn't a preference to
          acknowledge, it's a fact about whether the audio matches the screen, and it resolves
          itself the moment Apply is clicked (result.device then matches again). Reported live:
          both first run and a device switch left this silently unclear, and each looked
          identical from the outside — "I clicked things and nothing happened" — with no signal
          pointing at why. No separate action button either; Apply is already on screen right
          below this, same reasoning as the engine-nudge banners not duplicating a visible
          trigger. */}
      {!loading && notYetApplied && (
        <p style={{ color: "#b8860b", fontSize: "0.85em", margin: "0 0 0.8em", display: "flex", alignItems: "center", gap: "0.5em", flexWrap: "wrap" }}>
          <span>⚠ {tr("correction.notApplied")}</span>
        </p>
      )}

      {/* Only waits on a fit at all when there's no cached fit to resume from (first
          launch, or a headphone/target never fit before) — the resume-from-cache path
          (seed_slot/activate_slot) needs no fit, so a returning user's own last correction is
          drawn straight away. The headphone/target
          catalogue (needed for search, not for drawing an already-known correction) loads
          independently in the background and no longer gates this at all — see the startup
          effect's own doc. */}
      {loading && <p>{tr("app.loading")}</p>}

      <div className="app-main">
        {/* ================= LEFT: target + chart + bands ================= */}
        <section>
          {!loading && (
            <div className="panel">
              <div className="row" style={{ justifyContent: "space-between", alignItems: "baseline", marginBottom: "0.35rem" }}>
                {/* The Tone toggle beside the title, well away from the view tabs at the other end of
                    the row: beside them it was easy to hit by accident, and starting a tone by
                    accident is loud. */}
                <div className="row" style={{ gap: "0.75em", alignItems: "center", flexWrap: "nowrap" }}>
                  <h2 style={{ margin: 0 }}>{tr("correction.title")}</h2>
                  {result && <ToneToggle device={deviceId || null} />}
                </div>
                {/* Selectable on Dry too — every view has something honest to show with no filters
                    applied: Eq's curve is already just flat/absent there, Impulse now draws the
                    literal unmodified unit impulse (see the ImpulseChart call below), and Spectrum/
                    Scope show live captured audio regardless of Dry (their own `scopeEq`/`eqBands`
                    plumbing already only clears the *correction curve* fed to them, never the
                    capture itself). Kept mounted with space reserved even when there's no `result`
                    yet, purely so the header row's height doesn't jump once one arrives. */}
                {result && (
                  <div className="chart-view" style={{ margin: 0, marginLeft: "auto" }} role="group" aria-label={tr("correction.domainAria")}>
                    {(
                      [
                        ["eq", tr("correction.eq"), tr("correction.eqTitle")],
                        ["impulse", tr("correction.impulse"), tr("correction.impulseTitle")],
                        ["spectrum", tr("correction.spectrum"), tr("correction.spectrumTitle")],
                        ["scope", tr("correction.scope"), tr("correction.scopeTitle")],
                      ] as const
                    ).map(([id, label, title]) => (
                      <button
                        key={id}
                        type="button"
                        className={chartView === id ? "on" : ""}
                        title={title}
                        aria-pressed={chartView === id}
                        onClick={() => setChartView(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="row" style={{ gap: "0.5em" }}>
                <label htmlFor={flat ? undefined : "target-select"} style={{ fontSize: "0.85em", opacity: 0.75 }}>{tr("correction.target")}</label>
                {flat ? (
                  <span style={{ fontSize: "0.85em", opacity: 0.6 }}>{tr("correction.targetFlat")}</span>
                ) : (
                  <select
                    id="target-select"
                    name="target"
                    value={targetPath}
                    onChange={(e) => setTargetPath(e.currentTarget.value)}
                    disabled={dryActive}
                    title={tr("correction.targetTitle")}
                    style={{ minWidth: 0, maxWidth: "28em" }}
                  >
                    {targets.map((t) => (
                      <option key={t.path} value={t.path}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                )}
                {/* Preamp badge — moved out of `.chart-wrap` (used to float top-right inside it,
                    absolutely positioned) to make room there for EqChart's own hover-cursor readout,
                    which needed that corner more. `marginLeft:auto` moved here from Apply (below) so
                    the two sit together as one group at the row's right edge — Apply's own on-screen
                    position ends up roughly where it always was, just with this badge immediately to
                    its left instead of a bare gap. Shown on every view: it used to be hidden on
                    Spectrum/Scope to keep their instrument screens clean, but that was while it sat
                    inside the chart box — out here in the target row it covers nothing, and the
                    preamp is as relevant while watching the signal as while editing the curve. */}
                {result && (
                  <div
                    className="chart-preamp"
                    style={{ marginLeft: "auto" }}
                    title={loudness?.mode === "FinalVolume" ? tr("correction.preampTitleMax") : tr("correction.preampTitleMatched")}
                  >
                    {/* Mode shown by colour alone now, not a text label (German "angeglichen"
                        overflowed the target row once the badge moved here) — same
                        Comparison-blue/FinalVolume-amber the .ld-mode segmented toggle itself
                        uses (App.tsx's loudness section), so the number reads as the same mode
                        indicator wherever it's seen. The tooltip above still carries the full
                        explanation on hover. */}
                    {tr("correction.preamp")}{" "}
                    <b style={{ color: loudness?.mode === "FinalVolume" ? "#daa520" : "#3b82f6" }}>{result.preamp_db.toFixed(1)} dB</b>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => apply()}
                  disabled={applying || dryActive}
                  // The preamp badge above carries `marginLeft:auto` instead when it's rendered so
                  // the two group together at the right; when it's absent (no result yet) this
                  // falls back to carrying the auto margin itself, same as the button always did
                  // before the badge moved here.
                  style={result ? undefined : { marginLeft: "auto" }}
                >
                  {applying ? tr("correction.fitting") : dryActive ? tr("correction.applyDry") : tr("correction.apply", { slot: slotLabel(activeSlot) })}
                </button>
              </div>

              {result && (
                <>
                  {/* The Eq/Impulse/Spectrum/Scope view swap lives in the panel header row (above).
                      Phase rides the Eq chart's secondary axis (legend). Forced to
                      the chart's height plus `chartAreaExtra` (measured below) on Spectrum/Scope — its own natural height
                      there (chart-wrap's aspect-ratio + the legend host's own, now-empty, height)
                      won't exactly match Eq/Impulse's real legend height on its own. */}
                  <div
                    ref={chartAreaRef}
                    style={
                      (spectrumView || scopeView) && chartWrapHeight !== null && chartAreaExtra !== null
                        ? { height: chartWrapHeight + chartAreaExtra }
                        : undefined
                    }
                  >
                  <div className="chart-row">
                  <div className="chart-wrap" ref={chartWrapRef} style={{ height: chartWrapHeight ?? undefined }}>
                    {scopeView ? (
                      <div className="scope-row">
                        <TimeScope onPopOut={openTimeScopeWindow} />
                        <Vectorscope onPopOut={openVectorscopeWindow} />
                      </div>
                    ) : impulseView ? (
                      // Dry means no filters applied — its truthful impulse response is the literal
                      // unmodified unit impulse, not "unavailable": ImpulseChart/impulseResponse
                      // already draw exactly that from an empty band list (impulseResponse seeds
                      // sig[0]=1 and only the loop over `bands`, skipped here, would shape it further).
                      <ImpulseChart
                        model={drawModel}
                        bands={dryActive ? [] : result.filters}
                        color={SLOT_COLOR[activeSlot]}
                        height={215}
                        legendHost={legendHost}
                        fs={sampleRate ?? undefined}
                      />
                    ) : spectrumView ? (
                      <SpectrumScope
                        legendHost={legendHost}
                        sampleRate={sampleRate ?? undefined}
                        fftSize={specFftSize}
                        onFftSizeChange={setSpecFftSize}
                        onLinearChange={setSpecLinear}
                      />
                    ) : (
                      <EqChart
                        model={drawModel}
                        series={chartSeries}
                        markers={chartMarkers}
                        refs={chartRefs}
                        phase={chartPhase}
                        spectrumRef={spectrumRef}
                        fftSize={specFftSize}
                        onFftSizeChange={setSpecFftSize}
                        eqBands={selfTest?.phase === "running" ? undefined : !eqLive || dryActive || isolateAudition ? [] : result.filters}
                        preampDb={eqLive ? result?.preamp_db ?? 0 : 0}
                        sampleRate={sampleRate ?? undefined}
                        legendHost={legendHost}
                        minSpan={comparisonSpan}
                        onFreqSweep={onFreqSweep}
                        onFreqSweepEnd={onFreqSweepEnd}
                        height={215}
                        nodes={{
                          bands: activeBands,
                          color: STAGE_COLOR[activeStage],
                          // Clear the editable drag handles while the read-only AutoEq stage is shown
                          // (same as Dry) — otherwise the last editable stage's nodes linger on top.
                          disabled: dryActive || autoEqView,
                          onChange: (i, patch) => updateFilter(i, patch, 70),
                          onDragEnd: () => {
                            requestApply(0);
                            commitHistory(); // seal the whole chart drag as one undo entry
                          },
                          onAdd: addFilterAt,
                          onRemove: removeFilter,
                          highlightIdx: newBand?.stage === activeStage ? newBand.idx : undefined,
                          hoverIdx: hoverBand,
                          onHover: setHoverBand,
                        }}
                      />
                    )}
                    {(chartView === "eq" || spectrumView) && (
                      <ToneProbe
                        linear={spectrumView && specLinear}
                        onInsert={insertToneBand}
                        insertDisabled={dryActive || autoEqView || atMaxBands()}
                        insertDisabledTitle={atMaxBands() ? tr("errors.tooManyBands", { max: MAX_BANDS }) : tr("tone.insertNeedsStage")}
                        onDetach={unlinkTone}
                      />
                    )}
                    {/* "Emergency clipping protection" notice, overlaid top-left on the instrument (see
                        `.clip-note`). It flips on/off as gain and preamp change — very often mid-drag on
                        a band's fader in the panel right below — so it must take no layout space at all:
                        as a normal block under the chart each flip shifted everything under the cursor
                        by a line and the fader fought the layout (grab moves, warning toggles, grab
                        moves…), and a reserved empty slot cost a blank line in normal operation. */}
                    {result.clipping_warning && (
                      <p className="clip-note">
                        <span className="clip-note-text" title={tr("correction.clipping")}>
                          {tr("correction.clipping")}
                        </span>
                        {loudness?.mode === "Comparison" && headroomPregain != null && headroomPregain < loudness.base_pregain_db && (
                          <button type="button" onClick={addHeadroom} title={tr("correction.addHeadroomTitle")}>
                            {tr("correction.addHeadroom", { db: headroomPregain })}
                          </button>
                        )}
                      </p>
                    )}
                  </div>
                    {/* Post-EQ meters beside the chart (loopback, post-EQ) — always on. */}
                    <div className="meter-col">
                      <Meter deviceId={deviceId} plotBox={plotBox} onSampleRate={setSampleRate} />
                    </div>
                  </div>
                  {/* Full-width host for the chart legend (portaled from the chart) — spans under
                      the meters too, so long/localized toggle labels have room. */}
                  <div ref={setLegendHost} className="chart-legend-host" />
                  </div>

                </>
              )}
            </div>
          )}

          {/* ---- filter bands: per-stage keyboard-first graphic-EQ grid ---- */}
          {!loading && (
            <div className="panel" style={{ opacity: dryActive ? 0.5 : 1 }}>
              <div className="tg-panel-head">
                <h2>{tr("bands.title")}</h2>
                <div className="tg-history" role="group" aria-label={tr("bands.historyAria")}>
                  <button
                    type="button"
                    className="tg-hist-btn"
                    onClick={undo}
                    disabled={dryActive || undoStack.length === 0}
                    title={tr("bands.undoTitle")}
                    aria-label={tr("bands.undoAria")}
                  >
                    ↶
                  </button>
                  <button
                    type="button"
                    className="tg-hist-btn"
                    onClick={redo}
                    disabled={dryActive || redoStack.length === 0}
                    title={tr("bands.redoTitle")}
                    aria-label={tr("bands.redoAria")}
                  >
                    ↷
                  </button>
                </div>
              </div>
              {/* On Dry the bands stay laid out, just hidden and inert under the notice: the right
                  column takes its height from this one (App.css, `.app-main > aside`), so a panel
                  shrunk to the one-line notice collapsed the Presets list along with it. */}
              <div className="tg-body">
                {dryActive && <p className="tg-empty tg-dry-notice">{tr("bands.dryNotice")}</p>}
                <div className={dryActive ? "tg-dry-hidden" : undefined} inert={dryActive}>
                    {/* Stage selector (segmented): the name button picks the stage to edit; the
                        power icon toggles the whole stage on/off. Active = tinted in the stage colour.
                        A trailing read-only "AutoEq" segment (no power) shows the automatic fit. */}
                    <div className="stage-tabs" role="tablist" aria-label={tr("bands.stagesAria")}>
                      {STAGE_ORDER.map((id) => {
                        const st = stages[id];
                        const isActive = id === activeStage && !autoEqView;
                        const count = st.bands.filter((b) => b.enabled !== false).length;
                        const color = STAGE_COLOR[id];
                        return (
                          <div
                            key={id}
                            className={`stage-seg${isActive ? " active" : ""}${st.enabled ? "" : " off"}`}
                            style={{ "--stage": color } as CSSProperties}
                          >
                            <button
                              type="button"
                              role="tab"
                              aria-selected={isActive}
                              className="stage-seg-select"
                              title={stageHint(id)}
                              onClick={() => {
                                setActiveStage(id);
                                setAutoEqView(false);
                              }}
                            >
                              {stageLabel(id)}
                              {count > 0 && <span className="stage-count">{count}</span>}
                            </button>
                            <button
                              type="button"
                              className="stage-seg-power"
                              role="switch"
                              aria-checked={st.enabled}
                              title={st.enabled ? tr("stages.disable", { stage: stageLabel(id) }) : tr("stages.enable", { stage: stageLabel(id) })}
                              aria-label={st.enabled ? tr("stages.disable", { stage: stageLabel(id) }) : tr("stages.enable", { stage: stageLabel(id) })}
                              onClick={() => toggleStage(id)}
                            >
                              <PowerGlyph />
                            </button>
                          </div>
                        );
                      })}
                      {autoEqCount > 0 && (
                        <div
                          className={`stage-seg stage-seg-ro${autoEqView ? " active" : ""}`}
                          style={{ "--stage": AUTOEQ_COLOR } as CSSProperties}
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={autoEqView}
                            className="stage-seg-select"
                            title={tr("stages.autoeq.hint")}
                            onClick={() => setAutoEqView(true)}
                          >
                            {tr("stages.autoeq.label")}
                            <span className="stage-count">{autoEqCount}</span>
                          </button>
                        </div>
                      )}
                    </div>

                    {autoEqView ? (
                      <>
                        <p className="stage-hint">{tr("stages.autoeq.hint")}</p>
                        <ToneGrid filters={autoEqBands} readOnly accent={AUTOEQ_COLOR} onInput={noop} onCommit={noop} onAdd={noop} onRemove={noop} />
                        <p className="tg-hint">{tr("bands.autoeqReadonly")}</p>
                      </>
                    ) : (
                      <>
                        <p className="stage-hint">
                          {stageHint(activeStage)}
                          {!stages[activeStage].enabled && <b>{tr("stages.disabledSuffix")}</b>}
                        </p>

                        <ToneGrid
                          filters={activeBands}
                          doc={`${activeSlot} ${activeStage}`}
                          disabled={dryActive}
                          accent={STAGE_COLOR[activeStage]}
                          focusIndex={newBand?.stage === activeStage && newBand.focusGrid ? newBand.idx : null}
                          focusNonce={newBand?.nonce}
                          hoverIndex={hoverBand}
                          onHover={setHoverBand}
                          soloIndex={solo?.stage === activeStage ? solo.idx : null}
                          onSolo={gridSolo}
                          isolateIndex={isolate?.stage === activeStage ? isolate.idx : null}
                          onIsolate={gridIsolate}
                          toneIndex={toneOn && toneLink?.stage === activeStage ? toneLink.idx : null}
                          onTone={gridTone}
                          holdOrder={fcMoving}
                          onInput={gridInput}
                          onCommit={gridCommit}
                          onAdd={gridAdd}
                          allowHighPass={!highPassInSlot}
                          allowTilt={!tiltInStage(activeStage)}
                          sectionsLeft={MAX_BANDS - totalBandsUsed}
                          addDisabled={atMaxBands()}
                          addDisabledTitle={tr("errors.tooManyBands", { max: MAX_BANDS })}
                          onRemove={gridRemove}
                        />
                        {/* Always rendered (with reserved height) so switching to an empty stage
                            doesn't shrink the panel; the text just adapts to empty vs populated. */}
                        <p className="tg-hint">{activeBands.length > 0 ? tr("bands.hint") : tr("bands.emptyHint")}</p>
                      </>
                    )}
                    {/* Reacts to the same `totalBandsUsed` the Add button's own guard uses, but
                        catches every OTHER way it can grow past MAX_BANDS: a template/preset
                        stacked onto a slot that already has bands, a second preset loaded into a
                        different stage, re-enabling a stage that was disabled while over, undo/
                        redo — none of those go through addFilter's own check. Equalizer APO has
                        no such cap, so this is a heads-up, not a hard error: only CAGEq's own APO
                        actually refuses the excess. */}
                    {showInfrasoundHint && (
                      <div className="infra-hint" role="note">
                        <p>{tr("infrasound.hint", { db: infrasoundDb.toFixed(1) })}</p>
                        <div className="row" style={{ gap: "0.4em" }}>
                          <button type="button" disabled={dryActive} onClick={addInfrasoundHighPass}>
                            {tr("infrasound.add")}
                          </button>
                          <button type="button" onClick={dismissInfrasoundHint}>
                            {tr("infrasound.dismiss")}
                          </button>
                        </div>
                      </div>
                    )}
                    {totalBandsUsed > MAX_BANDS && (
                      <p style={{ color: "#b8860b", fontSize: "0.85em", margin: "0.5em 0 0" }}>
                        {tr("errors.overMaxBands", { count: totalBandsUsed, max: MAX_BANDS })}
                      </p>
                    )}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* ================= RIGHT: slots + loudness + presets ================= */}
        <aside>
          {!loading && (
            <div className="panel">
              <h2>{tr("compare.title")}</h2>
              <div className="row" style={{ gap: "0.4em" }}>
                {SLOT_ORDER.map((s) => {
                  const active = s === activeSlot;
                  const populated = s === "Dry" || slotInputs[s] !== null;
                  const key = s === "A" ? "A" : s === "B" ? "S" : "D";
                  return (
                    <button
                      key={s}
                      type="button"
                      className={`slot-chip${active ? " active" : ""}${populated || active ? "" : " empty"}`}
                      onClick={() => switchSlot(s)}
                      title={tr("compare.slotTitle", { slot: slotLabel(s), key }) + (populated ? "" : tr("compare.slotEmptySuffix"))}
                      style={{ "--slot": SLOT_COLOR[s] } as CSSProperties}
                    >
                      {slotLabel(s)} <kbd>{key}</kbd>
                    </button>
                  );
                })}
              </div>
              {(slotPreset.A || slotPreset.B) && (
                <div className="slot-loaded">
                  {(["A", "B"] as const).map((s) => {
                    const ref = slotPreset[s];
                    if (!ref) return null;
                    const dirty = slotDirty(s);
                    const ver = presetVerLabel(ref);
                    return (
                      <span
                        key={s}
                        className={`sl-item${s === activeSlot ? " active" : ""}`}
                        style={{ "--slot": SLOT_COLOR[s], gridColumn: s === "A" ? 1 : 2 } as CSSProperties}
                        title={tr(dirty ? "compare.loadedDirtyTitle" : "compare.loadedTitle", { slot: slotLabel(s), name: ref.name, ver: ver ?? "" })}
                      >
                        <span className="sl-name">{ref.name}</span>
                        {ver && <span className="sl-ver">{ver}</span>}
                        {dirty && <span className="sl-dirty" aria-label={tr("compare.dirtyAria")}>●</span>}
                      </span>
                    );
                  })}
                </div>
              )}
              <div className="row" style={{ gap: "0.4em", marginTop: "0.4em" }}>
                <span style={{ fontSize: "0.75em", opacity: 0.6 }}>{tr("compare.copy")}</span>
                <button type="button" onClick={() => copySlot("A", "B")} disabled={!slotInputs.A} style={{ fontSize: "0.8em" }}>
                  A→B
                </button>
                <button type="button" onClick={() => copySlot("B", "A")} disabled={!slotInputs.B} style={{ fontSize: "0.8em" }}>
                  B→A
                </button>
                <button
                  type="button"
                  onClick={() => setSelfTest({ phase: "warn" })}
                  disabled={dryActive || !result}
                  title={tr("selfTest.buttonTitle")}
                  style={{ fontSize: "0.8em", marginLeft: "auto" }}
                >
                  {tr("selfTest.button")}
                </button>
                <button type="button" onClick={openToneWindow} title={tr("toneGen.launcherTitle")} style={{ fontSize: "0.8em" }}>
                  {tr("toneGen.launcher")}
                </button>
              </div>
              <p style={{ fontSize: "0.75em", opacity: 0.6, margin: "0.5em 0 0" }}>{tr("compare.shortcuts")}</p>
              {loudness?.mode === "FinalVolume" && (slotInputs.A !== null || slotInputs.B !== null) && (
                <p style={{ color: "#b8860b", fontSize: "0.78em", margin: "0.4em 0 0" }} title={tr("compare.finalWarningHint")}>
                  <Trans i18nKey="compare.finalWarning" components={[<kbd />]} />
                </p>
              )}
            </div>
          )}

          {loudness && (
            <div className="panel">
              <h2>{tr("loudness.title")}</h2>
              {/* Segmented mode selector, lit like the stage/slot chips: Comparison in the accent,
                  Final volume in amber — the "hot" (loudest-safe) mode, which is confirm-gated. */}
              <div className="ld-modes" role="radiogroup" aria-label={tr("loudness.modeAria")}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={loudness.mode === "Comparison"}
                  className={`ld-mode${loudness.mode === "Comparison" ? " active" : ""}`}
                  style={{ "--md": "#3b82f6" } as CSSProperties}
                  onClick={() => requestLoudness({ ...loudness, mode: "Comparison" })}
                >
                  <span className="ld-mode-t">{tr("loudness.comparison")}</span>
                  <span className="ld-mode-s">{tr("loudness.comparisonSub")}</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={loudness.mode === "FinalVolume"}
                  className={`ld-mode${loudness.mode === "FinalVolume" ? " active" : ""}`}
                  style={{ "--md": "#daa520" } as CSSProperties}
                  onClick={() => requestLoudness({ ...loudness, mode: "FinalVolume" })}
                >
                  <span className="ld-mode-t">{tr("loudness.final")}</span>
                  <span className="ld-mode-s">{tr("loudness.finalSub")}</span>
                </button>
              </div>
              <label className="row" style={{ fontSize: "0.85em" }}>
                {loudness.mode === "Comparison" ? tr("loudness.basePregain") : tr("loudness.ispHeadroom")}
                <PreampField
                  value={loudness.mode === "Comparison" ? loudness.base_pregain_db : loudness.isp_headroom_db}
                  disabled={false}
                  ariaLabel={loudness.mode === "Comparison" ? tr("loudness.basePregain") : tr("loudness.ispHeadroom")}
                  onCommit={commitHeadroomField}
                />
                dB
              </label>
              {/* One short line per mode; the full explanation is the tooltip. This panel says what the
                  mode does, the Compare panel's warning what it means for A/B, so neither repeats
                  the other. */}
              <p
                style={{ fontSize: "0.75em", opacity: 0.7, margin: "0.5em 0 0" }}
                title={loudness.mode === "Comparison" ? tr("loudness.comparisonDescHint") : tr("loudness.finalDescHint")}
              >
                {loudness.mode === "Comparison" ? tr("loudness.comparisonDesc") : tr("loudness.finalDesc")}
              </p>
              <label style={{ fontSize: "0.75em", opacity: 0.8, display: "flex", alignItems: "center", gap: "0.4em", marginTop: "0.5em" }}>
                <input
                  name="confirm-final-volume"
                  type="checkbox"
                  checked={confirmFinalVolume}
                  onChange={(e) => toggleConfirmFinalVolume(e.currentTarget.checked)}
                  style={{ flex: "none", margin: 0 }}
                />
                {tr("loudness.confirmToggle")}
              </label>
              {modelState && (
                // Same compact row as the confirm toggle above; the explanation (and, on Equalizer
                // APO, why it is disabled or inactive) lives in the tooltip rather than on screen.
                <label
                  style={{ fontSize: "0.75em", opacity: modelState.available ? 0.8 : 0.5, display: "flex", alignItems: "center", gap: "0.4em", marginTop: "0.3em" }}
                  title={
                    modelState.available
                      ? tr("model.desc")
                      : modelState.preference === "AnalogMatched"
                        ? tr("model.inactive")
                        : tr("model.unavailable")
                  }
                >
                  <input
                    name="analog-matched"
                    type="checkbox"
                    checked={modelState.preference === "AnalogMatched"}
                    disabled={!modelState.available || modelBusy}
                    onChange={(e) => void toggleResponseModel(e.currentTarget.checked)}
                    style={{ flex: "none", margin: 0 }}
                  />
                  {tr("model.toggle")}
                  {modelBusy && <span style={{ opacity: 0.7 }}>{tr("model.refitting")}</span>}
                </label>
              )}
            </div>
          )}

          {!loading && (
            <div className="panel" style={{ opacity: dryActive ? 0.5 : 1 }}>
              <div className="row" style={{ justifyContent: "space-between", alignItems: "baseline" }}>
                <h2 style={{ margin: 0 }}>{tr("presets.title")}</h2>
                <div className="row" style={{ gap: "0.4em" }}>
                  <button
                    type="button"
                    className="pl-save"
                    disabled={dryActive || !result?.filters?.length}
                    onClick={() => void openExport()}
                    title={tr("export.saveTitle")}
                  >
                    <span aria-hidden>📤</span> {tr("export.save")}
                  </button>
                  <button
                    type="button"
                    className="pl-save"
                    disabled={dryActive}
                    onClick={() =>
                      setSaveForm(saveForm ? null : { kind: measurementPath || flat ? "preset" : "template", name: "", error: false })
                    }
                    title={tr("presets.saveTitle")}
                  >
                    <span aria-hidden>💾</span> {tr("presets.save")}
                  </button>
                </div>
              </div>

              {saveForm && (
                <div className="pl-saveform">
                  <div className="pl-toggle">
                    <button type="button" className={saveForm.kind === "template" ? "on" : ""} onClick={() => setSaveForm({ ...saveForm, kind: "template" })}>
                      {tr("presets.filterTemplate")}
                    </button>
                    <button
                      type="button"
                      className={saveForm.kind === "preset" ? "on" : ""}
                      disabled={!measurementPath && !flat}
                      title={measurementPath || flat ? undefined : tr("presets.fullPresetDisabledTitle")}
                      onClick={() => setSaveForm({ ...saveForm, kind: "preset" })}
                    >
                      {tr("presets.fullPreset")}
                    </button>
                  </div>
                  <p className="pl-hint">
                    {saveForm.kind === "preset"
                      ? tr("presets.presetHint")
                      : tr("presets.templateHint", { stage: stageLabel(activeStage) })}
                  </p>
                  <div className="row" style={{ gap: "0.3em" }}>
                    <input
                      name="preset-name"
                      type="text"
                      placeholder={tr("presets.namePlaceholder")}
                      autoFocus
                      value={saveForm.name}
                      onChange={(e) => setSaveForm({ ...saveForm, name: e.currentTarget.value, error: false })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitSave();
                        else if (e.key === "Escape") setSaveForm(null);
                      }}
                      style={{ flex: 1, borderColor: saveForm.error ? "#c0392b" : undefined }}
                    />
                    <button type="button" onClick={commitSave}>
                      {tr("presets.save")}
                    </button>
                    <button type="button" onClick={() => setSaveForm(null)}>
                      {tr("presets.cancel")}
                    </button>
                  </div>
                </div>
              )}

              <h3 className="pl-group">
                {tr("presets.filterTemplates")} <span>{showAllStages ? tr("presets.scopeAllStages") : stageLabel(activeStage)}</span>
                <button type="button" className="pl-showall" onClick={() => setShowAllStages((v) => !v)}>
                  {showAllStages ? tr("presets.activeStage") : tr("presets.showAll")}
                </button>
              </h3>
              <div className="pl-scroll">
                {showCurated && (
                  <div className="row pl-curated">
                    {CURATED_TEMPLATES.map((t) => (
                      <button key={t.id} type="button" disabled={dryActive} onClick={() => loadTemplate(t)}>
                        {tr(`tonePresets.${TONE_PRESET_KEY[t.name]}`)}
                      </button>
                    ))}
                  </div>
                )}
                {visibleTemplates.length > 0 && (
                <ul className="pl-list">
                  {visibleTemplates.map((t) => (
                    <li key={t.id} className="pl-item">
                      {showAllStages && (
                        <span className="stage-badge" style={{ color: STAGE_COLOR[t.stage] }}>
                          {stageLabel(t.stage)}
                        </span>
                      )}
                      {renaming?.kind === "template" && renaming.id === t.id ? (
                        <input
                          name="template-rename"
                          className="pl-rename"
                          autoFocus
                          value={renaming.name}
                          onChange={(e) => setRenaming({ ...renaming, name: e.currentTarget.value })}
                          onBlur={commitRename}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitRename();
                            else if (e.key === "Escape") setRenaming(null);
                          }}
                        />
                      ) : (
                        <span className="pl-name" title={t.name} onDoubleClick={() => setRenaming({ kind: "template", id: t.id, name: t.name })}>
                          {t.name}
                        </span>
                      )}
                      <button type="button" disabled={dryActive} onClick={() => loadTemplate(t)}>
                        {tr("presets.load")}
                      </button>
                      <button
                        type="button"
                        className="pl-ren"
                        title={tr("presets.renameTitle")}
                        aria-label={tr("presets.renameAria", { name: t.name })}
                        onClick={() => setRenaming({ kind: "template", id: t.id, name: t.name })}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="pl-upd"
                        title={tr("presets.updateTemplateTitle", { stage: stageLabel(t.stage) })}
                        aria-label={tr("presets.updateAria", { name: t.name })}
                        disabled={dryActive}
                        onClick={() => updateTemplate(t)}
                      >
                        💾
                      </button>
                      <button
                        type="button"
                        className="pl-del"
                        title={tr("presets.deleteTitle")}
                        aria-label={tr("presets.deleteAria", { name: t.name })}
                        onClick={() => deleteTemplate(t)}
                      >
                        🗑
                      </button>
                    </li>
                  ))}
                </ul>
                )}
              </div>

              <h3 className="pl-group">
                {tr("presets.presetsGroup")} <span>{tr("presets.presetsScope")}</span>
                {/* In the heading, like the templates' "show all": anywhere below the list would
                    stop the list being the panel's last child, which is what lets it fill the
                    column (App.css, `.pl-scroll:last-child`). */}
                <span className="pl-group-actions">
                  <button type="button" className="pl-showall" onClick={() => void importLibrary()} title={tr("presets.importFileTitle")}>
                    {tr("presets.importFile")}
                  </button>
                  <button
                    type="button"
                    className="pl-showall"
                    disabled={library.presets.length + library.templates.length === 0}
                    onClick={() => void exportLibrary()}
                    title={tr("presets.exportFileTitle")}
                  >
                    {tr("presets.exportFile")}
                  </button>
                </span>
              </h3>
              {libraryNote && (
                <p role={libraryNote.error ? "alert" : "status"} className="pl-hint" style={{ marginTop: 0, color: libraryNote.error ? "crimson" : undefined }}>
                  {libraryNote.text}
                </p>
              )}
              <div className="pl-scroll">
                {sortedPresets.length > 0 ? (
                  <ul className="pl-list">
                    {sortedPresets.map((p) => (
                      <li key={p.id} className="pl-preset">
                        <div className="pl-item">
                          {renaming?.kind === "preset" && renaming.id === p.id ? (
                            <input
                              name="preset-rename"
                              className="pl-rename"
                              autoFocus
                              value={renaming.name}
                              onChange={(e) => setRenaming({ ...renaming, name: e.currentTarget.value })}
                              onBlur={commitRename}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") commitRename();
                                else if (e.key === "Escape") setRenaming(null);
                              }}
                            />
                          ) : (
                            <span
                              className="pl-name"
                              title={`${p.name} — ${p.model || tr("presets.noMeasurement")}`}
                              onDoubleClick={() => setRenaming({ kind: "preset", id: p.id, name: p.name })}
                            >
                              {p.name}
                            </span>
                          )}
                          <button type="button" disabled={dryActive} onClick={() => loadPreset(p, { id: p.id, name: p.name, at: "head" })}>
                            {tr("presets.load")}
                          </button>
                          <button
                            type="button"
                            className={`pl-ver-toggle${expandedPreset === p.id ? " open" : ""}`}
                            title={tr("presets.versionsTitle")}
                            aria-expanded={expandedPreset === p.id}
                            onClick={() => setExpandedPreset((cur) => (cur === p.id ? null : p.id))}
                          >
                            v{(p.versions?.length ?? 0) + 1}
                          </button>
                          <button
                            type="button"
                            className="pl-ren"
                            title={tr("presets.renameTitle")}
                            aria-label={tr("presets.renameAria", { name: p.name })}
                            onClick={() => setRenaming({ kind: "preset", id: p.id, name: p.name })}
                          >
                            ✎
                          </button>
                          <button
                            type="button"
                            className="pl-upd"
                            title={measurementPath || flat ? tr("presets.savePresetTitle") : tr("presets.updatePresetDisabledTitle")}
                            aria-label={tr("presets.updateAria", { name: p.name })}
                            disabled={dryActive || (!measurementPath && !flat)}
                            onClick={() => setPresetSave(p)}
                          >
                            💾
                          </button>
                          <button
                            type="button"
                            className="pl-del"
                            title={tr("presets.deleteTitle")}
                            aria-label={tr("presets.deleteAria", { name: p.name })}
                            onClick={() => deletePreset(p)}
                          >
                            🗑
                          </button>
                        </div>
                        {expandedPreset === p.id && (
                          <div className="pl-versions">
                            <div className="pl-versions-head">
                              <span>{tr("presets.versions")}</span>
                              {/* Deletes the *newest* version (the head), reverting to the version
                                  below it — the head isn't itself an entry in `p.versions`, so it
                                  has no row/trash-icon of its own in the list below. Only offered
                                  when there's a version to fall back to; with none, deleting the
                                  head is deleting the whole preset (the row's own trash button). */}
                              {(p.versions?.length ?? 0) > 0 && (
                                <button
                                  type="button"
                                  className="pl-del pl-del-head"
                                  disabled={dryActive}
                                  title={tr("presets.deleteHeadVersionTitle", { ver: `v${(p.versions?.length ?? 0) + 1}` })}
                                  aria-label={tr("presets.deleteHeadVersionAria", { ver: `v${(p.versions?.length ?? 0) + 1}` })}
                                  onClick={() => deleteHeadVersion(p)}
                                >
                                  🗑 v{(p.versions?.length ?? 0) + 1}
                                </button>
                              )}
                            </div>
                            {(p.versions?.length ?? 0) === 0 ? (
                              <p className="pl-versions-empty">{tr("presets.noVersions")}</p>
                            ) : (
                              <ul className="pl-versions-list">
                                {(p.versions ?? [])
                                  .map((v, i) => ({ v, i }))
                                  .reverse()
                                  .map(({ v, i }) => (
                                    <li key={i}>
                                      <span className="pl-ver-when">
                                        v{i + 1} · {fmtWhen(v.at)}
                                      </span>
                                      <button type="button" disabled={dryActive} onClick={() => loadPreset(v, { id: p.id, name: p.name, at: v.at })}>
                                        {tr("presets.load")}
                                      </button>
                                      <button
                                        type="button"
                                        className="pl-del"
                                        title={tr("presets.deleteVersionTitle")}
                                        aria-label={tr("presets.deleteVersionAria", { ver: `v${i + 1}` })}
                                        onClick={() => deleteVersion(p, i)}
                                      >
                                        🗑
                                      </button>
                                    </li>
                                  ))}
                              </ul>
                            )}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="pl-empty">{tr("presets.emptyPresets")}</p>
                )}
              </div>
            </div>
          )}
        </aside>
      </div>

      {error && <p style={{ color: "crimson" }}>{error}</p>}

      <footer className="app-footer">
        {appVersion && (
          <>
            <span className="app-version">CAGEq v{appVersion}</span> ·{" "}
          </>
        )}
        <Trans
          i18nKey="footer.text"
          components={[
            <a
              href="https://github.com/jaakkopasanen/AutoEq"
              onClick={(e) => {
                e.preventDefault();
                void openUrl("https://github.com/jaakkopasanen/AutoEq").catch(() => {});
              }}
            />,
            <a
              href="https://www.gnu.org/licenses/gpl-3.0.html"
              onClick={(e) => {
                e.preventDefault();
                void openUrl("https://www.gnu.org/licenses/gpl-3.0.html").catch(() => {});
              }}
            />,
            <a
              href="https://github.com/michaelapel-80/CAGEq"
              onClick={(e) => {
                e.preventDefault();
                void openUrl("https://github.com/michaelapel-80/CAGEq").catch(() => {});
              }}
            />,
          ]}
        />
      </footer>
    </main>
  );
}

export default App;
