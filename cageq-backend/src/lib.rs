//! The EQ **backend abstraction** — what CAGEq needs from whatever actually applies a
//! filter set to the audio pipeline, and the backend-neutral domain types both sides
//! speak in.
//!
//! ## Why this crate exists
//! CAGEq shipped against Equalizer APO, reached through one file writer
//! (`cageq-config-writer`). It is moving to its **own APO** to drop
//! that runtime dependency, but must keep working on EqAPO throughout — for the
//! transition period and permanently, for users who already run it. So the orchestrator
//! (`cageq-core`) talks to [`EqBackend`] instead of to a file writer, and the two
//! implementations differ far more than "where do the bytes go":
//!
//! | | Equalizer APO | CAGEq's own APO |
//! |---|---|---|
//! | transport | rewrite `cageq.txt`, EqAPO's directory watcher reloads | push coefficients into shared memory |
//! | write cadence | ≥15 ms apart, or a reload lands mid-crossfade | no such wall — no reload to collide with |
//! | transitions | fixed ~10 ms native crossfade, from a **cold** cascade | owned in-engine, state carried by construction |
//! | safe state | write a −120 dB `cageq.txt` | control flag, plus the APO self-bypassing on a stale heartbeat |
//! | foreign config | `config.txt` can carry other tools' directives | no shared config file to collide over |
//!
//! Those differences are modelled as [`Capabilities`] rather than hidden behind a
//! lowest-common-denominator interface: the point of the new backend is precisely the
//! things EqAPO *cannot* do, so pretending the two are interchangeable would forfeit it.
//! The EqAPO backend stays permanently but **feature-frozen** — capability-gated
//! features light up only on the backend that can actually honour them, and the UI is
//! expected to degrade gracefully rather than assume parity.
//!
//! ## What lives here vs. in a backend
//! Here: the domain types (a filter, a device config, an endpoint) and endpoint
//! enumeration — all of which are properties of *the audio system*, not of any backend.
//! In a backend: every rendering/transport/lifecycle detail, including how a filter is
//! serialised (EqAPO's `PK`/`LSC`/`HSC` tokens are one backend's wire format, not part
//! of the domain).

use std::time::Duration;

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Domain types — backend-neutral
// ---------------------------------------------------------------------------

/// The filter shapes CAGEq fits and applies. Deliberately the *whole* set the app uses:
/// a custom backend only has to implement these six, which is what makes replacing
/// EqualizerAPO tractable at all (it implements a great deal more that CAGEq never asks
/// for — graphic EQ, convolution, expressions).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FilterType {
    Peaking,
    LowShelf,
    HighShelf,
    /// No gain (unity-peak); used only by the "isolate" audition.
    Bandpass,
    /// A constant-slope tilt: a straight line in dB over log frequency, through 0 dB at the
    /// pivot `freq_hz`, rising `gain_db` **dB per octave** (falling for a negative one) across
    /// [`TILT_LO_HZ`]..[`TILT_HI_HZ`] and flat outside it. `q` is 0: a tilt has none (its
    /// sections' Q is fixed, [`TILT_SECTION_Q`]). Not a biquad of its own — see
    /// [`expand_tilts`], which every backend/curve consumer must run before matching on
    /// `FilterType`, since neither EqualizerAPO nor the RBJ cookbook has a native tilt.
    ///
    /// (Until 0.22 a tilt was two complementary shelves at the pivot, `gain_db` the span
    /// between them and `q` their Q, always > 0. The frontend converts any it loads; nothing
    /// past it sees one.)
    Tilt,
    /// One second-order high-pass section at `freq_hz` with damping set by `q` (EqAPO's `HPQ`,
    /// the RBJ cookbook's HPF); `gain_db` is ignored. The user-facing control is a slope
    /// (12–48 dB/oct), which the app turns into a cascade of these at Butterworth Qs before
    /// anything reaches the backend — so every backend, curve and wire format sees plain
    /// sections, and none needs a notion of order. Never fitted: it is an excursion limit the
    /// user places on purpose, not part of a correction.
    HighPass,
}

/// One parametric band. All four fields are the standard RBJ-biquad parameters, so any
/// backend can build the same cascade from them without further negotiation.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Filter {
    pub kind: FilterType,
    pub freq_hz: f64,
    pub gain_db: f64,
    pub q: f64,
}

