use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

use std::sync::Arc;

use cageq_core::{
    Applied, AudioDevice, BackendError, CalcRequest, Capabilities, Core, CurvePoint, ResponseModel, SlotFit,
    DEFAULT_BASE_PREGAIN_DB, DEFAULT_ISP_HEADROOM_DB, DeviceConfig, EqApoBackend, EqBackend,
    Filter, LoudnessSettings, Slot, StartupDecision,
    detect_eqapo_config_dir, list_render_devices,
};
use serde_json::{json, Map, Value};
use tauri::State;

mod wav;
#[cfg(windows)]
mod shared_streams;

/// App state held in Tauri managed state. `Ready` on a successful start; `Failed`
/// keeps the init error string so commands can report it instead of the app being
/// silently dead (e.g. if the EQ backend failed to start).
///
/// (Named before CAGEq had a real *EQ* backend abstraction; the `eq` field below is that
/// — this enum is the app's own start-up state, not a backend.)
enum Backend {
    Ready {
        core: Core,
        /// The EQ backend the core drives. Held here as well so
        /// backend-scoped commands — the foreign-config trio, the applied-config preview
        /// — can reach it without going through `Core`, which has no business proxying
        /// them. Same `Arc` the core holds.
        eq: Arc<dyn EqBackend>,
        /// Human-readable location of the applied config, for the status panel.
        config_dir: String,
        /// A second handle onto the same object `eq` points at, typed concretely so
        /// `apo_setup_status` can swap which backend it delegates to (see
        /// [`SwitchableBackend`]) — `dyn EqBackend` alone has no such operation.
        switch: Arc<SwitchableBackend>,
        config_source: String,
    },
    Failed(String),
}

/// Holds the running loopback monitor so start/stop commands can replace or end it.
/// Capture is Windows-only (`cageq_monitor::Monitor::start` errors elsewhere).
///
/// Keyed by a caller-chosen session token so a stale `stop_monitor` can't kill a newer session.
/// `Meter` fires stop (effect cleanup) and start (next effect) back to back without awaiting
/// either, and IPC requests are not guaranteed to be handled in the order they were issued — if
/// the stop landed second it used to tear down the monitor that had just replaced it, leaving the
/// loopback silently dead until an app restart.
#[derive(Default)]
struct MonitorState(std::sync::Mutex<Option<(String, cageq_monitor::Monitor)>>);

/// Holds whatever test signal is currently playing — the self-test's pink noise, or the
/// tone-generator window's output (`start_test_generator`, any waveform) — so start/stop can
/// replace or end it. One slot on purpose: only one thing should ever be rendering to an output
/// at once, so starting either kind stops whatever the other left playing.
///
/// The slot remembers who filled it, and every change of owner goes out as
/// [`TEST_SIGNAL_OWNER_EVENT`] to every window: the three users live in two windows that otherwise
/// can't see each other take the slot (the tunable tone and the self-test in the main window, the
/// generator in its own). A stop names its owner too, so one user's stop — a window closing, a
/// toggle going off — can't silence another's signal.
#[derive(Default)]
struct TestSignalState(std::sync::Mutex<Option<(SignalOwner, cageq_monitor::TestSignal)>>);

/// Who holds the test-signal slot (see [`TestSignalState`]); the event's payload, as a string.
#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum SignalOwner {
    SelfTest,
    Generator,
    Tone,
}

/// Emitted with the slot's new owner (`"self_test"`, `"generator"`, `"tone"`, or `null` when it
/// empties) whenever that changes.
const TEST_SIGNAL_OWNER_EVENT: &str = "test-signal-owner";

impl TestSignalState {
    /// Stop whatever is playing and start `start`'s signal in its place, for `owner`.
    fn replace(
        &self,
        app: &tauri::AppHandle,
        owner: SignalOwner,
        start: impl FnOnce() -> Result<cageq_monitor::TestSignal, String>,
    ) -> Result<(), String> {
        let mut guard = self.0.lock().map_err(|e| e.to_string())?;
        if let Some((_, existing)) = guard.take() {
            existing.stop_detached(); // see stop_test_signal
        }
        let started = start();
        let ok = started.is_ok();
        let result = started.map(|signal| *guard = Some((owner, signal)));
        announce_owner(app, ok.then_some(owner));
        result
    }

    /// Stop the signal if `owner` holds the slot (any signal for `None`). Returns whether it did.
    fn stop(&self, app: &tauri::AppHandle, owner: Option<SignalOwner>) -> Result<bool, String> {
        let mut guard = self.0.lock().map_err(|e| e.to_string())?;
        if !matches!(guard.as_ref(), Some((held, _)) if owner.is_none_or(|o| o == *held)) {
            return Ok(false);
        }
        if let Some((_, existing)) = guard.take() {
            existing.stop_detached(); // see stop_test_signal
        }
        announce_owner(app, None);
        Ok(true)
    }
}

fn announce_owner(app: &tauri::AppHandle, owner: Option<SignalOwner>) {
    use tauri::Emitter;
    let _ = app.emit(TEST_SIGNAL_OWNER_EVENT, owner);
}

/// Number of open vectorscope views (inline chart view + the pop-out window). The loopback only
/// accumulates/emits the heavier `scope` stream while this is > 0. Shared into the monitor so it
/// survives monitor restarts (device changes); toggled by `set_scope_viewer`.
#[derive(Default)]
struct ScopeViewers(std::sync::Arc<std::sync::atomic::AtomicUsize>);

/// Live setting for the spectrum analyzer's window-size slider — stepless between
/// `cageq_monitor`'s `BASE_FFT_SIZE` and `MAX_FFT_SIZE` (8192..=32768, in 256-sample steps).
/// Shared into the monitor exactly like `ScopeViewers` — survives monitor restarts (device
/// changes) and, the whole point of an atomic here rather than a `start_monitor` parameter,
/// changes without restarting anything, set by `set_spectrum_fft_size`. Defaults to 8192
/// (`BASE_FFT_SIZE`, private to `cageq_monitor` so hardcoded here the same way a couple of its own
/// examples already do — `Spectrum`'s own clamp-and-snap defends against any drift if that
/// constant's value ever changes, or against an out-of-range value from the frontend).
struct SpecFftSizeState(std::sync::Arc<std::sync::atomic::AtomicUsize>);

impl Default for SpecFftSizeState {
    fn default() -> Self {
        Self(std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(8192)))
    }
}

/// One-shot "restart the Integrated LUFS / Loudness Range / Peak Max measurement" request for
/// the meter. Shared into the monitor exactly like `SpecFftSizeState` — survives monitor
/// restarts (device changes) and needs no `start_monitor` parameter of its own — but unlike that
/// one, this is edge- not level-triggered: `reset_lufs_meter` sets it, the capture thread clears
/// it back to `false` the instant it's acted on (see `cageq_monitor::run_session`'s own doc).
#[derive(Default)]
struct LufsResetState(std::sync::Arc<std::sync::atomic::AtomicBool>);

/// Data plane: per-stream `Channel` subscribers. These streams used to ride `app.emit`,
/// but Tauri delivers each backend→frontend *event* by evaluating a script in the webview — at
/// this app's sustained ~120 events/s (meter + spectrum at 60 fps each) that churned memory in
/// WebView2 at ~100 MiB/min, faster than its GC kept up (the "out of memory" crash class).
/// `tauri::ipc::Channel` rides the raw IPC pipe instead — the documented transport for exactly
/// this kind of streaming. Each webview registers one channel per stream for its whole lifetime
/// (see frontend `streams.ts`). Arcs so the monitor's capture-thread closures can hold them
/// across monitor restarts (device changes), same pattern as `ScopeViewers`.
///
/// Each entry is keyed by the **label of the webview that registered it**, because that label is
/// the only usable liveness signal on desktop. This used to lean on `Channel::send` failing once
/// the webview was gone — it never does: `send` bottoms out in `Webview::eval` →
/// `send_user_message`, which returns `Ok(())` as long as the *event loop* proxy is alive, whether
/// or not the target webview still exists. The result was a real, unbounded leak in the host
/// process (not in WebView2) after the pop-out scope window closed: a `ScopeUpdate` is ~20 KB of
/// JSON, over Tauri's 8 KiB direct-eval threshold, so every frame took the fetch path — parked in
/// Tauri's global `ChannelDataIpcQueue` map and evicted only when the webview actually fetches it.
/// A dead webview never fetches, and nothing else ever evicts, so ~60 fps × 20 KB ≈ 1 MB/s piled
/// up forever (`Meter` pins `set_scope_viewer` at ≥1, so the stream never stops on its own).
/// [`drop_subs`] on `WindowEvent::Destroyed` is the cleanup; `register` also replaces a same-label
/// entry so a webview reload (same label, fresh channel) can't strand the old one either.
///
/// Window destruction is not the only way a consumer can stop draining, though — a crashed WebView2
/// renderer, a wedged main thread or a JS exception all leave the *window* alive, so no `Destroyed`
/// event fires and the same pile-up resumes at full rate. `alive` is the backstop: each webview
/// beats once a second (`stream_heartbeat`), and [`fan_out`] simply doesn't send to a label that has
/// gone quiet. Bounding the queue directly isn't an option — `ChannelDataIpcQueue` is not exported
/// from `tauri::ipc`, and its only accessor is Tauri's internal fetch command — so the guard has to
/// sit upstream of `send`. Nor can the payload just be kept under the 8 KiB direct-eval threshold
/// (which uses no queue at all): `SCOPE_MAX_POINTS` (derived from `CAPTURE_RATE_CAP`, not a fixed
/// literal — see its own doc) is ≈45 KB of JSON at `CAPTURE_RATE_CAP`'s own current value, and
/// fitting under 8 KiB would mean ≲350 pairs, less than half the trace density the scope draws even
/// at that baseline — raising `CAPTURE_RATE_CAP` grows this payload further still, deliberately (see
/// `SCOPE_MAX_POINTS`'s own doc for why it has to track that constant rather than being chosen
/// independently).
type Subs<T> = std::sync::Arc<std::sync::Mutex<Vec<(String, tauri::ipc::Channel<T>)>>>;

/// Last heartbeat per webview label — see [`StreamSubs`] and `stream_heartbeat`.
type Alive = std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>>;

/// How long a webview may stay silent before [`fan_out`] stops sending to it. Deliberately
/// generous relative to the 1 Hz beat: a false positive is nearly free (frames are skipped for a
/// beat, and the phosphor views already tolerate that — they resume the moment it checks back in),
/// while a false *negative* leaks at the full payload rate.
const SUB_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

#[derive(Default)]
struct StreamSubs {
    meter: Subs<cageq_monitor::MeterUpdate>,
    spectrum: Subs<cageq_monitor::SpectrumUpdate>,
    scope: Subs<cageq_monitor::ScopeUpdate>,
    alive: Alive,
    /// The streams' shared-memory rings, the way each webview gets them where WebView2 can (see
    /// `shared_streams`); the channels above are the fallback, and stay unsent for a webview with
    /// a ring for that stream.
    #[cfg(windows)]
    shared: shared_streams::SharedStreams,
}

/// Send one stream payload to every subscriber that is still draining its channel. The `is_ok`
/// prune is a belt-and-braces guard only (it fires on mobile, where the channel is a real callback
/// that can fail) — desktop liveness is the heartbeat's job, see [`StreamSubs`].
fn fan_out<T: Clone + serde::Serialize>(
    subs: &std::sync::Mutex<Vec<(String, tauri::ipc::Channel<T>)>>,
    alive: &Alive,
    value: T,
    has_ring: impl Fn(&str) -> bool,
) {
    let now = std::time::Instant::now();
    let Ok(beats) = alive.lock() else { return };
    if let Ok(mut list) = subs.lock() {
        list.retain(|(label, ch)| {
            let draining = beats.get(label).is_some_and(|t| now - *t <= SUB_TIMEOUT) && !has_ring(label);
            // Gone quiet: crashed, wedged, or just hidden (Chromium throttles timers in hidden
            // windows, which is fine — those views aren't painting either, and they pick straight
            // back up on the next beat). Skip the send rather than park a payload nobody will
            // fetch, but keep the entry, so this is fully reversible.
            !draining
                || match ch.send(value.clone()) {
                    Ok(()) => true,
                    Err(e) => {
                        // The frontend re-registers a stream that goes quiet (streams.ts), so this
                        // is recoverable — but it must not be invisible.
                        eprintln!("[cageq] dropping stream subscriber '{label}': {e}");
                        false
                    }
                }
        });
    }
}

/// Record a liveness beat for `label`.
fn beat(alive: &Alive, label: &str) {
    if let Ok(mut beats) = alive.lock() {
        beats.insert(label.to_string(), std::time::Instant::now());
    }
}

/// Register `label`'s channel for one stream, replacing any it had already (webview reload).
fn register<T>(subs: &Subs<T>, label: &str, channel: tauri::ipc::Channel<T>) {
    if let Ok(mut list) = subs.lock() {
        list.retain(|(l, _)| l != label);
        list.push((label.to_string(), channel));
    }
}

