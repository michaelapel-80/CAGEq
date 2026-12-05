//! Orchestrator — the "Rust Core" that ties the building blocks into one flow
//! (the Rust Core layer):
//!
//!   * turns a user request into filters by driving [`cageq_peq_solver`]/
//!     [`cageq_catalog`] directly (`fit.rs`/`export.rs`/`catalog.rs`), then applies
//!     them through the [`EqBackend`],
//!   * holds the A/B/Dry comparison slots: each fit is cached, so switching
//!     which one is active is a pure re-apply (no re-fit) — the loudness match
//!     keeps them level-matched so switching compares timbre, not level,
//!   * runs the startup-integrity check.
//!
//! The fit carries the fitted filters plus two curve-derived quantities (the
//! loudness target, curve peak); the core composes the final preamp from them
//! and the user's base pre-gain, then builds a [`DeviceConfig`]. The fit reports
//! physics; the core owns the preamp/clipping policy.
//!
//! ## No sidecar
//! This used to own a Python DSP sidecar through a fail-safe watchdog (spawn, health
//! polling, crash recovery, a "safe state" reconciler thread). Every RPC method that
//! sidecar exposed now has a Rust equivalent the core calls in-process
//! (`cageq-peq-solver` for the fit itself, `cageq-catalog` for fetching/browsing
//! AutoEq's measurement/target catalogue), so there's nothing left to supervise — the
//! watchdog crate is gone. `cageq-sidecar` still exists in the workspace and the reference
//! Python implementation it talks to (`sidecar_dsp.py`) is still what the
//! `tests/*_vs_sidecar.rs` comparison tests validate this crate's ports against, but it is
//! only a dev-dependency of this crate and not shipped with the app.
//!
//! ## Backends
//! Nothing here knows how filters actually reach the audio pipeline — that is
//! [`EqBackend`]'s job. CAGEq ships two: Equalizer APO (rewrite a
//! config file, its directory watcher reloads) and, in progress, its own in-process APO
//! (push coefficients over shared memory). They differ enough that the core adapts to
//! [`Capabilities`] rather than assuming one model — most visibly in how fast it may
//! apply consecutively (`min_write_spacing`) and whether it must emulate a tonal morph
//! out of intermediate frames at all (`owns_transitions`).

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

mod cache;
mod catalog;
mod export;
mod fit;
mod morph;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

// Re-export the domain types through cageq-core so the app/UI layer depends only on
// this facade, not each building-block crate. Several are also used internally below
// (the `pub use` both re-exports and brings them into scope here).
pub use cageq_backend::{
    AudioDevice, BackendError, Capabilities, DeviceConfig, EqBackend, Filter, FilterType,
    ResponseModel, StartupDecision, list_render_devices,
};
// The Equalizer APO backend specifically — the app still needs its constructor and its
// config-directory detection to build one. Everything else about it reaches the core
// through the trait above.
pub use cageq_config_writer::{EqApoBackend, detect_eqapo_config_dir, eqapo_drives_endpoint};

// ---------------------------------------------------------------------------
// Public request/response types
// ---------------------------------------------------------------------------

/// What the UI asks the core to apply. `device` selects the target; `inputs`
/// carries the DSP-specific payload (measurement, target curve, custom filters, …)
/// opaque to the core — it flattens into the JSON sent to the sidecar. Against the
/// stub, `inputs` can be empty.
#[derive(Debug, Clone, Serialize)]
pub struct CalcRequest {
    pub device: String,
    #[serde(flatten)]
    pub inputs: Map<String, Value>,
}

impl CalcRequest {
    /// Convenience for the common "just pick a device" case.
    pub fn for_device(device: impl Into<String>) -> Self {
        CalcRequest { device: device.into(), inputs: Map::new() }
    }
}

/// The result of a successful apply.
#[derive(Debug, Clone, Serialize)]
pub struct Applied {
    /// cageq.txt content hash — persist in settings.json for the next startup check.
    pub hash: String,
    /// Device the config was written for (echoed by the DSP).
    pub device: String,
    /// The composed final `Preamp:` value written.
    pub preamp_db: f64,
    /// True when the emergency clipping ceiling bound the level instead of the
    /// loudness match — surfaced to the UI as the per-slot clipping warning.
    pub clipping_warning: bool,
    /// The bands actually written (AutoEq fit + custom filters), so the chart can
    /// draw the composed curve without re-parsing cageq.txt.
    pub filters: Vec<Filter>,
    /// Chart reference: the ideal correction the AutoEq fit targets (empty for Dry
    /// and for the stub). Not part of the written config — a UI overlay only.
    pub reference_curve: Vec<CurvePoint>,
    /// Loudness compensation this curve wants, and curve peak — the two
    /// quantities the preamp is composed from. Surfaced so the UI can compute the
    /// base pre-gain needed to give the loudness match headroom (the clipping
    /// "add headroom" action) without re-deriving them.
    pub g_target_db: f64,
    pub g_max_peak_db: f64,
    /// The [`ResponseModel`] `filters` were realised with — the *effective* one (the user's
    /// preference, if the backend can honour it; RBJ otherwise), never just the preference.
    /// The chart must draw this, or it would draw a curve that is not playing.
    pub model: ResponseModel,
}

/// A slot's cached fit as [`Core::slot_fit`] reports it — exactly what [`Core::seed_slot`] takes
/// back at the next launch.
#[derive(Debug, Clone, Serialize)]
pub struct SlotFit {
    pub device: String,
    pub filters: Vec<Filter>,
    pub g_target_db: f64,
    pub g_max_peak_db: f64,
    pub reference_curve: Vec<CurvePoint>,
    /// The model `filters` were fitted for — the effective one, once [`refresh_slots`] has run.
    pub model: ResponseModel,
}

/// Default base pre-gain (user headroom), in dB. A conservative,
/// always-applied reserve so the loudness match stays the binding term for
/// typical curves and the ceiling only trips on genuinely extreme ones.
pub const DEFAULT_BASE_PREGAIN_DB: f64 = -9.0;

/// Default true-peak headroom for [`LoudnessMode::FinalVolume`], in dB.
/// A sample stream sitting exactly at 0 dBFS can still reconstruct, on a real DAC, to an
/// analog waveform that peaks *above* 0 dBFS between samples — the "inter-sample peak" a
/// sample-peak-only "never clip" claim doesn't cover (`cageq-monitor`'s `testtone --isp`
/// reproduces this on demand; its `ISP_MAX_OVER_DB` is the same 3.0103 dB textbook figure).
/// -1 dB doesn't eliminate ISP, but covers the large majority of real program material —
/// anything that still overs past a 1 dB buffer already has bigger problems than inter-sample
/// clipping. Deliberately much smaller than [`DEFAULT_BASE_PREGAIN_DB`]: that -9 dB buffer is
/// for A/B comfort, this one is purely DAC reconstruction margin, and the two have no reason
/// to share a magnitude just because they share a UI slot (see [`LoudnessSettings`]'s own doc).
pub const DEFAULT_ISP_HEADROOM_DB: f64 = -1.0;

/// Loudness mode — the "Vergleichsmodus ↔ Finale Lautstärke" toggle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LoudnessMode {
    /// A/B-fair: base pre-gain + loudness match, capped by the ceiling.
    /// Every curve ends up equally loud so comparisons judge timbre, not level.
    Comparison,
    /// Maximum clipping-free level, less a small true-peak buffer
    /// (`isp_headroom_db`): sample peak sits at `isp_headroom_db` dBFS rather than exactly 0,
    /// since a sample stream at 0 dBFS can still reconstruct to an analog peak above it
    /// between samples. No A/B comfort buffer, no loudness match. Loudest safe playback for
    /// actual listening.
    FinalVolume,
}

/// User loudness settings: the base pre-gain and which mode is active.
///
/// `base_pregain_db` and `isp_headroom_db` are two independent numbers that happen to share
/// one UI slider slot (only one is ever editable at a time, gated by `mode`) rather than one
/// shared field, because they serve unrelated purposes with unrelated right-sized defaults —
/// -9 dB of A/B comfort buffer in Comparison vs. -1 dB of DAC true-peak margin in FinalVolume.
/// Sharing a single number would mean either losing the user's chosen value on every mode
/// switch, or carrying an inappropriate magnitude from one mode's purpose into the other's.
///
/// `#[serde(default)]`: settings.json files saved before `isp_headroom_db` existed lack that
/// key — falling back per-missing-field to [`Default::default`] keeps them loading instead of
/// failing at startup.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct LoudnessSettings {
    /// Base pre-gain (user headroom), in dB. Applies in [`LoudnessMode::Comparison`].
    pub base_pregain_db: f64,
    /// True-peak headroom, in dB (≤ 0). Applies in [`LoudnessMode::FinalVolume`].
    pub isp_headroom_db: f64,
    pub mode: LoudnessMode,
}

