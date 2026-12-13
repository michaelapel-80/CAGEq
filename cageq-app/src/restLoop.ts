/**
 * A view's render loop that rests: it draws every frame while there's sound, and stops once there
 * has been none for long enough that the picture has settled (the trail gone dark, the beam's
 * resting dot at its steady light). Drawing anything at all makes the browser put a frame together,
 * at the display's rate — in silence that was most of what the app cost (measured 2026-12-13, 4K
 * window at 240 Hz on an integrated GPU: 2,400 million CPU cycles a second and the GPU 73% busy,
 * against 700 and 1% with nothing drawn), for a picture that didn't change.
 *
 * Resting, it doesn't ask for frames either, which cost something by themselves; it looks every
 * REST_POLL_MS whether anything it draws from has changed, so sound is on screen within a frame or
 * two. A canvas keeps showing what was drawn last.
 *
 * No imports and nothing of the page's: the render worker uses it too.
 */
const REST_POLL_MS = 16;
/** The same while the window can't be seen, where a frame or two later makes no difference. */
const HIDDEN_POLL_MS = 100;
/** The least to go on for after the last sound: the readings' own fall (marks, the idle spectrum). */
export const REST_MIN_MS = 5000;

export type RestLoopOptions = {
  /** One frame, at `requestAnimationFrame`'s timestamp. */
  draw: (ts: number) => void;
  /** Whether there's no sound at `nowMs` (performance.now()), and which kind of none (ScopeClock's
   *  `quiet`): the picture changes when a silent stream closes, too. */
  quiet: (nowMs: number) => string | false;
  /** Everything else the picture depends on — settings, sizes, the pointer — compared one by one. */
  inputs: () => readonly unknown[];
  /** How long the picture goes on changing after the last sound or change, ms. */
  settleMs: () => number;
  /** The window can't be seen (pageHidden.ts). The loop has to ask: a minimised window goes on
   *  getting frames, and so does a worker's. */
  hidden: () => boolean;
  /** Drawn on again after its WebGL context was lost and restored. */
  canvas: EventTarget;
};

/** Start the loop; returns its stop. */
export function restLoop(o: RestLoopOptions): () => void {
  let raf = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seen: readonly unknown[] = [];
  let seenQuiet: string | false = false;
  // How much of the settling has been drawn since the last sound or change, ms. Counted in frames
  // drawn rather than time gone by: a trail only fades as it's drawn, so a window hidden half-way
  // through the fade has the rest of it still to do when it comes back.
  let settled = 0;
  let last = NaN; // the last frame's timestamp, NaN once the loop paused
  const atRest = (): boolean => {
    const inputs = o.inputs();
    const same = inputs.length === seen.length && inputs.every((v, i) => Object.is(v, seen[i]));
    seen = inputs;
    const quiet = o.quiet(performance.now());
    if (!same || !quiet || quiet !== seenQuiet) settled = 0;
    seenQuiet = quiet;
    return settled > o.settleMs();
  };
  const next = () => {
    const hidden = o.hidden(); // then the picture and the settling stay where they are
    if (hidden || atRest()) {
      last = NaN;
      timer = setTimeout(next, hidden ? HIDDEN_POLL_MS : REST_POLL_MS);
    } else raf = requestAnimationFrame(frame);
  };
  const frame = (ts: number) => {
    // The views count a frame as at most 100 ms too (their `dt`).
    if (!Number.isNaN(last)) settled += Math.max(0, Math.min(100, ts - last));
    last = ts;
    o.draw(ts);
    next();
  };
  const onRestored = () => {
    settled = 0;
  };
  o.canvas.addEventListener("webglcontextrestored", onRestored);
  raf = requestAnimationFrame(frame);
  return () => {
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    o.canvas.removeEventListener("webglcontextrestored", onRestored);
  };
}
