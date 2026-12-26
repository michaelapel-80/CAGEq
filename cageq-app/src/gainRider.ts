/**
 * The scopes' automatic gain (scopeGain.tsx): rides the peaks so that the loudest of the last ten
 * seconds touches full scale. Loudness normalisation turns a whole track down by one fixed amount, so
 * the gain should mostly stand still: a louder peak lowers it at once, and it rises only slowly, once
 * the peak that held it down is ten seconds old. No DOM and no React: the time scope's worker reports
 * its peaks with this too.
 */

/** Normalisation aims for about -14 to -16 LUFS and the loudest masters are around -5, so this covers
 *  nearly all of it, without blowing a quiet passage up to full scale. */
export const AUTO_MAX_DB = 12;
const RISE_DB_PER_S = 0.5;
const HOLD_S = 10;
const STEP_DB = 0.1; // what the toolbar shows; each step is a message to the other windows
/** Below this it's silence or a fade's tail, not a level to go by. */
const SILENCE = 0.001;
/** Reports further apart than this had a pause between them, which doesn't count as time. A covered
 *  window draws, and so reports, only about once a second. */
const GAP_MS = 2500;
/** Peaks older than this say nothing about what plays when Auto is switched on. */
const STALE_MS = 15000;

export class GainRider {
  private seconds: number[] = []; // each second's peak, the current one last
  private inSecond = 0; // ms
  private lastAt = -Infinity;
  private due = 0; // dB the gain may still rise by
  private jump = true;

  /** A peak, linear and before the gain, of what was drawn since the last one. */
  push(peak: number, now: number) {
    if (!(peak >= SILENCE)) return;
    const gap = now - this.lastAt;
    this.lastAt = now;
    const dt = gap > 0 && gap <= GAP_MS ? gap : 0;
    this.due = Math.min(1, this.due + (dt / 1000) * RISE_DB_PER_S);
    this.inSecond += dt;
    if (this.inSecond >= 1000 || this.seconds.length === 0) {
      this.inSecond %= 1000;
      this.seconds.push(0);
      if (this.seconds.length > HOLD_S + 1) this.seconds.shift();
    }
    const i = this.seconds.length - 1;
    this.seconds[i] = Math.max(this.seconds[i], peak);
  }

  /** Auto was switched on: the first gain is the fitting one, without the slow rise. */
  start(now: number) {
    if (now - this.lastAt > STALE_MS) this.seconds = [];
    this.jump = true;
  }

  /** The loudest peak held, or 0. */
  held(): number {
    return Math.max(0, ...this.seconds);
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

/** Collects peaks into a report every so often; one that the gain takes over full scale goes at once. */
export class PeakReport {
  private max = 0;
  private sentAt = -Infinity;
  constructor(private everyMs: number) {}

  /** The peak to report now, or null. `gain` is linear. */
  push(peak: number, gain: number, now: number): number | null {
    this.max = Math.max(this.max, peak);
    const over = gain > 1 && this.max * gain > 1.001;
    if (!over && now - this.sentAt < this.everyMs) return null;
    const m = this.max;
    this.max = 0;
    this.sentAt = now;
    return m;
  }
}
/** How often a scope reports to its page. */
export const PEAK_REPORT_MS = 100;

/** The drawn gain follows the set one this fast, so that a change is no step in the trace. */
export const GAIN_SMOOTH_S = 0.005;