/// Drop every stream channel belonging to a webview that no longer exists. Called from the
/// app-wide `WindowEvent::Destroyed` handler — see [`StreamSubs`] for why this can't be inferred
/// from send failures.
fn drop_subs(subs: &StreamSubs, label: &str) {
    fn prune<T>(list: &Subs<T>, label: &str) {
        if let Ok(mut l) = list.lock() {
            l.retain(|(k, _)| k != label);
        }
    }
    prune(&subs.meter, label);
    prune(&subs.spectrum, label);
    prune(&subs.scope, label);
    #[cfg(windows)]
    subs.shared.drop_webview(label);
    if let Ok(mut beats) = subs.alive.lock() {
        beats.remove(label);
    }
}

#[derive(serde::Serialize)]
struct ApplyResult {
    hash: String,
    device: String,
    cageq_path: String,
    /// The exact text written to cageq.txt — the end-to-end proof for the UI.
    cageq_text: String,
    /// Composed final preamp: base pre-gain + loudness match, capped.
    preamp_db: f64,
    /// Emergency ceiling bound the level instead of the loudness match.
    clipping_warning: bool,
    /// The bands written (AutoEq fit + custom filters) — the chart draws these.
    filters: Vec<Filter>,
    /// Chart reference: the ideal correction the AutoEq fit targets (empty for Dry).
    reference_curve: Vec<CurvePoint>,
    /// Loudness target + curve peak — so the UI can compute the pre-gain
    /// that gives the loudness match headroom when the clipping ceiling binds.
    g_target_db: f64,
    g_max_peak_db: f64,
    /// The model the bands are realised with — the *effective* one, which the chart must draw
    /// (never the preference: on Equalizer APO a matched preference still plays RBJ).
    model: ResponseModel,
}

#[derive(serde::Serialize)]
struct Status {
    /// Startup verdict: FirstRun / ResumeTrusted / SafeStateStillActive / ExternallyModified.
    startup: String,
    config_dir: String,
    /// How config_dir was resolved: the detected EqAPO dir, an override, or dev temp.
    config_source: String,
}

/// Fit the selected AutoEq `headphone` (a catalogue path) against an optional named
/// `target` into comparison `slot` (A or B), write cageq.txt through cageq-core, and
/// return the hash plus the file content actually written.
///
/// `headphone: None` means the slot opted out of AutoEq entirely ("flat
/// start" — a headphone AutoEq has no measurement for, or one bad enough that fitting to
/// it makes things worse than not fitting at all): `target` is meaningless without a
/// measurement to compensate, so it's ignored in that case, and the fit's own `flat` flag is
/// sent instead of `headphone`/`target`.
///
/// `async`: the AutoEq fit this runs (`cageq-peq-solver`'s SLSQP pass, ~1-4 s cold) used
/// to be a blocking wait on the Python sidecar's RPC reply; either way this was always a
/// plain (non-async) command, so Tauri ran it inline on the same thread that dispatches
/// IPC — freezing the whole UI for the fit's duration. That was tolerable-ish for a
/// cross-process wait; a genuinely synchronous, non-yielding CPU-bound Rust call in the
/// same spot is worse. `async` here (Tauri's own attribute, not `async fn`) makes Tauri
/// dispatch the still-synchronous body onto its runtime's blocking thread pool instead.
#[tauri::command(async)]
fn apply(
    device: String,
    headphone: Option<String>,
    target: Option<String>,
    slot: Slot,
    custom_filters: Vec<Filter>,
    state: State<Backend>,
) -> Result<ApplyResult, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, eq, .. } => {
            let mut inputs = Map::new();
            match &headphone {
                Some(h) => {
                    inputs.insert("headphone".into(), Value::String(h.clone()));
                    if let Some(t) = &target {
                        inputs.insert("target".into(), Value::String(t.clone()));
                    }
                }
                None => {
                    inputs.insert("flat".into(), Value::Bool(true));
                }
            }
            // Manual filters stacked on the AutoEq fit; the core's fit combines them
            // into the curve that drives the loudness/clipping policy.
            if !custom_filters.is_empty() {
                let cf = serde_json::to_value(&custom_filters).map_err(|e| e.to_string())?;
                inputs.insert("custom_filters".into(), cf);
            }
            let applied = core.apply_to_slot(slot, CalcRequest { device, inputs }).map_err(|e| e.to_string())?;
            // Remember what was applied so the pickers pre-fill on the next launch. A flat
            // slot has no headphone/target worth pre-filling.
            let target_for_selection = if headphone.is_some() { target } else { None };
            update_settings(|s| s.selection = Selection { headphone, target: target_for_selection });
            Ok(apply_result(applied, eq))
        }
    }
}

/// The last-applied headphone/target (catalogue paths) to pre-fill the pickers on
/// startup. Empty on a clean install.
#[tauri::command]
fn get_selection() -> Selection {
    load_settings().selection
}

/// The resume blob (active slot, device, per-slot inputs) saved last session, or
/// `null` on a clean install. The frontend owns its shape; we return it verbatim.
#[tauri::command]
fn get_resume() -> Result<Option<Value>, String> {
    read_settings(&settings_path()).map(|s| s.resume).map_err(settings_error)
}

/// Persist the resume blob. Called by the frontend whenever the editable session
/// state changes, so the next launch can restore and re-apply it.
#[tauri::command]
fn set_resume(resume: Value) {
    update_settings(|s| s.resume = Some(resume));
}

/// The preset library (saved session presets + filter templates) from a previous
/// run, or `null` on a clean install. Like the resume blob, an opaque UI-owned shape the
/// backend stores and returns verbatim.
#[tauri::command]
fn get_library() -> Result<Option<Value>, String> {
    read_settings(&settings_path()).map(|s| s.library).map_err(settings_error)
}

/// Persist the preset library. Called by the frontend whenever the user saves or
/// deletes a preset / filter template.
#[tauri::command]
fn set_library(library: Value) {
    update_settings(|s| s.library = Some(library));
}

/// Largest preset file `import_library_file` reads. A whole library of presets with their
/// version histories is a few hundred KB at most; this only stops a wrongly picked large file
/// from being pulled into memory and handed to the webview.
const MAX_LIBRARY_FILE_BYTES: u64 = 8 * 1024 * 1024;

/// Ask where to save, then write `contents` (the frontend's serialised preset export) there.
/// `Ok(false)` when the user cancels the dialog.
///
/// The native dialog and the write both live here, so the frontend never touches the file
/// system or handles a path. `async` because a blocking dialog must not run on the main thread.
#[tauri::command]
async fn export_library_file(window: tauri::WebviewWindow, contents: String) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(path) = window
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("CAGEq presets", &["json"])
        .set_file_name("CAGEq presets.json")
        .blocking_save_file()
    else {
        return Ok(false);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, contents).map_err(|e| format!("could not write {}: {e}", path.display()))?;
    Ok(true)
}

/// Ask for a preset file and return its text, or `None` when the user cancels. Parsing and
/// merging are the frontend's: the library is its own opaque shape (see `get_library`).
#[tauri::command]
async fn import_library_file(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(path) = window
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("CAGEq presets", &["json"])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    let len = std::fs::metadata(&path).map_err(|e| format!("could not read {}: {e}", path.display()))?.len();
    if len > MAX_LIBRARY_FILE_BYTES {
        return Err(format!("{} is too large to be a CAGEq preset file", path.display()));
    }
    std::fs::read_to_string(&path).map(Some).map_err(|e| format!("could not read {}: {e}", path.display()))
}

/// Longest impulse response `export_impulse_file` accepts: 5 s at 192 kHz, the frontend's own
/// cap (`IR_MAX_SECONDS` in exportFormats.ts). Anything longer is not one of its exports.
const MAX_IMPULSE_SAMPLES: usize = 5 * 192_000;

/// Ask where to save, then write the frontend's impulse response there as a mono 32-bit float
/// WAV (see `wav`). Returns the path written, for the frontend's config snippet, or `None` when
/// the user cancels.
///
/// The samples arrive as the raw request body (little-endian `f32`s) rather than a JSON array,
/// which would be several times their size for a long, high-rate response. The sample rate and
/// the suggested file name ride along as headers, the name percent-encoded since header values
/// must be ASCII.
#[tauri::command]
async fn export_impulse_file(window: tauri::WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let tauri::ipc::InvokeBody::Raw(body) = request.body() else {
        return Err("expected the samples as a binary body".into());
    };
    if body.len() % 4 != 0 || body.len() / 4 > MAX_IMPULSE_SAMPLES {
        return Err("not an impulse response this app exports".into());
    }
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
    let sample_rate: u32 = header("x-sample-rate")
        .and_then(|v| v.parse().ok())
        .filter(|r| (8_000..=768_000).contains(r))
        .ok_or("missing or invalid sample rate")?;
    let name = header("x-file-name")
        .and_then(|v| percent_encoding::percent_decode_str(v).decode_utf8().ok())
        .map(|n| safe_file_name(&n))
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "CAGEq impulse response".into());
    let samples: Vec<f32> = body.as_chunks::<4>().0.iter().map(|&c| f32::from_le_bytes(c)).collect();

    let Some(path) = window
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("WAV", &["wav"])
        .set_file_name(format!("{name}.wav"))
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, wav::float_mono(&samples, sample_rate)).map_err(|e| format!("could not write {}: {e}", path.display()))?;
    Ok(Some(path.display().to_string()))
}

/// `name` with the characters Windows forbids in a file name replaced, so a headphone or preset
/// name can seed the save dialog as is.
fn safe_file_name(name: &str) -> String {
    name.chars()
        .map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c })
        .collect::<String>()
        .trim()
        .trim_end_matches('.')
        .to_string()
}

/// Seed a slot with a fit **persisted from a previous session**, no sidecar call.
/// The launch-from-cache path: the frontend saved each slot's last composed bands + curve
/// quantities, so startup can restore the exact EQ without waiting on the ~1–2 s cold fit.
/// Seeds the cache only (no write, no activation) — the caller seeds both slots, then
/// `activate_slot` on the last-active slot writes it instantly. `filters`/`reference_curve`
/// round-trip the same shapes `apply` returns.
#[tauri::command]
// A Tauri command's parameters are its IPC arguments and the managed state it reads, each
// injected by name; grouping them in a struct would change the command's interface, not simplify it.
#[allow(clippy::too_many_arguments)]
fn seed_slot(
    slot: Slot,
    device: String,
    filters: Vec<Filter>,
    g_target_db: f64,
    g_max_peak_db: f64,
    reference_curve: Vec<CurvePoint>,
    model: Option<ResponseModel>,
    state: State<Backend>,
) -> Result<(), String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        // `model`: what the persisted fit was computed in — absent for anything saved before
        // the model existed, which was RBJ.
        Backend::Ready { core, .. } => core
            .seed_slot(slot, device, filters, g_target_db, g_max_peak_db, reference_curve, model.unwrap_or_default())
            .map_err(|e| e.to_string()),
    }
}

/// Warm `fit.rs`'s AutoEq fit cache for `headphone`/`target` in the
/// background, so the first tone edit after a launch-from-cache seed is instant
/// rather than paying the cold fit. Fire-and-forget: the result is discarded (populating
/// the cache is the whole point). No write and no slot change, so it can never race with
/// a user edit. `device` is no longer needed here — the fit cache isn't keyed on it (see
/// `Core::warm_fit`) — kept as a command parameter so the frontend call site is unchanged.
///
/// `async`, like everything here that may download: a plain command runs on the main thread and
/// freezes every window for as long as it takes.
#[tauri::command(async)]
fn warm_fit(device: String, headphone: String, target: Option<String>, state: State<Backend>) -> Result<(), String> {
    let _ = device;
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, .. } => {
            core.warm_fit(headphone, target);
            Ok(())
        }
    }
}

/// Switch the active comparison slot (A/B/Dry) and write its cached config — instant,
/// no re-fit. Returns the newly-written config for the UI.
#[tauri::command]
fn activate_slot(slot: Slot, state: State<Backend>) -> Result<ApplyResult, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, eq, .. } => {
            let applied = core.activate_slot(slot).map_err(|e| e.to_string())?;
            Ok(apply_result(applied, eq))
        }
    }
}

/// What slots A and B hold right now (`null` for an empty one), without writing anything — so
/// the frontend can refresh its launch cache after the core re-fitted *every* slot on
/// its own (a model change or backend swap), when a write only reported the active one.
#[derive(serde::Serialize)]
struct SlotFits {
    #[serde(rename = "A")]
    a: Option<SlotFit>,
    #[serde(rename = "B")]
    b: Option<SlotFit>,
}

#[tauri::command]
fn slot_fits(state: State<Backend>) -> Result<SlotFits, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, .. } => Ok(SlotFits { a: core.slot_fit(Slot::A), b: core.slot_fit(Slot::B) }),
    }
}

/// Isolate: write a bandpass-only config for the active slot (audition one band's region).
/// Transient — the frontend re-applies the real correction to clear it.
#[tauri::command]
fn isolate(freq_hz: f64, q: f64, state: State<Backend>) -> Result<ApplyResult, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, eq, .. } => {
            let applied = core.apply_isolate(freq_hz, q).map_err(|e| e.to_string())?;
            Ok(apply_result(applied, eq))
        }
    }
}

