/**
 * The scopes' automatic gain (scopeGain.tsx): rides the peaks so that the loudest of the last twenty
 * seconds touches full scale. Loudness normalisation turns a whole track down by one fixed amount, so
 * the gain should mostly stand still: a louder peak lowers it at once, and it rises only slowly, once
 * the peak that held it down is twenty seconds old. A quiet passage doesn't count towards those
 * (`LoudnessGate`), or a break would be blown up and the gain drop again after it. No DOM and no
 * React: the time scope's worker reports its peaks with this too.
 *
 * Measured on 19 recordings turned down to -14 LUFS: 20 s against 10 s takes a quarter off the sudden
 * drops, and a quieter track that follows without a gap is up to size after 27 s, not 17. The gate
 * changes little on those, but in a 30 s break 12 dB down the gain stays put, where it rose by 8 dB.
 */

/** Normalisation aims for about -14 to -16 LUFS and the loudest masters are around -5, so this covers
 *  nearly all of it, without blowing a quiet passage up to full scale. */
export const AUTO_MAX_DB = 12;
const RISE_DB_PER_S = 0.5;
const HOLD_S = 20;
const STEP_DB = 0.1; // what the toolbar shows; each step is a message to the other windows
/** Below this it's silence or a fade's tail, not a level to go by. */
const SILENCE = 0.001;
/** Reports further apart than this had a pause between them, which doesn't count as time. A covered
 *  window draws, and so reports, only about once a second. */
const GAP_MS = 2500;
/** Peaks older than this say nothing about what plays when Auto is switched on. */
const STALE_MS = 15000;

/** BS.1770's gating, as its integrated loudness does it: a block counts if it's over -70 LUFS and not
 *  more than 10 LU below the mean of those that are. Over the last minute instead of a whole programme,
 *  as nothing says where one starts: music that stays quiet becomes the new normal by itself. */
const GATE_ABS_LUFS = -70;
const GATE_REL = 0.1; // -10 LU, as energy
const GATE_WINDOW_MS = 60000;
const GATE_BLOCK_MS = 100; // the standard's step (its 400 ms blocks overlap by 75%)

export class LoudnessGate {
  private blocks: { at: number; energy: number }[] = [];
  private energy = 0; // the momentary loudness now
  private at = -Infinity;

  /** The momentary loudness (400 ms), as often as it comes. */
  push(lufs: number, now: number) {
    this.energy = 10 ** (lufs / 10);
    this.at = now;
    if (!(lufs > GATE_ABS_LUFS)) return;
    const last = this.blocks[this.blocks.length - 1]?.at ?? -Infinity;
    if (now - last < GATE_BLOCK_MS) return;
    // After a pause something else may be playing: measured afresh.
    if (now - last > GAP_MS) this.blocks = [];
    this.blocks.push({ at: now, energy: this.energy });
    while (now - this.blocks[0].at > GATE_WINDOW_MS) this.blocks.shift();
  }

  /** Whether what plays now is a quiet passage. False without a current loudness to tell by. */
  quiet(now: number): boolean {
    if (this.blocks.length === 0 || now - this.at > GAP_MS) return false;
    let sum = 0;
    for (const b of this.blocks) sum += b.energy;
    return this.energy < (GATE_REL * sum) / this.blocks.length;
  }
}

/**
 * A peak, linear and before the gain. `top` is the largest sample; `sure` the level that enough samples
 * reach for it not to be a glitch, such as a click or what a lossy codec leaves around one: one of those
 * would otherwise pull the gain down for the whole hold.
 *
 * `sure` alone reads real transients low, by 1.3 dB on average, so a `top` counts as well once
 * CONFIRM_SECONDS different seconds of the hold reach it: music repeats its loud hits, a glitch stays
 * alone. Two such seconds wouldn't do, as one glitch can fall into both: the scopes report it separately,
 * a little apart. Together they leave the true peak typically 0.5 dB over full scale (median; 1.4 dB for
 * the top 5% of the time), for 0.01 ms a second: measured on the 19 recordings.
 */
export type Peak = { top: number; sure: number };
const NO_PEAK: Peak = { top: 0, sure: 0 };
/** 10 samples at 48 kHz: over a click's, which is 1 to 5 wide once resampled. The peak lines ask for
 *  five times as much (timeScopeRender.ts's PEAK_CONFIRM_MS). */
