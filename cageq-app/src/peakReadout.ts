/**
 * What the spectrum's peak marks and readout show of the harmonic series found (harmonicSeries.ts):
 * the fundamentals first, then, while there's room, their loudest harmonics.
 */
import type { CurvePeak, Series } from "./harmonicSeries";

/** Marks and readout places. */
export const PEAK_COUNT = 5;

export type Role = "fundamental" | "harmonic" | "missing";
export type PeakEntry = {
  hz: number;
  /** Null for a missing fundamental: it has no level of its own. */
  db: number | null;
  role: Role;
  /** Which harmonic it is (1 for a fundamental). */
  n: number;
  /** Found in this update, not just kept from an earlier one. */
  live: boolean;
  /** Its pitch has held still for the last few updates: a note, not a kick on its way down. */
  steady: boolean;
};

/** A series this far under the strongest isn't listed, dB. */
const SERIES_RANGE_DB = 30;
/** Entries closer than this (octaves) are one: the loudest is listed. A ringing or beating tone is a
 *  cluster of peaks a few Hz apart, and a note an octave up shares its harmonics with the lower one.
 *  Notes a whole tone apart (1/6) are still told apart. */
const MIN_SPACING = 1 / 8;
/** How much stronger another must be to take a shown entry's place, dB: a fundamental, where a full
 *  mix has many of similar strength, and a harmonic, where it only needs to settle equal ones (a
 *  pulse train's), so that a steady tone always lists its loudest. */
const KEEP_DB = 10;
const KEEP_HARMONIC_DB = 1;
/** Updates (42.7 ms each, see peakPersist.ts) a peak must have been a fundamental, or a harmonic, to
 *  be shown as one, and the most it can save up: how long it's still shown once it no longer is. On
 *  top of the one update before it counts as a peak at all, so a blip of two never shows. */
const ROLE_ON = 2;
const ROLE_MAX = 7;
/** Updates a fundamental must have been missing for it to be shown as that. Long, as it's a guess, and
 *  mostly a wrong one at first: in a mix, a sung note's own peak keeps dropping out for a moment
 *  while its harmonics go on. Till then such a note stays the fundamental it was, which is why it's
 *  the same number: the one takes over where the other ends. */
const MISSING_ON = ROLE_MAX;
/** How far a peak may move between two updates and still be the same one: octaves, but at least
 *  some Hz, for a kick's falling pitch. */
const SAME_OCTAVES = 1 / 24;
const SAME_MIN_HZ = 8;
/** Over how many updates a pitch must stay within how many semitones to be `steady`. 4 are 130 ms
 *  from first to last, but a note isn't shown before its second anyway, so its name comes about
 *  55 ms late. On a recording with kick and bass this took the names a kick's fall passes through
 *  from 4 to about 1 per second, and the bass notes held for 1/3 s all kept theirs. */
const STEADY_UPDATES = 4;
const STEADY_SEMITONES = 0.5;
/** Two tones closer than this many times the window's resolution are one peak on the curve, so of two
 *  this close only the one found last is shown: the other's cross would sit on its slope. Typical for
 *  a kick: the bass note before it is kept, the kick 5 to 10 Hz above it is too far to be the same
 *  peak, and there were two crosses on one hump (6% of the time in a pop song). The note is almost
 *  always over by then, and if it isn't, it's shown again once it's found. */
const MERGED_BINS = 3.5;

type Item = { hz: number; db: number | null; total: number; n: number };
type Track = Item & {
  /** How firmly it's a fundamental / a harmonic (0 to ROLE_MAX) / a missing fundamental (0 to
   *  MISSING_ON), and whether it counts as one. */
  fund: number;
  harm: number;
  lost: number;
  isFund: boolean;
  isHarm: boolean;
  isLost: boolean;
  shown: boolean;
  /** Updates since it was last found: 0 is live. */
  missed: number;
  /** Its frequency in the last STEADY_UPDATES updates. */
  recent: number[];
};

const isSteady = (recent: readonly number[]) => recent.length >= STEADY_UPDATES && 12 * Math.log2(Math.max(...recent) / Math.min(...recent)) <= STEADY_SEMITONES;

const apart = (hz: number, from: readonly { hz: number }[]) => from.every((e) => Math.abs(Math.log2(e.hz / hz)) >= MIN_SPACING);

