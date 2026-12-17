import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * The tunable tone (`cageq_monitor::tunable` on the Rust side): a sine or a narrow band of noise
 * the user scrubs across the spectrum, heard through the APO like any other audio.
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
  /** A narrow band of noise rather than a sine. */
  noise: boolean;
  /** Not startable: the self-test is measuring (`setLocked`). */
  locked: boolean;
};

/** Level range (dBFS). The ceiling matches the backend's own cap (`TUNABLE_TONE_MAX_DBFS`). */
export const TONE_LEVEL_MIN = -60;
export const TONE_LEVEL_MAX = -18;
const TONE_LEVEL_DEFAULT = -30;
export const TONE_HZ_MIN = 20;
export const TONE_HZ_MAX = 20000;
/** The noise band's width (octaves): `tunable::NOISE_BAND_OCTAVES`, for drawing it. */
export const TONE_NOISE_BAND = 1 / 12;

const LEVEL_KEY = "cageq.toneLevel";
const MODE_KEY = "cageq.toneMode";

function readNoise(): boolean {
  try {
    const v = JSON.parse(localStorage.getItem(MODE_KEY) ?? "null");
    if (v && typeof v === "object" && typeof v.noise === "boolean") return v.noise;
  } catch {
    /* storage unavailable or unreadable: the default */
  }
  return false;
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

let state: ToneState = { on: false, hz: 1000, levelDb: readLevel(), noise: readNoise(), locked: false };
let device: string | null = null;
const listeners = new Set<() => void>();

function set(patch: Partial<ToneState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export const tone = {
  get: (): ToneState => state,
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },

  /** Start on `dev` (the app's selected output; null = the default endpoint), at `hz` if given. */
  start(dev: string | null, hz?: number) {
    if (state.locked) return;
    device = dev;
    const f = clampHz(hz ?? state.hz);
    set({ on: true, hz: f });
    invoke("start_tunable_tone", { device: dev, hz: f, levelDbfs: state.levelDb, noise: state.noise }).catch((e) => {
      console.error("[tone] start failed:", e);
      set({ on: false });
    });
  },

  stop() {
    if (!state.on) return;
    set({ on: false });
    invoke("stop_test_signal", { owner: "tone" }).catch(() => {});
  },

  /** Something else took the one test-signal slot (the self-test's noise, the generator window):
   *  the tone is gone without a stop of its own. The backend says so for every change of owner
   *  (see the listener below); the self-test also calls it directly. */
  replaced() {
    if (state.on) set({ on: false });
  },

  /** Keep the tone from starting (the self-test is measuring: a tone would replace its noise
   *  mid-capture and spoil the verdict). */
  setLocked(locked: boolean) {
    if (locked !== state.locked) set({ locked });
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

  /** Switch between sine and noise band (remembered across sessions). */
  setNoise(noise: boolean) {
    if (noise === state.noise) return;
    set({ noise });
    try {
      localStorage.setItem(MODE_KEY, JSON.stringify({ noise }));
    } catch {
      /* not remembered, still applied */
    }
    if (state.on) invoke("set_tunable_tone_wave", { noise }).catch(() => {});
  },
};

// The slot's owner, from the backend (`TEST_SIGNAL_OWNER_EVENT`): anything but the tone means the
// tone is no longer playing, whoever took it — the generator window included, which this window
// can't otherwise see.
listen<string | null>("test-signal-owner", (e) => {
  if (e.payload !== "tone") tone.replaced();
}).catch(() => {
  /* not in a Tauri window */
});

export function useTone(): ToneState {
  return useSyncExternalStore(tone.subscribe, tone.get);
}

/** Frequency ↔ position along the charts' frequency axis (20 Hz – 20 kHz, full bleed): log, as
 *  both charts draw it, or `linear`, as the spectrum can. */
const LN_MIN = Math.log(TONE_HZ_MIN);
const LN_SPAN = Math.log(TONE_HZ_MAX) - LN_MIN;
const SPAN = TONE_HZ_MAX - TONE_HZ_MIN;
export const hzToFrac = (hz: number, linear = false) =>
  linear ? (clampHz(hz) - TONE_HZ_MIN) / SPAN : (Math.log(clampHz(hz)) - LN_MIN) / LN_SPAN;
export const fracToHz = (x: number, linear = false) => {
  const f = Math.min(1, Math.max(0, x));
  return clampHz(linear ? TONE_HZ_MIN + f * SPAN : Math.exp(LN_MIN + f * LN_SPAN));
};