/// The range a [`FilterType::Tilt`] keeps its slope over; it flattens outside. Below 20 Hz
/// it has to: a downward tilt carried on would keep boosting into infrasound.
pub const TILT_LO_HZ: f64 = 20.0;
pub const TILT_HI_HZ: f64 = 20_000.0;
/// How far apart a tilt's shelves sit, octaves. Spacing barely matters for the ripple (it is
/// the ends that deviate, where the slope has to stop): 2 octaves keeps it within 0.1 dB p-p
/// at 1 dB/oct and 0.3 dB at 3 dB/oct, in at most [`TILT_MAX_SECTIONS`] biquads.
pub const TILT_SPACING_OCTAVES: f64 = 2.0;
/// The tilt's shelves' Q. At 0.5 an RBJ shelf's poles and zeros are double and real, i.e. two
/// coincident first-order shelves — the ladder of alternating real poles and zeros that any
/// constant-slope IIR filter is, written as lines EqAPO already understands.
pub const TILT_SECTION_Q: f64 = 0.5;
/// The highest a tilt's shelf sits, Hz. A step clipped to a sliver by [`TILT_HI_HZ`] would put
/// its shelf at the sliver's middle, up to 20 kHz — above the APO's 0.45·fs gate at 44.1 kHz
/// (19.845 kHz), which refuses the whole correction for one band. Such a shelf carries a tenth of
/// a dB at most; moved down to here it does the same, and the cap is continuous in the pivot, so
/// a pivot drag still never steps.
pub const TILT_SHELF_MAX_HZ: f64 = 19_000.0;
/// The most sections one tilt expands to: the 10 octaves of [`TILT_LO_HZ`]..[`TILT_HI_HZ`] in
/// [`TILT_SPACING_OCTAVES`] steps, plus one for the pivot splitting a step. The slot budget the
/// APO's `MAX_BANDS` has to leave per tilt.
pub const TILT_MAX_SECTIONS: usize = 6;
/// The steepest slope the UI offers (dB/oct, either way): 30 dB across the band already.
pub const TILT_MAX_SLOPE: f64 = 3.0;

/// Expand every [`FilterType::Tilt`] into the shelves that realise it, and pass every other
/// filter through unchanged. Every match on [`FilterType`] downstream of the domain layer (a
/// backend's wire format, the coefficient math, the chart's curve composition) must call this
/// first: none of those have — or need — a native tilt, since a ladder of ordinary shelves
/// *is* one.
///
/// The ladder: the band [`TILT_LO_HZ`]..[`TILT_HI_HZ`] is cut at the pivot and then every
/// [`TILT_SPACING_OCTAVES`] outward from it; each step gets one shelf at its (geometric)
/// middle, a low shelf below the pivot and a high shelf above, with a gain of the slope times
/// the step's width. So each shelf supplies its own stretch of the line, the low shelves leave
/// everything above them alone and the high shelves everything below, and the curve passes
/// through 0 dB at the pivot. The outermost step on each side is cut short by the band's edge
/// and gets a proportionally smaller shelf; moving the pivot so changes every shelf
/// continuously, and a step that shrinks away takes its shelf's gain to 0 before it goes,
/// so a pivot drag never steps.
///
/// Callers can call this unconditionally; a filter list with no `Tilt` in it round-trips
/// through unchanged (aside from being cloned into a new `Vec`). Mirrored by biquad.ts's
/// `expandTilts` and the sidecar's `_tilt_sections`.
pub fn expand_tilts(filters: &[Filter]) -> Vec<Filter> {
    let mut out = Vec::with_capacity(filters.len());
    for f in filters {
        if f.kind == FilterType::Tilt {
            out.extend(tilt_sections(f.freq_hz, f.gain_db));
        } else {
            out.push(*f);
        }
    }
    out
}