/// Copy slot `from` onto slot `to` (A/B) and make `to` active — a starting point for
/// a variant. Returns the newly-written config.
#[tauri::command]
fn copy_slot(from: Slot, to: Slot, state: State<Backend>) -> Result<ApplyResult, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, eq, .. } => {
            let applied = core.copy_slot(from, to).map_err(|e| e.to_string())?;
            Ok(apply_result(applied, eq))
        }
    }
}

/// Tell the core which output device every slot is scoped to, so Dry can be written
/// before any fit exists. Called when the user picks a device.
#[tauri::command]
fn set_device(device: String, state: State<Backend>) -> Result<(), String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, .. } => {
            core.set_device(device);
            Ok(())
        }
    }
}

/// Build the UI-facing result from an [`Applied`], reading the applied config back out of
/// the backend (for EqAPO, the exact cageq.txt that was written — the end-to-end proof).
/// Shared by every write path. Persists the hash so the next startup's integrity
/// check has something to compare against.
fn apply_result(applied: Applied, eq: &Arc<dyn EqBackend>) -> ApplyResult {
    update_settings(|s| s.last_hash = Some(applied.hash.clone()));
    ApplyResult {
        hash: applied.hash,
        device: applied.device,
        cageq_path: eq.location(),
        // A backend with no textual form (an in-process APO holds coefficients, not a
        // document) reports `None`; the preview is simply empty there.
        cageq_text: eq.applied_text().unwrap_or_default(),
        preamp_db: applied.preamp_db,
        clipping_warning: applied.clipping_warning,
        filters: applied.filters,
        reference_curve: applied.reference_curve,
        g_target_db: applied.g_target_db,
        g_max_peak_db: applied.g_max_peak_db,
        model: applied.model,
    }
}

/// The AutoEq headphone catalogue (built and cached by `cageq-catalog`). Relayed as-is.
/// `async`: downloads on the first run (see `warm_fit`).
#[tauri::command(async)]
fn list_headphones(state: State<Backend>) -> Result<Value, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, .. } => {
            let headphones = core.list_headphones(false).map_err(|e| e.to_string())?;
            Ok(json!({ "headphones": headphones }))
        }
    }
}

/// One playback endpoint as the UI sees it.
///
/// Assembled here rather than returned straight from the enumerator because whether the
/// EQ can actually run on an endpoint is a question *about the active backend*
/// ([`EqBackend::drives_endpoint`]), not a property of the device — the same endpoint can
/// be driven by one backend and not another. [`AudioDevice`] therefore carries only what
/// the audio system itself knows (id, name), and this joins it to the backend's answer.
///
/// Field names are still EqAPO-flavoured even though the backend picker has landed and the
/// UI now has two backends to talk about — `eqapo_pattern`/`eqapo_enabled` mean "this
/// endpoint"/"the active backend drives it", not literally EqAPO. Left as-is because the
/// frontend has always used these names and renaming buys nothing but churn.
#[derive(serde::Serialize)]
struct DeviceDto {
    id: String,
    name: String,
    /// What a `DeviceConfig` addresses this endpoint by — the GUID, i.e. the same value as
    /// `id`. Kept as its own field because the frontend sends *this* back to `set_device`.
    eqapo_pattern: String,
    /// Whether the active backend actually processes audio on this endpoint. `false` means
    /// a config scoped to it would be inert, and the UI says so.
    eqapo_enabled: bool,
}


// --- APO setup ------------------------------------------


/// The elevated setup helper, as bundled in the app's resources.
///
/// Resolved from the resource directory rather than beside the executable, because that is
/// where Tauri puts it — and in dev there is no bundle at all, so it falls back to the build
/// output. `None` means setup cannot run, which the panel reports up front instead of letting
/// every button fail.
fn apo_helper_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    // Dev: what build-apo.ps1 staged last, not the copy of it beside the exe, which is only
    // refreshed when the app itself is rebuilt.
    #[cfg(debug_assertions)]
    {
        let staged = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("apo").join("cageq-apo-setup.exe");
        if staged.exists() {
            return Some(staged);
        }
    }
    let bundled = app
        .path()
        .resource_dir()
        .ok()
        .map(|r| r.join("apo").join("cageq-apo-setup.exe"))
        .filter(|p| p.exists());
    bundled.or_else(|| {
        // Dev: whatever `cargo build` last produced, so the panel is usable from `tauri dev`
        // without staging a bundle first.
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("target")
            .join("release")
            .join("cageq-apo-setup.exe");
        dev.exists().then_some(dev)
    })
}

/// Setup state for CAGEq's own APO, for the setup panel.
///
/// Every field comes from a plain `HKLM` read, so this needs no elevation and can be polled
/// freely — the UI shows a complete, honest picture and spends a UAC prompt only when the
/// user actually asks for a change.
#[derive(serde::Serialize)]
struct ApoSetupDto {
    /// Path to the registered `CAGEqApo.dll`, if it is registered at all.
    registered_dll: Option<String>,
    /// A registration can point at a deleted file: that looks fine in the registry and fails
    /// silently at load, so the UI has to tell it apart from "not registered".
    dll_present: bool,
    /// Whether what is registered is the up-to-date DLL at the expected install location —
    /// `false` either because an app update shipped a newer `CAGEqApo.dll` that was never
    /// installed (the old one is still what's actually running), or because the registration
    /// points somewhere other than the expected install path entirely (silently never loads at
    /// all — see `SetupStatus::dll_current`'s own doc for exactly how that happens).
    dll_current: bool,
    /// Whether LOCAL SERVICE — the account `audiodg` actually runs as — can read and execute
    /// the registered DLL. `dll_present` above only proves the interactive user's own account
    /// can see the file; this is the account that matters, checked against the file's real
    /// ACL (see `cageq_apo_backend::dll_acl`). `null` when the check itself could not run
    /// (nothing registered, or the API call failed) — deliberately not the same as a confirmed
    /// block, so an inconclusive read never reports as broken.
    dll_readable: Option<bool>,
    /// `DisableProtectedAudioDG`. Without it the APO cannot load at all.
    gate_open: bool,
    /// The machine-wide half is done — what an installer would normally have handled.
    machine_ready: bool,
    attached: Vec<String>,
    /// Endpoints whose effect chain is switched off wholesale, where no APO runs however it
    /// is attached.
    effects_disabled: Vec<String>,
    /// Endpoints where the CLSID slot is attached but the processing-modes declaration
    /// Windows also requires is missing — attaching looks done here too, and the APO is
    /// silently skipped (see `cageq_apo_backend::setup::SetupStatus::modes_missing`'s own
    /// doc). Self-healing: re-attaching rewrites the missing value.
    modes_missing: Vec<String>,
    /// Endpoints where CAGEq is attached in a different effect slot than the one that runs
    /// there (see `cageq_apo_backend::setup::SetupStatus::wrong_slot`) — a combined Bluetooth
    /// device attached in EFX never loads. Self-healing the same way: re-attaching moves it.
    wrong_slot: Vec<String>,
    /// Devices whose settings key an earlier version left open to every program (see
    /// `cageq_apo_backend::setup::SetupStatus::exposed`); the `repair` action closes them.
    exposed: Vec<String>,
    /// Is CAGEq's own APO the active backend right now? Reconciled against reality on every
    /// call (see `reconcile_backend`), so finishing setup — or detaching — takes effect the
    /// next time anything asks, with no restart in between.
    active_backend_is_apo: bool,
    /// The one next action for `endpoint`, as a command string, or `null` when it is fully
    /// set up. Ordered by the backend, not the UI: attaching before the gate is open looks
    /// like it worked and silently does nothing.
    next_step: Option<String>,
    /// What that step will do, in a sentence — shown before the UAC prompt, since Windows'
    /// own dialog only names the executable.
    next_step_description: Option<String>,
    /// Whether the elevated helper is actually installed beside the app. Without it no step
    /// can be performed, and saying so beats a failure per button press.
    helper_available: bool,
    /// What the *live* control channel for `endpoint` looks like right now, when it's worth
    /// asking at all — `null` with no endpoint selected, or whenever CAGEq's own engine isn't
    /// even the active backend (there is no CAGEq channel to ask about then). Everything above
    /// this field comes from `HKLM` alone, which is exactly the blind spot this closes: a
    /// registration and an attachment can both read as entirely correct there while the DLL
    /// silently fails to load — see `cageq_apo_backend::setup::LiveChannelStatus`'s own doc for
    /// the real bug that motivated this, and for why the channel's real lifetime (and hence how
    /// meaningful a positive read here is) is longer than "only while audio is audibly playing".
    /// One of `"no_channel"` (no app has an open session on this device at all, *or* the APO
    /// failed to load — the UI cannot tell those apart on its own), `"stalled"` (the channel
    /// exists — a real confirmation the APO loaded — just not processing frames this instant),
    /// or `"processing"`.
    live_channel: Option<&'static str>,
}

/// Read the APO setup state. No elevation, no prompt.
// Async (so off the main thread): it can sleep through a heartbeat sample and reapply a whole
// correction after a backend swap, and as a plain command either would freeze the window.
#[tauri::command(async)]
fn apo_setup_status(
    app: tauri::AppHandle,
    endpoint: Option<String>,
    state: State<Backend>,
) -> ApoSetupDto {
    use cageq_apo_backend::setup;

    let s = setup::status();
    let next = endpoint.as_deref().and_then(|e| s.next_step(e));
    // Reconciling here rather than caching a startup snapshot is what lets finishing setup
    // (or detaching) take effect immediately — see `reconcile_backend`.
    let active_backend_is_apo = if let Backend::Ready { switch, core, .. } = state.inner() {
        reconcile_backend(switch, core);
        switch.current().capabilities().owns_transitions
    } else {
        false
    };
    // Only meaningful when CAGEq's own engine is actually the active backend — there is no
    // CAGEqApo control channel to ask about otherwise, and checking anyway would just report
    // "no channel" for a reason that has nothing to do with whether the APO itself is healthy.
    // Takes up to `HEARTBEAT_SAMPLE_WINDOW` to answer (a live heartbeat comparison, not a
    // one-shot read — see that constant's own doc), so this only runs when it can say something
    // real.
    let live_channel = if active_backend_is_apo {
        endpoint.as_deref().map(|e| match setup::live_channel_status(e) {
            setup::LiveChannelStatus::NoChannel => "no_channel",
            setup::LiveChannelStatus::Stalled => "stalled",
            setup::LiveChannelStatus::Processing => "processing",
        })
    } else {
        None
    };
    ApoSetupDto {
        registered_dll: s.registered_dll.as_ref().map(|p| p.display().to_string()),
        dll_present: s.dll_present,
        dll_current: s.dll_current,
        dll_readable: s.dll_readable,
        gate_open: s.gate_open,
        machine_ready: s.machine_ready(),
        attached: s.attached.clone(),
        effects_disabled: s.effects_disabled.clone(),
        modes_missing: s.modes_missing.clone(),
        wrong_slot: s.wrong_slot.clone(),
        exposed: s.exposed.clone(),
        active_backend_is_apo,
        next_step: next.as_ref().map(|a| a.argv().join(" ")),
        next_step_description: next.as_ref().map(|a| a.describe()),
        helper_available: apo_helper_path(&app).is_some(),
        live_channel,
    }
}

/// Why the engine isn't taking changes on `endpoint`, or `None` if it is. Asked while sound is
/// playing there (`useChangesBlocked`); without any it means nothing.
#[tauri::command(async)]
fn engine_changes_blocked(endpoint: String) -> Option<String> {
    cageq_apo_backend::setup::changes_blocked(&endpoint)
}

/// Perform one setup action, elevated. Raises exactly one UAC prompt.
///
/// `action` is a command string as produced by `next_step` (`"open-gate"`,
/// `"attach {guid}"`, …), so the frontend never constructs one itself — it echoes back what
/// the status told it to do.
// Async (so off the main thread): it waits on the UAC prompt and an audio service restart.
#[tauri::command(async)]
fn apo_setup_run(app: tauri::AppHandle, action: String) -> Result<String, String> {
    use cageq_apo_backend::setup::{self, Action, SetupError};

    let argv: Vec<String> = action.split_whitespace().map(str::to_string).collect();
    let Some(action) = Action::from_argv(&argv) else {
        return Err(format!("not a setup action: {action}"));
    };
    let Some(helper) = apo_helper_path(&app) else {
        return Err("cageq-apo-setup.exe is missing from this installation".into());
    };
    // Before the prompt: installing an outdated engine changes nothing, and the app would ask for
    // the update again right after.
    if action == Action::RegisterServer {
        let shipped = setup::shipped_version(&helper);
        if shipped != Some(setup::APO_VERSION) {
            return Err(format!(
                "The engine files that came with this build are outdated themselves (version {}, needed: {}), \
                 so nothing was installed. {}",
                shipped.map_or("unknown".into(), |v| v.to_string()),
                setup::APO_VERSION,
                if cfg!(debug_assertions) { "Run cageq-app\\scripts\\build-apo.ps1, then try again." } else { "Please reinstall CAGEq." },
            ));
        }
    }
    match setup::run_elevated_at(&helper, &action) {
        Ok(text) => Ok(text),
        // Cancelling the prompt is an ordinary choice, not a failure to report as one.
        Err(SetupError::Declined) => Ok(String::new()),
        Err(e) => Err(e.to_string()),
    }
}
/// Active Windows playback devices to scope the EQ to. A local registry read, not a
/// core call — available even if the EQ backend failed to start.
#[tauri::command]
fn list_devices(state: State<Backend>) -> Vec<DeviceDto> {
    list_render_devices()
        .into_iter()
        .map(|AudioDevice { id, name }| {
            let enabled = match state.inner() {
                Backend::Ready { eq, .. } => eq.drives_endpoint(&id),
                // No live backend to ask, but the picker still wants a truthful answer:
                // EqAPO is attached (or not) to an endpoint independently of whether CAGEq
                // managed to start, so probe it directly rather than reporting a flat
                // `false` that would blame the device for the app's own failure.
                Backend::Failed(_) => cageq_core::eqapo_drives_endpoint(&id),
            };
            DeviceDto { eqapo_pattern: id.clone(), id, name, eqapo_enabled: enabled }
        })
        .collect()
}

