/**
 * TimeScope's roll mode: the scope at a slow sweep, 0.5–10 s across the screen, scrolling right to
 * left with the newest audio at the right edge. What it draws is a CRT's picture at such a sweep:
 * the beam crosses each pixel column hundreds of times, so a column's brightness at each height is
 * how long the beam spent there (its dwell), not a min/max outline. A sustained tone shows as a
 * band bright at its peaks (where the beam turns) and faint through the middle; a transient as a
 * thin spike, faint because the beam went up and down it only once. The image then goes through
 * the same phosphor tone and bloom as the triggered trace (see `Phosphor.addColumns`), so the two
 * modes look like one instrument.
 *
 * ## Columns fixed in absolute time
 * A column is a fixed stretch of the stream — samples [c·spc, (c+1)·spc) of the absolute sample
 * count, `spc` samples per column, one column per device pixel — so a finished column never changes
 * again; the picture only moves. Recomputing columns back from the newest sample instead (the usual
 * scrolling waveform) changes every column's contents every frame, and the whole envelope crawls
 * and flickers. The sub-pixel part of the scroll is the GPU's (the spot is spread across columns
 * by the fractional head position, see FS_COLS).
 *
 * ## The beam's deposit
 * Each sample interval deposits the same energy (a real beam's fixed current; TimeScope's
 * `speedDim` 1), 1/spc of it, so a flat stretch reads 1 per pixel row, as the triggered trace's
 * flat stretch reads `glow` (the gain is applied on the GPU, so changing Glow needs no rebuild).
 * Spread uniformly over the rows the beam crosses in that interval, then the beam spot's vertical
 * Gaussian on top. `speedDim` below 1 isn't offered here: with hundreds of crossings a column, a
 * drawn line's brightness per length would saturate every column from its min to its max.
 *
 * ## History
 * The raw (undistorted, as drawn) samples of the last {@link ROLL_MAX_S} s are kept, so a change of
 * timebase, size or lane mode rebuilds the picture at once instead of starting blank.
 *
 * (A dB scale was tried and dropped: it showed the dynamics less usefully than expected, and it
 * darkened the centre, where the log mapping makes the beam move fastest.)
 */

/** The roll timebases, ms/div — ten divisions, so 0.5 s to 10 s across the screen. */
export const ROLL_MS_PER_DIV_STEPS = [50, 100, 200, 500, 1000];
/** The longest span on offer, s (the history kept). */
export const ROLL_MAX_S = 10;
/** One lane: centre row and the px per unit of height, as TimeScope's own lane layout. */
export type RollLane = { cy: number; amp: number };

/** How the picture is laid out. A change to any of it rebuilds. */
export type RollGeometry = {
  /** Device pixels, which are also the columns (W) and rows (H). */
  W: number;
  H: number;
  /** Samples per column (spanSamples / W), a real number. */
  spc: number;
  lanes: RollLane[];
  /** "lr": lane 0 left, lane 1 right; "mix": one lane, the mono sum. */
  mix: boolean;
  /** The beam spot's sigma, px. */
  sigma: number;
};

const sameGeometry = (a: RollGeometry, b: RollGeometry) =>
  a.W === b.W &&
  a.H === b.H &&
  a.spc === b.spc &&
  a.mix === b.mix &&
  a.sigma === b.sigma &&
  a.lanes.length === b.lanes.length &&
  a.lanes.every((l, i) => l.cy === b.lanes[i].cy && l.amp === b.lanes[i].amp);

/** Columns past the visible width kept in the ring: the spot's reach either side, plus the
 *  partial column at the head. */
const RING_MARGIN = 8;

export class RollScope {
  /** The finished columns: `ringCols` columns of `H` rows each, column-major (the layout one
   *  1-wide texture upload wants), column c in slot c mod ringCols. */
  data = new Float32Array(0);
  ringCols = 0;
  /** Slots written since `takeDirty()` last ran; `allDirty` when everything was. */
  private dirty = new Set<number>();
  private allDirty = true;
  private g: RollGeometry | null = null;

