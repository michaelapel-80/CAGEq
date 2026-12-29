import { useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { emit, listen } from "@tauri-apps/api/event";
import { GainRider, LoudnessGate, type Peak, PeakReport } from "./gainRider";
import { ScrubNumber } from "./ScrubNumber";
import { meterStream } from "./streams";

/**
 * One display gain for the time scope and the vectorscope, inline and popped out: streaming services
 * turn loud masters down (loudness normalisation), and this puts the picture back to where the master
 * was. It belongs to what's playing, not to the view, so it is never stored: it starts at 0 dB with
 * the app, and lasts across view switches.
 *
 * Set by hand, or by Auto, which rides the peaks (gainRider.ts): the scopes report theirs, a pop-out's
 * go to the main window, and that one moves the gain.
 *
 * The main window has the value; any window can change it, and one just opened asks for it.
 */
const MIN_DB = 0;
const MAX_DB = 24;
const WHEEL_DB = 0.5;
const isMain = location.hash === "";

/** `rev` orders the changes made by hand, in any window: an older one, or a step Auto took before it,
 *  arrives late and must not undo it. `from`: a window gets its own events back too, and Auto's steps
 *  share one `rev`. */
type GainState = { db: number; auto: boolean; rev: number };
type GainMessage = GainState & { from: string };
const me = crypto.randomUUID();
const send = () => void emit("scope-gain", { ...state, from: me } satisfies GainMessage);

let state: GainState = { db: 0, auto: false, rev: 0 };
const subs = new Set<() => void>();
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};

/** The main window's rides the gain; a pop-out's only remembers its peaks for when Auto is switched on. */
const rider = new GainRider();
/** Fed from the main window's meter. It measures after the EQ, unlike the scopes; the gate only compares
 *  its values with each other. */
const gate = new LoudnessGate();
const toMain = new PeakReport(250);

function put(next: GainState) {
  const started = next.auto && !state.auto;
  state = next;
  if (started) {
    rider.start(performance.now());
    if (isMain) ride();
    else if (rider.held() > 0) void emit("scope-peak", { top: rider.held(), sure: rider.held() } satisfies Peak);
  }
  subs.forEach((f) => f());
}

function ride() {
  const db = rider.ride(state.db);
  if (db === state.db) return;
  put({ ...state, db });
  send();
}

/** The peak of what a scope drew. */
export function reportScopePeak(peak: Peak) {
  const now = performance.now();
  rider.push(peak, now, gate.quiet(now));
  if (!state.auto) return;
  if (isMain) return ride();
  const p = toMain.push(peak, 10 ** (state.db / 20), now);
  if (p !== null) void emit("scope-peak", p);
}

let connected = false;
/** On the first use, not on import: a page without a scope has no need for it. */
function connect() {
  if (connected) return;
  connected = true;
  void listen<GainMessage>("scope-gain", ({ payload: { from, ...next } }) => {
    if (from !== me && next.rev >= state.rev) put(next);
  }).then(() => {
    if (!isMain) void emit("scope-gain-request");
  });
  if (!isMain) return;
  meterStream.subscribe((m) => {
    if (m.signal) return gate.push(m.momentary_lufs, performance.now());
    // No stream (a paused player that keeps its own open doesn't count): the next one starts afresh.
    rider.forget();
    gate.forget();
  });
  void listen("scope-gain-request", send);
  void listen<Peak>("scope-peak", (e) => {
    const now = performance.now();
    rider.push(e.payload, now, gate.quiet(now));
    if (state.auto) ride();
  });
}

function setByHand(db: number, auto: boolean) {
  put({ db: Math.round(Math.min(MAX_DB, Math.max(MIN_DB, db)) * 10) / 10, auto, rev: Math.max(Date.now(), state.rev + 1) });
  send();
}
/** Setting a value ends Auto. */
const setDb = (db: number) => setByHand(db, false);

/** Calls back with the linear gain, now and whenever it changes in any window. Not a hook with a state:
 *  Auto moves the gain several times a second, and only the toolbar needs to render for it. */
export function watchScopeGain(cb: (gain: number) => void): () => void {
  connect();
  const tell = () => cb(10 ** (state.db / 20));
  tell();
  return subscribe(tell);
}

/** The gain, in a scope's bottom right corner: drag, wheel or type; a double click puts it back to 0. Lit while it
 *  isn't 0, so that a gain left on doesn't pass for the real level. */
export function ScopeGainTool() {
  const { t } = useTranslation();
  const { db, auto } = useSyncExternalStore(subscribe, () => state);
  useEffect(connect, []);
  const ref = useRef<HTMLSpanElement>(null);
  // Not React's onWheel, which can't keep the page from scrolling (see EqChart's).
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      setDb(state.db - Math.sign(e.deltaY) * WHEEL_DB);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  return (
    <div className="vs-tools vs-tools-bottom">
      <span
        ref={ref}
        className="vs-gain"
        onDoubleClick={() => {
          (document.activeElement as HTMLElement | null)?.blur();
          setDb(0);
        }}
      >
        <ScrubNumber
          name="scope-gain"
          className={`vs-tool vs-tool-text vs-tool-gain${db !== 0 ? " on" : ""}`}
          ariaLabel={t("scope.gain")}
          value={db}
          min={MIN_DB}
          max={MAX_DB}
          mode="add"
          arrowStep={WHEEL_DB}
          decimals={1}
          format={(v) => `${v > 0 ? "+" : ""}${v.toFixed(1)}`}
          suffix="dB"
          onInput={setDb}
          onCommit={setDb}
        />
      </span>
      <button
        type="button"
        className={`vs-tool vs-tool-text vs-tool-gain${auto ? " on" : ""}`}
        title={t("scope.gainAutoTitle")}
        aria-pressed={auto}
        onClick={() => setByHand(state.db, !state.auto)}
      >
        {t("scope.gainAuto")}
      </button>
    </div>
  );
}
