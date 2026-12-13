import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * Whether this window can't be seen, so its views needn't draw: minimised, as the backend says
 * (`tell_minimised` in src-tauri/src/lib.rs), or hidden as the page itself knows.
 *
 * The page doesn't find out about minimising by itself: WebView2 leaves that to the host. Passing it
 * on with `SetIsVisible(false)` hides the page properly, but the browser then stops reusing
 * compiled shaders for as long as the app runs, also once the page is visible again: every view
 * switch compiled its WebGL programs anew, 127 ms instead of 12, and froze the instruments
 * (measured 2026-12-13, WebView2 159; one second hidden was enough). So the views are told instead.
 */
let minimised = false;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());

void listen<{ label: string; minimised: boolean }>("window-minimised", (e) => {
  if (e.payload.label !== getCurrentWindow().label || e.payload.minimised === minimised) return;
  minimised = e.payload.minimised;
  changed();
}).catch((e) => console.warn("[pageHidden] can't follow minimising", e));
document.addEventListener("visibilitychange", changed);

export function pageHidden(): boolean {
  return minimised || document.hidden;
}

/** Call `fn` when `pageHidden` may have changed; returns the unsubscribe. */
export function onPageHidden(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