  // Raw history, absolute sample index i in slot i mod histCap.
  private histL = new Float32Array(0);
  private histR = new Float32Array(0);
  private histCap = 0;
  private rate = 0;
  /** Samples pushed since the history was (re)started: the absolute index of the next one. */
  total = 0;
  /** The first absolute sample the current columns were built from. */
  private builtFrom = 0;

  // The open column: its index, and its deposits so far — point deposits per row, and a
  // difference array for the uniform spans (prefix-summed when the column is written out).
  private col = -1;
  private pt = new Float64Array(0);
  private diff = new Float64Array(0);
  private kernel = new Float64Array(0);
  private colBuf = new Float64Array(0);
  // The previous sample's height per lane, px (where the beam is).
  private prevY = [NaN, NaN];

  /** Start over at `rate` (a new stream, or a rate change): no history, no columns. */
  private restart(rate: number) {
    this.rate = rate;
    this.histCap = Math.ceil(rate * (ROLL_MAX_S + 0.5));
    this.histL = new Float32Array(this.histCap);
    this.histR = new Float32Array(this.histCap);
    this.total = 0;
    this.builtFrom = 0;
    if (this.g) this.reset(this.g);
  }

  /** Append samples (the values TimeScope draws, undistorted or not) and deposit them. */
  push(l: ArrayLike<number>, r: ArrayLike<number>, n: number, rate: number) {
    if (rate !== this.rate) this.restart(rate);
    for (let i = 0; i < n; i++) {
      const slot = this.total % this.histCap;
      this.histL[slot] = l[i];
      this.histR[slot] = r[i];
      if (this.g) this.deposit(this.total, l[i], r[i]);
      this.total++;
    }
  }

  /** Stop depositing (the scope left roll mode): `push` only keeps the history, so coming back
   *  shows the last ten seconds at once. The next `setGeometry` rebuilds. */
  suspend() {
    this.g = null;
  }

  /** Set the layout; rebuilds from the history if it changed. Returns whether it did. */
  setGeometry(g: RollGeometry): boolean {
    if (this.g && sameGeometry(this.g, g)) return false;
    this.reset(g);
    // Replay what the span (and the spot's reach past its left edge) can show.
    const back = Math.min(this.total, this.histCap, Math.ceil((g.W + RING_MARGIN) * g.spc) + 1);
    this.builtFrom = this.total - back;
    for (let i = this.builtFrom; i < this.total; i++) {
      const slot = i % this.histCap;
      this.deposit(i, this.histL[slot], this.histR[slot]);
    }
    return true;
  }

  private reset(g: RollGeometry) {
    this.g = g;
    this.ringCols = g.W + RING_MARGIN;
    if (this.data.length !== this.ringCols * g.H) this.data = new Float32Array(this.ringCols * g.H);
    else this.data.fill(0);
    if (this.pt.length !== g.H) {
      this.pt = new Float64Array(g.H);
      this.diff = new Float64Array(g.H + 1);
      this.colBuf = new Float64Array(g.H);
    } else {
      this.pt.fill(0);
      this.diff.fill(0);
    }
    const r = Math.max(1, Math.ceil(3 * g.sigma));
    this.kernel = new Float64Array(2 * r + 1);
    let sum = 0;
    for (let j = -r; j <= r; j++) sum += this.kernel[j + r] = Math.exp((-0.5 * j * j) / (g.sigma * g.sigma));
    for (let j = 0; j < this.kernel.length; j++) this.kernel[j] /= sum;
    this.col = -1;
    this.prevY = [NaN, NaN];
    this.builtFrom = this.total;
    this.allDirty = true;
    this.dirty.clear();
  }

  /** Sample `i` (absolute) into its column: the beam's path from the previous sample to it. */
  private deposit(i: number, l: number, r: number) {
    const g = this.g!;
    const c = Math.floor(i / g.spc);
    if (c !== this.col) {
      if (this.col >= 0) this.writeColumn(this.col);
      // A skipped column (fewer than one sample per column) is written empty.
      for (let k = Math.max(this.col + 1, c - this.ringCols); k < c; k++) if (this.col >= 0) this.writeColumn(k);
      this.col = c;
    }
    const e = 1 / g.spc;
    for (let lane = 0; lane < g.lanes.length; lane++) {
      const v = g.mix ? (l + r) / 2 : lane === 0 ? l : r;
      const { cy, amp } = g.lanes[lane];
      const y = cy - v * amp;
      const y0 = Number.isNaN(this.prevY[lane]) ? y : this.prevY[lane];
      this.prevY[lane] = y;
      this.depositSpan(Math.min(y0, y), Math.max(y0, y), e);
    }
  }

