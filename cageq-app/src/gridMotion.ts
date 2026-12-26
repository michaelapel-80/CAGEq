import { useLayoutEffect, useRef, type RefObject } from "react";
import type { ToneBand } from "./ToneGrid";

/**
 * The band grid's motion: when an edit re-sorts, adds or removes a band, the columns slide from where
 * they were instead of jumping, and the band it was about is lifted over the others and outlined, so
 * that the eye can follow it.
 *
 * Only for a single band's change. Another stage or slot, a loaded preset: the same columns now show
 * other bands, and sliding those around would mean nothing.
 */
type Shown = { doc: string; filters: ToneBand[]; order: number[]; edited: number | null };
export type GridMove = {
  /** Each column's place before, by its place now; null for the added one. */
  from: (number | null)[];
  /** The band it was about (its storage index), if it's still there and has moved or is new. */
  subject: number | null;
};

/** What changed between two renders, and what of it to show. The bands not edited keep their object
 *  (App's edits only replace the edited one), which is what tells them apart. */
export function gridMove(prev: Shown | null, doc: string, filters: ToneBand[], order: number[]): { move: GridMove | null; edited: number | null } {
  if (!prev || prev.doc !== doc) return { move: null, edited: null };
  const grown = filters.length - prev.filters.length;
  if (Math.abs(grown) > 1) return { move: null, edited: null };
  if (grown === 0) {
    const changed = filters.flatMap((f, i) => (f === prev.filters[i] ? [] : [i]));
    if (changed.length > 1) return { move: null, edited: null };
    // Kept from an earlier render: the order may be held for a while after the edit (`holdOrder`).
    const edited = changed[0] ?? prev.edited;
    if (order.every((i, slot) => i === prev.order[slot])) return { move: null, edited };
    const from = order.map((i) => prev.order.indexOf(i));
    const moved = edited !== null && prev.order.indexOf(edited) !== order.indexOf(edited);
    return { move: { from, subject: moved ? edited : null }, edited: null };
  }
  const before = new Map(prev.order.map((i, slot) => [prev.filters[i], slot]));
  const from = order.map((i) => before.get(filters[i]) ?? null);
  const added = order.filter((_, slot) => from[slot] === null);
  if (added.length !== Math.max(0, grown)) return { move: null, edited: null };
  return { move: { from, subject: added[0] ?? null }, edited: null };
}

const SLIDE: KeyframeAnimationOptions = { duration: 320, easing: "cubic-bezier(0.3, 0, 0.1, 1)" };
const RING = "0 0 0 2px var(--tg), 0 0 14px 0 color-mix(in srgb, var(--tg) 65%, transparent)";

export function useGridMotion(gridRef: RefObject<HTMLDivElement | null>, doc: string, filters: ToneBand[], order: number[]) {
  const shown = useRef<Shown | null>(null);
  useLayoutEffect(() => {
    const { move, edited } = gridMove(shown.current, doc, filters, order);
    const before = shown.current?.order.length ?? 0;
    shown.current = { doc, filters, order, edited };
    const grid = gridRef.current;
    if (!move || !grid) return;
    const cols = [...grid.querySelectorAll<HTMLElement>(".tg-col")];
    const add = grid.querySelector<HTMLElement>(".tg-add");
    // All columns are as wide, so one step gives every old place.
    const next = cols[1] ?? add;
    const step = cols[0] && next ? next.offsetLeft - cols[0].offsetLeft : 0;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const slide = (el: HTMLElement, slots: number) => {
      if (slots !== 0 && !still) el.animate([{ transform: `translateX(${slots * step}px)` }, { transform: "none" }], SLIDE);
    };
    const subject = move.subject === null ? undefined : cols[order.indexOf(move.subject)];
    if (subject) {
      // Into view, sideways only: the page itself stays where the pointer is.
      const c = subject.getBoundingClientRect();
      const g = grid.getBoundingClientRect();
      const off = c.left < g.left ? c.left - g.left - step / 2 : c.right > g.right ? c.right - g.right + step / 2 : 0;
      if (off !== 0) grid.scrollBy({ left: off, behavior: still ? "auto" : "smooth" });
    }
    cols.forEach((el, slot) => {
      const from = move.from[slot];
      if (from !== null) slide(el, from - slot);
      // No end given: whatever the column looks like then (bypassed, or dimmed by another's solo).
      else if (!still) el.animate([{ opacity: 0, transform: "scale(0.6)" }], { ...SLIDE, delay: 90, fill: "backwards" });
    });
    if (add) slide(add, before - cols.length);
    if (!subject) return;
    // Over the others, and opaque, while it passes them.
    const lifted = { zIndex: 2, backgroundColor: "var(--surface)" };
    subject.animate([lifted, lifted], { duration: SLIDE.duration });
    subject.animate(
      [
        { borderColor: "var(--tg)", boxShadow: RING, offset: 0 },
        { borderColor: "var(--tg)", boxShadow: RING, offset: 0.45 },
      ],
      { duration: 1500, easing: "ease-out" },
    );
  });
}