/// A tilt's shelves (see [`expand_tilts`]): low shelves outward below the pivot, then high
/// shelves outward above it.
fn tilt_sections(pivot_hz: f64, slope: f64) -> Vec<Filter> {
    // A pivot that isn't a frequency (a damaged preset) is no tilt; clamp passes NaN through,
    // and the loop below would never end on it.
    if !(pivot_hz.is_finite() && pivot_hz > 0.0) {
        return Vec::new();
    }
    let (lo, hi) = (TILT_LO_HZ.log2(), TILT_HI_HZ.log2());
    let p = pivot_hz.log2().clamp(lo, hi);
    let mut out = Vec::with_capacity(TILT_MAX_SECTIONS);
    for (dir, kind) in [(-1.0, FilterType::LowShelf), (1.0, FilterType::HighShelf)] {
        let mut k = 0.0;
        loop {
            // This step's extent (log2 Hz), clipped to the band.
            let near = p + dir * k * TILT_SPACING_OCTAVES;
            let far = (p + dir * (k + 1.0) * TILT_SPACING_OCTAVES).clamp(lo, hi);
            let width = (far - near) * dir;
            if width <= 1e-9 || k >= TILT_MAX_SECTIONS as f64 {
                break;
            }
            let freq_hz = 2f64.powf((near + far) / 2.0).min(TILT_SHELF_MAX_HZ);
            out.push(Filter { kind, freq_hz, gain_db: dir * slope * width, q: TILT_SECTION_Q });
            k += 1.0;
        }
    }
    out
}

/// How a backend turns a [`Filter`] into a biquad. Mirrors `cageq_biquad::ResponseModel`
/// (that crate stays dependency-free, so it cannot carry serde; the backend that owns the
/// math maps one onto the other).
///
/// Only [`ResponseModel::Rbj`] is universal — it is what Equalizer APO computes from its
/// `PK`/`LSC`/`HSC` lines. [`ResponseModel::AnalogMatched`] is gated by
/// [`Capabilities::analog_matched`]; a backend without it refuses a config that asks for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum ResponseModel {
    /// RBJ cookbook (bilinear transform, pre-warped at Fc) — what CAGEq has always applied.
    #[default]
    Rbj,
    /// Warping-corrected: follows the analog prototype up to Nyquist.
    AnalogMatched,
}

/// One device's managed configuration. Deserializable since the days the sidecar's
/// `calculate_filters` reply mapped straight onto it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceConfig {
    /// Which endpoint this applies to, as the backend addresses it. Today that is the
    /// endpoint GUID for both backends (EqAPO matches its `Device:` line against it).
    pub device: String,
    pub preamp_db: f64,
    pub filters: Vec<Filter>,
    /// Which model `filters` are realised with — part of the correction, not a backend
    /// setting, because the same Fc/gain/Q sound different in each near Nyquist, and the chart
    /// must draw whichever one is actually applied. Absent in anything serialised before it
    /// existed, which therefore stays RBJ.
    #[serde(default)]
    pub model: ResponseModel,
}

/// A Windows audio playback (render) endpoint the user can scope the EQ to.
///
/// Deliberately carries no "is a backend attached here" flag: that is a question *about
/// a backend*, answered by [`EqBackend::drives_endpoint`], and the answer differs per
/// backend on the same endpoint. Keeping it off this struct is what lets one device list
/// serve both backends.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioDevice {
    /// The endpoint GUID (registry subkey name), a stable unique id — and also what
    /// goes on a [`DeviceConfig::device`] line: exact (one device) and ASCII, unlike the
    /// display name, which is fuzzily matched and mojibake'd non-ASCII names into
    /// cageq.txt (the registry read is UTF-16, not the file's encoding).
    pub id: String,
    /// Human-readable name for the UI, e.g. "Lautsprecher (SPL Phonitor One)".
    pub name: String,
}

