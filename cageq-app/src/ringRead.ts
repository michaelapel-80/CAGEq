/**
 * Reading the backend's shared-memory rings (src-tauri/src/shared_streams.rs documents the
 * layout). No imports and nothing of the page's: the page (streams.ts) and the render workers
 * (timeScopeWorker.ts) both read rings with it, each through its own view of the same memory.
 */
import type { ScopeWindowIn } from "./scopeClock";

export const RING_MAGIC = 0x42534743;
export const RING_VERSION = 1;
const RING_HEADER_BYTES = 64;
/** Updates short of a full lap the page reads back at most (see shared_streams.rs). */
const RING_SLOT_MARGIN = 8;

export type Ring = { u32: Uint32Array; f32: Float32Array; f64: Float64Array; slots: number; slotBytes: number; read: number };

/** A ring over `buf`, reading from what's written next; null if it isn't one this reads. */
export function ringFromBuffer(buf: ArrayBuffer): Ring | null {
  const u32 = new Uint32Array(buf);
  if (u32[0] !== RING_MAGIC || u32[1] !== RING_VERSION) return null;
  return { u32, f32: new Float32Array(buf), f64: new Float64Array(buf), slots: u32[2], slotBytes: u32[3], read: u32[4] };
}

/** Each update written to `r` since the last look, by its slot's byte offset, oldest first. */
export function forEachNew(r: Ring, fn: (at: number) => void): void {
  // A buffer that went away (detached) reads as empty: `written` undefined never ends the loop.
  if (r.u32.length === 0) return;
  const written = r.u32[4];
  let k = r.read;
  if (((written - k) >>> 0) > r.slots - RING_SLOT_MARGIN) k = (written - (r.slots - RING_SLOT_MARGIN)) >>> 0;
  for (; k !== written; k = (k + 1) >>> 0) {
    const at = RING_HEADER_BYTES + (k % r.slots) * r.slotBytes;
    if (r.u32[at >>> 2] !== ((k + 1) >>> 0)) continue; // being rewritten: lapped
    fn(at);
  }
  r.read = written;
}

/** Skip whatever is in the ring now: read only what's written from here on. */
export function skipToNow(r: Ring): void {
  if (r.u32.length > 0) r.read = r.u32[4];
}

/** A meter or spectrum record at `at`: its time and its arrays (views into the ring — copy them). */
export function readRecord(r: Ring, at: number): { time: number; arrays: Float32Array[] } {
  const count = r.u32[(at + 4) >>> 2];
  const time = r.f64[(at + 8) >>> 3];
  const arrays: Float32Array[] = [];
  let w = (at + 16) >>> 2;
  for (let i = 0; i < count; i++) {
    const len = r.u32[w];
    arrays.push(r.f32.subarray(w + 1, w + 1 + len));
    w += 1 + len;
  }
  return { time, arrays };
}

/** The scope window at `at` (its samples a view into the ring — the clock copies them). */
export function readScopeWindow(r: Ring, at: number): ScopeWindowIn {
  const w = at >>> 2;
  const n = r.u32[w + 1];
  return {
    xy: r.f32.subarray(w + 8, w + 8 + 2 * n),
    signal: (r.u32[w + 3] & 1) === 1,
    rate: r.u32[w + 2],
    t0: r.f64[(at + 16) >>> 3],
    sent: r.f64[(at + 24) >>> 3],
  };
}
