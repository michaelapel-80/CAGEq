/**
 * Sorts spectral peaks into harmonic series: which are fundamentals, which are harmonics of one,
 * and which series has lost its fundamental.
 *
 * Works on refined peaks (cageq-monitor's `peak_candidates`), not on the spectrum: each peak is
 * tried as a fundamental and, strictly, as a harmonic of a missing one. The strongest series is
 * kept, its peaks are taken out, and the search repeats; what is left over stands alone as a
 * fundamental.
 */
import type { Peak } from "./peakPersist";

/** A peak, and whether the drawn curve has one there too (`markOnCurve`). */
export type CurvePeak = Peak & { onCurve: boolean };
export type Partial = CurvePeak & { n: number };
export type Series = {
  /** The fundamental, fitted over all its harmonics. */
  hz: number;
  /** Its own level; null when the fundamental itself is missing. */
  db: number | null;
  /** The fundamental (n = 1, unless missing) and its harmonics, ascending. */
  partials: Partial[];
  /** Summed level of the series, dB: what it is ranked by. */
  total: number;
};

/** Peaks this far under the loudest are ignored, dB. */
const RANGE_DB = 60;
/** Most peaks looked at, loudest first. */
const MAX_PEAKS = 64;
/** Highest harmonic followed, and how many in a row may be absent before the series ends. */
const MAX_N = 64;
const MAX_GAP = 3;
/** Matching error: never more than this share of the fundamental, so that the windows around the
 *  multiples can't grow together and swallow everything (what the old fold option did from about
 *  the 10th harmonic up). Within it, the measuring error plus a little per harmonic. */
const TOL_OF_F0 = 0.1;
const TOL_REL = 0.002;
/** A peak this much louder than the harmonics on both sides of it isn't (only) a harmonic: a
 *  melody note sitting on a bass note's 12th, say. It stays free to be a fundamental itself. */
const STAND_OUT_DB = 12;
/** A missing fundamental is only believed with this many harmonics in a row. Chords imitate one:
 *  a fifth is 2:3, a major triad 4:5:6. */
const MISSING_RUN = 4;
const MISSING_MAX_FIRST = 5;

/** Vibrato spreads each harmonic into sidebands, in proportion to its frequency: peaks within this
 *  share of a harmonic's frequency (at most `SIDEBAND_OF_F0` of the fundamental) belong to it. */
const SIDEBAND_REL = 0.03;
const SIDEBAND_OF_F0 = 0.35;
/** A second note exactly an octave up hides in the even harmonics; it's read from these standing
 *  this far above their odd neighbours, as a median over at least three of them. */
const OCTAVE_DB = 6;

/** How far the curve must fall on both sides of a maximum, dB, for it to be a peak. */
const CURVE_PROMINENCE_DB = 3;
/** How far from a maximum of the curve its peak may be, octaves: a low tone beside a louder one
 *  has its maximum pushed off its own frequency. */
const CURVE_REACH = 1 / 16;

/**
 * Which of `peaks` can be seen: `curve` is the smoothed spectrum, dB, on log-spaced points from
 * `fMin` to `fMax`. The peaks themselves come from the raw spectrum, where a tone that rings or
 * beats, or noise, is a thicket of spikes the curve runs over: each of its peaks gets the loudest.
 */
export function markOnCurve(peaks: readonly Peak[], curve: ArrayLike<number>, fMin: number, fMax: number): CurvePeak[] {
  const out = peaks.map((p) => ({ ...p, onCurve: false }));
  const n = curve.length;
  const perOctave = (n - 1) / Math.log2(fMax / fMin);
  const at = out.map((p) => Math.log2(p.hz / fMin) * perOctave);
  for (let i = 1; i < n - 1; i++) {
    const top = curve[i];
    if (!(top > curve[i - 1] && top >= curve[i + 1])) continue;
    let left = top;
    for (let j = i - 1; j >= 0 && curve[j] <= top; j--) left = Math.min(left, curve[j]);
    let right = top;
    for (let j = i + 1; j < n && curve[j] <= top; j++) right = Math.min(right, curve[j]);
    if (top - Math.max(left, right) < CURVE_PROMINENCE_DB) continue;
    let best = -1;
    for (let k = 0; k < out.length; k++) if (Math.abs(at[k] - i) <= CURVE_REACH * perOctave && (best < 0 || out[k].db > out[best].db)) best = k;
    if (best >= 0) out[best].onCurve = true;
  }
  return out;
}