/// The verdict of the startup integrity check — how far to trust the resume state
/// remembered in settings.json. Backend-neutral: every backend has some notion of "what
/// is applied right now", even though only EqAPO's lives in a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartupDecision {
    /// The backend has no CAGEq state yet. Start clean.
    FirstRun,
    /// What is applied is byte-identical to what CAGEq last wrote (hash matches
    /// settings.json). The remembered resume state is trustworthy.
    ResumeTrusted,
    /// CAGEq's safe state is still applied: the safety shutdown was active at the
    /// last exit/crash. Offer to restore the last state.
    SafeStateStillActive,
    /// What is applied differs from what CAGEq last wrote and isn't the safe state —
    /// changed by the user or another tool. Surface a neutral notice; don't keep
    /// asserting a specific preset/slot is active (fail-early).
    ExternallyModified,
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Debug, thiserror::Error)]
pub enum BackendError {
    /// Whatever went wrong inside the backend, with its own error preserved whole —
    /// `#[error(transparent)]` forwards both `Display` and `source()`, so a backend's
    /// specific diagnostics (EqAPO's "config.txt is not valid UTF-8", say) reach the user
    /// unchanged rather than being flattened into a generic message here.
    #[error(transparent)]
    Backend(Box<dyn std::error::Error + Send + Sync>),
    /// This backend has no such capability — see [`Capabilities`]. Callers should gate on
    /// the capability flag rather than calling and catching this; it exists so a
    /// mis-gated call fails loudly instead of silently doing nothing.
    #[error("this backend does not support {0}")]
    Unsupported(&'static str),
}

impl BackendError {
    /// Wrap a backend's own error type, keeping its message and cause chain.
    pub fn backend<E: std::error::Error + Send + Sync + 'static>(e: E) -> Self {
        BackendError::Backend(Box::new(e))
    }
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/// What a backend can and cannot do, so the orchestrator adapts instead of assuming
/// EqAPO's constraints are universal. Every field here exists because the two backends
/// genuinely differ on it — none is speculative future-proofing.
#[derive(Debug, Clone, Copy)]
pub struct Capabilities {
    /// Minimum spacing between consecutive [`EqBackend::apply`] calls.
    ///
    /// EqAPO needs ≥15 ms: it does **not** reset its crossfade progress counter when a
    /// reload lands mid-transition (FilterEngine.cpp:258-261), so the in-flight counter
    /// gets applied to the new curve — audible as a jump. An in-process APO has no
    /// reload to collide with and reports [`Duration::ZERO`].
    pub min_write_spacing: Duration,
    /// The backend performs tonal transitions itself, so the core must **not** emulate
    /// one by writing intermediate frames.
    ///
    /// False for EqAPO: its only transition is a fixed ~10 ms crossfade from a *cold*
    /// cascade, so a longer, smoother move has to be built out of many spaced writes.
    /// True for an in-process APO, which ramps coefficients in place over whatever
    /// duration it likes with the filter state carried — strictly better than the core
    /// could manage from outside, and the whole reason for building it.
    pub owns_transitions: bool,
    /// The backend shares a configuration file with other tools, so foreign directives
    /// can stack on top of CAGEq's correction and may need disabling. EqAPO-only:
    /// an in-process APO has no shared config surface to collide over.
    pub manages_foreign_config: bool,
    /// The backend can realise [`ResponseModel::AnalogMatched`] (warping-corrected filters).
    ///
    /// False for EqAPO: it computes RBJ coefficients itself from `PK`/`LSC`/`HSC` lines, so
    /// the model is not CAGEq's to choose there — and its feature-frozen backend refuses a
    /// config that asks. True for CAGEq's own APO, which runs whatever coefficients it is
    /// handed.
    pub analog_matched: bool,
}

// ---------------------------------------------------------------------------
// The backend trait
// ---------------------------------------------------------------------------

/// Everything `cageq-core` needs from the thing that actually applies filters.
///
/// `Send + Sync` because the core shares one backend across the caller's thread and the
/// reconciler thread; implementations
/// carry their own interior synchronisation where they need it.
pub trait EqBackend: Send + Sync {
    /// What this backend can do — see [`Capabilities`].
    fn capabilities(&self) -> Capabilities;

    /// Make `configs` the applied state. Returns a stable content hash of what was
    /// applied — persisted in settings.json and handed back to [`Self::startup_decision`]
    /// next launch.
    fn apply(&self, configs: &[DeviceConfig]) -> Result<String, BackendError>;

    /// Apply CAGEq's safe state: effective silence, recognised by
    /// [`Self::startup_decision`] as [`StartupDecision::SafeStateStillActive`]. Called by
    /// the core when an apply fails, so it must be as close to infallible as the backend
    /// can manage.
    fn write_safe_state(&self) -> Result<(), BackendError>;

    /// The startup-integrity verdict, given the hash settings.json remembered for
    /// this device (`None` on a clean install).
    fn startup_decision(&self, expected_hash: Option<&str>) -> Result<StartupDecision, BackendError>;

    /// Is this backend actually able to process audio on `device_id`? A `DeviceConfig`
    /// scoped to an endpoint this returns `false` for is inert — the UI warns rather than
    /// applying something that silently does nothing.
    fn drives_endpoint(&self, device_id: &str) -> bool;

    /// Where the applied state lives, for the UI to show (a file path for EqAPO). Purely
    /// informational — nothing parses it.
    fn location(&self) -> String;