impl Default for LoudnessSettings {
    fn default() -> Self {
        LoudnessSettings {
            base_pregain_db: DEFAULT_BASE_PREGAIN_DB,
            isp_headroom_db: DEFAULT_ISP_HEADROOM_DB,
            mode: LoudnessMode::Comparison,
        }
    }
}

/// A comparison slot. `A`/`B` are editable configurations you can
/// A/B by ear; `Dry` is the fixed no-correction reference. Exactly one is active and
/// written to cageq.txt at a time; the loudness match keeps all three at equal
/// loudness so switching compares timbre, not level.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Slot {
    A,
    B,
    Dry,
}

/// The composed dB response of `bands` on `freqs`, via the core's biquad model
/// (`morph.rs`, the copy that lets a slot switch draw curves without the sidecar). This
/// is the same math the tonal-morph metric runs on; exposed so a cross-language
/// test can pin it against the reference AutoEq implementation in the Python sidecar.
pub fn filter_curve_db(bands: &[Filter], freqs: &[f64]) -> Vec<f64> {
    morph::curve_db_on(bands, freqs, ResponseModel::Rbj)
}

/// How many identical bandpass sections the isolate audition cascades.
///
/// One 2nd-order bandpass falls off at only 6 dB/oct whatever its Q: at the frequency finder's
/// Q 8 it is ~22 dB down an octave away and ~48 dB five octaves away, while the bass under a
/// 3 kHz audition is typically 20-30 dB louder than what sits there, so it leaked through
/// audibly. Four sections fall at 24 dB/oct: ~58 dB down an octave away at the same bandwidth.
pub const ISOLATE_SECTIONS: usize = 4;

/// The isolate audition at `freq_hz`: [`ISOLATE_SECTIONS`] identical bandpass sections
/// whose cascade has the -3 dB bandwidth a single section of quality `q` would have, so `q`
/// keeps meaning what the caller asked for (a band's own Q, or the frequency finder's).
///
/// Each section sits at -3/N dB where the cascade reaches -3 dB. With a section's
/// |H|² = 1/(1 + Q²x²), x = f/f0 - f0/f, and the edges at x = 1/q, that gives a section Q of
/// q·√(2^(1/N) - 1). A non-positive or non-finite `q` passes through unchanged, so the
/// validation that follows still rejects it.
pub fn isolate_filters(freq_hz: f64, q: f64) -> Vec<Filter> {
    let section_q = if q.is_finite() && q > 0.0 {
        q * (2f64.powf(1.0 / ISOLATE_SECTIONS as f64) - 1.0).sqrt()
    } else {
        q
    };
    vec![Filter { kind: FilterType::Bandpass, freq_hz, gain_db: 0.0, q: section_q }; ISOLATE_SECTIONS]
}

/// [`filter_curve_db`] realised in `model`.
pub fn filter_curve_db_in(bands: &[Filter], freqs: &[f64], model: ResponseModel) -> Vec<f64> {
    morph::curve_db_on(bands, freqs, model)
}

/// The backend's serialisable model onto `cageq-biquad`'s (that crate stays dependency-free,
/// so it cannot carry serde itself).
pub(crate) fn biquad_model(model: ResponseModel) -> cageq_biquad::ResponseModel {
    match model {
        ResponseModel::Rbj => cageq_biquad::ResponseModel::Rbj,
        ResponseModel::AnalogMatched => cageq_biquad::ResponseModel::AnalogMatched,
    }
}

/// A (Tilt-expanded) [`Filter`] as `cageq-biquad` describes a band.
pub(crate) fn biquad_band(f: &Filter) -> cageq_biquad::Band {
    let kind = match f.kind {
        FilterType::Peaking => cageq_biquad::Kind::Peaking,
        FilterType::LowShelf => cageq_biquad::Kind::LowShelf,
        FilterType::HighShelf => cageq_biquad::Kind::HighShelf,
        FilterType::Bandpass => cageq_biquad::Kind::Bandpass,
        FilterType::HighPass => cageq_biquad::Kind::HighPass,
        FilterType::Tilt => unreachable!("tilts are expanded into shelf ladders before any band is designed"),
    };
    cageq_biquad::Band { kind, freq_hz: f.freq_hz, gain_db: f.gain_db, q: f.q }
}

/// A point on a UI reference curve: frequency in Hz, level in dB.
/// Passes straight from the DSP to the chart; never written to EqAPO.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CurvePoint {
    pub f: f64,
    pub db: f64,
}

/// The sidecar's `calculate_filters` reply: the fitted filters plus the two
/// curve-derived quantities the core composes the preamp from. The DSP reports these
/// physical quantities; the *policy* (base pre-gain, clipping ceiling) lives here.
/// Cached per slot so switching is a pure re-write — no re-fit.
#[derive(Debug, Clone, Deserialize)]
struct CalcResult {
    device: String,
    filters: Vec<Filter>,
    /// K-weighted loudness compensation for this curve. Defaults to 0 (a
    /// level-neutral offset) so the dependency-free stub still composes.
    #[serde(default)]
    g_target_db: f64,
    /// The composed EQ curve's positive peak, for the clipping ceiling.
    #[serde(default)]
    g_max_peak_db: f64,
    /// Chart: the ideal correction curve the AutoEq fit chases (target minus
    /// measured, gain-limited), independent of custom filters. Empty from the stub.
    #[serde(default)]
    reference_curve: Vec<CurvePoint>,
    /// The model `filters` were fitted for and `g_target_db`/`g_max_peak_db` computed in.
    /// A slot whose model differs from the effective one is stale — see [`refresh_slots`].
    #[serde(default)]
    model: ResponseModel,
    /// The request this was fitted from, so the core can re-fit it on its own when the
    /// effective model changes (the user toggles it, or the backend swaps mid-session).
    /// `None` for fits restored from the launch cache, synthesised Dry, and isolate.
    #[serde(skip)]
    request: Option<CalcRequest>,
}

/// The composed preamp for one curve: base pre-gain, loudness match, clipping ceiling.
struct Preamp {
    /// Final `Preamp:` value written to cageq.txt.
    db: f64,
    /// True when the ceiling bound the level instead of the loudness match.
    clipping_warning: bool,
}

/// Compose the final preamp from the curve quantities and the user's loudness
/// settings (base pre-gain, clipping ceiling).
///
/// [`LoudnessMode::FinalVolume`]: maximum clipping-free level, less a small true-peak buffer —
/// `Preamp = -G_max_peak + isp_headroom_db` (`isp_headroom_db` ≤ 0, so this only ever lowers
/// the level) — no A/B comfort buffer, no loudness match; the ceiling can't be "overridden"
/// so there's nothing to warn about.
///
/// [`LoudnessMode::Comparison`]:
/// ```text
///   G_max_allowed = -G_max_peak - base_pregain_db   (buffer-aware)
///   relative      = min(G_target, G_max_allowed)
///   Preamp_final  = base_pregain_db + relative
/// ```
/// When the ceiling binds (`G_max_allowed < G_target`) `base_pregain_db` cancels and
/// `Preamp_final == -G_max_peak` — the comfort buffer is spent to stay just below
/// 0 dBFS rather than needlessly quiet.
///
/// The never-*sample*-clip guarantee (`Preamp_final <= -G_max_peak` exactly) holds in both
/// modes, unconditionally. It is not a never-*true*-peak-clip guarantee: a sample stream at
/// or below 0 dBFS can still reconstruct, on a real DAC, to an analog peak above 0 dBFS
/// between samples (inter-sample peaks — see `cageq-monitor`'s `testtone --isp`). Only
/// [`LoudnessMode::FinalVolume`]'s `isp_headroom_db` buffer addresses that, and only up to
/// however many dB it reserves — real, unusually hot program material can still exceed it.
fn compose_preamp(g_target_db: f64, g_max_peak_db: f64, s: &LoudnessSettings) -> Preamp {
    let (db, clipping_warning) = match s.mode {
        LoudnessMode::FinalVolume => (-g_max_peak_db + s.isp_headroom_db, false),
        LoudnessMode::Comparison => {
            let base = s.base_pregain_db;
            let g_max_allowed = -g_max_peak_db - base;
            let clipping_warning = g_max_allowed < g_target_db;
            let relative = g_target_db.min(g_max_allowed);
            (base + relative, clipping_warning)
        }
    };
    // Normalise IEEE-754 negative zero (e.g. `-g_max_peak` for a flat curve) so the
    // written config and UI read "0.0 dB", never "-0.0 dB". `-0.0 == 0.0`, so this
    // only changes the sign bit, not the value.
    let db = if db == 0.0 { 0.0 } else { db };
    Preamp { db, clipping_warning }
}

