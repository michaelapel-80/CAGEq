import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ScrubNumber } from "./ScrubNumber";

// Mirrors `cageq_monitor::signal::Signal`'s `#[serde(tag = "kind")]` JSON shape exactly — see
// that module's own doc for why it's tagged this way. Kept local (not exported/shared with
// App.tsx) the same way `ScopeWindow.tsx` carries none of the main window's state.
type Waveform = "Sine" | "Square" | "Triangle" | "Sawtooth" | "Pulse";
type Signal =
  | { kind: "Tone"; waveform: Waveform; hz: number }
  | { kind: "Pink" }
  | { kind: "White" }
  | { kind: "Isp"; db_over: number }
  | { kind: "Isp16"; db_over: number }
  | { kind: "Chirp"; f0: number; f1: number; duration_secs: number; log: boolean }
  | { kind: "Am"; carrier_hz: number; mod_hz: number; depth: number }
  | { kind: "Fm"; carrier_hz: number; mod_hz: number; deviation_hz: number }
  | { kind: "Sync"; interval_secs: number };
type GeneratorRequest = {
  device: string | null;
  signal: Signal;
  level_dbfs: number;
  rate_override: number | null;
  seconds: number | null;
  unsafe_mode: boolean;
};
type AudioDevice = { id: string; name: string; eqapo_pattern: string; eqapo_enabled: boolean };
// The resume blob is an opaque, UI-owned JSON shape (App.tsx's `Resume` type, not shared
// here — see this window's own doc for why it carries no state from the main window otherwise).
// Only `deviceId` is read, to default to whatever output the main window currently has selected.
type ResumeDeviceOnly = { deviceId?: string } | null;

// The one flat selection the UI offers — mirrors testtone.rs's mutually-exclusive CLI flags
// (--sine/--square/--triangle/--sawtooth/--pulse/--chirp-log/--chirp-linear/--am/--fm/--pink/
// --white/--sync/--isp/--isp16) as one dropdown instead of a signal-kind selector plus a separate waveform-shape
// sub-selector. "Chirp" covers both --chirp-log/--chirp-linear — log vs. linear is its own field
// below, the same way Tone's five shapes are flattened into SELECTIONS but a shape's own params
// (hz) live in a conditional block rather than the dropdown.
type Selected = Waveform | "Chirp" | "Am" | "Fm" | "Pink" | "White" | "Sync" | "Isp" | "Isp16";
const TONE_WAVEFORMS: Waveform[] = ["Sine", "Square", "Triangle", "Sawtooth", "Pulse"];
const SELECTIONS: Selected[] = [...TONE_WAVEFORMS, "Chirp", "Am", "Fm", "Pink", "White", "Sync", "Isp", "Isp16"];
function isToneWaveform(s: Selected): s is Waveform {
  return (TONE_WAVEFORMS as Selected[]).includes(s);
}

// dB the true (reconstructed) peak sits above an Isp sample stream's own peak — mirrors
// `cageq_monitor::signal::ISP_MAX_OVER_DB` (kept in sync by hand; it's a fixed textbook constant,
// not something either side expects to change).
const ISP_MAX_OVER_DB = 3.0103;
// Same for `Isp16`, mirroring `cageq_monitor::signal::ISP16_MAX_OVER_DB`.
const ISP16_MAX_OVER_DB = 7.185384;

/**
 * The detached test-tone generator window (loaded via `index.html#tone`, see main.tsx) — an
 * in-app front end for the dev `testtone` CLI (`cageq-monitor/examples/testtone.rs`), driving the
 * same signal synthesis (`cageq_monitor::signal`) through the `start_test_generator`/
 * `stop_test_signal` commands. Carries no state from the main window; every mount starts from safe
 * defaults (Pink, -20 dBFS, Unsafe off) — nothing here persists across a close/reopen, on purpose.
 */