/// Active directives in EqAPO's config.txt outside CAGEq's own include block — the foreign
/// filters (e.g. the fresh-install default preamp) that stack on top of every CAGEq correction.
/// Returned for a UI preview so the user can choose to neutralize them.
#[tauri::command]
fn config_foreign_directives(state: State<Backend>) -> Result<Vec<String>, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        // Capability-gated (see `Capabilities::manages_foreign_config`): a backend with no
        // shared config file has no foreign directives to report, which is "nothing here",
        // not an error the UI should surface.
        Backend::Ready { eq, .. } if !eq.capabilities().manages_foreign_config => Ok(Vec::new()),
        Backend::Ready { eq, .. } => eq.foreign_directives().map_err(|e| e.to_string()),
    }
}

/// Comment out those foreign directives (reversible marker prefix), so only CAGEq's correction
/// applies. Returns whether config.txt changed.
#[tauri::command]
fn disable_foreign_config(state: State<Backend>) -> Result<bool, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        // Nothing to disable on a backend with no shared config file — `false` = unchanged.
        Backend::Ready { eq, .. } if !eq.capabilities().manages_foreign_config => Ok(false),
        Backend::Ready { eq, .. } => eq.disable_foreign_config().map_err(|e| e.to_string()),
    }
}

/// Undo [`disable_foreign_config`] — strip the disable markers, restoring the original directives.
#[tauri::command]
fn restore_foreign_config(state: State<Backend>) -> Result<bool, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { eq, .. } if !eq.capabilities().manages_foreign_config => Ok(false),
        Backend::Ready { eq, .. } => eq.restore_foreign_config().map_err(|e| e.to_string()),
    }
}

/// Start post-EQ loudness monitoring on `device` (the selected endpoint's id, or `None`
/// for the default render endpoint). Opens WASAPI loopback and streams `MeterUpdate`s (and the
/// spectrum/scope streams) to every channel registered via `subscribe_*` — see [`StreamSubs`] for
/// why channels, not events. Replaces any monitor already running (e.g. after a device change).
///
/// `fft_size` is *not* a parameter here — it rides `SpecFftSizeState`,
/// live-adjustable via `set_spectrum_fft_size` without restarting the monitor (`Spectrum` inside
/// `cageq_monitor` reconfigures itself in place; see its `reconfigure`'s own doc for why a window
/// size change never needs to touch the FFT plan or reopen the WASAPI session). The
/// meter's Integrated/Loudness Range/Peak Max reset rides
/// `LufsResetState` the same way, via `reset_lufs_meter`.
#[tauri::command]
// A Tauri command's parameters are its IPC arguments and the managed state it reads, each
// injected by name; grouping them in a struct would change the command's interface, not simplify it.
#[allow(clippy::too_many_arguments)]
fn start_monitor(
    device: Option<String>,
    session: String,
    state: State<MonitorState>,
    scope_viewers: State<ScopeViewers>,
    spec_fft_size: State<SpecFftSizeState>,
    lufs_reset: State<LufsResetState>,
    subs: State<StreamSubs>,
) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some((_, existing)) = guard.take() {
        existing.stop();
    }
    let meter_subs = subs.meter.clone();
    let spectrum_subs = subs.spectrum.clone();
    let scope_subs = subs.scope.clone();
    #[cfg(windows)]
    let (meter_ring, spectrum_ring, scope_ring) = (subs.shared.clone(), subs.shared.clone(), subs.shared.clone());
    let (meter_alive, spectrum_alive, scope_alive) =
        (subs.alive.clone(), subs.alive.clone(), subs.alive.clone());
    let monitor = cageq_monitor::Monitor::start(
        device,
        scope_viewers.0.clone(),
        spec_fft_size.0.clone(),
        lufs_reset.0.clone(),
        move |update| {
            #[cfg(windows)]
            meter_ring.write_meter(&update);
            #[cfg(windows)]
            let has_ring = |l: &str| meter_ring.has(l, shared_streams::Stream::Meter);
            #[cfg(not(windows))]
            let has_ring = |_: &str| false;
            fan_out(&meter_subs, &meter_alive, update, has_ring)
        },
        move |spectrum| {
            #[cfg(windows)]
            spectrum_ring.write_spectrum(&spectrum);
            #[cfg(windows)]
            let has_ring = |l: &str| spectrum_ring.has(l, shared_streams::Stream::Spectrum);
            #[cfg(not(windows))]
            let has_ring = |_: &str| false;
            fan_out(&spectrum_subs, &spectrum_alive, spectrum, has_ring)
        },
        move |scope| {
            #[cfg(windows)]
            scope_ring.write_scope(&scope);
            #[cfg(windows)]
            let has_ring = |l: &str| scope_ring.has(l, shared_streams::Stream::Scope);
            #[cfg(not(windows))]
            let has_ring = |_: &str| false;
            fan_out(&scope_subs, &scope_alive, scope, has_ring)
        },
    )?;
    *guard = Some((session, monitor));
    Ok(())
}

/// Restart the meter's Integrated LUFS / Loudness Range / Peak Max measurement — see
/// `LufsResetState`'s own doc. Takes effect on the capture thread's very next tick; momentary,
/// short-term and the rest of the meter are untouched by the request itself, though
/// `EbuR128::reset()` (what actually runs) briefly zeroes everything together.
#[tauri::command]
fn reset_lufs_meter(state: State<LufsResetState>) {
    state.0.store(true, std::sync::atomic::Ordering::Relaxed);
}

/// Live-adjust the spectrum analyzer's window size — see `SpecFftSizeState`'s own doc for why
/// this is a standalone command rather than a `start_monitor` parameter.
#[tauri::command]
fn set_spectrum_fft_size(fft_size: usize, state: State<SpecFftSizeState>) {
    state.0.store(fft_size, std::sync::atomic::Ordering::Relaxed);
}

/// Register this webview's meter-stream channel — once per webview lifetime (frontend
/// `streams.ts` guards against re-registering); dropped when that webview is destroyed
/// (`drop_subs`), keyed by its label.
#[tauri::command]
fn subscribe_meter(
    webview: tauri::Webview,
    channel: tauri::ipc::Channel<cageq_monitor::MeterUpdate>,
    subs: State<StreamSubs>,
) {
    beat(&subs.alive, webview.label());
    register(&subs.meter, webview.label(), channel);
}

/// Register this webview's spectrum-stream channel (see `subscribe_meter`).
#[tauri::command]
fn subscribe_spectrum(
    webview: tauri::Webview,
    channel: tauri::ipc::Channel<cageq_monitor::SpectrumUpdate>,
    subs: State<StreamSubs>,
) {
    beat(&subs.alive, webview.label());
    register(&subs.spectrum, webview.label(), channel);
}

/// Register this webview's scope-stream channel (see `subscribe_meter`). Whether the scope
/// stream carries data at all stays gated by `set_scope_viewer`, orthogonal to the transport.
#[tauri::command]
fn subscribe_scope(
    webview: tauri::Webview,
    channel: tauri::ipc::Channel<cageq_monitor::ScopeUpdate>,
    subs: State<StreamSubs>,
) {
    beat(&subs.alive, webview.label());
    register(&subs.scope, webview.label(), channel);
}

/// Give this webview `stream` ("scope", "meter" or "spectrum") through shared memory (see
/// `shared_streams`): creates its ring and posts it to the page, which receives it as a
/// `sharedbufferreceived` event. Errs where WebView2 can't (too old a runtime, or not Windows);
/// the page then subscribes that stream's `Channel` instead. Async, so it can wait for the main
/// thread to do the WebView2 part without holding it.
#[tauri::command]
async fn subscribe_shared(webview: tauri::Webview, stream: String, target: Option<String>, subs: State<'_, StreamSubs>) -> Result<(), String> {
    #[cfg(windows)]
    {
        let stream = shared_streams::Stream::parse(&stream).ok_or_else(|| format!("no stream '{stream}'"))?;
        beat(&subs.alive, webview.label());
        let shared = subs.shared.clone();
        let label = webview.label().to_string();
        let (tx, rx) = std::sync::mpsc::channel();
        webview
            .with_webview(move |pw| {
                let _ = tx.send(shared_streams::create(&shared, &label, stream, target.as_deref().unwrap_or("page"), pw));
            })
            .map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(5)))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|_| "shared buffer: no answer from the main thread".to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (webview, stream, target, subs);
        Err("shared buffer: Windows only".into())
    }
}

/// Liveness beat from a webview's stream bus (frontend `streams.ts`, ~1 Hz). A webview that stops
/// beating stops being sent to — see [`StreamSubs`] for why this backstop exists on top of the
/// `WindowEvent::Destroyed` cleanup.
#[tauri::command]
fn stream_heartbeat(webview: tauri::Webview, subs: State<StreamSubs>) {
    beat(&subs.alive, webview.label());
}

/// A vectorscope view opened (`active = true`) or closed (`false`). Refcounted so the loopback
/// emits the `scope` stream only while at least one view (inline or the pop-out window) is open.
#[tauri::command]
fn set_scope_viewer(active: bool, scope_viewers: State<ScopeViewers>) {
    use std::sync::atomic::Ordering;
    if active {
        scope_viewers.0.fetch_add(1, Ordering::Relaxed);
    } else {
        // Saturating decrement — never underflow if a stray "close" arrives.
        scope_viewers.0.update(Ordering::Relaxed, Ordering::Relaxed, |v| v.saturating_sub(1));
    }
}

/// Stop loopback monitoring `session` (idempotent — no-op if nothing is running, or if a
/// newer session has already replaced it; see [`MonitorState`]).
#[tauri::command]
fn stop_monitor(session: String, state: State<MonitorState>) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if guard.as_ref().is_some_and(|(s, _)| *s == session) {
        if let Some((_, existing)) = guard.take() {
            existing.stop();
        }
    }
    Ok(())
}

/// Self-test: start pink noise on `device` (or the default endpoint) so it plays out through
/// EqAPO while the loopback monitor captures the result — the frontend compares the captured
/// spectrum shape against the applied EQ curve to prove corrections reach the output. Replaces any
/// test signal already playing.
#[tauri::command]
fn start_test_signal(device: Option<String>, app: tauri::AppHandle, state: State<TestSignalState>) -> Result<(), String> {
    state.replace(&app, SignalOwner::SelfTest, || cageq_monitor::TestSignal::start(device))
}

/// What the tone-generator window (`cageq-app/src/ToneWindow.tsx`) asks for. Not trusted as-is —
/// `start_test_generator` re-derives/clamps everything server-side exactly like `testtone.rs`'s
/// own CLI does, the same "never trust the frontend alone" posture as every other safety-relevant
/// input in this app.
#[derive(serde::Deserialize)]
struct GeneratorRequest {
    device: Option<String>,
    signal: cageq_monitor::signal::Signal,
    /// The window's requested level (dBFS for every signal but `Isp`/`Isp16`, where — see
    /// `cageq_monitor::signal::GeneratorParams`'s own doc — it's the true-peak target directly).
    level_dbfs: f32,
    rate_override: Option<u32>,
    seconds: Option<f32>,
    unsafe_mode: bool,
}

