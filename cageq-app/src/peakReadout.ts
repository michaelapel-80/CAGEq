/**
 * What the spectrum's peak marks and readout show of the harmonic series found (harmonicSeries.ts):
 * the fundamentals first, then, while there's room, their loudest harmonics.
 */
import type { Series } from "./harmonicSeries";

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
};

/** A series this far under the strongest isn't listed, dB. */
const SERIES_RANGE_DB = 30;
/** Entries closer than this (octaves) are one: the loudest is listed. A ringing or beating tone is a
 *  cluster of peaks a few Hz apart, and a note an octave up shares its harmonics with the lower one.
 *  Notes a whole tone apart (1/6) are still told apart. */
const MIN_SPACING = 1 / 8;

/** The entries to show, ascending by frequency. `series` strongest first. */
export function pickEntries(series: readonly Series[]): PeakEntry[] {
  if (!series.length) return [];
  const apart = (hz: number, from: readonly { hz: number }[]) => from.every((e) => Math.abs(Math.log2(e.hz / hz)) >= MIN_SPACING);
  const alone: Series[] = [];
  // By their own level here, not the series': a cross belongs on the top of its cluster. (A missing
  // one has only its series' level.)
  for (const s of [...series].sort((a, b) => (b.db ?? b.total) - (a.db ?? a.total))) {
    if (s.total > series[0].total - SERIES_RANGE_DB && apart(s.hz, alone)) alone.push(s);
  }
  const listed = alone.sort((a, b) => b.total - a.total).slice(0, PEAK_COUNT);
  const out: PeakEntry[] = listed.map((s) => ({ hz: s.hz, db: s.db, role: s.db === null ? "missing" : "fundamental", n: 1 }));
  const harmonics = listed.flatMap((s) => s.partials.filter((p) => p.n > 1 && p.onCurve)).sort((a, b) => b.db - a.db);
  for (const h of harmonics) {
    if (out.length >= PEAK_COUNT) break;
    if (apart(h.hz, out)) out.push({ hz: h.hz, db: h.db, role: "harmonic", n: h.n });
  }
  return out.sort((a, b) => a.hz - b.hz);
}

/** Updates (42.7 ms each, see peakPersist.ts) a changed role must hold before it's shown, and a
 *  missing fundamental before it appears at all: the peaks themselves have lasted by the time
 *  they get here, but what they add up to can still flip for a single update. */
const ROLE_UPDATES = 3;
const ROLE_MATCH_OCTAVES = 1 / 24;

/** Steadies the entries' roles from update to update. */
export class RoleMemory {
  private past: { shown: PeakEntry; next: Role; count: number; visible: boolean }[] = [];

  update(entries: readonly PeakEntry[]): PeakEntry[] {
    const past = [...this.past];
    this.past = entries.map((e) => {
      let best = -1;
      let dist = ROLE_MATCH_OCTAVES;
      past.forEach((p, i) => {
        const d = Math.abs(Math.log2(p.shown.hz / e.hz));
        if (d < dist) {
          best = i;
          dist = d;
        }
      });
      const was = best >= 0 ? past.splice(best, 1)[0] : null;
      const same = was !== null && was.next === e.role;
      const count = same ? was.count + 1 : 1;
      const visible = (was?.visible ?? false) || e.role !== "missing" || count >= ROLE_UPDATES;
      // Between a real peak and none there's nothing to hold on to: the level comes or goes.
      const hold = was !== null && was.visible && was.shown.role !== e.role && count < ROLE_UPDATES && e.db !== null && was.shown.db !== null;
      const shown = hold ? { ...e, role: was.shown.role, n: was.shown.n } : e;
      return { shown, next: e.role, count, visible };
    });
    return this.past.filter((p) => p.visible).map((p) => p.shown);
  }

  reset(): void {
    this.past = [];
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

/** The nearest note, equal-tempered at A4 = 440 Hz: "A2", "F♯4". International names (B, not the
 *  German H), as music software shows them. */
export function noteName(hz: number): string {
  const m = Math.round(69 + 12 * Math.log2(hz / 440));
  return `${NOTES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}