  /** `e` spread uniformly over rows [lo, hi] px (y down): split between the two nearest row centres
   *  when under a pixel, so a slow beam moves smoothly rather than in whole rows. */
  private depositSpan(lo: number, hi: number, e: number) {
    const H = this.g!.H;
    if (hi - lo < 1) {
      const m = (lo + hi) / 2 - 0.5;
      const k = Math.floor(m);
      const f = m - k;
      if (k >= 0 && k < H) this.pt[k] += e * (1 - f);
      if (k + 1 >= 0 && k + 1 < H) this.pt[k + 1] += e * f;
      return;
    }
    const a = Math.floor(lo);
    const b = Math.floor(hi);
    const per = e / (b - a + 1);
    const a0 = Math.max(0, a);
    const b0 = Math.min(H - 1, b);
    if (a0 > b0) return;
    this.diff[a0] += per;
    this.diff[b0 + 1] -= per;
  }

  /** Column `c`'s deposits, with the spot's vertical spread, into its ring slot. The open column
   *  keeps its deposits (it's written again as it fills); any other starts the next one empty. */
  private writeColumn(c: number, keep = false) {
    const H = this.g!.H;
    const k = this.kernel;
    const r = (k.length - 1) / 2;
    const buf = this.colBuf;
    let run = 0;
    for (let y = 0; y < H; y++) {
      run += this.diff[y];
      buf[y] = run + this.pt[y];
    }
    const slot = ((c % this.ringCols) + this.ringCols) % this.ringCols;
    const out = this.data;
    const base = slot * H;
    for (let y = 0; y < H; y++) {
      let v = 0;
      const j0 = Math.max(-r, -y);
      const j1 = Math.min(r, H - 1 - y);
      for (let j = j0; j <= j1; j++) v += k[j + r] * buf[y + j];
      out[base + y] = v;
    }
    if (!keep) {
      this.pt.fill(0);
      this.diff.fill(0);
    }
    if (!this.allDirty) this.dirty.add(slot);
  }

  /** Write the open column as it stands, so the head shows the newest audio before its column is
   *  complete. Once a frame, before drawing.
   *
   *  Also empties the next column's slot: when the newest sample ends a column, `head()` already
   *  points into the next one, which the shader draws as the newest (FS_COLS), but which has no
   *  sample yet — its slot still holds the column a whole ring earlier, audio from the far side
   *  of the screen, and that showed as a flicker at the right edge. That old column is past
   *  `valid()`, so clearing it costs nothing on screen. */
  flushHead() {
    if (!this.g || this.col < 0) return;
    this.writeColumn(this.col, true);
    const H = this.g.H;
    const next = (this.col + 1) % this.ringCols;
    const base = next * H;
    let stale = false;
    for (let y = 0; y < H && !stale; y++) stale = this.data[base + y] !== 0;
    if (!stale) return;
    this.data.fill(0, base, base + H);
    if (!this.allDirty) this.dirty.add(next);
  }

  /** The slots to upload since the last call — `null` for all of them. */
  takeDirty(): number[] | null {
    if (this.allDirty) {
      this.allDirty = false;
      this.dirty.clear();
      return null;
    }
    const out = [...this.dirty];
    this.dirty.clear();
    return out;
  }

  /** The right edge, in columns (fractional): the newest sample's position, reduced into the ring
   *  so the GPU's float stays precise. */
  head(): number {
    if (!this.g) return 0;
    const h = this.total / this.g.spc;
    const ring = this.ringCols;
    return h - Math.floor(h / ring) * ring;
  }

  /** How many columns back from the head hold data (older ones read as empty). */
  valid(): number {
    if (!this.g) return 0;
    return Math.min(this.ringCols - RING_MARGIN / 2, (this.total - this.builtFrom) / this.g.spc);
  }
}