/// Start the general-purpose test-tone generator (the in-app window) on `device`, replacing
/// whatever's already playing there — including the Self-test signal, since both share one
/// `TestSignalState` slot (correct: only one thing should ever be rendering to an output at once).
#[tauri::command]
fn start_test_generator(req: GeneratorRequest, app: tauri::AppHandle, state: State<TestSignalState>) -> Result<(), String> {
    use cageq_monitor::signal::{GeneratorParams, ISP16_MAX_OVER_DB, ISP_MAX_OVER_DB, SAFE_PLAYBACK_CEILING_DBFS, Signal};

    // Mostly mirrors testtone.rs's own policy (file header doc there): Isp always requires
    // unsafe_mode (no "safe" Isp setting exists); Isp's own db_over is separately clamped to
    // 0.0..=ISP_MAX_OVER_DB and, for Isp, `level_dbfs` becomes that clamped target directly
    // (not offset from it — see GeneratorParams's own doc on why that sign matters). One
    // deliberate difference from the CLI: the non-unsafe level ceiling here is
    // SAFE_PLAYBACK_CEILING_DBFS (-18 dBFS, the same threshold Self-test's fixed pink noise
    // uses), not testtone.rs's -3 dBFS — -3 dBFS is fine for a tool you have to open a terminal
    // to run, but this window is a GUI default anyone can reach by clicking around, so it gets
    // the more conservative "safe for a real user's device" number instead.
    let is_isp = matches!(req.signal, Signal::Isp { .. } | Signal::Isp16 { .. });
    if is_isp && !req.unsafe_mode {
        return Err("Isp requires unsafe_mode".to_string());
    }
    // Same gate as Isp, same reason as testtone.rs's own --poison (see Signal::Poison's doc):
    // not because the carrier is loud, but because deliberately pushing a non-finite sample onto
    // a shared endpoint is inherently reckless towards anything else mixed with it downstream.
    let is_poison = matches!(req.signal, Signal::Poison { .. });
    if is_poison && !req.unsafe_mode {
        return Err("Poison requires unsafe_mode".to_string());
    }
    let signal = match req.signal {
        Signal::Isp { db_over } => Signal::Isp { db_over: db_over.clamp(0.0, ISP_MAX_OVER_DB) },
        Signal::Isp16 { db_over } => Signal::Isp16 { db_over: db_over.clamp(0.0, ISP16_MAX_OVER_DB) },
        // Same posture as Isp above: re-clamp server-side rather than trust the window's own
        // field bounds. 1..=40_000 Hz mirrors the frequency field's own range (ToneWindow.tsx);
        // 0.5..=60s keeps a sweep from being pathologically fast (a near-zero duration blows up
        // chirp_phase's own ln(f1/f0)/duration division) or pathologically long.
        Signal::Chirp { f0, f1, duration_secs, log } => Signal::Chirp {
            f0: f0.clamp(1.0, 40_000.0),
            f1: f1.clamp(1.0, 40_000.0),
            duration_secs: duration_secs.clamp(0.5, 60.0),
            log,
        },
        // Same posture again: carrier mirrors the frequency field's own 1..=40_000 range;
        // mod_hz allows anything from a slow vibrato-style rate up to audio-rate modulation;
        // depth is AM's own defined 0..=1 range (0 = unmodulated, 1 = full "100%" modulation).
        Signal::Am { carrier_hz, mod_hz, depth } => Signal::Am {
            carrier_hz: carrier_hz.clamp(1.0, 40_000.0),
            mod_hz: mod_hz.clamp(0.1, 20_000.0),
            depth: depth.clamp(0.0, 1.0),
        },
        // deviation_hz isn't clamped relative to carrier_hz (a deviation exceeding the carrier is
        // acoustically odd but not unsafe or mathematically invalid — fm_phase handles it fine).
        Signal::Fm { carrier_hz, mod_hz, deviation_hz } => Signal::Fm {
            carrier_hz: carrier_hz.clamp(1.0, 40_000.0),
            mod_hz: mod_hz.clamp(0.1, 20_000.0),
            deviation_hz: deviation_hz.clamp(0.0, 20_000.0),
        },
        // Mirrors the window's own field bounds.
        Signal::Sync { interval_secs } => Signal::Sync {
            interval_secs: if interval_secs.is_finite() { interval_secs.clamp(0.5, 10.0) } else { 1.0 },
        },
        other => other,
    };
    let level_ceil_dbfs: f32 = if req.unsafe_mode { 0.0 } else { SAFE_PLAYBACK_CEILING_DBFS };
    let level_dbfs = if let Signal::Isp { db_over } | Signal::Isp16 { db_over } = signal {
        db_over as f32
    } else if req.level_dbfs.is_finite() {
        req.level_dbfs.clamp(-80.0, level_ceil_dbfs)
    } else {
        -20.0
    };
    let sample_ceil: f32 = if req.unsafe_mode { 1.0 } else { 0.891 };
    let params = GeneratorParams {
        signal,
        level_dbfs,
        rate_override: req.rate_override.filter(|r| (8_000..=768_000).contains(r)),
        seconds: req.seconds,
        sample_ceil,
    };

    state.replace(&app, SignalOwner::Generator, || cageq_monitor::TestSignal::start_generator(req.device, params))
}

/// The tunable tone's level ceiling and floor (dBFS). The ceiling is the generator window's safe
/// ceiling: a sine the user scrubs around is exactly the kind of signal a peak in the EQ can push
/// hard, so it gets no unsafe mode.
const TUNABLE_TONE_MAX_DBFS: f32 = cageq_monitor::signal::SAFE_PLAYBACK_CEILING_DBFS;
const TUNABLE_TONE_MIN_DBFS: f32 = -80.0;

/// `level_dbfs` clamped to the tunable tone's range, as a linear gain; non-finite reads as the floor.
fn tunable_tone_gain(level_dbfs: f32) -> f32 {
    let db = if level_dbfs.is_finite() { level_dbfs.clamp(TUNABLE_TONE_MIN_DBFS, TUNABLE_TONE_MAX_DBFS) } else { TUNABLE_TONE_MIN_DBFS };
    10f32.powf(db / 20.0)
}

/// The tunable tone's waveform as the UI sends it: `noise` for a narrow band instead of a sine.
fn tunable_tone_wave(noise: bool) -> cageq_monitor::tunable::Wave {
    use cageq_monitor::tunable::Wave;
    if noise { Wave::Noise } else { Wave::Sine }
}

/// Start the tunable tone (`cageq_monitor::tunable`) on `device` at `hz`, replacing whatever test
/// signal is playing (one slot, see `TestSignalState`). The frequency is clamped by the
/// oscillator itself (10 Hz up to 24 kHz or 0.45 of the device rate); the level here.
#[tauri::command]
fn start_tunable_tone(
    device: Option<String>,
    hz: f64,
    level_dbfs: f32,
    noise: bool,
    app: tauri::AppHandle,
    state: State<TestSignalState>,
) -> Result<(), String> {
    state.replace(&app, SignalOwner::Tone, || {
        cageq_monitor::TestSignal::start_tunable(device, hz, tunable_tone_gain(level_dbfs), tunable_tone_wave(noise))
    })
}

/// Move the playing tunable tone to `hz`. `at_ms` is when the UI saw the pointer there, on the UI's
/// own clock (`performance.now()` or an event's `timeStamp`): the oscillator replays the events at
/// their own spacing rather than as they arrive (see `cageq_monitor::tunable`). A plain command
/// so retunes run in the order they're sent. No-op unless the tunable tone is what's playing.
#[tauri::command]
fn retune_tunable_tone(at_ms: f64, hz: f64, state: State<TestSignalState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(tone) = guard.as_ref().and_then(|(_, s)| s.tone()) {
        tone.retune(at_ms, hz);
    }
    Ok(())
}

/// Set the playing tunable tone's level (glided, so a step doesn't click). No-op unless the
/// tunable tone is what's playing.
#[tauri::command]
fn set_tunable_tone_level(level_dbfs: f32, state: State<TestSignalState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(tone) = guard.as_ref().and_then(|(_, s)| s.tone()) {
        tone.set_gain(tunable_tone_gain(level_dbfs));
    }
    Ok(())
}

/// Switch the playing tunable tone between sine and noise band; the tone dips through the
/// change. No-op unless the tunable tone is what's playing.
#[tauri::command]
fn set_tunable_tone_wave(noise: bool, state: State<TestSignalState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(tone) = guard.as_ref().and_then(|(_, s)| s.tone()) {
        tone.set_wave(tunable_tone_wave(noise));
    }
    Ok(())
}

/// Stop the test signal if `owner` holds the slot (any, if `None`); a no-op otherwise, and if
/// nothing is playing.
///
/// Without waiting for it (`stop_detached`): a plain command runs on the thread every window's
/// IPC goes through, and waiting out the signal's fade and drain there froze every instrument for
/// as long. Still a plain command, not `async`: those run on a thread pool in no set order, and a
/// stop overtaking the start just before it would leave that signal playing. Plain commands run
/// in the order they're sent, and taking the signal out of the slot is all that has to happen in
/// that order.
#[tauri::command]
fn stop_test_signal(owner: Option<SignalOwner>, app: tauri::AppHandle, state: State<TestSignalState>) -> Result<(), String> {
    state.stop(&app, owner).map(|_| ())
}

/// Open the modern Windows Sound settings for the selected output, so the user can change its
/// playback format (sample rate / bit depth). CAGEq only *reads* the format (via the loopback's
/// mix rate) — the device-format property is read-only per Microsoft, so we point at the native
/// tool rather than reimplement it. When the selected device is the Windows
/// default, jump straight to its properties page (format dropdown); otherwise open the general
/// device list (there's no documented deep-link to a specific non-default device).
#[tauri::command]
fn open_output_settings(device: Option<String>) -> Result<(), String> {
    let is_default = match &device {
        None => true,
        Some(id) => cageq_monitor::default_render_id()
            .map(|d| d.to_ascii_lowercase().contains(&id.to_ascii_lowercase()))
            .unwrap_or(false),
    };
    let uri = if is_default {
        "ms-settings:sound-defaultoutputproperties"
    } else {
        "ms-settings:sound-devices"
    };
    open_uri(uri)
}

/// Fire-and-forget open of a URI via the OS shell. Windows only carries the `ms-settings:`
/// scheme this feature uses; elsewhere it's a no-op.
#[cfg(windows)]
fn open_uri(uri: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // `cmd /C start "" <uri>` — the empty "" is start's window-title arg, so the URI isn't
    // swallowed as the title. Handles the ms-settings: scheme that ShellExecute registers.
    // CREATE_NO_WINDOW keeps the transient cmd from flashing a console window.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    Command::new("cmd")
        .args(["/C", "start", "", uri])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}
#[cfg(not(windows))]
fn open_uri(_uri: &str) -> Result<(), String> {
    Ok(())
}

/// The raw headphone measurement + target curves (centered, shared dBr reference) for the
/// nerd overlays. Measurement/target-only, so it's fetched on its own rather than
/// threaded through the apply/slot pipeline. Relayed as-is (`{ raw_curve, target_curve }`).
/// `async`: downloads a curve not cached yet (see `warm_fit`).
#[tauri::command(async)]
fn measurement_curves(headphone: String, target: Option<String>, state: State<Backend>) -> Result<Value, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, .. } => {
            let (raw_curve, target_curve) = core.measurement_curves(&headphone, target.as_deref()).map_err(|e| e.to_string())?;
            Ok(json!({ "raw_curve": raw_curve, "target_curve": target_curve }))
        }
    }
}

/// Mobile export: a second, independent AutoEq PEQ pass that fits `band_count` filters
/// directly to the *combined response* of `filters` (a slot's own full cascade — fit + content
/// + tone, the same `Band[]` `ApplyResult::filters` already carries), not to a headphone
/// measurement. Relayed as-is (`{filters, preamp_db}`) — see `fit_export_eq`'s own Python
/// docstring for why it doesn't also return curve samples (the frontend already has
/// `composedCurveDb` to turn the returned bands back into a curve itself).
///
/// `async`: another independent SLSQP pass — see `apply`'s doc for why this needs Tauri's
/// blocking-thread-pool dispatch rather than running inline on the IPC thread.
///
/// `band_model`: the filter design of the app receiving the export (RBJ when absent — nearly
/// every app), independent of CAGEq's own playback model.
#[tauri::command(async)]
fn export_eq_fit(filters: Vec<Filter>, band_count: u32, band_model: Option<ResponseModel>, state: State<Backend>) -> Result<Value, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, .. } => {
            let (out_filters, preamp_db) =
                core.fit_export_eq(&filters, band_count, band_model.unwrap_or_default()).map_err(|e| e.to_string())?;
            Ok(json!({ "filters": out_filters, "preamp_db": preamp_db }))
        }
    }
}

/// The AutoEq target curves. Relayed as-is. `async`: downloads on the first run (see `warm_fit`).
#[tauri::command(async)]
fn list_targets(state: State<Backend>) -> Result<Value, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, .. } => {
            let targets = core.list_targets(false).map_err(|e| e.to_string())?;
            Ok(json!({ "targets": targets }))
        }
    }
}

/// The filter-model state the UI needs for its toggle: what the user asked for, what is
/// actually applied, and whether the current backend can realise the matched model at all
/// (the toggle is disabled with an explanation when it cannot).
#[derive(serde::Serialize)]
struct ResponseModelState {
    preference: ResponseModel,
    effective: ResponseModel,
    available: bool,
}

fn response_model_state(core: &Core) -> ResponseModelState {
    ResponseModelState {
        preference: core.response_model(),
        effective: core.effective_response_model(),
        available: core.analog_matched_available(),
    }
}

#[tauri::command]
fn get_response_model(state: State<Backend>) -> Result<ResponseModelState, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, .. } => Ok(response_model_state(core)),
    }
}

