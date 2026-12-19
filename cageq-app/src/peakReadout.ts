/**
 * What the spectrum's peak marks and readout show of the harmonic series found (harmonicSeries.ts):
 * the fundamentals, and their harmonics that are louder than the next of those, or while there's room.
 */
import type { CurvePeak, Series } from "./harmonicSeries";
import { follow, PLACE_OCTAVES, PLACE_UPDATES, SAME_OCTAVES, WEAK_DB, type Followed } from "./peakPersist";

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
  /** It has gone and come back at the same place, as a kick does. */
  returned: boolean;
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
/** How much louder than a fundamental a harmonic must be to go before it, dB. Not never: one may well
 *  be a second note, an octave above the bass, and went unmarked beside faint humps that were
 *  fundamentals. */
const HARMONIC_BEHIND_DB = 6;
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
/** A peak `WEAK_DB` under another within WEAK_OCTAVES must have held still for this many updates to be
 *  shown. The slopes of a band of noise ripple, and each ripple is a peak for a moment. Not further
 *  off: a quiet voice over a loud bass went unmarked, as its vibrato never holds still for that long. */
const WEAK_STEADY = 6;
const WEAK_OCTAVES = 1.5;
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
/** Low down, where each tone has its place: while one is off it for at most AWAY_MAX updates, it still
 *  reads as that, and when it's gone, its place is remembered for PLACE_UPDATES. A kick and a bass line
 *  taking turns every 0.2 s were one track sliding to and fro, read as a tone halfway between the two
 *  (54 Hz for 50 and 57). It takes PLACE_ON updates within PLACE_SEMITONES to get one, as a kick's
 *  pitch holds no longer. Higher up, the window is short enough to tell a melody's notes apart. */
const PLACE_ON = 2;
const PLACE_SEMITONES = 0.35;
const AWAY_MAX = 3;
const PLACE_MAX_HZ = 130;
/** How near to a tone come back one still on its way there may be, octaves. */
const ABSORB_OCTAVES = 1 / 10;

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
  /** Where it last held still, for how many updates in all, and for how many it's been elsewhere. */
  place: number | null;
  held: number;
  returned: boolean;
  away: number;
  /** Updates since it ended. It's kept for a while for its place: if its tone comes back, so does it. */
  asleep: number;
};

const octaves = (a: number, b: number) => Math.abs(Math.log2(a / b));

/** What's left of a track that has ended: if it had a place, that. */
const asleep = (t: Track): Track[] =>
  t.place === null
    ? []
    : [{ ...t, hz: t.place, step: 1, fund: 0, harm: 0, lost: 0, isFund: false, isHarm: false, isLost: false, shown: false, missed: t.missed + 2, away: 0, asleep: 1 }];

