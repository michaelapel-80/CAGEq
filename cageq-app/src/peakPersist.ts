/**
 * Which of the backend's peak candidates (`SpectrumData.peak_candidates`, cageq-monitor's
 * `peak_candidates`) have lasted long enough to be shown as peaks.
 *
 * The backend finds peaks in each spectrum update on its own, with no memory. Something that is
 * there for only one or two updates (a kick's tail, a moment of sub-bass) still clears its
 * prominence test and got a cross and a readout entry at full level, while the trace, which fades
 * over time, barely showed it: a cross over nothing. A candidate now has to be found in
 * `PERSIST_UPDATES` updates first, matched from update to update by frequency, and only those
 * take part in the pick. What it's then shown as has to hold too (`ROLE_ON` in peakReadout.ts), so
 * altogether a peak shows from its third update.
 *
 * Counted in updates, not milliseconds: the spectrum steps every 42.7 ms at every window size and
 * sample rate (cageq-monitor's `fft_hop`), so that is about 85 ms after the first.
 */

export type Peak = { hz: number; db: number };

/** Updates a candidate must be found in before it counts as a peak (the first included). */
export const PERSIST_UPDATES = 2;
/** Updates a track may be missing in a row and still continue: a real peak near a threshold
 *  (prominence, the range gate) can drop out for one update without anything having changed, and
 *  having to earn its place again would make its cross blink for ~130 ms. */
export const PERSIST_MISS_GRACE = 2;
/** How far a peak may move from one update to the next and still be the same one: 1/24 octave, but at
 *  least some Hz, as a kick's pitch falls by several Hz between updates (with 3 Hz here, a pop song's
 *  kick went unmarked half the time) and a low peak's refined frequency wanders. */
export const SAME_OCTAVES = 1 / 24;
const SAME_MIN_HZ = 8;
/** The same for a strong one that nothing else continues: a narrow band of noise (the tunable tone's is a
 *  semitone wide) is a few spikes, and which is the highest changes with every update. Each jump made a
 *  new peak, with the old one's mark frozen beside it till it ran out. */
const SAME_STRONG_OCTAVES = 1 / 10;
/** A peak this far under the loudest, dB, isn't strong. */
export const WEAK_DB = 15;

/** A peak followed from update to update: where it was last, and how far it moved to get there, as a
 *  ratio (1 when not known). */
export type Followed = { hz: number; step: number };

/**
 * Which of `tracks` each of `peaks` continues (its index, or -1), each track at most once; the peaks
 * first in the list choose first. The nearest one close by, or else, for a strong peak, the nearest
 * within reach of one that jumps, or that keeps on moving at its pace: a sweep over the whole range in
 * 8 s is too fast for the first from about 200 Hz up, and was lost there.
 */
export function follow(tracks: readonly Followed[], peaks: readonly { hz: number; strong: boolean }[]): number[] {
  const free = tracks.map(() => true);
  const out = peaks.map(() => -1);
  const pass = (i: number, at: (t: Followed) => number, octaves: number) => {
    const { hz } = peaks[i];
    let dist = Math.max(hz * (2 ** octaves - 1), SAME_MIN_HZ);
    let best = -1;
    tracks.forEach((t, k) => {
      const d = Math.abs(at(t) - hz);
      if (free[k] && d <= dist) {
        best = k;
        dist = d;
      }
    });
    if (best >= 0) free[best] = false;
    out[i] = best;
  };
  peaks.forEach((_, i) => pass(i, (t) => t.hz, SAME_OCTAVES));
  peaks.forEach((p, i) => {
    if (out[i] < 0 && p.strong) pass(i, (t) => t.hz * t.step, SAME_OCTAVES);
    if (out[i] < 0 && p.strong) pass(i, (t) => t.hz, SAME_STRONG_OCTAVES);
  });
  return out;
}

/** How far from a tone's place one counts as the same tone come back, octaves, and how long that's
 *  remembered, updates (about 1 s). */
export const PLACE_OCTAVES = 1 / 18;
export const PLACE_UPDATES = 24;

type Track = Followed & { seen: number; missed: number };

export class PeakPersistence {
  private tracks: Track[] = [];
  /** Where a peak has lasted lately: one coming back there needn't wait. */
  private places: { hz: number; age: number }[] = [];

  /** Feed one update's candidates; returns those that have now been found in `PERSIST_UPDATES`
   *  updates, in the order given. */
  update(candidates: readonly Peak[]): Peak[] {
    const claimed = new Array<boolean>(this.tracks.length).fill(false);
    const next: Track[] = [];
    const out: Peak[] = [];
    // Loudest first, as given, so the louder of two candidates near one track continues it.
    const from = follow(this.tracks, candidates.map((c) => ({ hz: c.hz, strong: c.db > candidates[0].db - WEAK_DB })));
    candidates.forEach((c, i) => {
      const t = from[i] >= 0 ? this.tracks[from[i]] : null;
      if (t) claimed[from[i]] = true;
      const seen = (t?.seen ?? 0) + 1;
      next.push({ hz: c.hz, step: t && !t.missed ? c.hz / t.hz : 1, seen, missed: 0 });
      const known = (p: { hz: number }) => Math.abs(Math.log2(p.hz / c.hz)) < PLACE_OCTAVES;
      if (seen >= PERSIST_UPDATES || (c.db > candidates[0].db - WEAK_DB && this.places.some(known))) out.push(c);
      if (seen > PERSIST_UPDATES) this.places = [...this.places.filter((p) => !known(p)), { hz: c.hz, age: 0 }];
    });
    for (let k = 0; k < this.tracks.length; k++) {
      const t = this.tracks[k];
      if (!claimed[k] && t.missed < PERSIST_MISS_GRACE) next.push({ ...t, step: 1, missed: t.missed + 1 });
    }
    this.places = this.places.filter((p) => ++p.age <= PLACE_UPDATES);
    this.tracks = next;
    return out;
  }

  /** Forget everything (signal lost). */
  reset(): void {
    this.tracks = [];
    this.places = [];
  }
}
