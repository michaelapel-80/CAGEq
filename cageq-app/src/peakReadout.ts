/**
 * What the spectrum's peak marks and readout show of the harmonic series found (harmonicSeries.ts):
 * the fundamentals first, then, while there's room, their loudest harmonics.
 */
import type { CurvePeak, Series } from "./harmonicSeries";
import { follow, SAME_OCTAVES, WEAK_DB, type Followed } from "./peakPersist";

/** Marks and readout places. */
export const PEAK_COUNT = 5;

export type Role = "fundamental" | "harmonic" | "missing";
export type PeakEntry = {
  /** The same from update to update while it's the same peak, however far that has moved. */
  id: number;
  /** Where its peak is now: for the cross, which rides on the curve. */
  hz: number;
  /** Null for a missing fundamental: it has no level of its own. */
  db: number | null;
  /** The same to be read, as a number or a note: without the jitter of a narrow band of noise, which
   *  wanders over a semitone or two with every update (`calm`). */
  calmHz: number;
  calmDb: number | null;
  role: Role;
  /** Which harmonic it is (1 for a fundamental). */
  n: number;
  /** Found in this update, not just kept from an earlier one. */
  live: boolean;
  /** For how many updates (42.7 ms each) its pitch has held still, at most STEADY_MAX. */
  steady: number;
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
/** A peak `WEAK_DB` under the loudest must have held still for this many updates to be shown. The
 *  slopes of a band of noise ripple, and each ripple is a peak for a moment. */
const WEAK_STEADY = 6;
/** Updates `calm` averages over. */
const CALM_UPDATES = 8;
/** How far a pitch may wander and still hold still, semitones, and how far back that's followed,
 *  updates. */
const STEADY_SEMITONES = 0.5;
export const STEADY_MAX = 12;
/** Two tones closer than this many times the window's resolution are one peak on the curve, so of two
 *  this close only the one found last is shown: the other's cross would sit on its slope. Typical for
 *  a kick: the bass note before it is kept, the kick 5 to 10 Hz above it is too far to be the same
 *  peak, and there were two crosses on one hump (6% of the time in a pop song). The note is almost
 *  always over by then, and if it isn't, it's shown again once it's found. */
const MERGED_BINS = 3.5;

type Item = { hz: number; db: number | null; total: number; n: number };
type Track = Item & Followed & {
  id: number;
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
  /** Updates since it last had a peak of its own: also counts while it's a missing fundamental. */
  gone: number;
  /** Its frequency, and level, in the last STEADY_MAX updates it was found in. */
  recent: number[];
  recentDb: number[];
};

const steadyFor = (recent: readonly number[]) => {
  let low = Infinity;
  let high = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    low = Math.min(low, recent[i]);
    high = Math.max(high, recent[i]);
    if (12 * Math.log2(high / low) > STEADY_SEMITONES) return recent.length - 1 - i;
  }
  return recent.length;
};

/** The last of `recent`, or their average if they only go back and forth: noise, or a vibrato. What
 *  moves one way (a slide, a kick's fall, a note dying away) isn't held back. */
const calm = (recent: readonly number[]) => {
  const r = recent.slice(-CALM_UPDATES);
  const last = r[r.length - 1];
  let path = 0;
  for (let i = 1; i < r.length; i++) path += Math.abs(r[i] - r[i - 1]);
  if (path === 0) return last;
  const oneWay = Math.min(1, Math.max(0, (Math.abs(last - r[0]) / path - 0.4) / 0.4));
  return oneWay * last + (1 - oneWay) * (r.reduce((sum, v) => sum + v, 0) / r.length);
};

const apart = (hz: number, from: readonly { hz: number }[]) => from.every((e) => Math.abs(Math.log2(e.hz / hz)) >= MIN_SPACING);

/**
 * Picks the entries to show, steadily. In a full mix the same peak is sorted into one series now and
 * another 43 ms later, a fundamental, then a harmonic, then nothing, while it stands there on the
 * curve unchanged. So what a peak is gets decided over several updates, and an entry once shown
 * keeps its place unless another is clearly stronger.
 */
export class EntryMemory {
  private tracks: Track[] = [];
  private nextId = 0;