export function ToneWindow() {
  const { t } = useTranslation();

  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [deviceId, setDeviceId] = useState<string>("");
  const [selected, setSelected] = useState<Selected>("Pink");
  const [hz, setHz] = useState(1000);
  const [dbOver, setDbOver] = useState(ISP_MAX_OVER_DB);
  const [db16Over, setDb16Over] = useState(ISP16_MAX_OVER_DB);
  const [chirpF0, setChirpF0] = useState(20);
  const [chirpF1, setChirpF1] = useState(20000);
  const [chirpDuration, setChirpDuration] = useState(8);
  const [chirpLog, setChirpLog] = useState(true);
  const [amCarrier, setAmCarrier] = useState(1000);
  const [amMod, setAmMod] = useState(5);
  const [amDepth, setAmDepth] = useState(1);
  const [fmCarrier, setFmCarrier] = useState(1000);
  const [fmMod, setFmMod] = useState(5);
  const [fmDeviation, setFmDeviation] = useState(200);
  const [syncInterval, setSyncInterval] = useState(1);
  const [levelDbfs, setLevelDbfs] = useState(-20);
  const [unsafeMode, setUnsafeMode] = useState(false);
  const [rateOverride, setRateOverride] = useState<string>("");
  const [seconds, setSeconds] = useState<string>("");
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    invoke<AudioDevice[]>("list_devices")
      .then((ds) => {
        setDevices(ds);
        if (ds.length === 0) return;
        // Default to the main window's currently selected output device — the resume
        // blob it persists (debounced) on every device change — not just whichever device the
        // enumeration happens to list first. Otherwise this window opens pointed at a device
        // the user isn't even listening on, silently. Falls back to the first device when
        // there's no resume blob yet (clean install) or it names a device that's gone.
        invoke<ResumeDeviceOnly>("get_resume")
          .then((resume) => {
            const match = resume?.deviceId ? ds.find((d) => d.id === resume.deviceId) : undefined;
            setDeviceId((cur) => cur || match?.id || ds[0].id);
          })
          .catch(() => setDeviceId((cur) => cur || ds[0].id));
      })
      .catch((e) => setError(String(e)));
    // Belt-and-suspenders: the backend also force-stops on window-destroy (it can't rely on this
    // running — see src-tauri's `on_window_event` doc) but this catches a plain in-app close too.
    return () => {
      void invoke("stop_test_signal", { owner: "generator" }).catch(() => {});
    };
  }, []);

  // The one test-signal slot is shared with the main window (its tunable tone and self-test):
  // when either takes it, this window's signal is gone, so it no longer shows as playing.
  useEffect(() => {
    // Needs this window's own capability (src-tauri/capabilities/tone.json): without one `listen`
    // is refused, while the app's commands still work — so play/stop never showed it.
    const un = listen<string | null>("test-signal-owner", (e) => {
      if (e.payload !== "generator") setPlaying(false);
    });
    un.catch((e) => console.error("[tone window] can't follow the test-signal slot:", e));
    return () => {
      void un.then((f) => f()).catch(() => {});
    };
  }, []);

  // Isp/Isp16 have no "safe" setting at all (file header doc, `testtone.rs`) — falling back out of
  // Unsafe while it's selected would otherwise leave a disabled-but-still-selected option, which
  // reads as broken rather than as the deliberate gate it is.
  useEffect(() => {
    if (!unsafeMode && (selected === "Isp" || selected === "Isp16")) setSelected("Pink");
  }, [unsafeMode, selected]);

  // -18 dBFS mirrors `cageq_monitor::signal::SAFE_PLAYBACK_CEILING_DBFS` (kept in sync by hand,
  // like ISP_MAX_OVER_DB above) — deliberately more conservative than testtone.rs's own -3 dBFS
  // ceiling, since that CLI needs a terminal to reach but this window is a GUI default anyone can
  // click into. The backend re-clamps to the same value regardless of what this sends.
  const levelCeiling = unsafeMode ? 0 : -18;
  // Unchecking Unsafe lowers the ceiling; re-clamp a level that's now above it rather than
  // leaving a stale, out-of-range value sitting in the field.
  useEffect(() => {
    setLevelDbfs((v) => Math.min(v, levelCeiling));
  }, [levelCeiling]);

  async function play() {
    setError("");
    const signal: Signal = isToneWaveform(selected)
      ? { kind: "Tone", waveform: selected, hz }
      : selected === "Isp"
        ? { kind: "Isp", db_over: dbOver }
        : selected === "Isp16"
          ? { kind: "Isp16", db_over: db16Over }
        : selected === "Chirp"
          ? { kind: "Chirp", f0: chirpF0, f1: chirpF1, duration_secs: chirpDuration, log: chirpLog }
          : selected === "Am"
            ? { kind: "Am", carrier_hz: amCarrier, mod_hz: amMod, depth: amDepth }
            : selected === "Fm"
              ? { kind: "Fm", carrier_hz: fmCarrier, mod_hz: fmMod, deviation_hz: fmDeviation }
              : selected === "Sync"
                ? { kind: "Sync", interval_secs: syncInterval }
                : { kind: selected };
    const req: GeneratorRequest = {
      device: deviceId || null,
      signal,
      level_dbfs: levelDbfs,
      rate_override: rateOverride.trim() ? Number(rateOverride) : null,
      seconds: seconds.trim() ? Number(seconds) : null,
      unsafe_mode: unsafeMode,
    };
    try {
      await invoke("start_test_generator", { req });
      setPlaying(true);
    } catch (e) {
      setError(String(e));
    }
  }

  async function stop() {
    setPlaying(false);
    try {
      await invoke("stop_test_signal", { owner: "generator" });
    } catch (e) {
      setError(String(e));
    }
  }

  return (
    <div className="tone-window panel" style={{ maxWidth: 420, margin: "0 auto" }}>
      <h2 style={{ marginTop: 0 }}>{t("toneGen.title")}</h2>
      <p style={{ fontSize: "0.8em", opacity: 0.7 }}>{t("toneGen.intro")}</p>

      <label className="row">
        {t("toneGen.signal")}
        <select name="signal" value={selected} onChange={(e) => setSelected(e.currentTarget.value as Selected)}>
          {SELECTIONS.map((s) => (
            <option key={s} value={s} disabled={(s === "Isp" || s === "Isp16") && !unsafeMode}>
              {t(`toneGen.waveform.${s}`)}
            </option>
          ))}
        </select>
      </label>

      {isToneWaveform(selected) && (
        <label className="row">
          {t("toneGen.frequency")}
          <ScrubNumber
            value={hz}
            onInput={setHz}
            onCommit={setHz}
            min={1}
            max={40000}
            mode="mult"
            arrowStep={1.05}
            decimals={0}
            name="tone-frequency"
            ariaLabel={t("toneGen.frequency")}
            style={{ width: "5em" }}
          />
          Hz
        </label>
      )}

      {selected === "Chirp" && (
        <>
          <label className="row">
            {t("toneGen.chirpF0")}
            <ScrubNumber
              value={chirpF0}
              onInput={setChirpF0}
              onCommit={setChirpF0}
              min={1}
              max={40000}
              mode="mult"
              arrowStep={1.05}
              decimals={0}
              name="tone-chirpF0"
              ariaLabel={t("toneGen.chirpF0")}
              style={{ width: "5em" }}
            />
            Hz
          </label>
          <label className="row">
            {t("toneGen.chirpF1")}
            <ScrubNumber
              value={chirpF1}
              onInput={setChirpF1}
              onCommit={setChirpF1}
              min={1}
              max={40000}
              mode="mult"
              arrowStep={1.05}
              decimals={0}
              name="tone-chirpF1"
              ariaLabel={t("toneGen.chirpF1")}
              style={{ width: "5em" }}
            />
            Hz
          </label>
          <label className="row">
            {t("toneGen.chirpDuration")}
            <ScrubNumber
              value={chirpDuration}
              onInput={setChirpDuration}
              onCommit={setChirpDuration}
              min={0.5}
              max={60}
              mode="add"
              arrowStep={0.5}
              decimals={1}
              name="tone-chirpDuration"
              ariaLabel={t("toneGen.chirpDuration")}
              style={{ width: "4em" }}
            />
            s
          </label>
          <label className="row" style={{ alignItems: "center", gap: "0.4em" }}>
            <input name="chirp-log" type="checkbox" checked={chirpLog} onChange={(e) => setChirpLog(e.currentTarget.checked)} />
            {t("toneGen.chirpLog")}
          </label>
          <p style={{ fontSize: "0.75em", opacity: 0.7 }}>{t("toneGen.chirpLogHint")}</p>
        </>
      )}

      {selected === "Am" && (
        <>
          <label className="row">
            {t("toneGen.amCarrier")}
            <ScrubNumber
              value={amCarrier}
              onInput={setAmCarrier}
              onCommit={setAmCarrier}
              min={1}
              max={40000}
              mode="mult"
              arrowStep={1.05}
              decimals={0}
              name="tone-amCarrier"
              ariaLabel={t("toneGen.amCarrier")}
              style={{ width: "5em" }}
            />
            Hz
          </label>
          <label className="row">
            {t("toneGen.amMod")}
            <ScrubNumber
              value={amMod}
              onInput={setAmMod}
              onCommit={setAmMod}
              min={0.1}
              max={20000}
              mode="mult"
              arrowStep={1.05}
              decimals={1}
              name="tone-amMod"
              ariaLabel={t("toneGen.amMod")}
              style={{ width: "5em" }}
            />
            Hz
          </label>
          <label className="row">
            {t("toneGen.amDepth")}
            <ScrubNumber
              value={amDepth}
              onInput={setAmDepth}
              onCommit={setAmDepth}
              min={0}
              max={1}
              mode="add"
              arrowStep={0.05}
              decimals={2}
              name="tone-amDepth"
              ariaLabel={t("toneGen.amDepth")}
              style={{ width: "4em" }}
            />
          </label>
        </>
      )}

      {selected === "Fm" && (
        <>
          <label className="row">
            {t("toneGen.fmCarrier")}
            <ScrubNumber
              value={fmCarrier}
              onInput={setFmCarrier}
              onCommit={setFmCarrier}
              min={1}
              max={40000}
              mode="mult"
              arrowStep={1.05}
              decimals={0}
              name="tone-fmCarrier"
              ariaLabel={t("toneGen.fmCarrier")}
              style={{ width: "5em" }}
            />
            Hz
          </label>
          <label className="row">
            {t("toneGen.fmMod")}
            <ScrubNumber
              value={fmMod}
              onInput={setFmMod}
              onCommit={setFmMod}
              min={0.1}
              max={20000}
              mode="mult"
              arrowStep={1.05}
              decimals={1}
              name="tone-fmMod"
              ariaLabel={t("toneGen.fmMod")}
              style={{ width: "5em" }}
            />
            Hz
          </label>
          <label className="row">
            {t("toneGen.fmDeviation")}
            <ScrubNumber
              value={fmDeviation}
              onInput={setFmDeviation}
              onCommit={setFmDeviation}
              min={0}
              max={20000}
              mode="add"
              arrowStep={10}
              decimals={0}
              name="tone-fmDeviation"
              ariaLabel={t("toneGen.fmDeviation")}
              style={{ width: "5em" }}
            />
            Hz
          </label>
        </>
      )}

      {selected === "Sync" && (
        <>
          <label className="row">
            {t("toneGen.syncInterval")}
            <ScrubNumber
              value={syncInterval}
              onInput={setSyncInterval}
              onCommit={setSyncInterval}
              min={0.5}
              max={10}
              mode="add"
              arrowStep={0.5}
              decimals={1}
              name="tone-syncInterval"
              ariaLabel={t("toneGen.syncInterval")}
              style={{ width: "4em" }}
            />
            s
          </label>
          <p style={{ fontSize: "0.75em", opacity: 0.7 }}>{t("toneGen.syncHint")}</p>
        </>
      )}

      {selected === "Isp16" ? (
        <>
          <label className="row">
            {t("toneGen.dbOver")}
            <ScrubNumber
              value={db16Over}
              onInput={setDb16Over}
              onCommit={setDb16Over}
              min={0}
              max={ISP16_MAX_OVER_DB}
              mode="add"
              arrowStep={0.1}
              decimals={4}
              name="tone-db16Over"
              ariaLabel={t("toneGen.dbOver")}
              style={{ width: "5em" }}
            />
            dBTP
          </label>
          <p style={{ fontSize: "0.75em", opacity: 0.7 }}>{t("toneGen.isp16Hint", { max: ISP16_MAX_OVER_DB.toFixed(2) })}</p>
        </>
      ) : selected === "Isp" ? (
        <>
          <label className="row">
            {t("toneGen.dbOver")}
            <ScrubNumber
              value={dbOver}
              onInput={setDbOver}
              onCommit={setDbOver}
              min={0}
              max={ISP_MAX_OVER_DB}
              mode="add"
              arrowStep={0.1}
              decimals={4}
              name="tone-dbOver"
              ariaLabel={t("toneGen.dbOver")}
              style={{ width: "5em" }}
            />
            dBTP
          </label>
          <p style={{ fontSize: "0.75em", opacity: 0.7 }}>{t("toneGen.ispHint", { max: ISP_MAX_OVER_DB })}</p>
        </>
      ) : (
        <label className="row">
          {t("toneGen.level")}
          <ScrubNumber
            value={levelDbfs}
            onInput={setLevelDbfs}
            onCommit={setLevelDbfs}
            min={-80}
            max={levelCeiling}
            mode="add"
            arrowStep={1}
            decimals={1}
            name="tone-level"
            ariaLabel={t("toneGen.level")}
            style={{ width: "4em" }}
          />
          dBFS ({t("toneGen.ceiling", { db: levelCeiling })})
        </label>
      )}

      <label className="row">
        {t("toneGen.device")}
        <select name="device" value={deviceId} onChange={(e) => setDeviceId(e.currentTarget.value)}>
          {devices.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      </label>

      <details style={{ margin: "0.5em 0" }}>
        <summary style={{ cursor: "pointer", fontSize: "0.85em" }}>{t("toneGen.advanced")}</summary>
        <label className="row">
          {t("toneGen.rateOverride")}
          <input
            name="rate-override"
            type="text"
            inputMode="decimal"
            placeholder={t("toneGen.rateOverridePlaceholder")}
            value={rateOverride}
            onChange={(e) => setRateOverride(e.currentTarget.value)}
          />
          Hz
        </label>
        <label className="row">
          {t("toneGen.seconds")}
          <input
            name="seconds"
            type="text"
            inputMode="decimal"
            placeholder={t("toneGen.secondsPlaceholder")}
            value={seconds}
            onChange={(e) => setSeconds(e.currentTarget.value)}
          />
        </label>
      </details>

      <label className="row" style={{ alignItems: "center", gap: "0.4em" }}>
        <input name="unsafe-mode" type="checkbox" checked={unsafeMode} onChange={(e) => setUnsafeMode(e.currentTarget.checked)} />
        {t("toneGen.unsafe")}
      </label>
      {unsafeMode && <p style={{ color: "#b8860b", fontSize: "0.8em" }}>{t("toneGen.unsafeWarning")}</p>}

      <div className="row" style={{ marginTop: "0.6em" }}>
        {playing ? (
          <button type="button" onClick={stop}>
            {t("toneGen.stop")}
          </button>
        ) : (
          <button type="button" onClick={play} disabled={devices.length === 0}>
            {t("toneGen.play")}
          </button>
        )}
      </div>

      {error && (
        <p style={{ color: "#c0392b", fontSize: "0.8em" }} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