    /// The applied state read back in whatever human-readable form the backend has, for
    /// the UI's config preview — for EqAPO, the `cageq.txt` it just wrote, which doubles
    /// as end-to-end proof that the write landed. `None` when the backend has no such
    /// textual form (an in-process APO holds coefficients, not a document), which the UI
    /// must treat as "no preview available" rather than "empty config".
    fn applied_text(&self) -> Option<String> {
        None
    }

    // -- Capability-gated (see `Capabilities::manages_foreign_config`) ----------------
    // Default to `Unsupported` so a backend without a shared config file doesn't have to
    // carry three stub methods.

    /// Active directives outside CAGEq's own block that stack on top of its correction.
    fn foreign_directives(&self) -> Result<Vec<String>, BackendError> {
        Err(BackendError::Unsupported("foreign-config inspection"))
    }

    /// Comment out every foreign active directive, reversibly. `Ok(true)` if it changed.
    fn disable_foreign_config(&self) -> Result<bool, BackendError> {
        Err(BackendError::Unsupported("foreign-config disabling"))
    }

    /// Undo [`Self::disable_foreign_config`]. `Ok(true)` if it changed.
    fn restore_foreign_config(&self) -> Result<bool, BackendError> {
        Err(BackendError::Unsupported("foreign-config restoring"))
    }
}

// ---------------------------------------------------------------------------
// Windows playback-device enumeration
// ---------------------------------------------------------------------------

/// Enumerate active Windows playback (render) endpoints, for the device picker.
/// Read-only registry access; returns an empty list on non-Windows, when the key is
/// unreadable, or when nothing is active. Order follows the registry.
///
/// Backend-neutral by construction — it reports what the *system* has. Ask the backend
/// separately ([`EqBackend::drives_endpoint`]) whether it can actually drive one.
pub fn list_render_devices() -> Vec<AudioDevice> {
    render_devices_from_registry()
}

#[cfg(windows)]
fn render_devices_from_registry() -> Vec<AudioDevice> {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;

    // Endpoint property keys (PROPERTYKEY "{fmtid},pid" as stored under Properties):
    //   DeviceDesc            -> the "connection name" (e.g. "Lautsprecher"/"Speakers")
    //   DeviceInterface name  -> the "device name"     (e.g. "SPL Phonitor One")
    const DEVICE_DESC: &str = "{a45c254e-df1c-4efd-8020-67d146a850e0},2";
    const INTERFACE_NAME: &str = "{b3f8fa53-0004-438e-9003-51a46e139bfc},6";
    const DEVICE_STATE_ACTIVE: u32 = 0x1;

    let Ok(render) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(RENDER_KEY) else {
        return Vec::new();
    };

    let mut devices = Vec::new();
    for guid in render.enum_keys().flatten() {
        let Ok(endpoint) = render.open_subkey(&guid) else { continue };
        // Only active (plugged-in, enabled, present) endpoints.
        if endpoint.get_value::<u32, _>("DeviceState").ok() != Some(DEVICE_STATE_ACTIVE) {
            continue;
        }
        let Ok(props) = endpoint.open_subkey("Properties") else { continue };
        let desc = props.get_value::<String, _>(DEVICE_DESC).ok();
        let iface = props.get_value::<String, _>(INTERFACE_NAME).ok();
        let name = match (desc, iface) {
            (Some(d), Some(i)) => format!("{d} ({i})"),
            (Some(d), None) => d,
            (None, Some(i)) => i,
            (None, None) => guid.clone(),
        };
        devices.push(AudioDevice { id: guid, name });
    }
    devices
}

#[cfg(not(windows))]
fn render_devices_from_registry() -> Vec<AudioDevice> {
    Vec::new()
}

/// The MMDevices render branch. Shared with backends, which look inside a specific
/// endpoint's `FxProperties` to answer [`EqBackend::drives_endpoint`] — one definition so
/// the enumerator and the per-endpoint probes can't drift onto different keys.
pub const RENDER_KEY: &str =
    r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render";

/// Equalizer APO's own APO CLSIDs — pre-mix and post-mix, verified against a live install.
///
/// Lives here rather than in either backend because **both** need it: the EqAPO backend to
/// know whether it will process an endpoint, and CAGEq's own APO backend to warn when EqAPO
/// is attached to the *same* endpoint, where the two corrections would silently stack and
/// double-filter. One definition, so those two answers cannot disagree.
pub const EQAPO_APO_CLSIDS: [&str; 2] =
    ["EACD2258-FCAC-4FF4-B36D-419E924A6D79", "EC1CC9CE-FAED-4822-828A-82A81A6F018F"];

/// Does `device_id`'s endpoint carry any of `clsids` in its effect chain (`FxProperties`)?
/// The shared mechanic behind every backend's [`EqBackend::drives_endpoint`]: an APO
/// advertises itself by putting its CLSID into that chain, so "is this backend live on
/// this endpoint" is the same registry question for all of them — only the CLSIDs differ.
///
/// Scans **every** value rather than hard-coding slot indices, so all install variants
/// (pre-mix/post-mix, normal/troubleshooting/install-as-LFX) register as attached.
/// `clsids` are compared brace-stripped and upper-cased; pass them that way.
#[cfg(windows)]
pub fn endpoint_has_apo(device_id: &str, clsids: &[&str]) -> bool {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;
    use winreg::types::FromRegValue;

    let Ok(fx) = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(format!(r"{RENDER_KEY}\{device_id}\FxProperties"))
    else {
        return false;
    };
    fx.enum_values().flatten().any(|(_, val)| {
        let Ok(s) = String::from_reg_value(&val) else { return false };
        let s = s.to_ascii_uppercase();
        clsids.iter().any(|clsid| s.contains(clsid))
    })
}

#[cfg(not(windows))]
pub fn endpoint_has_apo(_device_id: &str, _clsids: &[&str]) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_render_devices_honours_its_contract() {
        // Environment-dependent. Contract: never panics, and every entry carries a
        // non-empty id (which is also what a DeviceConfig addresses the endpoint by).
        for d in list_render_devices() {
            assert!(!d.id.is_empty(), "device id should be non-empty");
        }
    }