/**
 * Picks the entries to show, steadily. In a full mix the same peak is sorted into one series now and
 * another 43 ms later, a fundamental, then a harmonic, then nothing, while it stands there on the
 * curve unchanged. So what a peak is gets decided over several updates, and an entry once shown
 * keeps its place unless another is clearly stronger.
 */
export class EntryMemory {
  private tracks: Track[] = [];

  /** Feed one update's series (strongest first), the peaks they were made of, and the window's
   *  resolution as `findSeries` takes it; returns the entries to show, ascending by frequency. */
  update(series: readonly Series[], peaks: readonly CurvePeak[], resolutionHz: number): PeakEntry[] {
    const inRange = series.filter((s) => s.total > series[0].total - SERIES_RANGE_DB - KEEP_DB);
    const funds: Item[] = inRange.map((s) => ({ hz: s.hz, db: s.db, total: s.total, n: 1 }));
    const harms: Item[] = inRange.flatMap((s) => s.partials.filter((p) => p.n > 1 && p.onCurve).map((p) => ({ hz: p.hz, db: p.db, total: p.db, n: p.n })));

    const left = new Set(this.tracks);
    const claim = (hz: number) => {
      let best: Track | null = null;
      let dist = Math.max(hz * (2 ** SAME_OCTAVES - 1), SAME_MIN_HZ);
      for (const t of left) {
        const d = Math.abs(t.hz - hz);
        if (d <= dist) {
          best = t;
          dist = d;
        }
      }
      if (best) left.delete(best);
      return best;
    };
    const next: Track[] = [];
    const feed = (item: Item, fund: boolean) => {
      const t = claim(item.hz) ?? { ...item, fund: 0, harm: 0, lost: 0, isFund: false, isHarm: false, isLost: false, shown: false, missed: 0, recent: [] };
      const lost = item.db === null;
      // A lost one keeps its last level, and one shown as a harmonic still its number while it's
      // found to be a fundamental.
      Object.assign(t, item, { db: item.db ?? t.db, n: fund ? t.n : item.n, missed: 0 });
      t.fund = fund && !lost ? Math.min(ROLE_MAX, t.fund + 1) : Math.max(0, t.fund - 1);
      t.harm = fund ? Math.max(0, t.harm - 1) : Math.min(ROLE_MAX, t.harm + 1);
      // Not straight to 0: if its peak comes back, the one role lasts till the other is there.
      t.lost = lost ? Math.min(MISSING_ON, t.lost + 1) : Math.max(0, t.lost - 2);
      next.push(t);
    };
    for (const f of funds) feed(f, true);
    for (const h of harms) if (!next.some((t) => Math.abs(t.hz / h.hz - 1) < 0.01)) feed(h, false);
    for (const t of left) {
      // In no series this time. Still there on the curve: nothing is known against it.
      const there = peaks.find((p) => p.onCurve && Math.abs(Math.log2(p.hz / t.hz)) < SAME_OCTAVES);
      if (there) {
        t.hz = there.hz;
        t.db = there.db;
      } else {
        t.fund = Math.max(0, t.fund - 1);
        t.harm = Math.max(0, t.harm - 1);
      }
      t.lost = Math.max(0, t.lost - 2);
      t.missed = there ? 0 : t.missed + 1;
      next.push(t);
    }
    for (const t of next) {
      t.recent = [...t.recent, t.hz].slice(-STEADY_UPDATES);
      t.isFund = t.fund >= ROLE_ON || (t.isFund && t.fund > 0);
      t.isHarm = t.harm >= ROLE_ON || (t.isHarm && t.harm > 0);
      t.isLost = t.lost >= MISSING_ON || (t.isLost && t.lost > 0);
    }
    this.tracks = next.filter((t) => t.fund > 0 || t.harm > 0 || t.lost > 0);
    return this.pick(MERGED_BINS * resolutionHz);
  }