/// What `set_response_model` returns: the new state, plus the config re-applied (re-fitted)
/// for it — `None` when nothing was applied yet.
#[derive(serde::Serialize)]
struct ResponseModelUpdate {
    state: ResponseModelState,
    applied: Option<ApplyResult>,
}

/// Set and persist the filter-model preference, and re-apply: slots are re-fitted for the
/// effective model (instant when that fit is cached). Persisted even when the backend cannot
/// honour it, so it takes effect the moment one that can is active.
#[tauri::command(async)]
fn set_response_model(model: ResponseModel, state: State<Backend>) -> Result<ResponseModelUpdate, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, eq, .. } => {
            update_settings(|s| s.response_model = model);
            let applied = match core.update_response_model(model) {
                None => None,
                Some(r) => Some(apply_result(r.map_err(|e| e.to_string())?, eq)),
            };
            Ok(ResponseModelUpdate { state: response_model_state(core), applied })
        }
    }
}

/// The current loudness settings (base pre-gain + mode).
#[tauri::command]
fn get_loudness(state: State<Backend>) -> Result<LoudnessSettings, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, .. } => Ok(core.loudness()),
    }
}

/// What `set_loudness` returns: the (clamped, persisted) settings, plus the config
/// re-applied with them — so the UI's shown preamp/cageq.txt updates live.
#[derive(serde::Serialize)]
struct LoudnessUpdate {
    settings: LoudnessSettings,
    /// Present when a config was already applied and re-applying it succeeded.
    applied: Option<ApplyResult>,
}

/// Set the loudness settings (base pre-gain, true-peak headroom, and the
/// Comparison/FinalVolume mode), persist them, and re-apply the current config so the change
/// takes effect immediately. Both dB fields are clamped to attenuation only (−40..0 dB): a
/// positive value would be a boost, which the safety model must never allow.
// Async (so off the main thread): it blocks for a volume ramp.
#[tauri::command(async)]
fn set_loudness(settings: LoudnessSettings, state: State<Backend>) -> Result<LoudnessUpdate, String> {
    match state.inner() {
        Backend::Failed(e) => Err(e.clone()),
        Backend::Ready { core, eq, .. } => {
            let base = if settings.base_pregain_db.is_finite() {
                settings.base_pregain_db.clamp(-40.0, 0.0)
            } else {
                DEFAULT_BASE_PREGAIN_DB
            };
            let isp_headroom = if settings.isp_headroom_db.is_finite() {
                settings.isp_headroom_db.clamp(-40.0, 0.0)
            } else {
                DEFAULT_ISP_HEADROOM_DB
            };
            let settings = LoudnessSettings { base_pregain_db: base, isp_headroom_db: isp_headroom, mode: settings.mode };
            update_settings(|s| s.loudness = settings); // persist without wiping the selection
            // update_loudness sets the settings and pushes them live — ramping a volume
            // increase, or writing directly for a decrease. Blocks for the ramp.
            let applied = loudness_applied(core.update_loudness(settings), eq)?;
            Ok(LoudnessUpdate { settings, applied })
        }
    }
}

/// What a loudness change re-applied: nothing (nothing was active), the new correction, or the
/// error that kept it from applying. The error used to be folded into "nothing", so a refused
/// or unwritable change looked as if it had taken effect while the old preamp kept playing.
fn loudness_applied(
    reapplied: Option<Result<Applied, cageq_core::CoreError>>,
    eq: &Arc<dyn EqBackend>,
) -> Result<Option<ApplyResult>, String> {
    match reapplied {
        None => Ok(None),
        Some(Ok(applied)) => Ok(Some(apply_result(applied, eq))),
        Some(Err(e)) => Err(e.to_string()),
    }
}

/// Preview the dB the preamp would change if `settings` were applied to the active
/// config (positive = louder) — for the confirm dialog. `None` if nothing active.
#[tauri::command]
fn preview_loudness(settings: LoudnessSettings, state: State<Backend>) -> Option<f64> {
    match state.inner() {
        Backend::Ready { core, .. } => core.preview_preamp_delta(settings),
        Backend::Failed(_) => None,
    }
}

/// Whether the "switching to Final volume" confirmation is enabled.
#[tauri::command]
fn get_confirm_final_volume() -> bool {
    load_settings().confirm_final_volume
}

/// Enable/disable the confirmation ("don't ask again" clears it; a UI checkbox
/// re-enables it).
#[tauri::command]
fn set_confirm_final_volume(enabled: bool) {
    update_settings(|s| s.confirm_final_volume = enabled);
}

/// Has the user already dismissed the one-time "try CAGEq's own engine" nudge?
#[tauri::command]
fn get_apo_nudge_dismissed() -> bool {
    load_settings().apo_nudge_dismissed
}

/// Dismiss the nudge permanently — there is no un-dismiss; the Engine button itself stays
/// reachable regardless, so nothing is actually lost by dropping this.
#[tauri::command]
fn set_apo_nudge_dismissed() {
    update_settings(|s| s.apo_nudge_dismissed = true);
}

/// Backend status for the UI: startup verdict and where the config is written. No
/// sidecar/watchdog health to report any more — nothing here spawns one.
#[tauri::command]
fn status(state: State<Backend>) -> Status {
    match state.inner() {
        Backend::Failed(e) => Status {
            startup: format!("init failed: {e}"),
            config_dir: "-".into(),
            config_source: "-".into(),
        },
        Backend::Ready { core, config_dir, config_source, .. } => Status {
            startup: format!("{:?}", core.startup_decision()),
            config_dir: config_dir.clone(),
            config_source: config_source.clone(),
        },
    }
}

// --- persisted settings (minimal) -----------------------------------

/// The app's persisted settings. A struct (not a bare value) so it can grow without
/// invalidating older files; `#[serde(default)]` fills in anything a prior version
/// didn't write.
#[derive(serde::Serialize, serde::Deserialize)]
struct AppSettings {
    #[serde(default)]
    loudness: LoudnessSettings,
    /// Last-used headphone/target, restored into the pickers on the next launch.
    #[serde(default)]
    selection: Selection,
    /// Content hash of the last cageq.txt CAGEq wrote. Compared on the next
    /// startup to tell "unchanged" from "safe-state still active" / "externally edited".
    #[serde(default)]
    last_hash: Option<String>,
    /// Confirm before switching to Finale Lautstärke (the volume jump).
    /// Defaults on; the dialog's "don't ask again" clears it, a UI checkbox re-enables.
    #[serde(default = "default_true")]
    confirm_final_volume: bool,
    /// Resume state — the last editable session (active slot, device, per-slot
    /// inputs) so the app restores and re-applies on the next launch. An opaque,
    /// UI-owned JSON blob (shape defined by the frontend): the backend only persists and
    /// returns it, so adding a field there never needs a Rust change.
    #[serde(default)]
    resume: Option<Value>,
    /// Preset library — the user's saved session presets and filter templates. Same
    /// opaque UI-owned-blob treatment as `resume` (persist + return verbatim).
    #[serde(default)]
    library: Option<Value>,
    /// The one-time "try CAGEq's own engine" nudge, shown while Equalizer APO is the active
    /// backend, dismissed. Explicit and permanent (not per-session, unlike the foreign-config
    /// notice): the point is to mention the option exactly once and then respect a "no", not
    /// to keep re-litigating it every launch for someone who has already decided to stay on
    /// EqAPO.
    #[serde(default)]
    apo_nudge_dismissed: bool,
    /// The user's filter-model preference (warping-corrected vs RBJ). A preference, not a
    /// guarantee: it only takes effect on a backend with `Capabilities::analog_matched`.
    #[serde(default)]
    response_model: ResponseModel,
}

fn default_true() -> bool {
    true
}

impl Default for AppSettings {
    fn default() -> Self {
        AppSettings {
            loudness: LoudnessSettings::default(),
            selection: Selection::default(),
            last_hash: None,
            confirm_final_volume: true,
            resume: None,
            library: None,
            apo_nudge_dismissed: false,
            response_model: ResponseModel::default(),
        }
    }
}

/// The last-applied headphone and target, by their catalogue paths (stable ids).
#[derive(Default, Clone, serde::Serialize, serde::Deserialize)]
struct Selection {
    #[serde(default)]
    headphone: Option<String>,
    #[serde(default)]
    target: Option<String>,
}

/// settings.json location: `%APPDATA%\CAGEq\settings.json`, overridable via
/// CAGEQ_SETTINGS_PATH (used by tests to avoid touching the real profile).
fn settings_path() -> PathBuf {
    if let Ok(p) = env::var("CAGEQ_SETTINGS_PATH") {
        return PathBuf::from(p);
    }
    let base = env::var("APPDATA").map(PathBuf::from).unwrap_or_else(|_| std::env::temp_dir());
    base.join("CAGEq").join("settings.json")
}

/// Load persisted settings, or defaults if the file is missing/unreadable/corrupt
/// (a bad settings file must never stop the app from starting).
fn load_settings() -> AppSettings {
    load_settings_from(&settings_path())
}

fn load_settings_from(path: &Path) -> AppSettings {
    read_settings(path).unwrap_or_default()
}

/// [`try_load_settings`], trying again for a moment when the file can't be read: a virus scanner
/// or a backup may hold it just then.
fn read_settings(path: &Path) -> std::io::Result<AppSettings> {
    for _ in 0..4 {
        if let Ok(settings) = try_load_settings(path) {
            return Ok(settings);
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    try_load_settings(path)
}

/// Why the saved session or presets could not be handed to the UI. An error rather than "there
/// are none", which the UI would take for a clean install and save over.
fn settings_error(e: std::io::Error) -> String {
    format!(
        "could not read the saved settings ({}): {e}. Changes are not saved until CAGEq is restarted.",
        settings_path().display()
    )
}

/// The settings at `path`: defaults when there is no file, and an error when there is one
/// that can't be read right now (locked, say), so nothing gets saved over it.
///
/// A file that reads but doesn't parse (cut short by a crash mid-write, or written by a newer
/// build with a value this one doesn't know) is moved aside to a numbered
/// `settings.unreadable-N.json` first, then treated as missing. It used to be treated as missing
/// in place, and the next ordinary save wrote the defaults over it: the preset library, resume
/// state and everything else, gone for good.
fn try_load_settings(path: &Path) -> std::io::Result<AppSettings> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(AppSettings::default()),
        Err(e) => return Err(e),
    };
    match serde_json::from_str(&text) {
        Ok(settings) => Ok(settings),
        Err(parse) => {
            let kept = unreadable_settings_path(path);
            std::fs::rename(path, &kept)?;
            eprintln!("[cageq] settings unreadable ({parse}); kept as {} and starting from defaults", kept.display());
            Ok(AppSettings::default())
        }
    }
}

/// The first free `<stem>.unreadable-N.json` beside `path`: never one already there, so an
/// older unreadable copy is never overwritten by a newer one.
fn unreadable_settings_path(path: &Path) -> PathBuf {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("settings");
    (1u32..)
        .map(|n| path.with_file_name(format!("{stem}.unreadable-{n}.json")))
        .find(|p| !p.exists())
        .expect("an unused name")
}

/// Persist settings (best-effort; creates the parent dir).
fn save_settings_to(path: &Path, s: &AppSettings) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let json = serde_json::to_string_pretty(s).map_err(std::io::Error::other)?;
    // Written beside it and renamed over it, so a crash mid-write leaves the old file whole
    // rather than a truncated one.
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, path)
}

/// Serializes the load-modify-save cycle below across Tauri commands, which each run on their
/// own thread (`spawn_blocking`) and so can genuinely race here. Without it, two commands
/// touching settings close together (e.g. `apply()` persisting `last_hash` racing the
/// frequently-fired `set_resume()`) could both read the same on-disk snapshot and each write
/// back only their own edit — whichever finishes last silently clobbers the other's. Losing
/// `last_hash` in particular is the worst case: it feeds directly into the next launch's
/// startup-integrity verdict.
static SETTINGS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Update one field of the persisted settings without clobbering the others
/// (load-modify-save). Best-effort; a failed write just loses the update.
fn update_settings(edit: impl FnOnce(&mut AppSettings)) {
    update_settings_at(&settings_path(), edit)
}

/// [`update_settings`] on the file at `path`. A file that exists but can't be read right now
/// is left alone: saving over it would replace everything in it with this one edit on defaults.
fn update_settings_at(path: &Path, edit: impl FnOnce(&mut AppSettings)) {
    let _guard = SETTINGS_LOCK.lock().unwrap();
    let Ok(mut s) = read_settings(path) else { return };
    edit(&mut s);
    let _ = save_settings_to(path, &s);
}

// --- backend setup --------------------------------------------------------