const CONFIRM_S = 0.0002;
const CONFIRM_SECONDS = 3;
const louder = (a: Peak, b: Peak): Peak => ({ top: Math.max(a.top, b.top), sure: Math.max(a.sure, b.sure) });

/** Finds the peak of the samples it's given, until it's reset. */
export class PeakFinder {
  private top = new Float64Array(0); // the largest samples, ascending

  start(rate: number) {
    const n = Math.max(1, Math.round(rate * CONFIRM_S));
    if (this.top.length !== n) this.top = new Float64Array(n);
  }

  /** One sample frame's magnitude. */
  add(x: number) {
    const a = this.top;
    if (!(x > a[0])) return;
    let i = 1;
    for (; i < a.length && a[i] < x; i++) a[i - 1] = a[i];
    a[i - 1] = x;
  }

  peak(): Peak {
    return { top: this.top[this.top.length - 1] ?? 0, sure: this.top[0] ?? 0 };
  }

  reset() {
    this.top.fill(0);
  }
}

export class GainRider {
  private seconds: Peak[] = []; // each second's, the current one last
  private inSecond = 0; // ms
  private lastAt = -Infinity;
  private due = 0; // dB the gain may still rise by
  private jump = true;

  /** The peak of what was drawn since the last one. `quiet`: in a quiet passage (LoudnessGate), whose
   *  time doesn't count; its peaks do. */
  push(peak: Peak, now: number, quiet = false) {
    if (!(peak.top >= SILENCE)) return;
    const gap = now - this.lastAt;
    this.lastAt = now;
    const dt = !quiet && gap > 0 && gap <= GAP_MS ? gap : 0;
    this.due = Math.min(1, this.due + (dt / 1000) * RISE_DB_PER_S);
    this.inSecond += dt;
    if (this.inSecond >= 1000 || this.seconds.length === 0) {
      this.inSecond %= 1000;
      this.seconds.push(NO_PEAK);
      if (this.seconds.length > HOLD_S + 1) this.seconds.shift();
    }
    const i = this.seconds.length - 1;
    this.seconds[i] = louder(this.seconds[i], peak);
  }

  /** Auto was switched on: the first gain is the fitting one, without the slow rise. */
  start(now: number) {
    if (now - this.lastAt > STALE_MS) this.seconds = [];
    this.jump = true;
  }

  /** The loudest peak held that isn't a glitch (see `Peak`), linear, or 0. */
  held(): number {
    const tops = this.seconds.map((s) => s.top).sort((a, b) => b - a);
    return Math.max(tops[CONFIRM_SECONDS - 1] ?? 0, ...this.seconds.map((s) => s.sure));
  }

  /** The gain to go to from `db`. */
  ride(db: number): number {
    const peak = this.held();
    if (peak === 0) return db;
    const fit = Math.min(AUTO_MAX_DB, Math.max(0, Math.floor(-20 * Math.log10(peak) * 10 + 1e-6) / 10));
    if (this.jump || fit <= db) {
      this.jump = false;
      this.due = 0;
      return fit;
    }
    const steps = Math.floor(this.due / STEP_DB + 1e-9);
    this.due -= steps * STEP_DB;
    return Math.min(fit, Math.round((db + steps * STEP_DB) * 10) / 10);
  }
}

/** Collects peaks into a report every so often; one that the gain takes over full scale goes at once,
 *  unless it may be a glitch. */
export class PeakReport {
  private max = NO_PEAK;
  private sentAt = -Infinity;
  constructor(private everyMs: number) {}

  /** The peak to report now, or null. `gain` is linear. */
  push(peak: Peak, gain: number, now: number): Peak | null {
    this.max = louder(this.max, peak);
    const over = gain > 1 && this.max.sure * gain > 1.001;
    if (!over && now - this.sentAt < this.everyMs) return null;
    const m = this.max;
    this.max = NO_PEAK;
    this.sentAt = now;
    return m;
  }
}
/** How often a scope reports to its page. */
export const PEAK_REPORT_MS = 100;

/** The drawn gain follows the set one this fast, so that a change is no step in the trace. */
export const GAIN_SMOOTH_S = 0.005;
