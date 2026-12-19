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
/** How far a candidate may be from a track's last frequency and still continue it: 1/24 octave, but
 *  at least `PERSIST_MATCH_MIN_HZ`, as a kick's pitch falls by several Hz between updates (with 3 Hz
 *  here, a pop song's kick went unmarked half the time) and a low peak's refined frequency wanders. */
export const PERSIST_MATCH_OCTAVES = 1 / 24;
export const PERSIST_MATCH_MIN_HZ = 8;

type Track = { hz: number; seen: number; missed: number };

export class PeakPersistence {
  private tracks: Track[] = [];

  /** Feed one update's candidates; returns those that have now been found in `PERSIST_UPDATES`
   *  updates, in the order given. */
  update(candidates: readonly Peak[]): Peak[] {
    const claimed = new Array<boolean>(this.tracks.length).fill(false);
    const next: Track[] = [];
    const out: Peak[] = [];
    // Loudest first, as given, so the louder of two candidates near one track continues it.
    for (const c of candidates) {
      const tol = Math.max(c.hz * (2 ** PERSIST_MATCH_OCTAVES - 1), PERSIST_MATCH_MIN_HZ);
      let best = -1;
      let bestDist = tol;
      for (let k = 0; k < this.tracks.length; k++) {
        if (claimed[k]) continue;
        const d = Math.abs(this.tracks[k].hz - c.hz);
        if (d <= bestDist) {
          best = k;
          bestDist = d;
        }
      }
      const seen = best >= 0 ? this.tracks[best].seen + 1 : 1;
      if (best >= 0) claimed[best] = true;
      next.push({ hz: c.hz, seen, missed: 0 });
      if (seen >= PERSIST_UPDATES) out.push(c);
    }
    for (let k = 0; k < this.tracks.length; k++) {
      const t = this.tracks[k];
      if (!claimed[k] && t.missed < PERSIST_MISS_GRACE) next.push({ hz: t.hz, seen: t.seen, missed: t.missed + 1 });
    }
    this.tracks = next;
    return out;
  }

  /** Forget everything (signal lost). */
  reset(): void {
    this.tracks = [];
  }
}