  /** Feed one update's series (strongest first), the peaks they were made of, and the window's
   *  resolution as `findSeries` takes it; returns the entries to show, ascending by frequency. */
  update(series: readonly Series[], peaks: readonly CurvePeak[], resolutionHz: number): PeakEntry[] {
    const inRange = series.filter((s) => s.total > series[0].total - SERIES_RANGE_DB - KEEP_DB);
    const funds: Item[] = inRange.map((s) => ({ hz: s.hz, db: s.db, total: s.total, n: 1 }));
    const harms: Item[] = inRange.flatMap((s) => s.partials.filter((p) => p.n > 1 && p.onCurve).map((p) => ({ hz: p.hz, db: p.db, total: p.db, n: p.n })));

    const items = [...funds];
    for (const h of harms) if (!items.some((t) => Math.abs(t.hz / h.hz - 1) < 0.01)) items.push(h);
    const loudest = Math.max(...funds.map((f) => f.db ?? -Infinity));

    const from = follow(this.tracks, items.map((i) => ({ hz: i.hz, strong: (i.db ?? -Infinity) > loudest - WEAK_DB })));
    const left = new Set(this.tracks);
    const next: Track[] = [];
    items.forEach((item, i) => {
      const fund = i < funds.length;
      const t: Track = this.tracks[from[i]] ?? { ...item, id: this.nextId++, step: 1, fund: 0, harm: 0, lost: 0, isFund: false, isHarm: false, isLost: false, shown: false, missed: 0, gone: 0, recent: [], recentDb: [] };
      left.delete(t);
      const step = t.missed ? 1 : item.hz / t.hz;
      const lost = item.db === null;
      // A lost one keeps its last level, and one shown as a harmonic still its number while it's
      // found to be a fundamental.
      Object.assign(t, item, { db: item.db ?? t.db, n: fund ? t.n : item.n, step, missed: 0, gone: lost ? t.gone + 1 : 0 });
      t.fund = fund && !lost ? Math.min(ROLE_MAX, t.fund + 1) : Math.max(0, t.fund - 1);
      t.harm = fund ? Math.max(0, t.harm - 1) : Math.min(ROLE_MAX, t.harm + 1);
      // Not straight to 0: if its peak comes back, the one role lasts till the other is there.
      t.lost = lost ? Math.min(MISSING_ON, t.lost + 1) : Math.max(0, t.lost - 2);
      next.push(t);
    });
    for (const t of left) {
      // In no series this time. Still there on the curve: nothing is known against it.
      const there = peaks.find((p) => p.onCurve && Math.abs(Math.log2(p.hz / t.hz)) < SAME_OCTAVES);
      t.step = 1;
      if (there) {
        t.hz = there.hz;
        t.db = there.db;
      } else {
        t.fund = Math.max(0, t.fund - 1);
        t.harm = Math.max(0, t.harm - 1);
      }
      t.lost = Math.max(0, t.lost - 2);
      t.missed = there ? 0 : t.missed + 1;
      t.gone = there ? 0 : t.gone + 1;
      next.push(t);
    }
    for (const t of next) {
      if (t.missed === 0) {
        t.recent = [...t.recent, t.hz].slice(-STEADY_MAX);
        if (t.db !== null) t.recentDb = [...t.recentDb, t.db].slice(-STEADY_MAX);
      }
      t.isFund = t.fund >= ROLE_ON || (t.isFund && t.fund > 0);
      t.isHarm = t.harm >= ROLE_ON || (t.isHarm && t.harm > 0);
      t.isLost = t.lost >= MISSING_ON || (t.isLost && t.lost > 0);
    }
    this.tracks = next.filter((t) => t.fund > 0 || t.harm > 0 || t.lost > 0);
    return this.pick(MERGED_BINS * resolutionHz);
  }

  private pick(mergedHz: number): PeakEntry[] {
    const keep = (t: Track) => (!t.shown ? 0 : t.isFund || t.isLost ? KEEP_DB : KEEP_HARMONIC_DB);
    // Or, too close to be listed both, the note before it, whose overtones are still in the window: it
    // would pass for one that's missing its fundamental, and keep the next one out. (Unless it has
    // been missing for long enough to count as that.)
    const leftover = (t: Track, from: readonly Track[]) =>
      from.some((o) => (o.missed < t.missed && Math.abs(o.hz - t.hz) < mergedHz) || (o.gone === 0 && t.gone > 0 && !t.isLost && !apart(t.hz, [o])));
    const found = this.tracks.filter((t) => t.isFund || t.isLost);
    const funds = found.filter((t) => !leftover(t, found));
    const level = (t: Track) => (t.isFund ? (t.db ?? t.total) : t.total);
    const top = Math.max(...funds.map((t) => t.total));
    const loudest = Math.max(...funds.map(level));
    const weak = (t: Track) => !t.shown && !t.isLost && level(t) < loudest - WEAK_DB && steadyFor(t.recent) < WEAK_STEADY;
    const alone: Track[] = [];
    // By their own level here, not the series': a cross belongs on the top of its cluster. (A missing
    // one has only its series' level.)
    for (const t of funds.sort((a, b) => level(b) + keep(b) - level(a) - keep(a))) {
      if (!weak(t) && t.total + keep(t) > top - SERIES_RANGE_DB && apart(t.hz, alone)) alone.push(t);
    }
    const listed = alone.sort((a, b) => b.total + keep(b) - a.total - keep(a)).slice(0, PEAK_COUNT);
    const harms = this.tracks.filter((t) => t.isHarm && !t.isFund && !t.isLost).sort((a, b) => (b.db ?? 0) + keep(b) - (a.db ?? 0) - keep(a));
    for (const t of harms) {
      if (listed.length >= PEAK_COUNT) break;
      if (listed.length && !weak(t) && apart(t.hz, listed) && !leftover(t, listed)) listed.push(t);
    }
    for (const t of this.tracks) t.shown = listed.includes(t);
    return listed
      .map((t): PeakEntry => {
        const now = { id: t.id, hz: t.hz, calmHz: 2 ** calm(t.recent.map(Math.log2)), live: t.missed === 0, steady: steadyFor(t.recent) };
        if (!t.isFund && t.isLost) return { ...now, db: null, calmDb: null, role: "missing", n: 1 };
        const level = { db: t.db, calmDb: t.recentDb.length ? calm(t.recentDb) : t.db };
        return t.isFund ? { ...now, ...level, role: "fundamental", n: 1 } : { ...now, ...level, role: "harmonic", n: t.n };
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
  const known = new Set(tracked.map((t) => t.id));
  const next: TrackedPeak[] = [];
  for (const t of tracked) {
    let best = free.findIndex((e) => e.id === t.id);
    let dist = TRACK_MATCH_OCTAVES;
    if (best < 0) free.forEach((e, i) => {
      if (known.has(e.id)) return; // another one's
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