  private pick(mergedHz: number): PeakEntry[] {
    const keep = (t: Track) => (!t.shown ? 0 : t.isFund || t.isLost ? KEEP_DB : KEEP_HARMONIC_DB);
    const leftover = (t: Track, from: readonly Track[]) => from.some((o) => o.missed < t.missed && Math.abs(o.hz - t.hz) < mergedHz);
    const found = this.tracks.filter((t) => t.isFund || t.isLost);
    const funds = found.filter((t) => !leftover(t, found));
    const level = (t: Track) => (t.isFund ? (t.db ?? t.total) : t.total);
    const top = Math.max(...funds.map((t) => t.total));
    const alone: Track[] = [];
    // By their own level here, not the series': a cross belongs on the top of its cluster. (A missing
    // one has only its series' level.)
    for (const t of funds.sort((a, b) => level(b) + keep(b) - level(a) - keep(a))) {
      if (t.total + keep(t) > top - SERIES_RANGE_DB && apart(t.hz, alone)) alone.push(t);
    }
    const listed = alone.sort((a, b) => b.total + keep(b) - a.total - keep(a)).slice(0, PEAK_COUNT);
    const harms = this.tracks.filter((t) => t.isHarm && !t.isFund && !t.isLost).sort((a, b) => (b.db ?? 0) + keep(b) - (a.db ?? 0) - keep(a));
    for (const t of harms) {
      if (listed.length >= PEAK_COUNT) break;
      if (listed.length && apart(t.hz, listed) && !leftover(t, listed)) listed.push(t);
    }
    for (const t of this.tracks) t.shown = listed.includes(t);
    return listed
      .map((t): PeakEntry => {
        const now = { hz: t.hz, live: t.missed === 0, steady: isSteady(t.recent) };
        if (t.isFund) return { ...now, db: t.db, role: "fundamental", n: 1 };
        return t.isLost ? { ...now, db: null, role: "missing", n: 1 } : { ...now, db: t.db, role: "harmonic", n: t.n };
      })
      .sort((a, b) => a.hz - b.hz);
  }

  reset(): void {
    this.tracks = [];
  }
}

/** An entry's identity across readout ticks: when it last matched something live. */
export type TrackedPeak = PeakEntry & { lastSeen: number };

/** How close (octaves) an entry must be to a tracked one's last frequency to be the same peak,
 *  still there. Loose enough for a glide or vibrato between two ticks. */
const TRACK_MATCH_OCTAVES = 0.125;
/** How long a tracked peak outlives its last match: long enough to bridge an ordinary flicker at a
 *  detection threshold, short enough that a peak genuinely gone stops being reported promptly. In
 *  the neighbourhood of cageq-monitor's `PEAK_HOLD` (350 ms), for a consistent feel. */
export const TRACK_HOLD_MS = 400;

/** Update `tracked` with this tick's `entries`; returns what the readout shows, ascending by
 *  frequency, at most `PEAK_COUNT`.
 *
 * The readout used to map chip `j` straight to the `j`th peak, so one flickering peak made every
 * other chip's content jump. Now a peak nothing matches stays, at its last level, for
 * `TRACK_HOLD_MS`, and its neighbours don't move for it. Sorted by frequency rather than pinned to
 * a chip, so the row reads like the axis above it (tried pinned first: harder to follow).
 *
 * When there's more than fits, fundamentals stay before harmonics and, among each, live ones
 * before held ones, so a new note isn't kept out by the harmonics of the last. */
export function trackPeaks(tracked: readonly TrackedPeak[], entries: readonly PeakEntry[], now: number): TrackedPeak[] {
  const free = [...entries];
  const next: TrackedPeak[] = [];
  for (const t of tracked) {
    let best = -1;
    let dist = TRACK_MATCH_OCTAVES;
    free.forEach((e, i) => {
      const d = Math.abs(Math.log2(e.hz / t.hz));
      if (d < dist) {
        best = i;
        dist = d;
      }
    });
    if (best >= 0) next.push({ ...free.splice(best, 1)[0], lastSeen: now });
    else if (now - t.lastSeen <= TRACK_HOLD_MS) next.push(t);
  }
  for (const e of free) next.push({ ...e, lastSeen: now });
  const rank = (t: TrackedPeak) => (t.role === "harmonic" ? 2 : 0) + (t.lastSeen === now ? 0 : 1);
  return next
    .sort((a, b) => rank(a) - rank(b) || (b.db ?? 0) - (a.db ?? 0))
    .slice(0, PEAK_COUNT)
    .sort((a, b) => a.hz - b.hz);
}

const NOTES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];

/** The pitch in semitones, equal-tempered at A4 = 440 Hz = 69 (MIDI's numbering), and back. */
export const noteNumber = (hz: number) => 69 + 12 * Math.log2(hz / 440);
export const noteHz = (note: number) => 440 * 2 ** ((note - 69) / 12);

/** The nearest note: "A2", "F♯4". International names (B, not the
 *  German H), as music software shows them. */
export function noteName(hz: number): string {
  const m = Math.round(noteNumber(hz));
  return `${NOTES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}