/// Lets which backend is actually driving audio change without restarting the app.
///
/// `Core` and every backend-scoped command hold one `Arc<dyn EqBackend>` for the process's
/// whole lifetime — this is that object. Every trait method just forwards to whatever
/// concrete backend is currently behind the mutex; only [`Self::replace`] ever changes what
/// that is. Nothing downstream (the foreign-config commands) needs to know a swap can happen
/// at all.
///
/// The backend was originally chosen once at startup and never revisited — reasonable until
/// there was a way to change the choice *from inside a running app* (the setup wizard). A
/// full app restart to pick that up would work too, but nothing about the fitting or the UI's
/// slot/curve state actually depends on which backend is behind
/// this trait object, so restarting the whole app to change only that would be throwing away
/// more than the swap actually touches.
struct SwitchableBackend(std::sync::Mutex<Arc<dyn EqBackend>>);

impl SwitchableBackend {
    fn new(initial: Arc<dyn EqBackend>) -> Self {
        Self(std::sync::Mutex::new(initial))
    }

    fn current(&self) -> Arc<dyn EqBackend> {
        Arc::clone(&self.0.lock().unwrap())
    }

    fn replace(&self, new: Arc<dyn EqBackend>) {
        *self.0.lock().unwrap() = new;
    }
}

impl EqBackend for SwitchableBackend {
    fn capabilities(&self) -> Capabilities {
        self.current().capabilities()
    }
    fn apply(&self, configs: &[DeviceConfig]) -> Result<String, BackendError> {
        self.current().apply(configs)
    }
    fn write_safe_state(&self) -> Result<(), BackendError> {
        self.current().write_safe_state()
    }
    fn startup_decision(&self, expected_hash: Option<&str>) -> Result<StartupDecision, BackendError> {
        self.current().startup_decision(expected_hash)
    }
    fn drives_endpoint(&self, device_id: &str) -> bool {
        self.current().drives_endpoint(device_id)
    }
    fn location(&self) -> String {
        self.current().location()
    }
    fn applied_text(&self) -> Option<String> {
        self.current().applied_text()
    }
    fn foreign_directives(&self) -> Result<Vec<String>, BackendError> {
        self.current().foreign_directives()
    }
    fn disable_foreign_config(&self) -> Result<bool, BackendError> {
        self.current().disable_foreign_config()
    }
    fn restore_foreign_config(&self) -> Result<bool, BackendError> {
        self.current().restore_foreign_config()
    }
}

/// Build the concrete backend setup should currently be pointing at — CAGEq's own APO if it is
/// actually attached to an endpoint (deliberately "is it attached", not "is the DLL present":
/// registering it is an explicit, elevated install step, so nobody is moved between audio
/// engines by an app update alone), the Equalizer APO backend otherwise.
fn choose_backend(config_dir: &Path) -> Arc<dyn EqBackend> {
    if cageq_apo_backend::is_installed() {
        Arc::new(cageq_apo_backend::CageqApoBackend::default())
    } else {
        Arc::new(EqApoBackend::new(config_dir))
    }
}

/// Keep the live backend in sync with reality. What setup *should* have
/// chosen can change without this process hearing about it directly — the in-app wizard runs
/// the elevated helper as a separate process, and the standalone cageq-apo-setup.exe can be
/// run outside the app entirely. Rather than have either of those somehow notify a running
/// CAGEq, this just re-checks on every status poll and swaps in place if reality disagrees,
/// which is also why the setup DTO never actually needed a "restart to take effect" state.
///
/// `owns_transitions` (true only for the in-process APO, see [`Capabilities`]) doubles as the
/// backend-identity check here — the trait is about behaviour, not identity, but the two have
/// coincided since there have only ever been two backends and this is exactly the property the
/// UI already treats as synonymous with "is CAGEq's own APO".
fn reconcile_backend(switch: &SwitchableBackend, core: &Core) {
    let should_be_apo = cageq_apo_backend::is_installed();
    let is_apo = switch.current().capabilities().owns_transitions;
    if should_be_apo == is_apo {
        return;
    }
    // Resolved fresh rather than reusing `Backend::Ready.config_dir`: that field is whatever
    // the *previous* backend reported for `location()`, which for CAGEq's own APO isn't a
    // filesystem path at all — not something to feed back into `EqApoBackend::new`.
    let (config_dir, _) = resolve_config_dir();
    switch.replace(choose_backend(&config_dir));
    // Push whatever's already active through the newly-loaded backend, and remember what it
    // wrote: the next launch's startup check compares against this, and left at the old
    // backend's hash it would report CAGEq's own files as changed outside it.
    if let Some(Ok(applied)) = core.reapply() {
        update_settings(|s| s.last_hash = Some(applied.hash));
    }
}

/// Build the app's `Backend`: resolve where cageq.txt lives, choose the EQ backend
/// (Equalizer APO or CAGEq's own APO), and start `Core` over it. No sidecar to resolve
/// any more — `Core::start` doesn't take one.
fn build_backend() -> Backend {
    let (config_dir, config_source) = resolve_config_dir();
    // `cageq-catalog`'s HTTP cache (measurement/target CSVs, the headphone/target index)
    // reads this — set before anything might fetch, same as it was set before the
    // sidecar (which used to read it too) was ever spawned.
    set_cache_dir_env(&resolve_cache_dir());
    let settings = load_settings();
    let _ = std::fs::create_dir_all(&config_dir);
    // The single place a backend is chosen — wrapped so setup can change
    // that choice later without restarting (see `SwitchableBackend`).
    let switch = Arc::new(SwitchableBackend::new(choose_backend(&config_dir)));
    let eq: Arc<dyn EqBackend> = switch.clone();
    // Where the UI says the applied state lives — asked of the backend rather than assumed,
    // since the two keep their configuration in entirely different places.
    let reported_dir = eq.location();
    match Core::start(Arc::clone(&eq), settings.last_hash.as_deref()) {
        Ok(core) => {
            core.set_loudness(settings.loudness); // restore settings
            core.set_response_model(settings.response_model); // and the filter-model preference
            Backend::Ready {
                core,
                eq,
                config_dir: reported_dir,
                switch,
                config_source,
            }
        }
        Err(e) => Backend::Failed(format!("backend init failed: {e}")),
    }
}

/// Resolve where cageq.txt is written, plus a human label of how it was found (for
/// the UI). Precedence: an explicit `CAGEQ_CONFIG_DIR` override (dev/tests) → the
/// detected Equalizer APO config dir (the real target that affects audio) → a
/// dev temp folder, so the app still runs on a machine without EqAPO installed.
fn resolve_config_dir() -> (PathBuf, String) {
    if let Ok(dir) = env::var("CAGEQ_CONFIG_DIR") {
        return (PathBuf::from(dir), "override (CAGEQ_CONFIG_DIR)".into());
    }
    if let Some(dir) = detect_eqapo_config_dir() {
        let label = format!("Equalizer APO — {}", dir.display());
        return (dir, label);
    }
    let dev = std::env::temp_dir().join("cageq-dev-config");
    (dev, "dev temp (Equalizer APO not detected)".into())
}

/// Where `cageq-catalog` caches downloaded AutoEq data (the headphone/target index plus every
/// fetched measurement/target CSV); it reads `CAGEQ_CACHE_DIR`. Precedence: an explicit
/// override (dev/tests) → `%LOCALAPPDATA%\CAGEq\cache` → a dev temp folder off-Windows. Must be a
/// stable, persistent location — it used to default to the OS temp dir whenever this env var
/// was unset, which is exactly what always happened, since nothing here ever set it. Temp is
/// fair game for Storage Sense/disk-cleanup tools to wipe, so a slot the user had already used —
/// and reasonably expects cached — would silently re-hit GitHub after any such cleanup. `%LOCALAPPDATA%` is the same kind of per-user, persistent-until-uninstall location the
/// rest of the app data lives in, so caches survive reboots and cleanup sweeps like they should.
fn resolve_cache_dir() -> PathBuf {
    if let Ok(dir) = env::var("CAGEQ_CACHE_DIR") {
        return PathBuf::from(dir);
    }
    if let Ok(local) = env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("CAGEq").join("cache");
    }
    std::env::temp_dir().join("cageq-cache") // non-Windows dev fallback
}

/// Export `CAGEQ_CACHE_DIR` for `cageq-catalog` to read. `set_var` is `unsafe` (it can race
/// another thread's `env::var` read) — sound here because this runs once, synchronously, before
/// `run()` spawns any thread that might read the environment concurrently.
fn set_cache_dir_env(dir: &Path) {
    unsafe { env::set_var("CAGEQ_CACHE_DIR", dir) };
}


/// The windows last reported as minimised, by label (`tell_minimised`).
#[derive(Default)]
struct Minimised(std::sync::Mutex<std::collections::HashSet<String>>);