/// Errors from the core.
#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    /// The EQ backend could not apply what was asked. Message unchanged from when this
    /// wrapped the config-writer directly: `BackendError` is `#[error(transparent)]` over
    /// the backend's own error, so EqAPO's specific diagnostics still read identically.
    #[error("config write error: {0}")]
    Write(#[from] BackendError),
    #[error("could not (de)serialize a DSP message: {0}")]
    Json(#[from] serde_json::Error),
    #[error("the Dry slot is a fixed reference and cannot be applied to")]
    DryNotEditable,
    #[error("slot {0:?} has nothing to activate yet")]
    EmptySlot(Slot),
    #[error("invalid filter: {0}")]
    InvalidFilter(String),
    /// `_measurement_fr`'s own guard (`sidecar_dsp.py`): an inline `measurement` array
    /// needs at least 2 points to interpolate against.
    #[error("invalid measurement: {0}")]
    InvalidMeasurement(String),
    /// The Rust-side PEQ fit (`fit.rs`, `cageq-peq-solver`) failed — SLSQP setup/solve
    /// errors surfacing where `calculate_filters` used to just be a sidecar RPC error.
    #[error("PEQ fit failed: {0}")]
    Fit(#[from] cageq_peq_solver::SolverError),
    /// Fetching a measurement/target CSV (`fit.rs`, `cageq-catalog`) failed — a network
    /// or CSV-parse error surfacing where this used to just be a sidecar RPC error.
    #[error("catalogue fetch failed: {0}")]
    Catalog(#[from] cageq_catalog::CatalogError),
}

/// Reject a filter set before any curve/preamp math touches it (morph.rs's `coefficients()`
/// divides by `q` and takes `log10()` of quantities built from it — a non-finite or
/// non-positive `q`/`freq_hz` turns into NaN there with no further check downstream, silently
/// corrupting the applied preamp). Called at every point a `Filter` enters the core from
/// outside it: the sidecar's `calculate_filters` reply (which echoes back hand-entered custom
/// bands verbatim) and `apply_isolate`'s directly-supplied `freq_hz`/`q`. "No sound beats wrong
/// sound" means refusing to apply here, not silently clamping to some plausible-looking value.
pub(crate) fn validate_filters(filters: &[Filter]) -> Result<(), CoreError> {
    for f in filters {
        if !f.freq_hz.is_finite() || f.freq_hz <= 0.0 {
            return Err(CoreError::InvalidFilter(format!("{:?} band: freq_hz must be positive and finite, got {}", f.kind, f.freq_hz)));
        }
        // A tilt has no Q (its shelves' is fixed; see `cageq_backend::expand_tilts`): it arrives
        // as 0, and nothing downstream reads it.
        if f.kind != FilterType::Tilt && (!f.q.is_finite() || f.q <= 0.0) {
            return Err(CoreError::InvalidFilter(format!("{:?} band at {} Hz: q must be positive and finite, got {}", f.kind, f.freq_hz, f.q)));
        }
        if !f.gain_db.is_finite() {
            return Err(CoreError::InvalidFilter(format!("{:?} band at {} Hz: gain_db must be finite, got {}", f.kind, f.freq_hz, f.gain_db)));
        }
    }
    Ok(())
}

/// Maximum volume-increase rate for the "Finale Lautstärke" transition. The
/// suggested-default first assumption (a common auto-gain-ramp figure); a bigger jump
/// takes proportionally longer instead of a sudden, possibly hazardous leap.
const RAMP_RATE_DB_PER_SEC: f64 = 6.0;
/// One ramp step. ≥15 ms so EqAPO's native 10 ms crossfade smooths each step and the
/// consecutive-write debounce is respected.
const RAMP_STEP: Duration = Duration::from_millis(25);

// The old `MIN_WRITE_SPACING` constant lived here as a hard-coded 15 ms, which was a
// property of *Equalizer APO* (it does not reset its crossfade progress counter when a
// reload lands mid-transition) rather than of CAGEq. It now comes from the backend as
// `Capabilities::min_write_spacing` — an in-process APO has no reload to collide with and
// reports zero. Enforced here (server side) rather than trusting callers either way: live
// editing (tone drags, auto-apply) would otherwise fire writes far faster than any
// backend's limit.

/// Tonal-morph rate. Deliberately *not* Final volume's 6 dB/s ramp: that figure is a
/// hearing-protection envelope on absolute level, whereas a morph is level-neutral by
/// construction (the match holds loudness across it) and only has to avoid
/// abruptness. Different purpose, different constant.
const TONE_MORPH_RATE_DB_PER_SEC: f64 = 40.0;

/// Hard ceiling on a morph, whatever the distance. This is the constraint people
/// forget: timbral auditory memory is short, so a slow morph destroys the A/B
/// comparison it was meant to smooth — by the time B arrives you no longer hold A.
/// At Final volume's 6 dB/s a bass↔treble preset swap would take ~830 ms and an extreme pair
/// over 2 s; capping here keeps every transition inside the window where both curves
/// can still be held at once.
const TONE_MORPH_MAX: Duration = Duration::from_millis(300);

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

/// The three comparison slots. `A`/`B` cache a computed fit so
/// switching to one is a pure re-write; `Dry` is synthesised as "no filters" for the
/// shared output `device`. `active` is what's currently written to cageq.txt.
struct SlotStore {
    a: Option<CalcResult>,
    b: Option<CalcResult>,
    /// Output device every slot is scoped to (set on apply / [`Core::set_device`]).
    device: Option<String>,
    active: Slot,
    /// The effective model the slots were last brought into line with ([`refresh_slots`]);
    /// what a synthesised Dry reports.
    model: ResponseModel,
}

impl SlotStore {
    /// Set the shared output device, and restamp A/B's already-cached fits — see
    /// [`Core::set_device`]'s own doc for why the restamp matters (it's the whole fix).
    fn set_device(&mut self, device: String) {
        if let Some(a) = self.a.as_mut() {
            a.device = device.clone();
        }
        if let Some(b) = self.b.as_mut() {
            b.device = device.clone();
        }
        self.device = Some(device);
    }

    fn slot_mut(&mut self, slot: Slot) -> &mut Option<CalcResult> {
        match slot {
            Slot::A => &mut self.a,
            Slot::B => &mut self.b,
            Slot::Dry => unreachable!("Dry has no cached fit"),
        }
    }

    /// Does `slot` have something writable? (A/B need a cached fit; Dry needs a device.)
    fn has(&self, slot: Slot) -> bool {
        match slot {
            Slot::A => self.a.is_some(),
            Slot::B => self.b.is_some(),
            Slot::Dry => self.device.is_some(),
        }
    }

    /// The effective fit for the active slot — Dry synthesised as no-filters/flat — or
    /// `None` when the active slot has nothing to write yet.
    fn effective(&self) -> Option<CalcResult> {
        match self.active {
            Slot::A => self.a.clone(),
            Slot::B => self.b.clone(),
            Slot::Dry => self.device.clone().map(|device| CalcResult {
                device,
                filters: Vec::new(),
                g_target_db: 0.0,
                g_max_peak_db: 0.0,
                reference_curve: Vec::new(),
                model: self.model,
                request: None,
            }),
        }
    }
}

/// State shared with the reconciler thread.
struct Inner {
    /// Where filters actually get applied. The core is written against
    /// the trait, never a concrete backend, so the same orchestration drives Equalizer
    /// APO's file-reload model and CAGEq's own in-process APO — see
    /// [`cageq_backend::Capabilities`] for the differences it has to adapt to.
    backend: Arc<dyn EqBackend>,
    /// Serialises a calc+write so two callers never interleave their writes to the
    /// backend.
    apply_lock: Mutex<()>,
    /// The A/B/Dry comparison slots and which is active.
    slots: Mutex<SlotStore>,
    applied_count: AtomicU32,
    /// When the last write happened, for the backend's own write-spacing rule
    /// ([`cageq_backend::Capabilities::min_write_spacing`]).
    last_write: Mutex<Instant>,
    startup: StartupDecision,
    /// Loudness settings (base pre-gain + mode) applied to every composed preamp.
    loudness: Mutex<LoudnessSettings>,
    /// The user's [`ResponseModel`] *preference*. What is applied is [`effective_model`]:
    /// this, gated by the backend's `Capabilities::analog_matched`.
    model_pref: Mutex<ResponseModel>,
    /// What was last written to cageq.txt — the true *starting* curve for a tonal
    /// morph. Taken from here rather than from the previously-active slot so that a
    /// morph interrupted half-way resumes from the curve actually on disk, not from
    /// wherever the abandoned transition began.
    last_written: Mutex<Option<CalcResult>>,
    /// The [`Applied`] describing that same write, so a superseded morph can report the
    /// real on-disk state (hash included) without writing again.
    last_applied: Mutex<Option<Applied>>,
    /// Bumped by every action that initiates a write. An in-flight morph that sees this
    /// change knows a newer intention has superseded it and stops writing.
    morph_gen: AtomicU32,
    /// The AutoEq-only portion of a fit (`fit.rs`), cached the same way
    /// `sidecar_dsp.py`'s own `_FIT_CACHE` was: keyed on measurement/target/max_gain/
    /// peaking_filters/fs, *not* on custom filters, so editing a custom filter alone
    /// (the common interactive case) reuses the cached SLSQP result instead of paying
    /// its ~1-4 s cost again.
    fit_cache: Mutex<fit::FitCache>,
    /// Mobile-export cache (`export.rs`) — independent of `fit_cache` (keyed on the
    /// slot's own composed filters, not a measurement/target selection).
    export_cache: Mutex<export::ExportCache>,
}

/// The orchestrator handle.
pub struct Core {
    inner: Arc<Inner>,
}

impl Core {
    /// Start the core over `backend` — whatever actually applies filters (Equalizer APO's
    /// config files, or CAGEq's own APO). `expected_hash` is the hash settings.json
    /// remembered for the applied state, or `None` on a clean install — it drives the
    /// startup-integrity verdict ([`Core::startup_decision`]).
    pub fn start(backend: Arc<dyn EqBackend>, expected_hash: Option<&str>) -> Result<Self, CoreError> {
        // Startup check: is what we remember still what's actually applied?
        let startup = backend.startup_decision(expected_hash)?;

        let min_write_spacing = backend.capabilities().min_write_spacing;
        let inner = Arc::new(Inner {
            backend,
            apply_lock: Mutex::new(()),
            slots: Mutex::new(SlotStore { a: None, b: None, device: None, active: Slot::A, model: ResponseModel::Rbj }),
            applied_count: AtomicU32::new(0),
            // Back-date so the first write is never delayed by the spacing rule.
            last_write: Mutex::new(Instant::now() - min_write_spacing),
            startup,
            loudness: Mutex::new(LoudnessSettings::default()),
            model_pref: Mutex::new(ResponseModel::Rbj),
            last_written: Mutex::new(None),
            last_applied: Mutex::new(None),
            morph_gen: AtomicU32::new(0),
            fit_cache: Mutex::new(fit::FitCache::new()),
            export_cache: Mutex::new(export::ExportCache::new()),
        });

        Ok(Core { inner })
    }

    /// Calculate filters for `request`, load them into `slot` (A or B), make it active,
    /// and write it to EqAPO. The fit is cached so [`Core::activate_slot`] can switch
    /// back to it later without re-fitting. Errors with [`CoreError::DryNotEditable`]
    /// for `Slot::Dry` (the fixed reference has no inputs).
    pub fn apply_to_slot(&self, slot: Slot, request: CalcRequest) -> Result<Applied, CoreError> {
        if slot == Slot::Dry {
            return Err(CoreError::DryNotEditable);
        }
        do_apply_to_slot(&self.inner, slot, request)
    }

    /// Apply to slot A (the default editable slot) — convenience over
    /// [`Core::apply_to_slot`].
    pub fn apply(&self, request: CalcRequest) -> Result<Applied, CoreError> {
        self.apply_to_slot(Slot::A, request)
    }

    /// Pre-populate `fit.rs`'s AutoEq-only fit cache for `headphone`/`target` (the fit
    /// cache), so the first tone edit after a launch-from-cache seed is instant
    /// rather than paying the cold ~1–4 s fit. Fire-and-forget by design: the result is
    /// discarded (populating the cache is the whole point — a fetch/fit error here just
    /// means the next real edit pays the cost it would have anyway), and this writes
    /// nothing and changes no slot, so it can never race with a user edit. Uses the
    /// same default `max_gain`/`peaking_filters`/`fs` a plain [`CalcRequest`] would
    /// (nothing overrides them here, matching `sidecar_dsp.py`'s original `warm_fit`
    /// call) — the cache only helps if the real apply later uses those same defaults.
    pub fn warm_fit(&self, headphone: String, target: Option<String>) {
        let mut inputs = Map::new();
        inputs.insert("headphone".into(), Value::String(headphone));
        if let Some(t) = target {
            inputs.insert("target".into(), Value::String(t));
        }
        let request = CalcRequest { device: String::new(), inputs };
        let _ = fit::compute(&self.inner.fit_cache, &request, effective_model(&self.inner));
    }

    /// Mobile export: a second, independent AutoEq PEQ pass fitting `band_count`
    /// filters (>= 3) directly to `filters`' own composed curve — see `export.rs`'s
    /// module doc. Returns `(filters, preamp_db)`, the same shape the sidecar's
    /// `fit_export_eq` did.
    ///
    /// `band_model` is how the app receiving the export realises its filters — RBJ for nearly
    /// all of them. The curve being approximated is always the slot's as heard (the effective
    /// model), whatever the export targets.
    pub fn fit_export_eq(&self, filters: &[Filter], band_count: u32, band_model: ResponseModel) -> Result<(Vec<Filter>, f64), CoreError> {
        export::fit_export_eq(&self.inner.export_cache, filters, band_count, effective_model(&self.inner), band_model)
    }

    /// The AutoEq headphone measurement catalogue: `[{source, form_factor, name, path,
    /// rig}]`. `refresh` forces a fresh GitHub fetch instead of the on-disk cache.
    pub fn list_headphones(&self, refresh: bool) -> Result<Vec<catalog::HeadphoneEntry>, CoreError> {
        catalog::list_headphones(refresh)
    }

    /// The AutoEq target-curve catalogue: `[{name, path}]`.
    pub fn list_targets(&self, refresh: bool) -> Result<Vec<catalog::TargetEntry>, CoreError> {
        catalog::list_targets(refresh)
    }

    /// Raw headphone measurement + (if given) target curve, both centred the same way
    /// for the nerd overlays — UI-only, never written to EqAPO. Returns
    /// `(raw_curve, target_curve)`; `target_curve` is empty when `target` is `None`.
    pub fn measurement_curves(&self, headphone: &str, target: Option<&str>) -> Result<(Vec<CurvePoint>, Vec<CurvePoint>), CoreError> {
        catalog::measurement_curves(headphone, target)
    }

    /// Load a **pre-computed** fit (persisted from a previous session) into `slot`
    /// *without* calling the sidecar. This is the launch-from-cache path: the frontend
    /// saved the last fit's composed bands + the two curve quantities, so at startup the
    /// app can restore the exact EQ it had — writing cageq.txt immediately via
    /// [`Core::activate_slot`] — instead of waiting on the ~1–2 s cold AutoEq fit. It
    /// only seeds the cache (and the shared device); it does **not** activate or write, so
    /// seeding both slots is safe and order-independent. The caller then activates the
    /// slot that was active last session, and may warm the sidecar's own fit cache in the
    /// background so the first tone edit is instant. `Slot::Dry` has no fit to seed.
    ///
    /// Correctness rests on the AutoEq fit being deterministic in its inputs (measurement
    /// CSV + target CSV + max_gain/peaking/fs): the persisted bands equal what a fresh fit
    /// would produce, so the immediate write matches, and a later re-fit (on the first
    /// edit) is a byte-identical no-op EqAPO silently dedups — unless an input genuinely
    /// changed, in which case that edit's fit corrects it.
    ///
    /// `model` is the [`ResponseModel`] the persisted fit was computed in (RBJ for anything
    /// saved before the model existed). If it is not the effective one when the slot is
    /// written, the slot's curve quantities are recomputed for the effective model — see
    /// [`refresh_slots`] — until the first edit re-fits it properly.
    #[allow(clippy::too_many_arguments)]
    pub fn seed_slot(
        &self,
        slot: Slot,
        device: String,
        filters: Vec<Filter>,
        g_target_db: f64,
        g_max_peak_db: f64,
        reference_curve: Vec<CurvePoint>,
        model: ResponseModel,
    ) -> Result<(), CoreError> {
        if slot == Slot::Dry {
            return Err(CoreError::DryNotEditable);
        }
        // From the app's launch cache, which is a user-writable file: checked like every other
        // filter entering the core, or a Q of 0 or a NaN level would be written as it stands
        // (the slot's model matches, so nothing re-fits it first).
        validate_filters(&filters)?;
        if !(g_target_db.is_finite() && g_max_peak_db.is_finite()) {
            return Err(CoreError::InvalidFilter(format!("cached loudness quantities must be finite, got {g_target_db} / {g_max_peak_db}")));
        }
        let result =
            CalcResult { device: device.clone(), filters, g_target_db, g_max_peak_db, reference_curve, model, request: None };
        let mut store = self.inner.slots.lock().unwrap();
        store.device = Some(device);
        *store.slot_mut(slot) = Some(result);
        Ok(())
    }

    /// Make `slot` active and write its already-computed config to cageq.txt — a pure
    /// file write (no sidecar), so A/B/Dry switching is instant. Errors with
    /// [`CoreError::EmptySlot`] if the target slot has nothing to write yet.
    pub fn activate_slot(&self, slot: Slot) -> Result<Applied, CoreError> {
        let ticket;
        {
            let _guard = self.inner.apply_lock.lock().unwrap();
            refresh_slots(&self.inner)?;
            let mut store = self.inner.slots.lock().unwrap();
            if !store.has(slot) {
                return Err(CoreError::EmptySlot(slot));
            }
            // Claimed only now, once this switch is certain to write (see `claim_write`).
            ticket = claim_write(&self.inner);
            store.active = slot;
        }
        morph_to_active(&self.inner, ticket)
    }

    /// Copy slot `from`'s cached fit into slot `to` and make `to` active (a
    /// starting point for a variant). Both must be A or B; errors with
    /// [`CoreError::EmptySlot`] if `from` has nothing to copy. Writing `to` reproduces
    /// `from`'s config exactly, so there's no audible change until `to` is edited.
    pub fn copy_slot(&self, from: Slot, to: Slot) -> Result<Applied, CoreError> {
        if from == Slot::Dry || to == Slot::Dry {
            return Err(CoreError::DryNotEditable);
        }
        let ticket;
        {
            let _guard = self.inner.apply_lock.lock().unwrap();
            refresh_slots(&self.inner)?;
            let mut store = self.inner.slots.lock().unwrap();
            let src = store.slot_mut(from).clone().ok_or(CoreError::EmptySlot(from))?;
            ticket = claim_write(&self.inner);
            *store.slot_mut(to) = Some(src);
            store.active = to;
        }
        // Reproduces `from`'s config exactly, so the morph is a no-op distance — but
        // routing through it keeps every write path on one mechanism.
        morph_to_active(&self.inner, ticket)
    }

    /// Isolate: write a **bandpass-only** config for the active slot — audition one band's
    /// region with every other filter off. The bandpass is [`isolate_filters`]' cascade, so its
    /// skirts are steep enough to keep loud content an octave or more away out of the audition.
    /// Base pre-gain only (no loudness match: a bandpass discards most of the energy, so a
    /// match would just chase it). Writes directly and does *not* touch the slot cache, so a
    /// subsequent `activate_slot`/`apply` restores the real correction with no extra bookkeeping.
    /// Errors if the active slot has no device to scope to.
    pub fn apply_isolate(&self, freq_hz: f64, q: f64) -> Result<Applied, CoreError> {
        let filters = isolate_filters(freq_hz, q);
        validate_filters(&filters)?;
        let _guard = self.inner.apply_lock.lock().unwrap();
        let device = {
            let store = self.inner.slots.lock().unwrap();
            let active = store.active;
            store.effective().map(|e| e.device).ok_or(CoreError::EmptySlot(active))?
        };
        let effective = CalcResult {
            device,
            filters,
            g_target_db: 0.0,
            g_max_peak_db: 0.0,
            reference_curve: Vec::new(),
            model: effective_model(&self.inner),
            request: None,
        };
        // A morph still running toward the slot would otherwise write its remaining frames,
        // and the slot itself, straight over the audition.
        claim_write(&self.inner);
        let base = self.inner.loudness.lock().unwrap().base_pregain_db;
        write_effective(&self.inner, effective, base, false)
    }

    /// What slot A or B holds right now, without writing anything (`None` for an empty slot and
    /// for Dry). For the app's launch cache: the core re-fits *every* slot on its own when
    /// the effective model changes ([`Core::update_response_model`], or a backend swap followed
    /// by any write), and a write only reports the active one — so the app reads the others back
    /// here rather than persisting fits made for a model no longer in effect.
    pub fn slot_fit(&self, slot: Slot) -> Option<SlotFit> {
        if slot == Slot::Dry {
            return None;
        }
        let mut store = self.inner.slots.lock().unwrap();
        store.slot_mut(slot).as_ref().map(|r| SlotFit {
            device: r.device.clone(),
            filters: r.filters.clone(),
            g_target_db: r.g_target_db,
            g_max_peak_db: r.g_max_peak_db,
            reference_curve: r.reference_curve.clone(),
            model: r.model,
        })
    }

    /// The currently active slot.
    pub fn active_slot(&self) -> Slot {
        self.inner.slots.lock().unwrap().active
    }

    /// Set the shared output device every slot is scoped to. Lets Dry be written
    /// before any fit exists.
    ///
    /// **Also restamps A/B's already-cached fits, not just the shared field.** A cached
    /// [`CalcResult`] carries its own `device` (whatever it was fit against), and
    /// `current_effective`/`activate_slot` write *that* value, not this shared one — Dry is
    /// the only slot [`SlotStore::effective`] synthesises from `self.device` directly. Leaving
    /// an already-hydrated slot's stale device in place reproduces exactly the bug this fixes:
    /// switching to a slot after picking a new output silently keeps writing the *previous*
    /// device's endpoint, so the newly-selected one never receives anything until that slot
    /// happens to be re-fit (which is what a plain `apply()` does, incidentally overwriting the
    /// stale value along with everything else it recomputes) — reported live as "switching does
    /// nothing after the device changed, until I hit Apply once." The fit itself (Fc/Q/gain)
    /// doesn't depend on the output device at all, only where it gets written, so restamping
    /// needs no re-fit and no sidecar round trip — just correcting where each slot already
    /// cached fit is destined for.
    pub fn set_device(&self, device: String) {
        self.inner.slots.lock().unwrap().set_device(device);
    }

    /// The startup-integrity verdict computed at [`Core::start`].
    pub fn startup_decision(&self) -> StartupDecision {
        self.inner.startup
    }

    /// How many times a config has been written (initial applies + re-applies).
    pub fn applied_count(&self) -> u32 {
        self.inner.applied_count.load(Ordering::SeqCst)
    }

    /// The loudness settings (base pre-gain + mode) currently in effect.
    pub fn loudness(&self) -> LoudnessSettings {
        *self.inner.loudness.lock().unwrap()
    }

    /// Set the loudness settings. Takes effect on the next apply (see
    /// [`Core::reapply`] to push the change onto the currently-applied config) and on
    /// any post-recovery re-apply; does not rewrite the current config on its own.
    pub fn set_loudness(&self, settings: LoudnessSettings) {
        *self.inner.loudness.lock().unwrap() = settings;
    }

    /// Re-write the active slot with the current settings — e.g. after a loudness-
    /// settings change, to update the written preamp live. A pure re-write of the
    /// cached fit (no sidecar). `None` if the active slot has nothing to write yet;
    /// otherwise the fresh [`Applied`] (or a write error).
    ///
    /// Also where a change of *effective* model lands when nothing else asked for it — the app
    /// calls this after swapping backends mid-session (CAGEq's APO ↔ Equalizer APO), and the
    /// swap may take the warping-corrected model away: stale slots are re-fitted first
    /// ([`refresh_slots`]), so the rewrite is of a fit made for the model now in effect.
    pub fn reapply(&self) -> Option<Result<Applied, CoreError>> {
        let _guard = self.inner.apply_lock.lock().unwrap();
        self.inner.slots.lock().unwrap().effective()?; // nothing active to rewrite yet
        if let Err(e) = refresh_slots(&self.inner) {
            return Some(Err(e));
        }
        claim_write(&self.inner);
        Some(write_active_locked(&self.inner))
    }

    /// The user's [`ResponseModel`] preference (not necessarily what is applied — see
    /// [`Core::effective_response_model`]).
    pub fn response_model(&self) -> ResponseModel {
        *self.inner.model_pref.lock().unwrap()
    }

    /// What is actually applied: the preference if the backend can realise it
    /// (`Capabilities::analog_matched`), RBJ otherwise. Re-evaluated on every write, so a
    /// mid-session backend swap is honoured on the next one.
    pub fn effective_response_model(&self) -> ResponseModel {
        effective_model(&self.inner)
    }

    /// Can the current backend realise [`ResponseModel::AnalogMatched`]? What the UI gates
    /// its toggle on.
    pub fn analog_matched_available(&self) -> bool {
        self.inner.backend.capabilities().analog_matched
    }

    /// Set the model preference without writing anything — for restoring settings at startup,
    /// before any slot exists. Use [`Core::update_response_model`] to change it live.
    pub fn set_response_model(&self, model: ResponseModel) {
        *self.inner.model_pref.lock().unwrap() = model;
    }

    /// Change the model preference and push it onto the active config: slots are re-fitted
    /// for the new effective model (from the fit cache when this model was seen before) and
    /// the active one rewritten. `None` if nothing is active yet. A no-op rewrite when the
    /// effective model does not actually change (e.g. the preference moves while Equalizer
    /// APO is the backend).
    pub fn update_response_model(&self, model: ResponseModel) -> Option<Result<Applied, CoreError>> {
        self.set_response_model(model);
        self.reapply()
    }

    /// Change the loudness settings and push them onto the active config. Only the
    /// deliberate switch **into** Final volume (deactivating the base pre-gain buffer,
    /// a large jump) is ramped in at [`RAMP_RATE_DB_PER_SEC`], blocking for the ramp duration
    /// (~`Δ/6` s); everything else — including interactive base-pre-gain edits (which stay in
    /// Comparison mode, bounded by the loudness match / ceiling) and any decrease — is
    /// applied directly so the field stays responsive. `None` if nothing is active yet.
    pub fn update_loudness(&self, settings: LoudnessSettings) -> Option<Result<Applied, CoreError>> {
        let prev = {
            let mut l = self.inner.loudness.lock().unwrap();
            let prev = *l;
            *l = settings;
            prev
        };
        {
            let _guard = self.inner.apply_lock.lock().unwrap();
            if let Err(e) = refresh_slots(&self.inner) {
                return Some(Err(e));
            }
        }
        let effective = self.inner.slots.lock().unwrap().effective()?;
        let start = compose_preamp(effective.g_target_db, effective.g_max_peak_db, &prev).db;
        let target = compose_preamp(effective.g_target_db, effective.g_max_peak_db, &settings).db;

        // A level change supersedes any in-flight tonal morph — the two would
        // otherwise fight over the preamp.
        claim_write(&self.inner);

        // Ramp only the deliberate, confirm-gated switch *into* Final volume (deactivating
        // the base pre-gain buffer, a large jump). A base-pre-gain adjustment stays in Comparison
        // mode (where the field lives) and is bounded by the loudness match / ceiling, so
        // it writes directly — a multi-second blocking ramp per interactive step made the field
        // stall the UI. A decrease or no-change also writes directly (never a hazard).
        let entering_final = settings.mode == LoudnessMode::FinalVolume && prev.mode != LoudnessMode::FinalVolume;
        if entering_final && target > start + 0.05 {
            Some(ramp_preamp(&self.inner, start, target))
        } else {
            let _guard = self.inner.apply_lock.lock().unwrap();
            Some(write_active_locked(&self.inner))
        }
    }

    /// Preview the preamp change (new − current, dB) that switching to `settings` would
    /// cause for the active config, without writing anything — for the confirm
    /// dialog. Positive = louder. `None` if nothing is active.
    pub fn preview_preamp_delta(&self, settings: LoudnessSettings) -> Option<f64> {
        let cur = *self.inner.loudness.lock().unwrap();
        let effective = self.inner.slots.lock().unwrap().effective()?;
        let start = compose_preamp(effective.g_target_db, effective.g_max_peak_db, &cur).db;
        let target = compose_preamp(effective.g_target_db, effective.g_max_peak_db, &settings).db;
        Some(target - start)
    }
}

// ---------------------------------------------------------------------------
// The calc+write step
// ---------------------------------------------------------------------------

/// Fit `request` (`fit.rs` — the Rust-side FR-prep/optimize/loudness pipeline, plus
/// `cageq-catalog` for the raw measurement/target curve fetch), cache the result in
/// `slot`, make it active, and write it. Held under `apply_lock` so callers serialise.
fn do_apply_to_slot(inner: &Inner, slot: Slot, request: CalcRequest) -> Result<Applied, CoreError> {
    let ticket;
    {
        let _guard = inner.apply_lock.lock().unwrap();

        let model = effective_model(inner);
        let outcome = fit::compute(&inner.fit_cache, &request, model)?;
        let result = CalcResult {
            device: outcome.device,
            filters: outcome.filters,
            g_target_db: outcome.g_target_db,
            g_max_peak_db: outcome.g_max_peak_db,
            reference_curve: outcome.reference_curve,
            model,
            request: Some(request),
        };
        validate_filters(&result.filters)?;
        // The *other* slot may still be fitted for a previous model; bring it into line now,
        // while the lock is held anyway, so a later A/B switch is instant.
        refresh_slots(inner)?;

        // Claimed only now: a fit can take seconds or fail, and a morph superseded before then
        // would stop wherever it had got to (see `claim_write`).
        ticket = claim_write(inner);
        let mut store = inner.slots.lock().unwrap();
        store.device = Some(result.device.clone());
        *store.slot_mut(slot) = Some(result);
        store.active = slot;
    }
    morph_to_active(inner, ticket)
}

/// The model actually applied: the user's preference, if the backend can realise it.
fn effective_model(inner: &Inner) -> ResponseModel {
    let pref = *inner.model_pref.lock().unwrap();
    if pref == ResponseModel::AnalogMatched && !inner.backend.capabilities().analog_matched {
        ResponseModel::Rbj
    } else {
        pref
    }
}

/// Bring every cached slot into line with the effective model. Assumes `apply_lock` held.
///
/// A slot fitted for another model is stale in two ways: its bands were optimised for a
/// different realisation, and its loudness/peak quantities describe a different curve. With
/// the request on hand it is simply re-fitted (instant if this model's fit is still cached).
/// A fit restored from the launch cache has no request; its bands are kept and only its curve
/// quantities are recomputed for the new model, so at least the preamp is composed for what
/// actually plays — the next edit re-fits it properly.
///
/// Fits run outside the slots lock (they can take seconds cold); `apply_lock` already keeps
/// any other writer out.
fn refresh_slots(inner: &Inner) -> Result<(), CoreError> {
    let model = effective_model(inner);
    let stale: Vec<(Slot, CalcResult)> = {
        let mut store = inner.slots.lock().unwrap();
        store.model = model;
        [Slot::A, Slot::B]
            .into_iter()
            .filter_map(|slot| store.slot_mut(slot).clone().filter(|r| r.model != model).map(|r| (slot, r)))
            .collect()
    };
    for (slot, old) in stale {
        let fresh = match &old.request {
            Some(request) => {
                let outcome = fit::compute(&inner.fit_cache, request, model)?;
                CalcResult {
                    // Keep the slot's own device: `set_device` may have restamped it since.
                    device: old.device.clone(),
                    filters: outcome.filters,
                    g_target_db: outcome.g_target_db,
                    g_max_peak_db: outcome.g_max_peak_db,
                    reference_curve: outcome.reference_curve,
                    model,
                    request: old.request.clone(),
                }
            }
            None => {
                let (g_target_db, g_max_peak_db) = fit::curve_quantities(&old.filters, model);
                CalcResult { g_target_db, g_max_peak_db, model, ..old.clone() }
            }
        };
        validate_filters(&fresh.filters)?;
        *inner.slots.lock().unwrap().slot_mut(slot) = Some(fresh);
    }
    Ok(())
}

/// Take a ticket for a new write intention. Any morph still running against an
/// older ticket will notice and stand down at its next frame.
///
/// Taken under `apply_lock`, once the write is certain, never ahead of a step that can fail
/// or take long (a fit, an empty-slot check): a morph superseded by a request that then wrote
/// nothing stopped wherever it was, leaving a curve between two slots applied with nothing
/// to finish it.
fn claim_write(inner: &Inner) -> u32 {
    inner.morph_gen.fetch_add(1, Ordering::SeqCst) + 1
}

/// Block until the backend's own [`Capabilities::min_write_spacing`] has passed since the
/// previous write. Only the *write* is delayed, never the calculation — callers already
/// did their work. Cheap no-op for ordinary, human-paced changes, and a true no-op on a
/// backend that reports zero (nothing to collide with).
fn space_out_write(inner: &Inner) {
    let spacing = inner.backend.capabilities().min_write_spacing;
    let mut last = inner.last_write.lock().unwrap();
    let since = last.elapsed();
    if since < spacing {
        thread::sleep(spacing - since);
    }
    *last = Instant::now();
}

/// The active slot's effective fit (Dry synthesised), or `EmptySlot`.
fn current_effective(inner: &Inner) -> Result<CalcResult, CoreError> {
    let store = inner.slots.lock().unwrap();
    store.effective().ok_or(CoreError::EmptySlot(store.active))
}

/// Write `effective`'s filters at an explicit `preamp_db`. Assumes `apply_lock` held.
/// The single place a config reaches the backend.
fn write_effective(
    inner: &Inner,
    effective: CalcResult,
    preamp_db: f64,
    clipping_warning: bool,
) -> Result<Applied, CoreError> {
    let device_config =
        DeviceConfig {
            device: effective.device.clone(),
            preamp_db,
            filters: effective.filters.clone(),
            // The model this result was fitted/computed for — kept in line with the effective
            // model by `refresh_slots`, so the backend realises exactly the curve the slot's
            // loudness/peak quantities (and the chart) describe.
            model: effective.model,
        };
    space_out_write(inner); // Honour whatever cadence this backend can take
    let hash = match inner.backend.apply(std::slice::from_ref(&device_config)) {
        Ok(hash) => hash,
        Err(e) => {
            // No watchdog left to catch this (see the module doc's "No sidecar"
            // section) — a failed write is exactly where the old fail-safe reconciler
            // used to step in, so fall back to the backend's own safe state directly
            // here rather than leaving whatever was last on disk playing unverified.
            // Best-effort: if this also fails there's nothing further to fall back to.
            let _ = inner.backend.write_safe_state();
            return Err(e.into());
        }
    };
    inner.applied_count.fetch_add(1, Ordering::SeqCst);
    let applied = Applied {
        hash,
        device: device_config.device,
        preamp_db,
        clipping_warning,
        filters: device_config.filters,
        reference_curve: effective.reference_curve.clone(),
        g_target_db: effective.g_target_db,
        g_max_peak_db: effective.g_max_peak_db,
        model: effective.model,
    };
    // Remember what landed: the curve is the next morph's start point, the
    // Applied is what a superseded morph reports.
    *inner.last_written.lock().unwrap() = Some(effective);
    *inner.last_applied.lock().unwrap() = Some(applied.clone());
    Ok(applied)
}

/// Compose the active slot's cached fit with the current loudness settings and write
/// it. Assumes `apply_lock` held. `EmptySlot` if the active slot is empty.
fn write_active_locked(inner: &Inner) -> Result<Applied, CoreError> {
    let effective = current_effective(inner)?;
    // Compose the final preamp here (policy), from the curve quantities the DSP
    // reported (physics): base pre-gain + loudness match, capped by the clipping ceiling.
    let loudness = *inner.loudness.lock().unwrap();
    let preamp = compose_preamp(effective.g_target_db, effective.g_max_peak_db, &loudness);
    write_effective(inner, effective, preamp.db, preamp.clipping_warning)
}

/// How many intermediate frames a change of `distance_db` deserves. Zero means
/// "just write it" — EqAPO's own 10 ms crossfade already covers changes that small,
/// which is every ordinary node drag.
fn morph_frames(distance_db: f64) -> usize {
    let secs = (distance_db / TONE_MORPH_RATE_DB_PER_SEC).min(TONE_MORPH_MAX.as_secs_f64());
    let frames = (secs / RAMP_STEP.as_secs_f64()).round() as usize;
    frames.saturating_sub(1) // the final, exact write is the last frame
}

/// Tonal morph: slew from the curve currently on disk to the active slot's, instead of
/// swapping it in one write. Takes the caller's `ticket`: if a newer intention
/// arrives mid-morph this abandons quietly and reports the last state it wrote, so the
/// newer caller can pick up from the *interpolated* curve rather than a stale endpoint.
///
/// Unlike [`ramp_preamp`], `apply_lock` is taken per frame rather than held throughout —
/// a 300 ms lock per change would make live node-dragging feel glued. The generation
/// check happens under that lock, so once superseded this writes nothing further and
/// the two callers cannot interleave.
fn morph_to_active(inner: &Inner, ticket: u32) -> Result<Applied, CoreError> {
    let superseded = |inner: &Inner| inner.morph_gen.load(Ordering::SeqCst) != ticket;

    let to = current_effective(inner)?;
    let from = inner.last_written.lock().unwrap().clone();
    // Nothing written yet (first apply): no morph, just write it.
    let can_morph = from.is_some();
    let from = from.unwrap_or_else(|| CalcResult {
        device: to.device.clone(),
        filters: Vec::new(),
        g_target_db: 0.0,
        g_max_peak_db: 0.0,
        reference_curve: Vec::new(),
        model: to.model,
        request: None,
    });

    // A backend that owns its transitions (an in-process APO ramps coefficients with the
    // filter state carried) must NOT be fed intermediate frames: it would be re-targeted
    // mid-ramp on every one, and the result would be worse than the single write it can
    // interpolate from itself. Emulating a morph out of many spaced writes is purely a
    // workaround for EqAPO's fixed, cold ~10 ms crossfade.
    //
    // Nor across an audition (isolate or sweep): a band-pass has no gain to fade, and the
    // isolate's identical sections merge into one in `lerp_bands`, so every frame of such a
    // morph would play a band-pass at the level of the correction it fades toward — a loud,
    // filtered sound for its whole length. Leaving an audition is a switch, written at once.
    let audition = |c: &CalcResult| c.filters.iter().any(|f| f.kind == FilterType::Bandpass);
    let emulate_morph =
        can_morph && !inner.backend.capabilities().owns_transitions && !audition(&from) && !audition(&to);
    let frames =
        if emulate_morph { morph_frames(morph::tonal_distance_db(&from.filters, &to.filters, to.model)) } else { 0 };

    if frames > 0 {
        // morph.rs's own loudness model (a 192-point grid, built for cheap per-frame
        // recomputation) and fit.rs's (the standard 695-point grid `cageq-peq-solver`
        // fits on) agree in form but not to the last decimal. Carrying the endpoint
        // residuals across the morph keeps intermediate frames level-matched *and*
        // lands exactly on the fit's own number, so there's no small step at the finish.
        let residual = |c: &CalcResult| c.g_target_db - morph::loudness_target_db(&morph::curve_db(&c.filters, c.model));
        let (res_from, res_to) = (residual(&from), residual(&to));
        let loudness = *inner.loudness.lock().unwrap();

        for i in 1..=frames {
            let t = i as f64 / (frames + 1) as f64;
            let guard = inner.apply_lock.lock().unwrap();
            if superseded(inner) {
                drop(guard);
                return last_applied(inner);
            }
            let bands = morph::lerp_bands(&from.filters, &to.filters, t);
            let curve = morph::curve_db(&bands, to.model);
            let frame = CalcResult {
                device: to.device.clone(),
                filters: bands,
                g_target_db: morph::loudness_target_db(&curve) + res_from + (res_to - res_from) * t,
                g_max_peak_db: morph::curve_peak_db(&curve),
                // The reference is the *destination* fit's; intermediate frames aren't
                // returned to the UI, so carrying `to`'s keeps last_written coherent.
                reference_curve: to.reference_curve.clone(),
                model: to.model,
                request: None,
            };
            let preamp = compose_preamp(frame.g_target_db, frame.g_max_peak_db, &loudness);
            write_effective(inner, frame, preamp.db, preamp.clipping_warning)?;
            drop(guard);
            thread::sleep(RAMP_STEP);
        }
    }

    let _guard = inner.apply_lock.lock().unwrap();
    if superseded(inner) {
        return last_applied(inner);
    }
    write_active_locked(inner)
}

/// The config currently on disk — what a superseded morph reports, so an abandoned
/// transition surfaces as a state rather than as an error the UI would have to explain.
fn last_applied(inner: &Inner) -> Result<Applied, CoreError> {
    let applied = inner.last_applied.lock().unwrap().clone();
    applied.ok_or_else(|| CoreError::EmptySlot(inner.slots.lock().unwrap().active))
}

/// Controlled preamp increase: step from `start` up to the composed target at
/// [`RAMP_RATE_DB_PER_SEC`], one write per [`RAMP_STEP`] (EqAPO crossfades each). Holds
/// `apply_lock` for the whole ramp so no other write interleaves.
fn ramp_preamp(inner: &Inner, start: f64, target: f64) -> Result<Applied, CoreError> {
    let _guard = inner.apply_lock.lock().unwrap();
    let step_db = RAMP_RATE_DB_PER_SEC * RAMP_STEP.as_secs_f64();
    let mut cur = start;
    while cur + step_db < target {
        cur += step_db;
        write_effective(inner, current_effective(inner)?, cur, false)?;
        thread::sleep(RAMP_STEP);
    }
    write_active_locked(inner) // land exactly on the composed target
}

// `cageq_path_in` lived here — an EqAPO path convention exposed by the backend-neutral
// orchestrator, and unused by anything even before that became wrong. It is now
// `EqApoBackend::cageq_path`, on the backend that actually owns that file.

#[cfg(test)]
mod tests {
    use super::*;

    fn approx(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-9, "expected {b}, got {a}");
    }

    fn comparison(base: f64) -> LoudnessSettings {
        LoudnessSettings { base_pregain_db: base, ..Default::default() }
    }

    /// The isolate cascade keeps the bandwidth its `q` asks for (0 dB at the centre, -3 dB at a
    /// single section's edges) while its skirts fall far faster than one section's.
    #[test]
    fn the_isolate_cascade_keeps_its_bandwidth_and_steepens_its_skirts() {
        let (f0, q) = (1000.0_f64, 8.0_f64);
        let half = 1.0 / (2.0 * q);
        let edge_lo = f0 * ((1.0 + half * half).sqrt() - half);
        let edge_hi = f0 * ((1.0 + half * half).sqrt() + half);
        let freqs = [f0, edge_lo, edge_hi, f0 / 2.0, f0 * 2.0, f0 / 32.0];
        for model in [ResponseModel::Rbj, ResponseModel::AnalogMatched] {
            let cascade = filter_curve_db_in(&isolate_filters(f0, q), &freqs, model);
            let single = filter_curve_db_in(&[Filter { kind: FilterType::Bandpass, freq_hz: f0, gain_db: 0.0, q }], &freqs, model);
            assert!(cascade[0].abs() < 0.01, "{model:?}: centre at {} dB", cascade[0]);
            for (i, edge) in [(1, "lower"), (2, "upper")] {
                assert!((cascade[i] + 3.0).abs() < 0.1, "{model:?}: {edge} edge at {} dB", cascade[i]);
                assert!((cascade[i] - single[i]).abs() < 0.1, "{model:?}: {edge} edge moved");
            }
            for i in [3, 4] {
                assert!(single[i] > -23.0, "{model:?}: one section, an octave off: {} dB", single[i]);
                assert!(cascade[i] < -55.0, "{model:?}: the cascade, an octave off: {} dB", cascade[i]);
            }
            assert!(cascade[5] < -150.0, "{model:?}: five octaves below: {} dB", cascade[5]);
        }
        // A bad q reaches validation untouched, so it is still rejected.
        assert!(isolate_filters(f0, -1.0).iter().all(|f| f.q == -1.0));
    }

    fn final_volume(isp_headroom_db: f64) -> LoudnessSettings {
        LoudnessSettings { isp_headroom_db, mode: LoudnessMode::FinalVolume, ..Default::default() }
    }

    #[test]
    fn typical_curve_the_loudness_match_binds() {
        // Moderate peak (+6), moderate loudness target (-4), default headroom.
        // G_max_allowed = -6 - (-9) = +3 > G_target, so G_target binds; no warning.
        let p = compose_preamp(-4.0, 6.0, &comparison(DEFAULT_BASE_PREGAIN_DB));
        approx(p.db, -13.0); // base_pregain (-9) + relative (-4)
        assert!(!p.clipping_warning);
    }

    #[test]
    fn extreme_peak_the_ceiling_binds_and_base_pregain_cancels() {
        // Stacked custom filters: peak +25. The ceiling takes over and the
        // comfort buffer is spent — Preamp_final collapses to exactly -G_max_peak.
        let p = compose_preamp(-6.0, 25.0, &comparison(DEFAULT_BASE_PREGAIN_DB));
        approx(p.db, -25.0); // == -G_max_peak, independent of base_pregain
        assert!(p.clipping_warning);
    }

    #[test]
    fn ceiling_never_exceeds_zero_dbfs_regardless_of_base_pregain() {
        // For any base pre-gain, a positive-peak curve stays at or below -G_max_peak.
        for base in [-3.0, -9.0, -18.0] {
            let p = compose_preamp(10.0, 12.0, &comparison(base)); // absurd +10 vs +12 peak
            assert!(p.db <= -12.0 + 1e-9, "base {base}: preamp {} > -peak", p.db);
            assert!(p.clipping_warning);
        }
    }

    #[test]
    fn stub_defaults_yield_just_the_base_pregain() {
        // Missing g_target/g_max_peak default to 0 (the stub): a flat, level-neutral
        // curve leaves only the base pre-gain, and never trips the ceiling.
        let p = compose_preamp(0.0, 0.0, &comparison(DEFAULT_BASE_PREGAIN_DB));
        approx(p.db, DEFAULT_BASE_PREGAIN_DB);
        assert!(!p.clipping_warning);
    }

    #[test]
    fn dry_curve_composes_per_mode_without_negative_zero() {
        // Dry is a flat curve (g_target = g_max_peak = 0).
        // Comparison: it gets the base pre-gain, so it's level-matched with A/B.
        let cmp = compose_preamp(0.0, 0.0, &comparison(DEFAULT_BASE_PREGAIN_DB));
        approx(cmp.db, DEFAULT_BASE_PREGAIN_DB);
        // FinalVolume: max clipping-free = 0 dB with isp_headroom_db zeroed out here so this
        // test isolates the negative-zero formatting question from the ISP headroom feature
        // (which has its own tests below) — and formatted "0.0", not "-0.0".
        let fin = compose_preamp(0.0, 0.0, &final_volume(0.0));
        approx(fin.db, 0.0);
        assert_eq!(format!("{:.1}", fin.db), "0.0", "negative zero must not leak through");
    }

    #[test]
    fn final_volume_is_max_clipping_free_ignoring_buffer_and_match() {
        // FinalVolume: peak sits exactly at 0 dBFS (isp_headroom_db zeroed out — its own effect
        // is covered separately below), base pre-gain and loudness target are both ignored, and
        // there is no ceiling override to warn about.
        let s = LoudnessSettings { base_pregain_db: -40.0, ..final_volume(0.0) }; // absurd base_pregain — must have zero effect
        let p = compose_preamp(-4.0, 6.0, &s);
        approx(p.db, -6.0); // -G_max_peak, regardless of base_pregain / G_target
        assert!(!p.clipping_warning);
    }

    #[test]
    fn final_volume_applies_isp_headroom_on_top_of_the_ceiling() {
        // FinalVolume: isp_headroom_db subtracts from the ceiling (a small true-peak buffer);
        // base_pregain_db stays ignored, same as above — a different knob for a different
        // purpose that just happens to share the same UI slot (see `LoudnessSettings`'s doc).
        let s = LoudnessSettings { base_pregain_db: -40.0, ..final_volume(-1.0) };
        let p = compose_preamp(-4.0, 6.0, &s);
        approx(p.db, -7.0); // -G_max_peak (-6) + isp_headroom (-1)
        assert!(!p.clipping_warning);
    }

    #[test]
    fn default_isp_headroom_is_minus_one_db() {
        approx(DEFAULT_ISP_HEADROOM_DB, -1.0);
        let p = compose_preamp(0.0, 0.0, &final_volume(DEFAULT_ISP_HEADROOM_DB));
        approx(p.db, -1.0);
    }

    fn fit(device: &str) -> CalcResult {
        CalcResult { device: device.to_string(), filters: Vec::new(), g_target_db: 0.0, g_max_peak_db: 0.0, reference_curve: Vec::new(), model: ResponseModel::Rbj, request: None }
    }

    /// **The bug this fixes.** A already-hydrated slot's cached fit carries its own `device`
    /// from whenever it was last fit — `SlotStore::effective()` writes *that*, not the shared
    /// field, so switching output devices and then activating an already-cached slot (without
    /// re-fitting it) must not keep targeting the old device.
    #[test]
    fn set_device_restamps_already_cached_slots() {
        let mut store = SlotStore { a: Some(fit("old-guid")), b: Some(fit("old-guid")), device: Some("old-guid".into()), active: Slot::A, model: ResponseModel::Rbj };
        store.set_device("new-guid".into());
        assert_eq!(store.a.as_ref().unwrap().device, "new-guid", "A's cached fit must follow the device switch");
        assert_eq!(store.b.as_ref().unwrap().device, "new-guid", "B's cached fit must follow it too");
        assert_eq!(store.effective().unwrap().device, "new-guid", "activating the cached slot now targets the new device");
    }

    /// An empty slot has nothing to restamp — must not panic reaching into a `None`.
    #[test]
    fn set_device_tolerates_empty_slots() {
        let mut store = SlotStore { a: None, b: None, device: None, active: Slot::Dry, model: ResponseModel::Rbj };
        store.set_device("guid".into());
        assert_eq!(store.device.as_deref(), Some("guid"));
        assert_eq!(store.effective().unwrap().device, "guid", "Dry synthesises from the shared field, as before");
    }
}
