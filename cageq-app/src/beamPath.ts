// The GPU beam's path between samples (TimeScope, Vectorscope): the band-limited signal the samples
// stand for, not straight chords between them. Chords put the beam's speed in the wrong places —
// constant along each one, where the real signal slows into its turning points — and at every join
// the light piled up into a dot. Measured against a finely sampled sine at 16 samples per cycle:
// chords 0.36 rms off (worst +0.65 of the peak), reconstructed 0.05 (+0.03, with phosphor.ts's
// round spot). Each sample interval is drawn in a piece per PIECE_PX of on-screen travel, at most
// MAX_PIECES (sparse samples need pieces of ~6 px or less to reach that), each interpolated with
// Lanczos (LANCZOS_A lobes) from a table of LANCZOS_PHASES fractional positions.

export const PIECE_PX = 4;
export const MAX_PIECES = 16;
export const LANCZOS_A = 4;
export const LANCZOS_PHASES = 64;
/** Taps per interpolated value. */
export const LANCZOS_TAPS = 2 * LANCZOS_A;

// Row `ph` holds the LANCZOS_TAPS weights for a position ph/LANCZOS_PHASES past a sample, taps from
// LANCZOS_A − 1 samples before it to LANCZOS_A after; each row normalized to sum to 1, so a constant
// stays exactly constant (the raw kernel's sum ripples by a fraction of a percent).
const LANCZOS_TABLE = (() => {
  const t = new Float32Array((LANCZOS_PHASES + 1) * LANCZOS_TAPS);
  for (let ph = 0; ph <= LANCZOS_PHASES; ph++) {
    const f = ph / LANCZOS_PHASES;
    let sum = 0;
    for (let k = 0; k < LANCZOS_TAPS; k++) {
      const x = f - (k - LANCZOS_A + 1);
      const w = Math.abs(x) < 1e-9 ? 1 : (LANCZOS_A * Math.sin(Math.PI * x) * Math.sin((Math.PI * x) / LANCZOS_A)) / (Math.PI * Math.PI * x * x);
      t[ph * LANCZOS_TAPS + k] = w;
      sum += w;
    }
    for (let k = 0; k < LANCZOS_TAPS; k++) t[ph * LANCZOS_TAPS + k] /= sum;
  }
  return t;
})();

/** The table row for a position `frac` (0..1) of the way through a sample interval. */
export function lanczosRow(frac: number): number {
  return Math.round(frac * LANCZOS_PHASES) * LANCZOS_TAPS;
}

/** The LANCZOS_TAPS weights for a position `frac` (0..1) past a sample, taps from LANCZOS_A − 1
 *  samples before it to LANCZOS_A after (a view into the table: read it, don't keep it). */
export function lanczosWeights(frac: number): Float32Array {
  const row = lanczosRow(frac);
  return LANCZOS_TABLE.subarray(row, row + LANCZOS_TAPS);
}

/** Folds straight segments (`addSegments`' layout: x0, y0, x1, y1, alpha each) over the horizontal line
 *  y = `cy`, canvas y pointing down: what lies below it is turned half a circle about (`cx`, `cy`) —
 *  a signal and its negative land on the same spot, so left stays left, which a plain mirror would
 *  swap. A segment that crosses the line is split there, or it would be drawn right across from
 *  where the beam leaves to where it comes back in; both parts keep its alpha (light per length), so
 *  no light is lost. A part shorter than `minLen` stays with the rest of its segment. `data` needs
 *  room for twice `count`; returns the new count. */
export function foldSegments(data: Float32Array, count: number, cx: number, cy: number, minLen: number): number {
  let n = count;
  for (let i = 0; i < count; i++) {
    const o = 5 * i;
    const x0 = data[o];
    const y0 = data[o + 1];
    const x1 = data[o + 2];
    const y1 = data[o + 3];
    const below0 = y0 > cy;
    const below1 = y1 > cy;
    if (!below0 && !below1) continue;
    let flip = below0;
    if (below0 !== below1) {
      const f = (cy - y0) / (y1 - y0);
      const len = Math.hypot(x1 - x0, y1 - y0);
      if (f * len < minLen) flip = below1;
      else if ((1 - f) * len >= minLen) {
        // The first part stays in place, the second goes to the end; one of the two is turned.
        const xc = x0 + f * (x1 - x0);
        const e = 5 * n++;
        data[e] = below1 ? 2 * cx - xc : xc;
        data[e + 1] = cy;
        data[e + 2] = below1 ? 2 * cx - x1 : x1;
        data[e + 3] = below1 ? 2 * cy - y1 : y1;
        data[e + 4] = data[o + 4];
        data[o + 2] = xc;
        data[o + 3] = cy;
      }
    }
    if (flip) {
      data[o] = 2 * cx - data[o];
      data[o + 1] = 2 * cy - data[o + 1];
      data[o + 2] = 2 * cx - data[o + 2];
      data[o + 3] = 2 * cy - data[o + 3];
    }
  }
  return n;
}

/** The band-limited value at `row`'s position in interval `i` of `vals`, a series padded by
 *  LANCZOS_A on each side (sample `s` at `vals[s + LANCZOS_A]`, the ends held beyond it). */
export function lanczosAt(vals: Float32Array, i: number, row: number): number {
  let v = 0;
  // Taps i − LANCZOS_A + 1 … i + LANCZOS_A, which sit at vals[i + 1 …].
  for (let k = 0; k < LANCZOS_TAPS; k++) v += vals[i + 1 + k] * LANCZOS_TABLE[row + k];
  return v;
}