    #[test]
    fn endpoint_probe_is_read_only_and_total() {
        // Contract: never panics, whatever it is handed — including ids that cannot
        // exist, since the picker's list can go stale between enumeration and probe.
        assert!(!endpoint_has_apo("", &[]));
        assert!(!endpoint_has_apo("{not-a-real-endpoint}", &["DEADBEEF"]));
    }

    #[test]
    fn unsupported_names_the_missing_capability() {
        let e = BackendError::Unsupported("foreign-config disabling");
        assert!(e.to_string().contains("foreign-config disabling"));
    }

    #[test]
    fn expand_tilts_passes_non_tilt_filters_through_unchanged() {
        let f = Filter { kind: FilterType::Peaking, freq_hz: 1000.0, gain_db: 3.0, q: 1.4 };
        let out = expand_tilts(&[f]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, FilterType::Peaking);
        assert_eq!(out[0].freq_hz, 1000.0);
        assert_eq!(out[0].gain_db, 3.0);
        assert_eq!(out[0].q, 1.4);
    }

    #[test]
    fn a_tilt_expands_to_a_ladder_of_shelves_either_side_of_its_pivot() {
        let tilt = Filter { kind: FilterType::Tilt, freq_hz: 1000.0, gain_db: 1.5, q: 0.0 };
        let out = expand_tilts(&[tilt]);
        let below: Vec<_> = out.iter().filter(|f| f.kind == FilterType::LowShelf).collect();
        let above: Vec<_> = out.iter().filter(|f| f.kind == FilterType::HighShelf).collect();
        assert_eq!(below.len() + above.len(), out.len());
        assert!(below.iter().all(|f| f.freq_hz < 1000.0) && above.iter().all(|f| f.freq_hz > 1000.0));
        assert!(out.iter().all(|f| f.q == TILT_SECTION_Q));
        // The shelves' gains add up to the line's value at each end of the band.
        let sum = |v: &[&Filter]| v.iter().map(|f| f.gain_db).sum::<f64>();
        assert!((sum(&below) + 1.5 * (1000f64 / TILT_LO_HZ).log2()).abs() < 1e-9);
        assert!((sum(&above) - 1.5 * (TILT_HI_HZ / 1000.0).log2()).abs() < 1e-9);
        // Full steps nearest the pivot: one octave out, and the slope times the spacing.
        assert!((below[0].freq_hz - 500.0).abs() < 1e-9 && (below[0].gain_db + 3.0).abs() < 1e-9);
        assert!((above[0].freq_hz - 2000.0).abs() < 1e-9 && (above[0].gain_db - 3.0).abs() < 1e-9);
    }