/// Tell `window`'s page when it's minimised, or no longer, so its views stop drawing: WebView2 leaves
/// following that to the host and wry doesn't do it, so a minimised window drew at the display's
/// full rate (measured: half a core, and as much GPU as on screen). Not with the controller's
/// `SetIsVisible`, which is made for this but slows every view switch from then on — see the
/// frontend's pageHidden.ts. Only on a change: this runs on every step of a resize.
fn tell_minimised(window: &tauri::Window) {
    use tauri::{Emitter, Manager};
    let minimised = window.is_minimized().unwrap_or(false);
    let label = window.label();
    let changed = match window.state::<Minimised>().0.lock() {
        Ok(mut set) if minimised => set.insert(label.to_string()),
        Ok(mut set) => set.remove(label),
        Err(_) => return,
    };
    if changed {
        let _ = window.emit("window-minimised", serde_json::json!({ "label": label, "minimised": minimised }));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Rasterize the page's own content (the panels, text, the slot chips' glow) on the CPU, on
    // the renderer's raster threads, instead of on the GPU process's main thread. The default (GPU
    // raster) puts a slot switch's repaint there as one 5-16 ms task at 4K, and every canvas
    // waits behind it — the scopes', drawn on a worker, included — so a frame or two dropped on
    // each switch (measured: 0 in 48 switches with this, 1-3 a switch without; steady-state CPU
    // within noise).
    //
    // And let a WebGL canvas show light above white on an HDR screen: the browser has it
    // (`drawingBufferToneMapping`), but still switched off. Without it the scopes just show up to
    // white (hdrScreen.ts). The way without a switch, a copy to a WebGPU canvas every frame, doubled
    // the GPU process's work (measured: 700 -> 1420 million cycles a second; with this 765).
    //
    // WebView2 appends this variable to the browser arguments Tauri passes, and
    // takes it for every window this process opens, pop-outs included: they must all match.
    // Set before anything spawns a thread or creates a webview; appended to any value already set.
    #[cfg(windows)]
    {
        const VAR: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
        const ARGS: [&str; 2] = ["--disable-gpu-rasterization", "--enable-blink-features=WebGLToneMapping"];
        let mut args = std::env::var(VAR).unwrap_or_default();
        for arg in ARGS {
            if !args.contains(arg) {
                if !args.is_empty() {
                    args.push(' ');
                }
                args.push_str(arg);
            }
        }
        std::env::set_var(VAR, args);
    }

    let mut builder = tauri::Builder::default();

    // Enforce a single instance so two CAGEq processes never race on cageq.txt.
    // Must be registered first (plugin docs). A second launch focuses the existing
    // window instead of starting a rival writer, then exits.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            use tauri::Manager;
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }));
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(Minimised::default()) // before any window: it can be resized before `setup` runs
        // Release a destroyed webview's stream channels. Without this the closed pop-out scope
        // window's channel stays subscribed forever and its ~20 KB/frame payloads pile up in
        // Tauri's `ChannelDataIpcQueue` — a ~1 MB/s leak in *this* process, see `StreamSubs`.
        .on_window_event(|window, event| {
            // Minimising comes as a resize, and so does coming back.
            if matches!(event, tauri::WindowEvent::Resized(_)) {
                tell_minimised(window);
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                use tauri::Manager;
                drop_subs(&window.state::<StreamSubs>(), window.label());
                if let Ok(mut set) = window.state::<Minimised>().0.lock() {
                    set.remove(window.label()); // a pop-out opened again starts out visible
                }
                // Backend-side guarantee that closing the tone-generator window always stops
                // playback, independent of whether that window's own React cleanup gets to run
                // (per the comment above, it may not) — the frontend's own stop-on-close is a
                // nicety, this is the actual safety net. Only the generator's own signal: if the
                // main window's tone or self-test has taken the slot since, that one plays on.
                if window.label() == "tone" {
                    let _ = window.state::<TestSignalState>().stop(window.app_handle(), Some(SignalOwner::Generator));
                }
            }
        })
        .setup(|app| {
            use tauri::Manager;
            app.manage(build_backend());
            app.manage(MonitorState::default());
            app.manage(TestSignalState::default());
            app.manage(ScopeViewers::default());
            app.manage(SpecFftSizeState::default());
            app.manage(LufsResetState::default());
            app.manage(StreamSubs::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            export_library_file,
            import_library_file,
            export_impulse_file,
            apply,
            seed_slot,
            warm_fit,
            activate_slot,
            isolate,
            copy_slot,
            set_device,
            status,
            list_headphones,
            list_devices,
            apo_setup_status,
            engine_changes_blocked,
            apo_setup_run,
            config_foreign_directives,
            disable_foreign_config,
            restore_foreign_config,
            start_monitor,
            stop_monitor,
            set_scope_viewer,
            set_spectrum_fft_size,
            reset_lufs_meter,
            subscribe_meter,
            subscribe_spectrum,
            subscribe_scope,
            subscribe_shared,
            stream_heartbeat,
            start_test_signal,
            start_test_generator,
            start_tunable_tone,
            retune_tunable_tone,
            set_tunable_tone_level,
            set_tunable_tone_wave,
            stop_test_signal,
            open_output_settings,
            list_targets,
            measurement_curves,
            export_eq_fit,
            get_loudness,
            set_loudness,
            get_response_model,
            set_response_model,
            slot_fits,
            preview_loudness,
            get_confirm_final_volume,
            set_confirm_final_volume,
            get_apo_nudge_dismissed,
            set_apo_nudge_dismissed,
            get_selection,
            get_resume,
            set_resume,
            get_library,
            set_library
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app_handle, _event| {});
}

#[cfg(test)]
mod tests {
    use super::*;
    use cageq_core::LoudnessMode;

    #[test]
    fn a_suggested_file_name_loses_what_windows_forbids() {
        assert_eq!(safe_file_name(r#"HD 600: "open" <A/B>?"#), "HD 600_ _open_ _A_B__");
        assert_eq!(safe_file_name("  Sennheiser HD 800 S.  "), "Sennheiser HD 800 S");
        assert_eq!(safe_file_name("DT 770 Pro 80 Ω"), "DT 770 Pro 80 Ω");
    }

    /// A synthetic measurement (used by the offline e2e test so it needs no network):
    /// +5 dB ~3 kHz, -3 dB ~6 kHz, gentle bass rise.
    fn demo_inputs() -> Map<String, Value> {
        let mut pts = Vec::new();
        let mut f = 20.0_f64;
        while f <= 20_000.0 {
            let lg = f.log10();
            let bump3k = 5.0 * (-0.5 * ((lg - 3000.0_f64.log10()) / 0.08).powi(2)).exp();
            let dip6k = -3.0 * (-0.5 * ((lg - 6000.0_f64.log10()) / 0.06).powi(2)).exp();
            let bass = 3.0 * (-0.5 * ((lg - 45.0_f64.log10()) / 0.35).powi(2)).exp();
            pts.push(json!({ "frequency": f, "raw_db": bump3k + dip6k + bass }));
            f *= 1.05;
        }
        let mut m = Map::new();
        m.insert("measurement".into(), Value::Array(pts));
        m
    }

    /// Exercises the app's wiring end to end (no Tauri/GUI, no sidecar): start a Core
    /// and apply a synthetic measurement through the Rust fit pipeline, asserting a
    /// real cageq.txt is written.
    #[test]
    fn dev_backend_applies_end_to_end() {
        let dir = std::env::temp_dir().join(format!("cageq-app-it-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);

        let core = Core::start(Arc::new(EqApoBackend::new(&dir)), None).expect("core should start");
        let request = CalcRequest { device: "Test DAC".into(), inputs: demo_inputs() };
        let applied = core.apply(request).expect("apply should compute + write");

        let text = std::fs::read_to_string(dir.join("cageq.txt")).unwrap();
        assert!(text.contains("Device: Test DAC"), "{text}");
        assert!(text.contains("Filter 1:"), "at least one filter written: {text}");
        assert!(!applied.hash.is_empty());

        drop(core);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The real catalogue path: list headphones (a real GitHub fetch via
    /// `cageq-catalog`), then fit the first one. Soft-skips on a network error.
    #[test]
    fn dev_backend_applies_a_catalogue_headphone() {
        let dir = std::env::temp_dir().join(format!("cageq-app-cat-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        let core = Core::start(Arc::new(EqApoBackend::new(&dir)), None).expect("core should start");

        let list = match core.list_headphones(false) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("skipping catalogue apply (network?): {e}");
                let _ = std::fs::remove_dir_all(&dir);
                return;
            }
        };
        let hp = list.first().expect("at least one headphone in the catalogue");
        let (name, path) = (hp.name.clone(), hp.path.clone());

        let mut inputs = Map::new();
        inputs.insert("headphone".into(), Value::String(path));
        core.apply(CalcRequest { device: name.clone(), inputs }).expect("apply a catalogue headphone");

        let text = std::fs::read_to_string(dir.join("cageq.txt")).unwrap();
        assert!(text.contains(&format!("Device: {name}")), "{text}");
        assert!(text.contains("Filter 1:"), "{text}");

        drop(core);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn preamp_line(text: &str) -> String {
        text.lines().find(|l| l.starts_with("Preamp:")).expect("a Preamp line").to_string()
    }

    /// Changing the loudness settings and re-applying updates the written preamp
    /// live: FinalVolume (max clipping-free, -G_max_peak) differs from Comparison
    /// (base pre-gain + loudness match) for a non-flat curve.
    #[test]
    fn loudness_mode_changes_the_written_preamp_on_reapply() {
        let dir = std::env::temp_dir().join(format!("cageq-app-loud-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        let core = Core::start(Arc::new(EqApoBackend::new(&dir)), None).expect("core should start");

        // Default (Comparison, -9 dB base pre-gain).
        core.apply(CalcRequest { device: "Dev".into(), inputs: demo_inputs() }).expect("apply");
        let comparison = preamp_line(&std::fs::read_to_string(dir.join("cageq.txt")).unwrap());

        // Switch to FinalVolume and re-apply the same config.
        core.set_loudness(LoudnessSettings { base_pregain_db: -9.0, mode: LoudnessMode::FinalVolume, ..Default::default() });
        core.reapply().expect("something was applied").expect("reapply ok");
        let final_vol = preamp_line(&std::fs::read_to_string(dir.join("cageq.txt")).unwrap());

        assert_ne!(comparison, final_vol, "mode change should move the preamp");

        drop(core);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Persisted settings round-trip through the settings.json file (path-based
    /// helpers, so no global env mutation and the real profile is untouched).
    #[test]
    fn settings_persist_and_reload() {
        let path = std::env::temp_dir().join(format!("cageq-settings-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&path);

        assert_eq!(load_settings_from(&path).loudness, LoudnessSettings::default(), "missing -> defaults");

        let want = LoudnessSettings { base_pregain_db: -6.0, isp_headroom_db: -2.0, mode: LoudnessMode::FinalVolume };
        let selection = Selection { headphone: Some("measurements/x.csv".into()), target: Some("targets/y.csv".into()) };
        save_settings_to(
            &path,
            &AppSettings {
                loudness: want,
                selection: selection.clone(),
                last_hash: Some("abc123".into()),
                confirm_final_volume: false,
                apo_nudge_dismissed: false,
                resume: Some(serde_json::json!({ "activeSlot": "B", "deviceId": "dev-1" })),
                library: Some(serde_json::json!({ "presets": [{ "id": "p1", "name": "Warm & Relaxed" }], "templates": [] })),
                response_model: ResponseModel::AnalogMatched,
            },
        )
        .expect("save");
        let reloaded = load_settings_from(&path);
        assert_eq!(reloaded.loudness, want, "reloaded loudness should match saved");
        assert_eq!(reloaded.selection.headphone, selection.headphone, "reloaded headphone should match");
        assert_eq!(reloaded.selection.target, selection.target, "reloaded target should match");
        assert_eq!(reloaded.last_hash.as_deref(), Some("abc123"), "reloaded hash should match");
        assert!(!reloaded.confirm_final_volume, "reloaded confirm flag should match saved (false)");
        assert_eq!(reloaded.response_model, ResponseModel::AnalogMatched, "the filter-model preference should round-trip");
        // The resume blob round-trips verbatim (UI-owned shape).
        assert_eq!(reloaded.resume.as_ref().and_then(|r| r["activeSlot"].as_str()), Some("B"), "resume blob should round-trip");
        // The preset library round-trips verbatim too.
        assert_eq!(
            reloaded.library.as_ref().and_then(|l| l["presets"][0]["name"].as_str()),
            Some("Warm & Relaxed"),
            "library blob should round-trip"
        );
        // A missing field (old settings.json) defaults the confirm flag ON, and — predating
        // isp_headroom_db entirely — defaults that field too rather than failing to load.
        std::fs::write(&path, r#"{"loudness":{"base_pregain_db":-9.0,"mode":"Comparison"}}"#).unwrap();
        let reloaded = load_settings_from(&path);
        assert!(reloaded.confirm_final_volume, "missing confirm flag defaults to true");
        assert_eq!(reloaded.response_model, ResponseModel::Rbj, "a settings.json from before the model existed loads as RBJ");
        assert_eq!(
            reloaded.loudness.isp_headroom_db, DEFAULT_ISP_HEADROOM_DB,
            "missing isp_headroom_db (pre-existing settings.json) should default, not fail to load"
        );

        let _ = std::fs::remove_file(&path);
    }

    /// A settings file that no longer parses is kept, not replaced by defaults on the next save:
    /// that save used to wipe the preset library.
    #[test]
    fn an_unreadable_settings_file_is_kept_not_overwritten() {
        let dir = std::env::temp_dir().join(format!("cageq-settings-unreadable-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let broken = r#"{"library":{"presets":[{"id":"p1","name":"Mine"}]},"loudness":{"base_pregain_db":-6.0,"mo"#;
        std::fs::write(&path, broken).unwrap();

        update_settings_at(&path, |s| s.confirm_final_volume = false);

        let kept = dir.join("settings.unreadable-1.json");
        assert_eq!(std::fs::read_to_string(&kept).expect("the unreadable file must be kept"), broken);
        assert!(!load_settings_from(&path).confirm_final_volume, "the edit is saved to a fresh file");

        // A second unreadable file doesn't overwrite the first one kept.
        std::fs::write(&path, "not json").unwrap();
        let _ = load_settings_from(&path);
        assert_eq!(std::fs::read_to_string(&kept).unwrap(), broken);
        assert_eq!(std::fs::read_to_string(dir.join("settings.unreadable-2.json")).unwrap(), "not json");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A settings file that is there but can't be read (here: a directory in its place) is not
    /// saved over.
    #[test]
    fn a_settings_file_that_cannot_be_read_is_not_saved_over() {
        let path = std::env::temp_dir().join(format!("cageq-settings-locked-{}.json", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        update_settings_at(&path, |s| s.confirm_final_volume = false);
        assert!(path.is_dir(), "nothing may have been written in its place");
        // And the UI hears that it can't be read, not that nothing is saved.
        assert!(read_settings(&path).is_err());
        let _ = std::fs::remove_dir_all(&path);
    }

    /// Saving goes through a temp file and a rename, and leaves no temp file behind.
    #[test]
    fn settings_are_saved_whole() {
        let path = std::env::temp_dir().join(format!("cageq-settings-atomic-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&path);
        update_settings_at(&path, |s| s.last_hash = Some("h1".into()));
        update_settings_at(&path, |s| s.last_hash = Some("h2".into()));
        assert_eq!(load_settings_from(&path).last_hash.as_deref(), Some("h2"));
        assert!(!path.with_extension("json.tmp").exists());
        let _ = std::fs::remove_file(&path);
    }

    /// A loudness change whose re-apply failed is an error, not "nothing was applied".
    #[test]
    fn a_failed_loudness_reapply_is_reported() {
        let eq: Arc<dyn EqBackend> = Arc::new(EqApoBackend::new(std::env::temp_dir()));
        assert_eq!(loudness_applied(None, &eq).map(|a| a.is_none()), Ok(true));
        let err = loudness_applied(Some(Err(cageq_core::CoreError::DryNotEditable)), &eq);
        assert!(err.is_err(), "the failure must reach the caller");
    }

    /// **The bug this fixes.** `update_settings` used to be a plain load-modify-save with no
    /// lock, while Tauri dispatches commands concurrently on separate threads. Two commands
    /// touching different fields close together (e.g. `apply()`'s `last_hash` racing
    /// `set_confirm_final_volume()`) could each read the same on-disk snapshot and each write
    /// back only their own edit -- whichever finished last silently clobbered the other's
    /// field back to its stale value. Hammers both fields concurrently through the real
    /// `update_settings`/`load_settings` path (not `save_settings_to` directly, which
    /// bypasses `SETTINGS_LOCK` entirely) and asserts neither was lost.
    #[test]
    fn concurrent_update_settings_calls_do_not_clobber_each_others_fields() {
        let path = std::env::temp_dir().join(format!("cageq-settings-concurrent-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&path);
        unsafe { env::set_var("CAGEQ_SETTINGS_PATH", &path) };

        std::thread::scope(|scope| {
            for i in 0..8 {
                scope.spawn(move || update_settings(|s| s.last_hash = Some(format!("hash-{i}"))));
                scope.spawn(|| update_settings(|s| s.confirm_final_volume = false));
            }
        });

        let reloaded = load_settings();
        assert!(reloaded.last_hash.is_some(), "last_hash update must not have been lost entirely");
        assert!(
            !reloaded.confirm_final_volume,
            "confirm_final_volume must not have been clobbered back to its default (true) by a racing last_hash write"
        );

        let _ = std::fs::remove_file(&path);
        unsafe { env::remove_var("CAGEQ_SETTINGS_PATH") };
    }
}