const steadyFor = (recent: readonly number[], semitones = STEADY_SEMITONES) => {
  let low = Infinity;
  let high = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    low = Math.min(low, recent[i]);
    high = Math.max(high, recent[i]);
    if (12 * Math.log2(high / low) > semitones) return recent.length - 1 - i;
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
  private before: number[] = [];

  /** Feed one update's series (strongest first), the peaks they were made of, and the window's
   *  resolution as `findSeries` takes it; returns the entries to show, ascending by frequency. */
  update(series: readonly Series[], peaks: readonly CurvePeak[], resolutionHz: number): PeakEntry[] {
    const inRange = series.filter((s) => s.total > series[0].total - SERIES_RANGE_DB - KEEP_DB);
    const funds: Item[] = inRange.map((s) => ({ hz: s.hz, db: s.db, total: s.total, n: 1 }));
    const harms: Item[] = inRange.flatMap((s) => s.partials.filter((p) => p.n > 1 && p.onCurve).map((p) => ({ hz: p.hz, db: p.db, total: p.db, n: p.n })));

    const items = [...funds];
    for (const h of harms) if (!items.some((t) => Math.abs(t.hz / h.hz - 1) < 0.01)) items.push(h);
    const loudest = Math.max(...funds.map((f) => f.db ?? -Infinity));

    const strong = (i: Item) => (i.db ?? -Infinity) > loudest - WEAK_DB;
    // A missing fundamental has no level of its own to go by.
    const sure = (i: Item) => i.db === null || strong(i);
    const left = new Set(this.tracks);
    // Not for one just passing by: a kick's pitch falls through the note before it.
    const gone = (t: Track) => t.place !== null && t.missed > 1;
    const stayed = (place: number) => this.before.some((hz) => octaves(hz, place) < PLACE_OCTAVES);
    // First those back at a place they had, whatever is moving towards it now.
    const back = items.map((item) => {
      let best: Track | null = null;
      if (sure(item)) for (const t of left) if (t.place && octaves(t.place, item.hz) < PLACE_OCTAVES && (!gone(t) || stayed(t.place)) && (!best || octaves(t.place, item.hz) < octaves(best.place!, item.hz))) best = t;
      if (best) left.delete(best);
      return best;
    });
    const awake = [...left].filter((t) => !t.asleep && !gone(t));
    this.before = items.filter(sure).map((i) => i.hz);
    const rest = items.filter((_, i) => !back[i]);
    const from = follow(awake, rest.map((i) => ({ hz: i.hz, strong: strong(i) })));
    const of = new Map(rest.map((item, i) => [item, awake[from[i]]]));
    const returned = items.filter((_, i) => back[i]).map((i) => i.hz);
    const next: Track[] = [];
    for (const t of back) if (t && (t.asleep || t.missed > 1)) t.returned = true;
    items.forEach((item, i) => {
      const fund = i < funds.length;
      const t: Track = back[i] ?? of.get(item) ?? { ...item, id: this.nextId++, step: 1, fund: 0, harm: 0, lost: 0, isFund: false, isHarm: false, isLost: false, shown: false, missed: 0, gone: 0, recent: [], recentDb: [], place: null, held: 0, returned: false, away: 0, asleep: 0 };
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
      if (t.asleep) {
        t.asleep = 0;
        // A missing one has to earn it: there's only a guess that the tone is back.
        if (fund && !lost) t.fund = ROLE_ON;
        else if (!fund) t.harm = ROLE_ON;
      }
      next.push(t);
    });
    for (const t of left) {
      if (t.asleep) {
        if (++t.asleep <= PLACE_UPDATES) next.push(t);
        continue;
      }
      // On its way to where another one is back: that's the same tone, so this one is over.
      if ((!t.place || t.away > 0) && returned.some((hz) => octaves(hz, t.hz) < ABSORB_OCTAVES)) {
        next.push(...asleep(t));
        continue;
      }
      // In no series this time. Still there on the curve: nothing is known against it.
      const there = peaks.find((p) => p.onCurve && octaves(p.hz, t.hz) < SAME_OCTAVES);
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
      if (t.asleep) continue;
      if (t.missed === 0) {
        t.recent = [...t.recent, t.hz].slice(-STEADY_MAX);
        if (t.db !== null) t.recentDb = [...t.recentDb, t.db].slice(-STEADY_MAX);
      }
      t.isFund = t.fund >= ROLE_ON || (t.isFund && t.fund > 0);
      t.isHarm = t.harm >= ROLE_ON || (t.isHarm && t.harm > 0);
      t.isLost = t.lost >= MISSING_ON || (t.isLost && t.lost > 0);
    }
    const all = next.flatMap((t) => this.placed(t));
    // Settled where another one had its place: it's that one.
    for (const t of all) {
      if (t.asleep || t.missed || !t.place || t.away) continue;
      const same = all.filter((o) => o !== t && o.place && (o.asleep || o.missed > 1) && octaves(o.place, t.place!) < PLACE_OCTAVES);
      if (!same.length) continue;
      const o = same.reduce((a, b) => (b.held > a.held ? b : a));
      Object.assign(t, { id: o.id, held: t.held + o.held, returned: true });
      for (const s of same) all.splice(all.indexOf(s), 1);
    }
    this.tracks = all;
    return this.pick(MERGED_BINS * resolutionHz);
  }

  /** Keep a track's place up to date, and put it to sleep there when it ends. When it has settled
   *  somewhere else, it's another one, and the one that was here sleeps. */
  private placed(t: Track): Track[] {
    if (t.asleep) return [t];
    if (t.fund <= 0 && t.harm <= 0 && t.lost <= 0) return asleep(t);
    if (t.missed) return [t];
    const still = steadyFor(t.recent, PLACE_SEMITONES);
    const at = 2 ** calm(t.recent.slice(-Math.max(PLACE_ON, still)).map(Math.log2));
    if (t.place && octaves(t.hz, t.place) < PLACE_OCTAVES) {
      t.away = 0;
      t.held++;
      if (still >= PLACE_ON) t.place = at;
      return [t];
    }
    t.away++;
    if (still < PLACE_ON || t.hz > PLACE_MAX_HZ) {
      if (t.away > AWAY_MAX && t.place) {
        const old = asleep(t);
        Object.assign(t, { id: this.nextId++, place: null, held: 0, returned: false });
        return [t, ...old];
      }
      return [t];
    }
    const old = asleep(t);
    if (old.length) t.id = this.nextId++;
    Object.assign(t, { place: at, held: PLACE_ON, returned: false, away: 0 });
    return [t, ...old];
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
    const weak = (t: Track) =>
      !t.shown && !t.isLost && steadyFor(t.recent) < WEAK_STEADY && this.tracks.some((o) => !o.asleep && o.db !== null && level(t) < o.db - WEAK_DB && octaves(o.hz, t.hz) < WEAK_OCTAVES);
    const alone: Track[] = [];
    // By their own level here, not the series': a cross belongs on the top of its cluster. (A missing
    // one has only its series' level.)
    for (const t of funds.sort((a, b) => level(b) + keep(b) - level(a) - keep(a))) {
      if (!weak(t) && t.total + keep(t) > top - SERIES_RANGE_DB && apart(t.hz, alone)) alone.push(t);
    }
    // Harmonics of something only: a missing fundamental takes longer to be believed than they do.
    const harms = alone.length ? this.tracks.filter((t) => t.isHarm && !t.isFund && !t.isLost && !weak(t)) : [];
    const ranked = [
      ...alone.map((t) => ({ t, rank: t.total + keep(t) })),
      ...harms.map((t) => ({ t, rank: (t.db ?? t.total) + keep(t) - HARMONIC_BEHIND_DB })),
    ].sort((a, b) => b.rank - a.rank);
    const listed: Track[] = [];
    for (const { t } of ranked) {
      if (listed.length >= PEAK_COUNT) break;
      if (apart(t.hz, listed) && (alone.includes(t) || !leftover(t, listed))) listed.push(t);
    }
    for (const t of this.tracks) t.shown = listed.includes(t);
    return listed
      .map((t): PeakEntry => {
        // How long it's been about its place counts only for one come back to it: a slow fall takes
        // its place along, and would name every note it passes.
        const steady = Math.max(steadyFor(t.recent), t.returned ? t.held : 0);
        const now = { id: t.id, returned: t.returned, hz: t.hz, calmHz: t.place ?? 2 ** calm(t.recent.map(Math.log2)), live: t.missed === 0, steady: Math.min(STEADY_MAX, steady) };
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
/** One held beside another within this is dropped: it's the same one, found anew. */
const HELD_APART = 1 / 12;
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
 * before held ones, so a new note isn't kept out by the harmonics of the last. Of the low ones that
 * come back, the last to pause counts as live: that's the kick, or the bass note, between two of the
 * other. Not all of them: they kept the notes that were sounding out of a fast metal song's row. */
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
    else if (now - t.lastSeen <= TRACK_HOLD_MS && !entries.some((e) => octaves(e.calmHz, t.calmHz) < HELD_APART)) next.push(t);
  }
  for (const e of free) next.push({ ...e, lastSeen: now });
  const pausing = next.filter((t) => t.lastSeen !== now && t.returned).sort((a, b) => b.lastSeen - a.lastSeen)[0];
  const rank = (t: TrackedPeak) => (t.role === "harmonic" ? 2 : 0) + (t.lastSeen === now || t === pausing ? 0 : 1);
  return next
    .sort((a, b) => rank(a) - rank(b) || (b.db ?? 0) - (a.db ?? 0))
    .slice(0, PEAK_COUNT)
    .sort((a, b) => a.calmHz - b.calmHz);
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
