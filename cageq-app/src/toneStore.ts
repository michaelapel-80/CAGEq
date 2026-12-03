import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";

/**
 * The tunable tone (`cageq_monitor::tunable` on the Rust side): a sine or a third-octave band of
 * noise the user scrubs across the spectrum, heard through the APO like any other audio, played
 * steadily or alternating with its neighbours (probe, below, probe, above) so a peak or a notch at
 * the probe can be heard as louder or quieter than what's either side of it.
 *
 * Its state lives here, outside React, because three far-apart places use it — the toggle in the
 * chart header, the probe line over the Eq/Spectrum views, and the band strips' T buttons — and
 * a scrub changes the frequency every pointer frame. Held in App's state, every frame would
 * re-render all of App; here only the components that show the frequency do
 * (`useSyncExternalStore`).
 *
 * Every retune carries a timestamp on the UI's own clock (`performance.now()`, the same clock as
 * an event's `timeStamp`), because the oscillator replays the events at their own spacing rather
 * than as they arrive. That's what makes a scrub sound smooth however unevenly the IPC delivers.
 */

export type ToneState = {
  on: boolean;
  /** The frequency the tone was last sent to (Hz). Kept while off, so it resumes where it was. */
  hz: number;
  levelDb: number;
  /** A third-octave band of noise rather than a sine. */
  noise: boolean;
  /** Alternate with neighbours `spread` octaves below and above. */
  alternate: boolean;
  spread: number;
};

/** Level range (dBFS). The ceiling matches the backend's own cap (`TUNABLE_TONE_MAX_DBFS`). */
export const TONE_LEVEL_MIN = -60;
export const TONE_LEVEL_MAX = -18;
const TONE_LEVEL_DEFAULT = -30;
export const TONE_HZ_MIN = 20;
export const TONE_HZ_MAX = 20000;
/** The neighbours' distance (octaves). Same range as the backend's own clamp. */
export const TONE_SPREAD_MIN = 1 / 12;
export const TONE_SPREAD_MAX = 1;
const TONE_SPREAD_DEFAULT = 1 / 3;
/** The noise band's width (octaves): `tunable::NOISE_BAND_OCTAVES`, for drawing it. */
export const TONE_NOISE_BAND = 1 / 3;

const LEVEL_KEY = "cageq.toneLevel";
const MODE_KEY = "cageq.toneMode";

type ToneMode = Pick<ToneState, "noise" | "alternate" | "spread">;

function readMode(): ToneMode {
  const mode: ToneMode = { noise: false, alternate: false, spread: TONE_SPREAD_DEFAULT };
  try {
    const v = JSON.parse(localStorage.getItem(MODE_KEY) ?? "null");
    if (v && typeof v === "object") {
      if (typeof v.noise === "boolean") mode.noise = v.noise;
      if (typeof v.alternate === "boolean") mode.alternate = v.alternate;
      if (Number.isFinite(v.spread)) mode.spread = clampSpread(v.spread);
    }
  } catch {
    /* storage unavailable or unreadable: the defaults */
  }
  return mode;
}

function readLevel(): number {
  try {
    const v = Number(localStorage.getItem(LEVEL_KEY));
    if (Number.isFinite(v) && v !== 0) return clampLevel(v);
  } catch {
    /* storage unavailable: the default */
  }
  return TONE_LEVEL_DEFAULT;
}

const clampLevel = (db: number) => Math.min(TONE_LEVEL_MAX, Math.max(TONE_LEVEL_MIN, db));
const clampHz = (hz: number) => Math.min(TONE_HZ_MAX, Math.max(TONE_HZ_MIN, hz));
const clampSpread = (oct: number) => Math.min(TONE_SPREAD_MAX, Math.max(TONE_SPREAD_MIN, oct));

let state: ToneState = { on: false, hz: 1000, levelDb: readLevel(), ...readMode() };
let device: string | null = null;
const listeners = new Set<() => void>();

function set(patch: Partial<ToneState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

/** The mode as the backend takes it: `alternate` is the spread, or null for steady. */
const modeArgs = () => ({ noise: state.noise, alternate: state.alternate ? state.spread : null });

export const tone = {
  get: (): ToneState => state,
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },

  /** Start on `dev` (the app's selected output; null = the default endpoint), at `hz` if given. */
  start(dev: string | null, hz?: number) {
    device = dev;
    const f = clampHz(hz ?? state.hz);
    set({ on: true, hz: f });
    invoke("start_tunable_tone", { device: dev, hz: f, levelDbfs: state.levelDb, ...modeArgs() }).catch((e) => {
      console.error("[tone] start failed:", e);
      set({ on: false });
    });
  },

  stop() {
    if (!state.on) return;
    set({ on: false });
    invoke("stop_test_signal").catch(() => {});
  },

  /** Something else took the one test-signal slot (the self-test's noise): the tone is gone
   *  without a stop of its own. */
  replaced() {
    if (state.on) set({ on: false });
  },

  /** The output changed: a playing tone moves with it. */
  setDevice(dev: string | null) {
    if (dev === device) return;
    device = dev;
    if (state.on) tone.start(dev);
  },

  /** Move the tone to `hz`. `atMs` is when the UI saw it there — pass an event's `timeStamp`
   *  where there is one; the default is now. */
  retune(hz: number, atMs: number = performance.now()) {
    const f = clampHz(hz);
    if (f === state.hz) return;
    set({ hz: f });
    if (state.on) invoke("retune_tunable_tone", { atMs, hz: f }).catch(() => {});
  },

  setLevel(db: number) {
    const v = clampLevel(db);
    if (v === state.levelDb) return;
    set({ levelDb: v });
    try {
      localStorage.setItem(LEVEL_KEY, String(v));
    } catch {
      /* not remembered, still applied */
    }
    if (state.on) invoke("set_tunable_tone_level", { levelDbfs: v }).catch(() => {});
  },

  /** Switch waveform, alternation or spread (remembered across sessions). */
  setMode(patch: Partial<ToneMode>) {
    const next: ToneMode = {
      noise: patch.noise ?? state.noise,
      alternate: patch.alternate ?? state.alternate,
      spread: clampSpread(patch.spread ?? state.spread),
    };
    if (next.noise === state.noise && next.alternate === state.alternate && next.spread === state.spread) return;
    set(next);
    try {
      localStorage.setItem(MODE_KEY, JSON.stringify(next));
    } catch {
      /* not remembered, still applied */
    }
    if (state.on) invoke("set_tunable_tone_mode", modeArgs()).catch(() => {});
  },
};

export function useTone(): ToneState {
  return useSyncExternalStore(tone.subscribe, tone.get);
}

/** Frequency ↔ position along the charts' shared log axis (20 Hz – 20 kHz, full bleed). */
const LN_MIN = Math.log(TONE_HZ_MIN);
const LN_SPAN = Math.log(TONE_HZ_MAX) - LN_MIN;
export const hzToFrac = (hz: number) => (Math.log(clampHz(hz)) - LN_MIN) / LN_SPAN;
export const fracToHz = (x: number) => clampHz(Math.exp(LN_MIN + Math.min(1, Math.max(0, x)) * LN_SPAN));