const power = (db: number) => 10 ** (db / 10);

/** Without the analysis window's own sidelobes, which stand beside every strong steady tone
 *  (`SpectrumData.resolution_hz` says how far they reach). `peaks` loudest first. */
export function dropSidelobes<T extends Peak>(peaks: readonly T[], resolutionHz: number): T[] {
  const out: T[] = [];
  for (const p of peaks) {
    const side = out.some((q) => {
      const bins = Math.abs(p.hz - q.hz) / resolutionHz;
      return (bins < 3.6 && q.db - p.db > 14) || (bins < 8 && q.db - p.db > 34);
    });
    if (!side) out.push(p);
  }
  return out;
}

/** Follow the multiples of `f0` through `peaks` (ascending by frequency). */
function climb(f0: number, peaks: readonly Peak[], free: readonly boolean[], errHz: number): { f0: number; found: { i: number; n: number }[] } {
  const found: { i: number; n: number }[] = [];
  let num = 0;
  let den = 0;
  let gap = 0;
  let from = 0; // the first peak that can still match, as the multiples only go up
  for (let n = 1; n <= MAX_N && gap <= MAX_GAP; n++) {
    const want = n * f0;
    const tol = Math.min(TOL_OF_F0 * f0, errHz + TOL_REL * want);
    let best = -1;
    let dist = tol;
    while (from < peaks.length && peaks[from].hz < want - tol) from++;
    for (let i = from; i < peaks.length && peaks[i].hz <= want + tol; i++) {
      const d = Math.abs(peaks[i].hz - want);
      if (free[i] && d <= dist) {
        best = i;
        dist = d;
      }
    }
    if (best < 0) {
      gap++;
      continue;
    }
    gap = 0;
    found.push({ i: best, n });
    // Least squares through the origin: higher harmonics pin the fundamental down better.
    num += n * peaks[best].hz;
    den += n * n;
    f0 = num / den;
  }
  return { f0, found };
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/** `candidates` loudest first; `resolutionHz` as in `dropSidelobes`. Strongest series first. */
export function findSeries(candidates: readonly CurvePeak[], resolutionHz: number): Series[] {
  if (!candidates.length) return [];
  const floor = candidates[0].db - RANGE_DB;
  const peaks = dropSidelobes(candidates.filter((p) => p.db >= floor), resolutionHz)
    .slice(0, MAX_PEAKS)
    .sort((a, b) => a.hz - b.hz);
  const free = peaks.map(() => true);
  const errHz = Math.max(0.5, resolutionHz / 4);
  const weight = peaks.map((p) => (p.db - floor) / RANGE_DB);
  const out: Series[] = [];

  for (;;) {
    let best: { f0: number; found: { i: number; n: number }[]; score: number } | null = null;
    for (let i = 0; i < peaks.length; i++) {
      if (!free[i]) continue;
      for (let m = 1; m <= MISSING_MAX_FIRST; m++) {
        const start = peaks[i].hz / m;
        if (m > 1 && start < 20) break;
        const c = climb(start, peaks, free, errHz);
        const { found } = c;
        if (!found.length) continue;
        // Below the curve it can still be a harmonic, which helps to place the fundamental, but isn't one.
        if (found[0].n === 1 && !peaks[found[0].i].onCurve) continue;
        const missing = found[0].n > 1;
        if (missing) {
          let run = 1;
          while (run < found.length && found[run].n === found[run - 1].n + 1) run++;
          if (found[0].n > MISSING_MAX_FIRST || run < MISSING_RUN) continue;
        }
        if (found.length > 1 && found.reduce((g, f) => gcd(g, f.n), 0) > 1) continue;
        // Harmonics it should have but hasn't count against it, unless only the even ones are gone
        // (square, triangle).
        const top = found[found.length - 1].n;
        const odd = found.every((f) => f.n % 2 === 1);
        const expected = odd ? (top + 1) / 2 : top;
        let score = found.reduce((s, f) => s + weight[f.i], 0) - 0.5 * (expected - found.length);
        if (missing) score -= 0.5;
        if (!best || score > best.score) best = { f0: c.f0, found, score };
      }
    }
    if (!best) break;
    const { f0, found } = best;
    const db = found.map((f) => peaks[f.i].db);
    const partials: Partial[] = [];
    found.forEach((f, j) => {
      const beside = Math.max(j > 0 ? db[j - 1] : -Infinity, j + 1 < db.length ? db[j + 1] : -Infinity);
      if (f.n > 1 && db[j] - beside > STAND_OUT_DB) return; // left free for a series of its own
      free[f.i] = false;
      partials.push({ ...peaks[f.i], n: f.n });
    });
    if (!partials.length) {
      free[found[0].i] = false;
      continue;
    }
    out.push({
      hz: f0,
      db: partials[0].n === 1 ? partials[0].db : null,
      partials,
      total: 10 * Math.log10(partials.reduce((s, p) => s + power(p.db), 0)),
    });
  }
  // Fullest first, not loudest: the sidebands of one strong harmonic can outdo a whole voice.
  out.sort((a, b) => b.partials.length - a.partials.length || b.total - a.total);
  const kept: Series[] = [];
  for (const s of out) if (!kept.some((k) => isSideband(s, k))) kept.push(s);
  for (const s of [...kept]) {
    const up = octaveAbove(s);
    if (up && !kept.some((k) => Math.abs(k.hz / up.hz - 1) < 0.03)) kept.push(up);
  }
  return kept.sort((a, b) => b.total - a.total);
}

/** Whether all of `s` lies beside harmonics of the fuller `of`, without standing out there. */
function isSideband(s: Series, of: Series): boolean {
  if (of.partials.length < 2) return false;
  return s.partials.every((p) => {
    const n = Math.max(1, Math.round(p.hz / of.hz));
    if (Math.abs(p.hz - n * of.hz) > Math.min(SIDEBAND_REL * n * of.hz, SIDEBAND_OF_F0 * of.hz)) return false;
    let around = -Infinity;
    for (const q of of.partials) if (Math.abs(q.n - n) <= 2) around = Math.max(around, q.db);
    // Above the last one followed.
    if (around === -Infinity) around = of.partials[of.partials.length - 1].db;
    return p.db - around <= STAND_OUT_DB;
  });
}

/** The note an octave above `s` that sounds along with it, if its even harmonics show one. */
function octaveAbove(s: Series): Series | null {
  const at = new Map(s.partials.map((p) => [p.n, p]));
  const over: number[] = [];
  const evens: Partial[] = [];
  for (let n = 2; n <= 12; n += 2) {
    const [a, p, b] = [at.get(n - 1), at.get(n), at.get(n + 1)];
    if (!a || !p || !b) break;
    over.push(p.db - (a.db + b.db) / 2);
    evens.push({ ...p, n: n / 2 });
  }
  if (over.length < 3) return null;
  if ([...over].sort((x, y) => x - y)[over.length >> 1] < OCTAVE_DB) return null;
  return { hz: 2 * s.hz, db: evens[0].db, partials: evens, total: 10 * Math.log10(evens.reduce((t, p) => t + power(p.db), 0)) };
}
