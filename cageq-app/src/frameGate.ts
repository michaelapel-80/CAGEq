/**
 * The frame-rate cap's pacing (see frameLimit.tsx for the setting itself), with the cap read
 * through `capOf` so it runs where the setting's store can't: a render worker gets the cap posted.
 * No imports, nothing of the page's: workers import this.
 *
 * Paced against a schedule advancing one interval per drawn frame, not against the last frame
 * drawn: "at least an interval since the last one" only ever lands on the first refresh *after*
 * the interval, so 60 on a 144 Hz display would draw every third refresh (48 Hz). The schedule
 * lets a frame up to 15% of an interval early (the loops read `performance.now()`, which jitters
 * by however late the callback ran) and still averages exactly the cap. Falling more than an
 * interval behind (a stall, a hidden window, a cap just lowered) restarts it from now rather than
 * drawing back-to-back to catch up.
 */
export function frameGateWith(capOf: () => number): (now: number) => boolean {
  let next = 0;
  return (now) => {
    const cap = capOf();
    if (cap <= 0) {
      next = 0;
      return true;
    }
    const interval = 1000 / cap;
    if (now < next - 0.15 * interval) return false;
    next = now - next > interval ? now + interval : next + interval;
    return true;
  };
}
