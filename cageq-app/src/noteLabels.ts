/**
 * The note names along the top of the spectrum, above the crosses of the fundamentals
 * (peakReadout.ts). The readout row below can't be followed through a melody: it's sorted, so every
 * new note pushes others into another place. Here each note has its own place, and a jump is one name
 * going out and another appearing further along.
 */
import { noteHz, noteName, noteNumber, STEADY_MAX, type PeakEntry } from "./peakReadout";

/** How long a name takes to go out once its note is gone, ms: bridges a short dropout, and leaves a
 *  moment's overlap with the note that follows. */
const FADE_MS = 250;
/** A name stays while the pitch is within this of it, semitones: past the halfway point to the next
 *  one, so that a voice wavering there doesn't make two names alternate. */
const STAY_SEMITONES = 0.7;
/** For how many updates (42.7 ms each) a pitch must have held still to get a new name.
 *
 *  Low down, a kick's falls through a semitone every few updates, to the bass note it merges with on
 *  the curve, and would name each one. A note isn't shown before its second update anyway, so its
 *  name comes about 55 ms late. On a recording with kick and bass, passing names went from 4 to about
 *  1 per second, and the bass notes held for 1/3 s all kept theirs.
 *
 *  High up, hardly anything is a note: what's found there is a cymbal or a voice's overtone, most
 *  often for a tenth of a second. A test tone has its name after half a second.
 *
 *  In between at once, for a voice's vibrato and slides. */
const holdNeeded = (hz: number) => (hz < 130 ? 4 : hz > 2000 ? STEADY_MAX : 0);
/** How much stronger another must be to push out the name it overlaps, dB. */
const KEEP_DB = 6;

type Label = { note: number; level: number; missing: boolean; lastSeen: number; drawn: boolean };
export type PlacedLabel = {
  text: string;
  /** The note's own frequency, not the one measured: a name doesn't move. */
  hz: number;
  /** Centre, in the units of `layout`'s `width`. */
  x: number;
  alpha: number;
};

export class NoteLabels {
  private labels: Label[] = [];

  /** Feed the entries shown now. */
  update(entries: readonly PeakEntry[], now: number): void {
    const left = new Set(this.labels);
    for (const e of entries) {
      if (e.role === "harmonic" || !e.live) continue; // a kept one is on its way out: let its name fade
      const pitch = noteNumber(e.calmHz);
      let best: Label | null = null;
      let dist = STAY_SEMITONES;
      for (const l of left) {
        const d = Math.abs(l.note - pitch);
        if (d <= dist) {
          best = l;
          dist = d;
        }
      }
      if (best) left.delete(best);
      else if (e.steady < holdNeeded(e.hz)) continue;
      else this.labels.push((best = { note: Math.round(pitch), level: 0, missing: false, lastSeen: now, drawn: false }));
      best.level = e.db ?? -Infinity;
      best.missing = e.role === "missing";
      best.lastSeen = now;
    }
    this.labels = this.labels.filter((l) => now - l.lastSeen < FADE_MS);
  }

  /** The names that fit side by side, the sounding and the stronger first. `xOf` places a frequency,
   *  `widthOf` measures a name, `gap` is the least space between two. */
  layout(now: number, width: number, gap: number, xOf: (hz: number) => number, widthOf: (text: string) => number): PlacedLabel[] {
    const rank = (l: Label) => l.level + (l.drawn ? KEEP_DB : 0);
    const order = [...this.labels].sort((a, b) => Number(b.lastSeen === now) - Number(a.lastSeen === now) || rank(b) - rank(a) || a.note - b.note);
    const placed: (PlacedLabel & { half: number })[] = [];
    for (const l of order) {
      const hz = noteHz(l.note);
      const text = l.missing ? `(${noteName(hz)})` : noteName(hz);
      const half = widthOf(text) / 2;
      const x = Math.max(half + gap, Math.min(width - half - gap, xOf(hz)));
      l.drawn = placed.every((p) => Math.abs(p.x - x) >= p.half + half + gap);
      if (l.drawn) placed.push({ text, hz, x, half, alpha: 1 - (now - l.lastSeen) / FADE_MS });
    }
    return placed;
  }

  reset(): void {
    this.labels = [];
  }
}
