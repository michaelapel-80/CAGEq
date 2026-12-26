import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { meterStream } from "./streams";

const CHECK_MS = 1500;
/** Sound counts as playing this long after the meter last heard some. */
const HEARD_MS = 500;
const HEARD_DB = -90;
/** Checks in a row that have to fail: a stream just starting or ending can fail one. */
const FAILS = 2;

/**
 * Why CAGEq's engine isn't taking changes on `endpoint` while sound is playing there, or null.
 *
 * Applying a change can't tell: with nothing playing there is no engine to reach, which is fine (it
 * reads the saved correction at its next start), and looks the same. Only sound without a listening
 * engine is a fault, and it used to go unnoticed: chart and instruments moved, the sound didn't.
 *
 * `endpoint` null: nothing to watch (no device, or CAGEq's engine isn't the one running).
 */
export function useChangesBlocked(endpoint: string | null): string | null {
  const [blocked, setBlocked] = useState<string | null>(null);
  useEffect(() => {
    setBlocked(null);
    if (endpoint === null) return;
    let heardAt = -Infinity;
    let fails = 0;
    let done = false;
    const unsub = meterStream.subscribe((m) => {
      if (m.signal && m.peak_db > HEARD_DB) heardAt = performance.now();
    });
    const id = window.setInterval(async () => {
      const reason =
        performance.now() - heardAt < HEARD_MS
          ? await invoke<string | null>("engine_changes_blocked", { endpoint }).catch(() => null)
          : null;
      if (done) return;
      fails = reason === null ? 0 : fails + 1;
      if (fails === FAILS) console.warn(`[engine] not taking changes on ${endpoint}: ${reason}`);
      setBlocked(fails >= FAILS ? reason : null);
    }, CHECK_MS);
    return () => {
      done = true;
      window.clearInterval(id);
      unsub();
    };
  }, [endpoint]);
  return blocked;
}
