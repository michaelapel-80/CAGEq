/**
 * TimeScope's render worker: runs the scope's render loop (timeScopeRender.ts) off the page's main
 * thread, on the two canvases the component transferred here, so the page's own work (a React
 * render, a layout) can't hold up a frame. It reads the audio itself, from its own view of the
 * backend's shared scope ring, through its own playout clock — nothing per frame comes from the
 * page, which only posts what changed (settings, the EQ, the size).
 *
 * Its clock is the page's clock's twin (same code, same ring, same timestamps), so the two land
 * within a frame of each other: the vectorscope and spectrum, still drawn on the page, stay in
 * step with this.
 */
import { initBiquad } from "./biquad";
import { ScopeClock } from "./scopeClock";
import { forEachNew, readScopeWindow, ringFromBuffer, skipToNow } from "./ringRead";
import { startTimeScopeRender, type TimeScopeRenderer, type TimeScopeState } from "./timeScopeRender";
import { frameGateWith } from "./frameGate";
import type { Peak } from "./gainRider";

/** From the component (TimeScope.tsx). */
export type TimeScopeWorkerIn =
  | {
      type: "init";
      trail: OffscreenCanvas;
      peak: OffscreenCanvas;
      ring: ArrayBuffer;
      accent: [number, number, number];
      frameCap: number;
      hidden: boolean;
      state: TimeScopeState;
    }
  | { type: "set"; patch: Partial<TimeScopeState> }
  | { type: "frameCap"; cap: number }
  | { type: "hidden"; hidden: boolean };

/** To the component: a warning, for the page's console; the trace's peak (TimeScopeEnv); or a failure to
 *  start. */
export type TimeScopeWorkerOut = { type: "warn"; text: string } | { type: "peak"; peak: Peak } | { type: "failed"; why: string };

const post = (m: TimeScopeWorkerOut) => (self as unknown as Worker).postMessage(m);

let renderer: TimeScopeRenderer | null = null;
let cap = 0;
let hidden = false; // the page is (restLoop.ts)
// What arrived before the renderer was up (the WebAssembly module loads first), applied after.
let pending: Partial<TimeScopeState> = {};

self.onmessage = async (e: MessageEvent<TimeScopeWorkerIn>) => {
  const m = e.data;
  if (m.type === "set") {
    if (renderer) renderer.set(m.patch);
    else pending = { ...pending, ...m.patch };
    return;
  }
  if (m.type === "frameCap") {
    cap = m.cap;
    return;
  }
  if (m.type === "hidden") {
    hidden = m.hidden;
    return;
  }
  // init
  const ring = ringFromBuffer(m.ring);
  if (!ring) return post({ type: "failed", why: "unknown scope ring layout" });
  skipToNow(ring);
  cap = m.frameCap;
  hidden = m.hidden;
  const clock = new ScopeClock();
  // Read as the page's own feed does (streams.ts `pollScopeRing`): each window at its sent time.
  clock.setSource(() => {
    const now = performance.now();
    forEachNew(ring, (at) => clock.push(readScopeWindow(ring, at), now, true));
  });
  const reader = clock.reader();
  try {
    await initBiquad(); // the undistort's inverse filters are designed by the WebAssembly module
  } catch (err) {
    return post({ type: "failed", why: `biquad module: ${String(err)}` });
  }
  try {
    renderer = startTimeScopeRender(
      {
        trail: m.trail,
        peak: m.peak,
        take: (now) => reader.take(now),
        quiet: (now) => clock.quiet(now),
        hidden: () => hidden,
        accent: m.accent,
        frameDue: frameGateWith(() => cap),
        onPeak: (peak) => post({ type: "peak", peak }),
        warn: (text) => post({ type: "warn", text }),
      },
      { ...m.state, ...pending },
    );
  } catch (err) {
    // Reported here: in an async handler it's a rejection, which the page's `onerror` never sees.
    return post({ type: "failed", why: String(err) });
  }
  pending = {};
  if (!renderer) post({ type: "failed", why: "no drawing context on the transferred canvases" });
};