    #[test]
    fn a_tilt_never_needs_more_than_its_section_budget() {
        let mut hz = TILT_LO_HZ;
        while hz <= TILT_HI_HZ {
            let n = expand_tilts(&[Filter { kind: FilterType::Tilt, freq_hz: hz, gain_db: 1.0, q: 0.0 }]).len();
            assert!(n <= TILT_MAX_SECTIONS, "{n} sections at a {hz} Hz pivot");
            hz *= 1.01;
        }
    }

    /// No shelf may land above what the APO accepts at 44.1 kHz (0.45·fs): a step clipped to a
    /// sliver by the band's top edge once put one at up to 20 kHz, refusing the whole correction.
    #[test]
    fn no_tilt_shelf_sits_above_the_apos_limit_at_44k1() {
        const { assert!(TILT_SHELF_MAX_HZ < 0.45 * 44_100.0) };
        let mut hz = TILT_LO_HZ;
        while hz <= TILT_HI_HZ {
            for f in expand_tilts(&[Filter { kind: FilterType::Tilt, freq_hz: hz, gain_db: 3.0, q: 0.0 }]) {
                assert!(f.freq_hz <= TILT_SHELF_MAX_HZ, "{} Hz shelf at a {hz} Hz pivot", f.freq_hz);
            }
            hz *= 1.001;
        }
    }

    /// A pivot that isn't a frequency (a damaged preset) is no tilt — and above all doesn't hang.
    #[test]
    fn a_tilt_with_a_pivot_that_is_not_a_frequency_is_flat() {
        for hz in [f64::NAN, -1000.0, 0.0, f64::INFINITY] {
            assert!(expand_tilts(&[Filter { kind: FilterType::Tilt, freq_hz: hz, gain_db: 2.0, q: 0.0 }]).is_empty(), "{hz}");
        }
    }

    /// Dragging the pivot moves every shelf a little, never a lot: the step cut short by the
    /// band's edge shrinks its shelf to nothing before the shelf goes, and a new one comes in
    /// from nothing. Compared section by section from the pivot outward, plus any extra one.
    #[test]
    fn a_pivot_drag_changes_the_shelves_continuously() {
        let at = |hz: f64| expand_tilts(&[Filter { kind: FilterType::Tilt, freq_hz: hz, gain_db: 2.0, q: 0.0 }]);
        let mut hz = 25.0;
        while hz < TILT_HI_HZ {
            let (a, b) = (at(hz), at(hz * 1.001));
            for kind in [FilterType::LowShelf, FilterType::HighShelf] {
                let a: Vec<_> = a.iter().filter(|f| f.kind == kind).collect();
                let b: Vec<_> = b.iter().filter(|f| f.kind == kind).collect();
                for i in 0..a.len().max(b.len()) {
                    match (a.get(i), b.get(i)) {
                        (Some(x), Some(y)) => {
                            assert!((x.gain_db - y.gain_db).abs() < 0.02, "{kind:?} {i} at {hz} Hz: {} -> {}", x.gain_db, y.gain_db);
                            assert!((y.freq_hz / x.freq_hz).log2().abs() < 0.01);
                        }
                        (Some(f), None) | (None, Some(f)) => assert!(f.gain_db.abs() < 0.02, "{kind:?} {i} at {hz} Hz appeared at {}", f.gain_db),
                        (None, None) => unreachable!(),
                    }
                }
            }
            hz *= 1.001;
        }
    }

    #[test]
    fn expand_tilts_preserves_order_and_mixes_kinds() {
        let filters = [
            Filter { kind: FilterType::Peaking, freq_hz: 100.0, gain_db: 1.0, q: 1.0 },
            Filter { kind: FilterType::Tilt, freq_hz: 2000.0, gain_db: -1.0, q: 0.0 },
            Filter { kind: FilterType::Bandpass, freq_hz: 300.0, gain_db: 0.0, q: 2.0 },
        ];
        let out = expand_tilts(&filters);
        let n = out.len();
        assert_eq!(out[0].kind, FilterType::Peaking);
        assert!(out[1..n - 1].iter().all(|f| matches!(f.kind, FilterType::LowShelf | FilterType::HighShelf)));
        // A downward tilt: lifted below the pivot, cut above.
        assert!(out[1].kind == FilterType::LowShelf && out[1].gain_db > 0.0);
        assert!(out[n - 2].kind == FilterType::HighShelf && out[n - 2].gain_db < 0.0);
        assert_eq!(out[n - 1].kind, FilterType::Bandpass);
    }
}
