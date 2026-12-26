//! Getting CAGEq's APO installed, attached, and back off again.
//!
//! ## Why this is split in two
//! Setup divides along a line that is not about installers versus wizards:
//!
//! * **Machine-wide and one-time** — registering the COM server, the
//!   `DisableProtectedAudioDG` gate, the config directory's ACL. An installer can do these,
//!   and they are the same for everyone.
//! * **Per-endpoint and recurring** — attaching the APO to *one device*. This cannot be
//!   install-time work: at install nobody knows which endpoint the user wants, and the answer
//!   changes afterwards when they buy a DAC or switch headphones. It has to live in the app.
//!
//! ## Reading is free; changing is not
//! Every question in [`SetupStatus`] is answered by reading `HKLM`, which any user can do. So
//! the app can show an honest, complete picture of what is set up **without ever prompting**,
//! and spend a UAC prompt only when the user actually asks for a change. That is what makes a
//! wizard tolerable rather than a sequence of dialogs.
//!
//! ## The elevated half
//! [`Action`] values are performed by a small separate executable (`cageq-apo-setup.exe`)
//! launched with the `runas` verb — see [`run_elevated`]. Deliberately *not* by elevating
//! CAGEq itself: a Tauri app running as administrator means a webview running as
//! administrator, which is a bad trade for a handful of registry writes.

use std::path::{Path, PathBuf};

/// CAGEq's APO CLSID. Must match `CLSID_CageqApo` in `cageq-apo/shim/cageq_apo.cpp` and
/// `scripts/register.ps1`.
pub const CLSID: &str = "{530052E1-2CD4-400A-AC2B-0D19273AD5B7}";

const CLSID_KEY: &str = r"SOFTWARE\Classes\CLSID";
const AUDIO_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Audio";
const DG_VALUE: &str = "DisableProtectedAudioDG";
const RENDER_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render";

/// Effect-CLSID property, per slot. `,7` is EFX, the one the spike could get audiodg to load
/// from (SFX `,5` and LFX `,1` were silently skipped); `,6` (MFX) is the fallback for endpoints
/// where EFX never runs — see [`FxSlot`].
const FX_CLSID_PROP: &str = "{d04e05a6-594b-4fb6-a80d-01af5eed7d1d}";
/// Supported-processing-modes property, per slot.
const FX_MODES_PROP: &str = "{d3993a3f-99c2-4402-b5ec-a92a0367664b}";
/// `PKEY_AudioEndpoint_Disable_SysFx` — set means Windows bypasses the endpoint's whole
/// effect chain, so no APO runs at all.
const FX_DISABLE_SYSFX: &str = "{1da5d803-d492-4edd-8c23-e0c0ffee7f0e},5";
/// `AUDIO_SIGNALPROCESSINGMODE_DEFAULT`.
const MODE_DEFAULT: &str = "{C18E2F7E-933D-4965-B7D1-1EEF228D2AF3}";
/// `PKEY_Device_...,41` in an endpoint's `Properties` key: present on the combined endpoint
/// Windows 11 builds for a Bluetooth headset's stereo and hands-free sides. EFX does not run
/// there. Equalizer APO's installer checks exactly this value ("bluetooth devices may be
/// combined in Windows 11, EFX will not work then", `DeviceAPOInfo.cpp`) and installs its
/// post-mix part as MFX instead; CAGEq's APO never even loaded on such endpoints.
const COMBINED_DEVICE_PROP: &str = "{b3f8fa53-0004-438e-9003-51a46e139bfc},41";

/// The effect slot CAGEq's post-mix APO occupies on an endpoint.
///
/// **EFX** (endpoint effect, slot 7) by default: one instance per endpoint, after every
/// stream and mode is mixed. **MFX** (mode effect, slot 6) where EFX does not run — the
/// combined Bluetooth endpoints [`COMBINED_DEVICE_PROP`] marks. MFX runs once per processing
/// mode after that mode's streams are mixed; CAGEq declares only the default mode, so it is
/// still a single instance carrying the music, while a stream in another mode (a call in the
/// communications mode, say) passes uncorrected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FxSlot {
    Efx,
    Mfx,
}

impl FxSlot {
    /// The index in the per-slot property names.
    fn index(self) -> &'static str {
        match self {
            FxSlot::Efx => "7",
            FxSlot::Mfx => "6",
        }
    }

    /// The helper's command-line spelling.
    pub fn arg(self) -> &'static str {
        match self {
            FxSlot::Efx => "efx",
            FxSlot::Mfx => "mfx",
        }
    }

    fn from_arg(arg: &str) -> Option<FxSlot> {
        match arg {
            "efx" => Some(FxSlot::Efx),
            "mfx" => Some(FxSlot::Mfx),
            _ => None,
        }
    }

    /// The slot for an endpoint, from whether Windows marks it as a combined Bluetooth device.
    pub fn for_endpoint(combined_bluetooth: bool) -> FxSlot {
        if combined_bluetooth { FxSlot::Mfx } else { FxSlot::Efx }
    }
}

/// The slots CAGEq can occupy — what `status` and `detach` look in.
const OUR_SLOTS: [FxSlot; 2] = [FxSlot::Efx, FxSlot::Mfx];

/// Every effect slot index, in the order Windows evaluates them.
///
/// `register.ps1` cleared the slots CAGEq does not occupy, and the Rust rewrite dropped that.
/// The consequence, found on a real machine: Equalizer APO sitting in slots 5 and 6 while
/// CAGEq sat in 7, **all three running**. Audio was filtered by both corrections at once, so
/// "switch to dry" left EqAPO's still applied and every comparison measured the wrong thing.
///
/// EqAPO does NOT use the EFX slot, so attaching does not displace it — it stacks with it,
/// which is worse because nothing looks broken.
const ALL_SLOTS: [&str; 5] = ["1", "2", "5", "6", "7"];


/// Where the APO DLL is installed, machine-wide: `%ProgramFiles%\CAGEq`.
///
/// **Not** the application's own directory, for two independent reasons — either alone would
/// be enough:
///
/// * `audiodg` runs as **LocalService**, and Tauri's default NSIS install is **per-user**
///   into `%LOCALAPPDATA%`. A service account cannot read another account's profile, so a DLL
///   left in the app folder would simply never load — and audiodg reports nothing when it
///   skips an APO, so the failure would be silent.
/// * A DLL loaded into a service process **must not be writable by unprivileged users**.
///   Anywhere the user can write is somewhere an attacker running as that user can swap the
///   DLL that audiodg then loads, which turns a convenience into privilege escalation.
///   `%ProgramFiles%` is administrator-write, everyone-read by default, which is exactly the
///   shape required.
///
/// Copying it out also decouples the APO from the app's install location, so updating or
/// moving CAGEq cannot leave a registration pointing at a file that is no longer there.
pub fn install_dir() -> PathBuf {
    std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"))
        .join("CAGEq")
}

/// The installed DLL's path — what gets registered, and what `status()` reports.
pub fn installed_dll() -> PathBuf {
    install_dir().join("CAGEqApo.dll")
}

/// Where `register` records the installed DLL's [`cageq_apo::APO_VERSION`] — a plain decimal
/// number, nothing fancier — so `status`'s `dll_current` can compare *that* against the number
/// this build was compiled with, instead of hashing the DLL's own bytes (see `APO_VERSION`'s
/// own doc for why the byte comparison had to go). Sits beside the DLL, not inside it: reading
/// it back is then a plain file read, no PE/resource parsing needed.
pub fn installed_version_path() -> PathBuf {
    install_dir().join("CAGEqApo.version")
}

/// The installed DLL's recorded [`cageq_apo::APO_VERSION`], or `None` if the marker is
/// missing/unreadable/not a plain number — e.g. an install from before this file existed at
/// all. `status` treats that the same as a confirmed mismatch (see `dll_current`'s own doc):
/// unlike a transient read failure, "no marker" is a confident signal on its own.
fn installed_version() -> Option<u32> {
    parse_version_marker(&std::fs::read_to_string(installed_version_path()).ok()?)
}

pub use cageq_apo::APO_VERSION;

/// The engine version the helper at `helper` would install, or `None` if it can't say (one built
/// before it could be asked). The engine and its helper are built and shipped together, but apart
/// from the app: `register` with an outdated pair "succeeds", and the app finds the engine as
/// outdated as before, over and over.
#[cfg(windows)]
pub fn shipped_version(helper: &Path) -> Option<u32> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new(helper).arg("version").creation_flags(CREATE_NO_WINDOW).output().ok()?;
    parse_version_marker(&String::from_utf8_lossy(&out.stdout))
}

/// The parsing half of [`installed_version`], split out so it's testable without touching the
/// filesystem — see its own test.
fn parse_version_marker(text: &str) -> Option<u32> {
    text.trim().parse().ok()
}

/// Is `registered` — whatever `InprocServer32`'s default value currently says — the exact path
/// `register` always writes, [`installed_dll`]? Split out so it's testable without touching the
/// registry, same reasoning as [`parse_version_marker`]. Case-insensitive: Windows paths are.
fn registered_at_expected_location(registered: &Path, expected: &Path) -> bool {
    registered
        .as_os_str()
        .to_string_lossy()
        .eq_ignore_ascii_case(&expected.as_os_str().to_string_lossy())
}

/// Everything the UI needs to describe the current setup, all of it readable unelevated.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SetupStatus {
    /// Path to the registered `CAGEqApo.dll`, if the COM server is registered at all.
    pub registered_dll: Option<PathBuf>,
    /// Whether the registered DLL is actually present on disk. A registration pointing at a
    /// deleted file looks fine in the registry and fails silently at load — worth telling
    /// apart from "not registered".
    pub dll_present: bool,
    /// Whether what is actually registered is the up-to-date DLL at the expected location —
    /// two independent checks, both required:
    ///
    ///   1. `registered_dll` really is `installed_dll()` (`%ProgramFiles%\CAGEq\CAGEqApo.dll`),
    ///      not some other path. `register` always writes the `InprocServer32` default as
    ///      exactly that path, so anything else means the registration did not go through
    ///      `register` at all — a DLL built and `regsvr32`'d by hand against a dev output
    ///      directory, say. That is silent in exactly the way a wrong version number is not:
    ///      the version marker at `installed_version_path()` is untouched by a rogue
    ///      registration (it is still whatever an earlier, legitimate `register` run left), so
    ///      checking the version alone reports "current" for a DLL this check never even looked
    ///      at — while `audiodg`, running as LocalService, silently fails to load a path under a
    ///      user's own profile and the control channel simply never appears, with nothing
    ///      anywhere to say why.
    ///   2. The version marker (`cageq_apo::APO_VERSION` against `installed_version_path()`'s
    ///      content) matches this build — compared as a plain number, not by hashing the DLL's
    ///      bytes: a byte comparison meant every dev rebuild looked like a new release
    ///      (compiler output isn't byte-reproducible build to build) and nagged to re-run the
    ///      elevated Register step for zero actual behaviour change — see `APO_VERSION`'s own
    ///      doc.
    ///
    /// `register` always re-copies the shipped DLL to the right place and re-writes the version
    /// marker (see its own doc), so this is what makes an intentional app update actually take
    /// effect on the audio side — but nothing ever prompted for it before this field existed,
    /// and `next_step` used to consider setup finished forever once the DLL merely *existed*, no
    /// version (or location) check at all. Defaults `true` (nothing registered yet —
    /// `next_step` catches that case on its own, via `registered_dll`/`dll_present`, before this
    /// field is ever asked). `false` if something *is* registered but has no marker at all — an
    /// install from before this field existed, confidently older than any build that can even
    /// check it, not an ambiguous case to shrug off.
    pub dll_current: bool,
    /// Whether LOCAL SERVICE — the account `audiodg` actually runs as — can read and execute
    /// the registered DLL, checked against its real file ACL (see
    /// [`crate::dll_acl::dll_readable_by_audiodg`]). `dll_present` above only proves the
    /// *calling* account can see the file; this is the account that matters. `None` when the
    /// check itself could not run (no registered DLL, or the API call failed) — treated as
    /// "not blocking" everywhere this is read, since an inconclusive check must never read
    /// the same as a confirmed block.
    pub dll_readable: Option<bool>,
    /// `DisableProtectedAudioDG = 1`. **Without this the APO will not load at all**: Windows'
    /// APO signature check rejects unsigned *and* self-signed DLLs, so this key is the gate
    /// (verified on the VM). Equalizer APO's own installer sets exactly the same value.
    pub gate_open: bool,
    /// Endpoints this APO is currently attached to.
    pub attached: Vec<String>,
    /// Endpoints where the effect chain is switched off wholesale, so no APO can run there
    /// however it is attached — reported separately because attaching one looks successful
    /// and does nothing.
    pub effects_disabled: Vec<String>,
    /// Endpoints where the CLSID slot is attached but the processing-modes `REG_MULTI_SZ`
    /// value (`attach`'s own comment: "Missing any of them makes Windows skip the APO with no
    /// error anywhere") is missing — attached looks successful here too, and does nothing.
    /// Self-healing: `attach` already (re-)writes this value whenever it is absent, so the
    /// fix is the same re-attach `effects_disabled` already prompts for.
    pub modes_missing: Vec<String>,
    /// Endpoints where CAGEq is attached in a different slot than [`FxSlot::for_endpoint`]
    /// picks for them — above all a combined Bluetooth endpoint attached in EFX before the slot
    /// choice existed, where it never loads. Attached looks done there too; re-attaching moves
    /// it, the same self-healing step as `modes_missing`.
    pub wrong_slot: Vec<String>,
    /// Endpoints whose effects key anyone can change, or change the permissions of — left like
    /// that by CAGEq up to 0.25.2 (see [`crate::key_access`]). Not only attached ones: detaching
    /// left the key open too. [`Action::Repair`] closes them.
    pub exposed: Vec<String>,
}

impl SetupStatus {
    /// Is the machine-wide half done — the part an installer would normally have handled?
    /// Includes `dll_current`: a stale DLL is not "ready" in the sense that matters here, even
    /// though it is still running and still doing something (see `dll_current`'s own doc).
    ///
    /// `dll_readable` fails open: only a *confirmed* `Some(false)` counts against readiness,
    /// same as every other field here treats an inconclusive read — an unelevated ACL check
    /// that could not run is not evidence of anything.
    pub fn machine_ready(&self) -> bool {
        self.registered_dll.is_some()
            && self.dll_present
            && self.dll_current
            && self.gate_open
            && self.dll_readable != Some(false)
    }

    /// The single next thing to do, or `None` when this endpoint is fully set up.
    ///
    /// Ordered rather than presented as a checklist of equals, because the order is load
    /// bearing: attaching an endpoint while the gate is shut *appears* to succeed and then
    /// silently does nothing, which is exactly the failure that cost a VM cycle. The UI
    /// should never offer "attach" as an available action before the gate is open.
    ///
    /// A stale DLL (`!dll_current`) re-triggers the *same* `RegisterServer` action a first-time
    /// setup uses — `register` already always re-copies the shipped DLL (see its own doc), so
    /// there is no separate "update" action to add; the app can still tell the two situations
    /// apart for its own wording via `dll_present`/`dll_current` directly, without needing a
    /// distinct step.
    ///
    /// Keys left open come before anything else, whichever device they belong to.
    pub fn next_step(&self, endpoint_id: &str) -> Option<Action> {
        if !self.exposed.is_empty() {
            return Some(Action::Repair);
        }
        if self.registered_dll.is_none() || !self.dll_present || !self.dll_current {
            return Some(Action::RegisterServer);
        }
        if !self.gate_open {
            return Some(Action::OpenGate);
        }
        if self.effects_disabled.iter().any(|e| e == endpoint_id) {
            return Some(Action::Attach(endpoint_id.to_string()));
        }
        if !self.attached.iter().any(|a| a == endpoint_id) {
            return Some(Action::Attach(endpoint_id.to_string()));
        }
        // Self-healing, same as `effects_disabled` above: `attach` already re-writes the
        // modes value whenever it finds it missing, so re-attaching is the whole fix.
        if self.modes_missing.iter().any(|e| e == endpoint_id) {
            return Some(Action::Attach(endpoint_id.to_string()));
        }
        // And re-attaching picks the endpoint's own slot, moving CAGEq out of the other one.
        if self.wrong_slot.iter().any(|e| e == endpoint_id) {
            return Some(Action::Attach(endpoint_id.to_string()));
        }
        None
    }
}



/// Where a displaced effect registration is remembered, so `detach` can put it back.
///
/// Attaching writes CAGEq's CLSID into the endpoint's EFX slot — **the same slot Equalizer
/// APO uses**. Overwriting it without recording what was there destroys the user's existing
/// setup silently and permanently: EqAPO stops processing, nothing says why, and detaching
/// CAGEq later leaves the endpoint with no effect at all rather than the one it had.
/// `register.ps1` backed the slots up for exactly this reason; the Rust rewrite dropped it.
const DISPLACED_KEY: &str = r"SOFTWARE\CAGEq\apo\displaced";

/// Everything setup remembers about this machine, [`DISPLACED_KEY`] included.
const SETUP_KEY: &str = r"SOFTWARE\CAGEq\apo";

/// Where Windows lists the effects it knows; `regsvr32` adds CAGEq's.
const APO_LIST_KEY: &str = r"SOFTWARE\Classes\AudioEngine\AudioProcessingObjects";

/// What CAGEq displaced on `endpoint_id`: `slot=clsid` pairs, comma separated.
#[cfg(windows)]
pub fn displaced_effect(endpoint_id: &str) -> Option<String> {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;
    let id = cageq_apo::config::normalize_endpoint_id(endpoint_id)?;
    RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(DISPLACED_KEY)
        .ok()?
        .get_value::<String, _>(&id)
        .ok()
        .filter(|v| !v.trim().is_empty())
}

#[cfg(not(windows))]
pub fn displaced_effect(_endpoint_id: &str) -> Option<String> {
    None
}

/// Is this CLSID Equalizer APO's? Used to name what was displaced, since "an effect" is much
/// less useful than "Equalizer APO" when someone is wondering why their EQ stopped.
pub fn describe_effect(clsid: &str) -> String {
    let bare = clsid.trim().trim_start_matches('{').trim_end_matches('}');
    if cageq_backend::EQAPO_APO_CLSIDS
        .iter()
        .any(|c| c.eq_ignore_ascii_case(bare))
    {
        "Equalizer APO".to_string()
    } else {
        format!("another effect ({clsid})")
    }
}
/// One playback endpoint, and what is actually attached to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndpointStatus {
    pub id: String,
    pub name: String,
    /// CAGEq's own APO is attached here.
    pub cageq: bool,
    /// **Equalizer APO is attached to this same endpoint.** Both would run, so both
    /// corrections apply — the audio is filtered twice and every measurement taken through it
    /// is wrong. Worth reporting loudly rather than leaving to be discovered by ear.
    pub eqapo: bool,
    /// Windows has the endpoint's whole effect chain switched off, so nothing attached to it
    /// runs at all — attaching here looks successful and does nothing.
    pub effects_disabled: bool,
    /// What CAGEq displaced when it attached here, if anything — Equalizer APO uses the same
    /// EFX slot, so attaching takes it over. Recorded so `detach` can put it back, and
    /// reported so the takeover is not invisible.
    pub displaced: Option<String>,
}

impl EndpointStatus {
    /// Would CAGEq and Equalizer APO both process this endpoint?
    pub fn double_filtered(&self) -> bool {
        self.cageq && self.eqapo && !self.effects_disabled
    }
}

/// Every playback endpoint with its per-endpoint state.
///
/// Separate from [`status`] because it enumerates devices, which is slower and can fail,
/// while `status` answers the machine-wide questions from three registry reads.
#[cfg(windows)]
pub fn endpoints() -> Vec<EndpointStatus> {
    // Only .attached/.effects_disabled are read below — dll_current plays no part here, so
    // there is nothing for a caller to pass in.
    let s = status();
    cageq_backend::list_render_devices()
        .into_iter()
        .map(|d| EndpointStatus {
            cageq: s.attached.iter().any(|a| a.eq_ignore_ascii_case(&d.id)),
            eqapo: cageq_backend::endpoint_has_apo(&d.id, &cageq_backend::EQAPO_APO_CLSIDS),
            effects_disabled: s.effects_disabled.iter().any(|e| e.eq_ignore_ascii_case(&d.id)),
            displaced: displaced_effect(&d.id),
            id: d.id,
            name: d.name,
        })
        .collect()
}

#[cfg(not(windows))]
pub fn endpoints() -> Vec<EndpointStatus> {
    Vec::new()
}
/// A change that needs administrator rights. Performed by the helper executable, never
/// in-process — see the module doc.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// Register the COM server (`regsvr32 CAGEqApo.dll`).
    RegisterServer,
    UnregisterServer,
    /// Set `DisableProtectedAudioDG=1`. Machine-wide, and the one step that reduces a
    /// security mitigation — it deserves its own consent in the UI rather than being folded
    /// into a general "set up" button.
    OpenGate,
    CloseGate,
    /// Attach to one endpoint, and clear anything that would stop it running there. The slot
    /// follows the endpoint ([`FxSlot::for_endpoint`]).
    Attach(String),
    /// [`Action::Attach`] in a slot chosen by hand, overriding the endpoint's own — for trying
    /// a slot on a device the heuristic would not pick it for (`attach <device> mfx`).
    AttachIn(String, FxSlot),
    Detach(String),
    /// Close the effects keys earlier versions left open to every program
    /// ([`SetupStatus::exposed`]). Every other action does this too, on the way.
    Repair,
    /// Remove CAGEq from the machine entirely: detach every endpoint (restoring whatever was
    /// displaced), unregister the COM server, delete the installed DLL and the corrections, close
    /// the gate unless something else needs it. The uninstaller runs this; [`leftovers`] says
    /// whether there is anything to do.
    ///
    /// Exists because doing that by hand is several commands in an order that matters, and
    /// getting it wrong leaves the machine half-configured in ways that are hard to see —
    /// our CLSID still in a slot, or a registration pointing at a file that is gone.
    Reset,
}

impl Action {
    /// The helper's command line for this action.
    pub fn argv(&self) -> Vec<String> {
        match self {
            Action::RegisterServer => vec!["register".into()],
            Action::UnregisterServer => vec!["unregister".into()],
            Action::OpenGate => vec!["open-gate".into()],
            Action::CloseGate => vec!["close-gate".into()],
            Action::Attach(id) => vec!["attach".into(), id.clone()],
            Action::AttachIn(id, slot) => vec!["attach".into(), id.clone(), slot.arg().into()],
            Action::Detach(id) => vec!["detach".into(), id.clone()],
            Action::Repair => vec!["repair".into()],
            Action::Reset => vec!["reset".into()],
        }
    }

    /// Parse the helper's command line. `None` for anything unrecognised — the helper runs
    /// elevated, so it refuses to guess at what it was asked to do.
    pub fn from_argv(args: &[String]) -> Option<Action> {
        match args.first().map(String::as_str)? {
            "register" => Some(Action::RegisterServer),
            "unregister" => Some(Action::UnregisterServer),
            "open-gate" => Some(Action::OpenGate),
            "close-gate" => Some(Action::CloseGate),
            "attach" => match (args.get(1), args.get(2)) {
                (Some(id), None) => Some(Action::Attach(id.clone())),
                // An unrecognised slot is refused, not ignored: it was asked for explicitly.
                (Some(id), Some(slot)) => FxSlot::from_arg(slot).map(|s| Action::AttachIn(id.clone(), s)),
                (None, _) => None,
            },
            "detach" => args.get(1).map(|id| Action::Detach(id.clone())),
            "repair" => Some(Action::Repair),
            "reset" => Some(Action::Reset),
            _ => None,
        }
    }

    /// One line describing what the user is about to authorise. Shown *before* the UAC
    /// prompt, because Windows' own dialog only names the executable.
    pub fn describe(&self) -> String {
        match self {
            Action::RegisterServer => "Register CAGEq's audio effect with Windows.".into(),
            Action::UnregisterServer => "Remove CAGEq's audio effect registration.".into(),
            Action::OpenGate => {
                "Allow Windows to load audio effects that are not signed by Microsoft \
                 (DisableProtectedAudioDG). Equalizer APO's installer sets the same option. \
                 Apps that require a protected audio path may refuse to play while it is set."
                    .into()
            }
            Action::CloseGate => {
                "Restore Windows' requirement that audio effects be signed by Microsoft. \
                 CAGEq's APO will stop loading."
                    .into()
            }
            Action::Attach(id) => format!("Attach CAGEq's audio effect to device {id}."),
            Action::AttachIn(id, slot) => {
                format!("Attach CAGEq's audio effect to device {id}, in the {} slot.", slot.arg().to_uppercase())
            }
            Action::Detach(id) => format!("Remove CAGEq's audio effect from device {id}."),
            Action::Repair => {
                "Repair the permissions of audio device settings that an earlier version of CAGEq \
                 left open to every program."
                    .into()
            }
            Action::Reset => {
                "Remove CAGEq from this machine: detach every device (restoring whatever was \n                 there before), unregister the effect, delete the installed files, and require \
                 signed audio effects again unless Equalizer APO needs that off."
                    .into()
            }
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SetupError {
    #[error("'{0}' is not an endpoint GUID")]
    BadEndpointId(String),
    #[error("no endpoint {0} on this machine")]
    NoSuchEndpoint(String),
    #[error("CAGEqApo.dll not found next to the setup helper")]
    DllMissing,
    #[error("{0} failed: {1}")]
    Win32(&'static str, std::io::Error),
    #[error("the user declined the elevation prompt")]
    Declined,
    #[error("setup helper exited with code {0}")]
    HelperFailed(i32),
    /// The helper failed and said why. Carried through so a wizard can show the reason
    /// rather than an exit code.
    #[error("{0}")]
    HelperSaid(String),
    #[error("cageq-apo-setup.exe not found next to the application")]
    HelperMissing,
}

// ---------------------------------------------------------------------------
// Status — pure reads, no elevation
// ---------------------------------------------------------------------------

/// Reads `HKLM` plus `installed_version_path()` — all world-readable, so this needs no
/// privilege, matching the rest of `status()`. No parameter to resolve a "shipped" copy
/// against any more: `dll_current` compares `installed_version_path()`'s number against
/// [`cageq_apo::APO_VERSION`], the constant *this build* was compiled with, not another file
/// on disk — see both their own docs for why that replaced a byte-for-byte DLL hash.
#[cfg(windows)]
pub fn status() -> SetupStatus {
    use winreg::RegKey;
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ};

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    // dll_current: overridden below only on a confirmed mismatch — see its own doc.
    let mut out = SetupStatus { dll_current: true, ..SetupStatus::default() };

    if let Ok(server) = hklm.open_subkey(format!(r"{CLSID_KEY}\{CLSID}\InprocServer32"))
        && let Ok(path) = server.get_value::<String, _>("")
    {
        let path = PathBuf::from(path);
        out.dll_present = path.exists();
        if out.dll_present {
            // Both halves matter, independently: the version marker alone was fooled by a
            // registration pointing somewhere other than `installed_dll()` — a build run
            // directly against a dev output path, say, `regsvr32`'d by hand instead of
            // through `register`. That leaves an entry in `installed_version_path()` from
            // an earlier *legitimate* registration, so the version check alone reported
            // "current" for a DLL it had never actually looked at. See
            // `registered_at_expected_location`'s own doc.
            let right_place = registered_at_expected_location(&path, &installed_dll());
            out.dll_current = right_place && installed_version() == Some(cageq_apo::APO_VERSION);
        }
        out.dll_readable = crate::dll_acl::dll_readable_by_audiodg(&path);
        out.registered_dll = Some(path);
    }

    out.gate_open = hklm
        .open_subkey(AUDIO_KEY)
        .and_then(|k| k.get_value::<u32, _>(DG_VALUE))
        .map(|v| v == 1)
        .unwrap_or(false);

    if let Ok(render) = hklm.open_subkey_with_flags(RENDER_KEY, KEY_READ) {
        for id in render.enum_keys().flatten() {
            let Ok(fx) = render.open_subkey(format!(r"{id}\FxProperties")) else { continue };
            let ours = OUR_SLOTS.into_iter().find(|slot| {
                fx.get_value::<String, _>(format!("{FX_CLSID_PROP},{}", slot.index()))
                    .is_ok_and(|v| v.trim().eq_ignore_ascii_case(CLSID))
            });
            if let Some(slot) = ours {
                out.attached.push(id.clone());
                // `attach` writes this alongside the CLSID slot (see its own comment: missing
                // it makes Windows skip the APO with no error anywhere) — re-verified here
                // rather than assumed, since nothing stops a later external change removing it
                // while the CLSID slot is left alone.
                let modes = format!("{FX_MODES_PROP},{}", slot.index());
                if fx.get_value::<Vec<String>, _>(&modes).is_err() {
                    out.modes_missing.push(id.clone());
                }
                if slot != FxSlot::for_endpoint(is_combined_bluetooth(&id)) {
                    out.wrong_slot.push(id.clone());
                }
            }
            // Any present value means the chain is bypassed; the value itself is a
            // PROPVARIANT blob, so its type varies and only presence is meaningful here.
            if fx.get_raw_value(FX_DISABLE_SYSFX).is_ok() {
                out.effects_disabled.push(id);
            }
        }
    }
    out.exposed = exposed_endpoints();
    out.attached.sort();
    out.modes_missing.sort();
    out.wrong_slot.sort();
    out.effects_disabled.sort();
    out
}

#[cfg(not(windows))]
pub fn status() -> SetupStatus {
    SetupStatus::default()
}

/// What the live control channel for one endpoint looks like *right now* — the thing
/// [`status`] cannot see at all, because it only ever reads `HKLM`. A registration and an
/// attachment can both be entirely correct there and the channel still never appear, if the DLL
/// itself failed to load — the exact bug a rogue registration pointing at a dev build path
/// (instead of [`installed_dll`], see [`registered_at_expected_location`]'s own doc) produced:
/// `status()` reported everything fine, and nothing anywhere said the control channel had never
/// come up. This is what closes that gap without needing a throwaway diagnostic CLI to find out
/// by hand — see `cageq-apo/examples/push.rs`'s own `--watch` mode, which this mirrors.
///
/// **The section's real lifetime is longer, and its existence a stronger signal, than it first
/// looks.** `Global\CAGEqApo_<id>` is created inside `LockForProcess` and destroyed inside
/// `UnlockForProcess` (`cageq-apo/shim/cageq_apo.cpp`) — but those two are tied to the
/// **WASAPI stream's own lifetime for the whole endpoint** (one shared mix graph, built once
/// while at least one app anywhere has an open session on this device), not to whether audio is
/// *audibly playing this instant*. Most apps pause by writing silence into an already-open
/// stream rather than closing it, so the channel routinely survives long stretches of silence —
/// confirmed live: a channel opened at one lock stayed open, `ControlChannel::open` still
/// succeeding, with no further `LockForProcess`/`UnlockForProcess` logged at all in between.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveChannelStatus {
    /// No `Global\CAGEqApo_<id>` section exists — i.e. no app anywhere currently has an open
    /// audio session on this device at all. Ordinary right after attaching (nothing has opened
    /// a stream on it yet) or once every session on the device has genuinely closed; *not* tied
    /// to a momentary pause the way it first looks. If something is actively playing through
    /// this device and this still reads `NoChannel`, the APO failed to load.
    NoChannel,
    /// The section exists — a real, meaningful confirmation the APO loaded and locked
    /// successfully, on its own — but its heartbeat did not advance across a short sample
    /// window: no frames are being pushed through it in this exact instant (a genuinely silent
    /// moment, or the sampling window landed between buffers), not necessarily "broken".
    Stalled,
    /// The section exists and its heartbeat is advancing: the APO is genuinely processing
    /// audio through this endpoint right now.
    Processing,
}

/// How long to wait between the two heartbeat samples [`live_channel_status`] takes — long
/// enough to see at least one buffer tick at any realistic audio format (a 512-sample buffer at
/// 44.1 kHz is ~11 ms; this leaves generous margin against a larger buffer or a slow poll
/// tick), short enough that a status poll stays responsive.
#[cfg(windows)]
const HEARTBEAT_SAMPLE_WINDOW: std::time::Duration = std::time::Duration::from_millis(80);

#[cfg(windows)]
pub fn live_channel_status(endpoint_id: &str) -> LiveChannelStatus {
    // Opened twice, not held through the wait: engines up to version 13 can't get a channel for a
    // new stream while anyone still holds the previous one's, and then ignore every live change
    // until playback restarts.
    let beat = || cageq_apo::channel::ControlChannel::open(endpoint_id).map(|c| c.heartbeat());
    let Ok(before) = beat() else { return LiveChannelStatus::NoChannel };
    std::thread::sleep(HEARTBEAT_SAMPLE_WINDOW);
    match beat() {
        Err(_) => LiveChannelStatus::NoChannel,
        Ok(after) if after != before => LiveChannelStatus::Processing,
        Ok(_) => LiveChannelStatus::Stalled,
    }
}

/// Why changes don't reach the engine on this endpoint, or `None` if they do. Only means something
/// **while sound is playing there**: with nothing playing there is no engine to reach.
///
/// Pushing a change can't report this by itself: "no channel" and "no answer yet" are both normal
/// with nothing playing, and count as applied.
#[cfg(windows)]
pub fn changes_blocked(endpoint_id: &str) -> Option<String> {
    use cageq_apo::control;
    let channel = match cageq_apo::channel::ControlChannel::open(endpoint_id) {
        Ok(c) => c,
        Err(2) => return Some("the engine has no control channel".into()),
        Err(e) => return Some(format!("the control channel can't be opened (Windows error {e})")),
    };
    let seq = control::sequence(channel.block());
    let (answered, _) = control::ack(channel.block());
    (seq != answered).then(|| format!("the engine hasn't answered change {seq} (last answer: {answered})"))
}

#[cfg(not(windows))]
pub fn changes_blocked(_endpoint_id: &str) -> Option<String> {
    None
}

#[cfg(not(windows))]
pub fn live_channel_status(_endpoint_id: &str) -> LiveChannelStatus {
    LiveChannelStatus::NoChannel
}

// ---------------------------------------------------------------------------
// Performing an action — runs *inside the elevated helper*
// ---------------------------------------------------------------------------

/// Carry out `action`. **Requires administrator rights**; called by the helper executable,
/// not by the app.
#[cfg(windows)]
pub fn perform(action: &Action) -> Result<(), SetupError> {
    // Whatever was asked for, keys earlier versions left open are closed first. Failing at that
    // only matters to the action that is about nothing else.
    let repaired = repair_exposed_endpoints();
    match action {
        Action::Repair => repaired,
        Action::RegisterServer => {
            secure_config_dir()?;
            note_gate_before_first_registration()?;
            regsvr32(false)
        }
        Action::UnregisterServer => {
            // Detach every endpoint FIRST. Unregistering a COM server that endpoints still
            // point at leaves the machine referencing a CLSID nothing implements: Windows
            // silently skips it, so audio keeps working, but the registry keeps stale
            // references to CAGEq forever and the next register looks like it did nothing.
            // Making the user detach by hand first was busywork for something only this code
            // knows the full list for.
            //
            // One endpoint that won't let go (a stale entry of a device long gone) doesn't keep
            // the rest from being removed; it is reported at the end.
            let problems: Vec<String> = status()
                .attached
                .iter()
                .filter_map(|id| detach(id).err().map(|e| format!("{id}: {e}")))
                .collect();
            regsvr32(true)?;
            if problems.is_empty() {
                Ok(())
            } else {
                Err(SetupError::HelperSaid(format!(
                    "the effect is unregistered, but could not be detached everywhere:\n  {}",
                    problems.join("\n  ")
                )))
            }
        }
        Action::OpenGate => set_gate(true),
        Action::CloseGate => set_gate(false),
        // One restart, after the registry work: audiodg only picks up an attachment when the
        // audio service rebuilds a stream's graph.
        Action::Attach(id) => attach(id, None).and_then(|()| restart_audio()),
        Action::AttachIn(id, slot) => attach(id, Some(*slot)).and_then(|()| restart_audio()),
        Action::Detach(id) => detach(id).and_then(|()| restart_audio()),
        // `reset` stops and starts audio itself: it has to touch the DLL, which audiodg holds
        // open while it lives.
        Action::Reset => reset().and(repaired),
    }
}

#[cfg(not(windows))]
pub fn perform(_action: &Action) -> Result<(), SetupError> {
    Err(SetupError::Win32(
        "setup",
        std::io::Error::other("Windows only"),
    ))
}

#[cfg(windows)]
fn regsvr32(unregister: bool) -> Result<(), SetupError> {
    // Audio goes down FIRST, before any file is touched. audiodg maps the APO for as long as
    // it lives, so replacing a registered DLL while audio runs means fighting a file that is
    // in use — which is what made updating the APO a dance of detach, unregister, restart and
    // try again, twice. With the service stopped it is one step, and detaching is not needed
    // at all to swap the binary. Back on afterwards whatever happened in between: a machine
    // left silent because a step failed is far worse than the failure itself.
    with_audio_stopped(stop_audio, || register_with_audio_stopped(unregister), start_audio)
}

/// Run `body` between `stop` and `start`, and run `start` whatever happened before it — also
/// when `stop` failed (the body is skipped then), since a service that is slow to stop may still
/// go down a moment later. The earliest error wins, since it is the one that explains what went
/// wrong.
fn with_audio_stopped<T, E>(
    stop: impl FnOnce() -> Result<(), E>,
    body: impl FnOnce() -> Result<T, E>,
    start: impl FnOnce() -> Result<(), E>,
) -> Result<T, E> {
    let result = stop().and_then(|()| body());
    let started = start();
    let value = result?;
    started.map(|()| value)
}

/// [`regsvr32`]'s steps, while the audio service is down.
#[cfg(windows)]
fn register_with_audio_stopped(unregister: bool) -> Result<(), SetupError> {
    use std::process::Command;

    let target = if unregister {
        // Nothing reads this once the DLL itself is gone; removing it is tidiness, not
        // correctness, so a failure here is not fatal to the unregister the caller asked for.
        let _ = std::fs::remove_file(installed_version_path());
        installed_dll()
    } else {
        // Copy the shipped DLL into its machine-wide home and register THAT — see
        // `install_dir` for why it cannot be registered where the app happens to sit.
        // Re-copied every time, so a register after an app update refreshes it while the
        // registry entry keeps pointing at one fixed path.
        let source = shipped_dll()?;
        let dest = installed_dll();
        std::fs::create_dir_all(install_dir())
            .map_err(|e| SetupError::Win32("create install directory", e))?;
        std::fs::copy(&source, &dest).map_err(|e| SetupError::Win32("install the DLL", e))?;
        // Records what THIS build (the one doing the installing) considers itself to be —
        // see APO_VERSION's own doc. Written before regsvr32 runs, alongside the copy, so a
        // failure partway through never leaves the DLL updated but the marker still claiming
        // the old version (which `status` would then wrongly call current).
        std::fs::write(installed_version_path(), cageq_apo::APO_VERSION.to_string())
            .map_err(|e| SetupError::Win32("write the installed version marker", e))?;
        dest
    };

    let mut cmd = Command::new("regsvr32");
    cmd.arg("/s");
    if unregister {
        cmd.arg("/u");
    }
    cmd.arg(&target);
    // `/s` plus an explicit status check: regsvr32 is a GUI-subsystem binary and reports
    // failure in a message box, which nobody will see when it runs from an elevated helper.
    let status = cmd.status().map_err(|e| SetupError::Win32("regsvr32", e))?;
    if !status.success() {
        return Err(SetupError::HelperFailed(status.code().unwrap_or(-1)));
    }
    if unregister {
        // Nothing holds it now, so this simply works; still not fatal if it does not, since
        // the registration — the thing actually asked for — is already gone.
        let _ = std::fs::remove_file(&target);
    }
    Ok(())
}

/// Grant CAGEq's own (unelevated) process write access to the directory its persistent
/// corrections live in — `%ProgramData%\CAGEq\apo`, read by `audiodg` (LocalService) at
/// `LockForProcess` (see `cageq_apo::config::config_dir`'s own doc).
///
/// **This was missing entirely.** The only place this ACL was ever actually set was
/// `cageq-apo/scripts/write-config.ps1 -Elevated` — a manual, run-once-by-hand bring-up script,
/// not part of `RegisterServer`/`Attach`/anything a real install runs. A machine that had never
/// had that script run against it (i.e. every real install, and any dev box that only ever used
/// the in-app wizard) was left with `%ProgramData%\CAGEq\apo` at whatever ACL `fs::create_dir_all`
/// running unelevated happened to produce — not guaranteed to include write access for the very
/// account that needs it — so `apply()`'s config-file write could fail from the very first
/// correction, invisibly to everything except the "could not write" error it surfaces, and
/// nothing in `RegisterServer`/`OpenGate`/`Attach` ever fixed it no matter how many times they
/// ran, since none of them touched this directory at all.
///
/// Protected and reset every run rather than only-if-missing: a directory left more restrictive
/// by an earlier attempt (elevated or not) must not stay that way, and setting the same DACL
/// twice is harmless. SIDs, not names — see the localized-account-names lesson elsewhere in
/// this codebase: `S-1-5-18`/`S-1-5-32-544`/`S-1-5-11` are SYSTEM, Administrators, and
/// Authenticated Users on every locale, where `BUILTIN\Administrators` etc. would not resolve.
/// `D:P` = protected DACL, not inherited from `%ProgramData%`. SYSTEM and Administrators get
/// full control (`FA`); Authenticated Users get `0x1301bf` — FILE_GENERIC_READ|WRITE|EXECUTE
/// plus DELETE, the same mask .NET's `FileSystemRights.Modify` sets (matching
/// `write-config.ps1`'s own choice) — not merely read-only, since CAGEq runs unelevated and has
/// to write here itself. `OICI` (object-inherit, container-inherit) applies both rules to files
/// created inside the directory, not just the directory object. SIDs, not names — see the
/// localized-account-names lesson elsewhere in this codebase: `SY`/`BA`/`AU` (SYSTEM,
/// Administrators, Authenticated Users) resolve on every locale, where spelled-out account
/// names would not.
const CONFIG_DIR_SDDL: &str = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;AU)";

#[cfg(windows)]
pub(crate) type SdHandle = *mut std::ffi::c_void;

#[cfg(windows)]
#[link(name = "advapi32")]
unsafe extern "system" {
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        string_security_descriptor: *const u16,
        string_sd_revision: u32,
        security_descriptor: *mut SdHandle,
        security_descriptor_size: *mut u32,
    ) -> i32;
    fn SetFileSecurityW(file_name: *const u16, security_information: u32, security_descriptor: SdHandle) -> i32;
    fn LocalFree(h_mem: SdHandle) -> SdHandle;
}

#[cfg(windows)]
fn wide(s: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    s.as_ref().encode_wide().chain(std::iter::once(0)).collect()
}

/// Build the security descriptor `sddl` describes; free it with `LocalFree`. `None` if the string
/// itself fails to parse — checked by a test for [`CONFIG_DIR_SDDL`], but kept as a real runtime
/// path rather than an `unwrap`, since a Win32 SDDL parser is not something to trust blindly from
/// Rust.
#[cfg(windows)]
pub(crate) fn security_descriptor(sddl: &str) -> Option<SdHandle> {
    const SDDL_REVISION_1: u32 = 1;
    let sddl = wide(sddl);
    let mut psd: SdHandle = std::ptr::null_mut();
    // SAFETY: `sddl` is NUL-terminated; the callee writes at most one pointer to `psd`.
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut psd, std::ptr::null_mut())
    };
    if ok == 0 || psd.is_null() { None } else { Some(psd) }
}

/// Grant CAGEq's own (unelevated) process write access to the directory its persistent
/// corrections live in — `%ProgramData%\CAGEq\apo`, read by `audiodg` (LocalService) at
/// `LockForProcess` (see `cageq_apo::config::config_dir`'s own doc).
///
/// **This was missing entirely.** The only place this ACL was ever actually set was
/// `cageq-apo/scripts/write-config.ps1 -Elevated` — a manual, run-once-by-hand bring-up script,
/// not part of `RegisterServer`/`Attach`/anything a real install runs. A machine that had never
/// had that script run against it (i.e. every real install, and any dev box that only ever used
/// the in-app wizard) was left with `%ProgramData%\CAGEq\apo` at whatever ACL `fs::create_dir_all`
/// running unelevated happened to produce — not guaranteed to include write access for the very
/// account that needs it — so `apply()`'s config-file write could fail from the very first
/// correction, invisibly to everything except the "could not write" error it surfaces, and
/// nothing in `RegisterServer`/`OpenGate`/`Attach` ever fixed it no matter how many times they
/// ran, since none of them touched this directory at all.
///
/// Reset every run rather than only-if-missing: a directory left more restrictive by an earlier
/// attempt (elevated or not) must not stay that way, and setting the same DACL twice is
/// harmless.
#[cfg(windows)]
fn secure_config_dir() -> Result<(), SetupError> {
    let dir = cageq_apo::config::config_dir();
    std::fs::create_dir_all(&dir).map_err(|e| SetupError::Win32("create the config directory", e))?;

    const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
    const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;

    let Some(psd) = security_descriptor(CONFIG_DIR_SDDL) else {
        return Err(SetupError::Win32(
            "build the config directory's security descriptor",
            std::io::Error::last_os_error(),
        ));
    };

    let path = wide(dir.as_os_str());
    // SAFETY: `path` is NUL-terminated; `psd` was just built above and is freed below regardless
    // of outcome.
    let applied = unsafe { SetFileSecurityW(path.as_ptr(), DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, psd) };
    let err = std::io::Error::last_os_error();
    unsafe { LocalFree(psd) };
    if applied == 0 {
        return Err(SetupError::Win32("set the config directory's permissions", err));
    }
    Ok(())
}

#[cfg(not(windows))]
fn secure_config_dir() -> Result<(), SetupError> {
    Ok(())
}

/// The DLL as shipped beside the helper, i.e. inside the application's resources.
#[cfg(windows)]
fn shipped_dll() -> Result<PathBuf, SetupError> {
    let exe = std::env::current_exe().map_err(|e| SetupError::Win32("current_exe", e))?;
    let dll = exe.with_file_name("CAGEqApo.dll");
    if dll.exists() { Ok(dll) } else { Err(SetupError::DllMissing) }
}

#[cfg(windows)]
fn set_gate(open: bool) -> Result<(), SetupError> {
    use winreg::RegKey;
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_SET_VALUE};

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let key = hklm
        .open_subkey_with_flags(AUDIO_KEY, KEY_SET_VALUE)
        .map_err(|e| SetupError::Win32("open Audio key", e))?;
    if open {
        if !gate_is_open() {
            remember_gate_found_open(false)?;
        }
        key.set_value(DG_VALUE, &1u32)
            .map_err(|e| SetupError::Win32("set DisableProtectedAudioDG", e))?;
    } else {
        // Deleted rather than set to 0, so the machine is left as it was found rather than
        // carrying a value CAGEq invented.
        delete_if_present(&key, DG_VALUE).map_err(|e| SetupError::Win32("clear DisableProtectedAudioDG", e))?;
    }
    restart_audio()
}

/// Whether `DisableProtectedAudioDG` was already set when CAGEq was first registered here: 1 yes,
/// 0 no. Absent where an older version did the registering, which didn't record it.
const GATE_FOUND_OPEN: &str = "gate_found_open";

#[cfg(windows)]
fn gate_is_open() -> bool {
    winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
        .open_subkey(AUDIO_KEY)
        .is_ok_and(|k| k.get_value::<u32, _>(DG_VALUE).is_ok_and(|v| v == 1))
}

#[cfg(windows)]
fn remember_gate_found_open(found_open: bool) -> Result<(), SetupError> {
    winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
        .create_subkey(SETUP_KEY)
        .and_then(|(key, _)| key.set_value(GATE_FOUND_OPEN, &u32::from(found_open)))
        .map_err(|e| SetupError::Win32("record the state of DisableProtectedAudioDG", e))
}

/// Before CAGEq's very first registration: note whether the gate is open already. On a machine
/// CAGEq has been on before, an open gate may well be its own doing, so nothing is claimed.
#[cfg(windows)]
fn note_gate_before_first_registration() -> Result<(), SetupError> {
    let hklm = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE);
    let been_here = hklm.open_subkey(SETUP_KEY).is_ok() || hklm.open_subkey(format!(r"{CLSID_KEY}\{CLSID}")).is_ok();
    if been_here { Ok(()) } else { remember_gate_found_open(gate_is_open()) }
}

/// Whether removing CAGEq should also turn `DisableProtectedAudioDG` off again. Not while
/// Equalizer APO is installed, which stops working without it, and not if it was on before CAGEq
/// came. With no record (`None`), CAGEq is by far the likeliest to have set it.
fn gate_should_close(open: bool, found_open: Option<bool>, eqapo_installed: bool) -> bool {
    open && found_open != Some(true) && !eqapo_installed
}

#[cfg(windows)]
fn eqapo_installed() -> bool {
    let hklm = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE);
    cageq_backend::EQAPO_APO_CLSIDS
        .iter()
        .any(|id| hklm.open_subkey(format!(r"{CLSID_KEY}\{{{id}}}\InprocServer32")).is_ok())
}

#[cfg(windows)]
fn fx_key(endpoint_id: &str) -> Result<String, SetupError> {
    let id = cageq_apo::config::normalize_endpoint_id(endpoint_id)
        .ok_or_else(|| SetupError::BadEndpointId(endpoint_id.to_string()))?;
    Ok(format!(r"{RENDER_KEY}\{id}\FxProperties"))
}


/// Delete a registry value; one that isn't there is already as wanted.
#[cfg(windows)]
fn delete_if_present(key: &winreg::RegKey, name: &str) -> std::io::Result<()> {
    match key.delete_value(name) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        r => r,
    }
}

/// Open an endpoint's effects key for changing it. Current Windows lets an administrator write
/// there as it is; where it doesn't, take the key over first (see [`crate::key_access::take_over`]).
#[cfg(windows)]
fn open_fx(endpoint_id: &str, path: &str) -> Result<winreg::RegKey, SetupError> {
    let hklm = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE);
    let open = || {
        crate::key_access::open_for_values(&hklm, path)
    };
    let gone = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    match open() {
        Ok(fx) => Ok(fx),
        Err(e) if gone(&e) => Err(SetupError::NoSuchEndpoint(endpoint_id.to_string())),
        Err(e) if e.kind() != std::io::ErrorKind::PermissionDenied => {
            Err(SetupError::Win32("open the endpoint's effects key", e))
        }
        Err(_) => {
            crate::key_access::take_over(&hklm, path)
                .map_err(|e| SetupError::Win32("take over the endpoint's effects key", e))?;
            open().map_err(|e| SetupError::Win32("open the endpoint's effects key", e))
        }
    }
}

/// Put the effects CAGEq displaced on `endpoint_id` back into their slots. Returns how many were
/// restored and what went wrong; the record is forgotten only once all of it is back.
#[cfg(windows)]
fn restore_displaced(endpoint_id: &str, fx: &winreg::RegKey) -> (usize, Vec<String>) {
    let Some(record) = displaced_effect(endpoint_id) else { return (0, Vec::new()) };
    let mut restored = 0;
    let mut problems = Vec::new();
    for entry in record.split(',') {
        let Some((s, clsid)) = entry.split_once('=') else { continue };
        if !ALL_SLOTS.contains(&s) || clsid.trim().is_empty() {
            continue;
        }
        match fx.set_value(format!("{FX_CLSID_PROP},{s}"), &clsid.trim().to_string()) {
            Ok(()) => restored += 1,
            Err(e) => problems.push(format!("could not restore the effect in slot {s}: {e}")),
        }
    }
    if problems.is_empty() {
        forget_displaced(endpoint_id);
    }
    (restored, problems)
}

/// Record what CAGEq displaced on `endpoint_id`, added to whatever an earlier attach recorded
/// there (see [`merge_displaced`]).
#[cfg(windows)]
fn remember_displaced(endpoint_id: &str, clsid: &str) -> Result<(), SetupError> {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;
    let Some(id) = cageq_apo::config::normalize_endpoint_id(endpoint_id) else { return Ok(()) };
    let merged = merge_displaced(displaced_effect(endpoint_id).as_deref(), clsid);
    let (key, _) = RegKey::predef(HKEY_LOCAL_MACHINE)
        .create_subkey(DISPLACED_KEY)
        .map_err(|e| SetupError::Win32("create the displaced-effect key", e))?;
    key.set_value(&id, &merged)
        .map_err(|e| SetupError::Win32("record the displaced effect", e))
}

/// A displaced-effect record (`slot=clsid` pairs, comma separated) with `new`'s pairs added: a
/// slot in both takes `new`'s, every other slot of `existing` stays. An attach run again (for a
/// slot it was missing, say) displaces only what is there now, and replacing the record with
/// that alone lost what the first attach had put aside, so detach could no longer restore it.
fn merge_displaced(existing: Option<&str>, new: &str) -> String {
    let pairs = |record: &str| -> Vec<(String, String)> {
        record
            .split(',')
            .filter_map(|entry| entry.split_once('='))
            .map(|(slot, clsid)| (slot.trim().to_string(), clsid.trim().to_string()))
            .filter(|(slot, clsid)| !slot.is_empty() && !clsid.is_empty())
            .collect()
    };
    let mut merged = existing.map(pairs).unwrap_or_default();
    for (slot, clsid) in pairs(new) {
        match merged.iter_mut().find(|(s, _)| *s == slot) {
            Some(entry) => entry.1 = clsid,
            None => merged.push((slot, clsid)),
        }
    }
    merged.iter().map(|(slot, clsid)| format!("{slot}={clsid}")).collect::<Vec<_>>().join(",")
}

/// Forget the record once it has been put back.
#[cfg(windows)]
fn forget_displaced(endpoint_id: &str) {
    use winreg::RegKey;
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_SET_VALUE};
    let Some(id) = cageq_apo::config::normalize_endpoint_id(endpoint_id) else { return };
    if let Ok(key) = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey_with_flags(DISPLACED_KEY, KEY_SET_VALUE)
    {
        let _ = key.delete_value(&id);
    }
}

/// Where CAGEq remembers that `PKEY_AudioEndpoint_Disable_SysFx` was present before `attach`
/// deleted it, so `detach` can restore it exactly.
///
/// Attaching *must* delete it — present means Windows bypasses the endpoint's whole effect
/// chain, ours included — but deleting it unconditionally with nothing ever putting it back
/// permanently re-enabled system effects on any endpoint that had deliberately disabled them,
/// silently, the moment CAGEq was ever attached there. Same "detach returns the machine to how
/// it was found" goal as `DISPLACED_KEY` above, for a value instead of a slot.
const DISABLED_SYSFX_KEY: &str = r"SOFTWARE\CAGEq\apo\disabled_sysfx";

/// `[vtype: u32 LE][raw bytes]`, so `decode_disabled_sysfx` can reconstruct the exact original
/// `RegValue` — `status`'s own comment notes this value's type varies (it's a PROPVARIANT
/// blob). Split out from the registry I/O around it so the encoding round-trip is unit-testable
/// without a real (and HKLM-privileged) registry key.
#[cfg(windows)]
fn encode_disabled_sysfx(value: &winreg::RegValue) -> Vec<u8> {
    let mut encoded = (value.vtype.clone() as u32).to_le_bytes().to_vec();
    encoded.extend_from_slice(&value.bytes);
    encoded
}

#[cfg(windows)]
fn decode_disabled_sysfx(bytes: &[u8]) -> Option<winreg::RegValue> {
    let vtype = u32::from_le_bytes(bytes.get(..4)?.try_into().ok()?);
    Some(winreg::RegValue { vtype: regtype_from_u32(vtype)?, bytes: bytes[4..].to_vec() })
}

/// Record `value` (the disabled-sysfx flag `attach` is about to delete) for `endpoint_id`, via
/// `encode_disabled_sysfx` in one `REG_BINARY` value. This key is CAGEq's own, so the encoding
/// only has to round-trip through itself, not match any Windows convention.
#[cfg(windows)]
fn remember_disabled_sysfx(endpoint_id: &str, value: &winreg::RegValue) -> Result<(), SetupError> {
    use winreg::RegKey;
    use winreg::enums::{HKEY_LOCAL_MACHINE, RegType};
    let Some(id) = cageq_apo::config::normalize_endpoint_id(endpoint_id) else { return Ok(()) };
    let (key, _) = RegKey::predef(HKEY_LOCAL_MACHINE)
        .create_subkey(DISABLED_SYSFX_KEY)
        .map_err(|e| SetupError::Win32("create the disabled-sysfx key", e))?;
    key.set_raw_value(&id, &winreg::RegValue { bytes: encode_disabled_sysfx(value), vtype: RegType::REG_BINARY })
        .map_err(|e| SetupError::Win32("record the disabled-sysfx value", e))
}

/// What was recorded for `endpoint_id` by `remember_disabled_sysfx`, decoded back into the
/// original `RegValue`. `None` if nothing was recorded (the common case: most endpoints never
/// had system effects disabled to begin with).
#[cfg(windows)]
fn disabled_sysfx(endpoint_id: &str) -> Option<winreg::RegValue> {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;
    let id = cageq_apo::config::normalize_endpoint_id(endpoint_id)?;
    let raw = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(DISABLED_SYSFX_KEY)
        .ok()?
        .get_raw_value(&id)
        .ok()?;
    decode_disabled_sysfx(&raw.bytes)
}

/// Forget the record once it has been put back.
#[cfg(windows)]
fn forget_disabled_sysfx(endpoint_id: &str) {
    use winreg::RegKey;
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_SET_VALUE};
    let Some(id) = cageq_apo::config::normalize_endpoint_id(endpoint_id) else { return };
    if let Ok(key) =
        RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey_with_flags(DISABLED_SYSFX_KEY, KEY_SET_VALUE)
    {
        let _ = key.delete_value(&id);
    }
}

/// `winreg::enums::RegType` only converts *to* `u32` (`as u32`); this is the reverse, needed to
/// decode what `remember_disabled_sysfx` encoded. These are the standard Win32 registry
/// value-type constants (`winnt.h`) — stable, and safe to hardcode since the only bytes ever
/// decoded here are ones this same code encoded.
#[cfg(windows)]
fn regtype_from_u32(v: u32) -> Option<winreg::enums::RegType> {
    use winreg::enums::RegType::*;
    Some(match v {
        0 => REG_NONE,
        1 => REG_SZ,
        2 => REG_EXPAND_SZ,
        3 => REG_BINARY,
        4 => REG_DWORD,
        5 => REG_DWORD_BIG_ENDIAN,
        6 => REG_LINK,
        7 => REG_MULTI_SZ,
        8 => REG_RESOURCE_LIST,
        9 => REG_FULL_RESOURCE_DESCRIPTOR,
        10 => REG_RESOURCE_REQUIREMENTS_LIST,
        11 => REG_QWORD,
        _ => return None,
    })
}
/// Is `endpoint_id` the combined endpoint Windows 11 builds for a Bluetooth headset? See
/// [`COMBINED_DEVICE_PROP`]. The `Properties` key is world-readable, so this needs no privilege.
#[cfg(windows)]
pub fn is_combined_bluetooth(endpoint_id: &str) -> bool {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;
    let Some(id) = cageq_apo::config::normalize_endpoint_id(endpoint_id) else { return false };
    RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(format!(r"{RENDER_KEY}\{id}\Properties"))
        .is_ok_and(|k| k.get_raw_value(COMBINED_DEVICE_PROP).is_ok())
}

#[cfg(not(windows))]
pub fn is_combined_bluetooth(_endpoint_id: &str) -> bool {
    false
}

/// Attach to `endpoint_id`, in `forced` if given and otherwise in the endpoint's own slot.
#[cfg(windows)]
fn attach(endpoint_id: &str, forced: Option<FxSlot>) -> Result<(), SetupError> {
    let target = forced.unwrap_or_else(|| FxSlot::for_endpoint(is_combined_bluetooth(endpoint_id)));
    let path = fx_key(endpoint_id)?;
    let fx = open_fx(endpoint_id, &path)?;

    // Take over every effect slot, remembering what was in each.
    //
    // Not just our own slot: Windows runs ALL of them, so leaving Equalizer APO in slots 5
    // and 6 while CAGEq occupies 7 means both corrections apply — the audio is filtered
    // twice, "switch to dry" leaves the other one running, and nothing anywhere says so.
    // That silently invalidated every listening comparison made against it.
    //
    // Everything removed is recorded first and put back by `detach`, so this is a takeover
    // for as long as CAGEq is attached, not a deletion. Our own CLSID in a slot other than the
    // target (an earlier attach in the other slot) is simply removed: two copies would both run.
    let mut displaced: Vec<String> = Vec::new();
    let mut to_clear: Vec<String> = Vec::new();
    for slot in ALL_SLOTS {
        let name = format!("{FX_CLSID_PROP},{slot}");
        let Ok(existing) = fx.get_value::<String, _>(&name) else { continue };
        let existing = existing.trim().to_string();
        if existing.is_empty() {
            continue;
        }
        if !existing.eq_ignore_ascii_case(CLSID) {
            displaced.push(format!("{slot}={existing}"));
        }
        if slot != target.index() {
            to_clear.push(name);
        }
    }
    if !displaced.is_empty() {
        remember_displaced(endpoint_id, &displaced.join(","))?;
    }
    // A slot that won't clear is an error, not a shrug: whatever stays in it filters the audio too.
    for name in to_clear {
        fx.delete_value(&name).map_err(|e| SetupError::Win32("clear an effect slot", e))?;
    }

    // Three values, not one. Missing any of them makes Windows skip the APO with no error
    // anywhere — which is precisely how an earlier build appeared to work only on machines
    // that had once had Equalizer APO installed, silently inheriting its declarations.
    fx.set_value(format!("{FX_CLSID_PROP},{}", target.index()), &CLSID.to_string())
        .map_err(|e| SetupError::Win32("set effect CLSID", e))?;

    let modes_name = format!("{FX_MODES_PROP},{}", target.index());
    if fx.get_value::<Vec<String>, _>(&modes_name).is_err() {
        fx.set_value(&modes_name, &vec![MODE_DEFAULT.to_string()])
            .map_err(|e| SetupError::Win32("declare processing modes", e))?;
    }

    // With this present Windows bypasses the endpoint's entire effect chain, so an attached
    // APO simply never runs. Recorded first so `detach` can restore it exactly — deleting it
    // with nothing ever putting it back permanently re-enabled system effects on an endpoint
    // that had deliberately disabled them.
    if let Ok(existing) = fx.get_raw_value(FX_DISABLE_SYSFX) {
        remember_disabled_sysfx(endpoint_id, &existing)?;
        fx.delete_value(FX_DISABLE_SYSFX)
            .map_err(|e| SetupError::Win32("re-enable the endpoint's effects", e))?;
    }

    // No restart here: `perform` does it once, so unregistering several endpoints does not
    // stop and start the audio service once per endpoint.
    Ok(())
}

#[cfg(windows)]
fn detach(endpoint_id: &str) -> Result<(), SetupError> {
    let path = fx_key(endpoint_id)?;
    let fx = open_fx(endpoint_id, &path)?;

    // Only our own slot value is removed. The processing-modes declaration is left alone:
    // it is not ours specifically, another APO in that slot needs it, and removing something
    // we did not necessarily create is how a "clean uninstall" breaks somebody's audio.
    // Put every displaced effect back, not just our own slot. Detaching should return the
    // machine to how it was found — leaving Equalizer APO removed because CAGEq once took
    // the endpoint over would be the same silent damage in the other direction.
    for slot in OUR_SLOTS {
        let name = format!("{FX_CLSID_PROP},{}", slot.index());
        if fx.get_value::<String, _>(&name).is_ok_and(|v| v.trim().eq_ignore_ascii_case(CLSID)) {
            fx.delete_value(&name).map_err(|e| SetupError::Win32("clear CAGEq's effect slot", e))?;
        }
    }
    let (_, problems) = restore_displaced(endpoint_id, &fx);
    if !problems.is_empty() {
        return Err(SetupError::HelperSaid(problems.join("; ")));
    }
    // Put the disabled-sysfx flag back exactly as found, if attach ever removed one.
    if let Some(value) = disabled_sysfx(endpoint_id) {
        fx.set_raw_value(FX_DISABLE_SYSFX, &value)
            .map_err(|e| SetupError::Win32("restore the disabled-sysfx value", e))?;
        forget_disabled_sysfx(endpoint_id);
    }
    Ok(())
}

/// Stop the audio service, which takes `audiodg` down with it.
///
/// **This is what releases the DLL.** `audiodg` maps an APO for as long as it is alive, so a
/// registered DLL cannot be replaced while audio is running — the file is in use. Stopping
/// first is the difference between "replace the DLL" being one step and being a dance of
/// detach, unregister, restart, retry.
#[cfg(windows)]
fn stop_audio() -> Result<(), SetupError> {
    // `net`'s own verdict says little: it also fails when the service was stopped already, which
    // is the state we want. What the service is doing afterwards is what counts.
    let _ = std::process::Command::new("net")
        .args(["stop", "audiosrv", "/y"])
        .status()
        .map_err(|e| SetupError::Win32("stop audiosrv", e))?;
    if audio_service_reaches(SERVICE_STOPPED) {
        Ok(())
    } else {
        Err(SetupError::HelperSaid("the Windows audio service would not stop".into()))
    }
}

#[cfg(windows)]
const SERVICE_STOPPED: u32 = 1;
#[cfg(windows)]
const SERVICE_RUNNING: u32 = 4;

/// Wait up to ten seconds for the audio service to be in `wanted` state. `true` too when its state
/// can't be read: not knowing is no reason to call the step failed.
#[cfg(windows)]
fn audio_service_reaches(wanted: u32) -> bool {
    for _ in 0..40 {
        match audio_service_state() {
            Some(state) if state != wanted => std::thread::sleep(std::time::Duration::from_millis(250)),
            _ => return true,
        }
    }
    false
}

/// The audio service's current state (`SERVICE_*`), asked of the service manager rather than read
/// from a tool's output, which is translated on a localized Windows.
#[cfg(windows)]
fn audio_service_state() -> Option<u32> {
    type Handle = *mut std::ffi::c_void;
    #[repr(C)]
    #[derive(Default)]
    struct ServiceStatus {
        service_type: u32,
        current_state: u32,
        controls_accepted: u32,
        win32_exit_code: u32,
        service_specific_exit_code: u32,
        check_point: u32,
        wait_hint: u32,
    }
    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenSCManagerW(machine: *const u16, database: *const u16, access: u32) -> Handle;
        fn OpenServiceW(manager: Handle, name: *const u16, access: u32) -> Handle;
        fn QueryServiceStatus(service: Handle, status: *mut ServiceStatus) -> i32;
        fn CloseServiceHandle(handle: Handle) -> i32;
    }
    const SC_MANAGER_CONNECT: u32 = 0x0001;
    const SERVICE_QUERY_STATUS: u32 = 0x0004;

    let name = wide("audiosrv");
    let mut status = ServiceStatus::default();
    // SAFETY: `name` is NUL-terminated, `status` has the documented layout, and every handle
    // opened here is closed here.
    unsafe {
        let manager = OpenSCManagerW(std::ptr::null(), std::ptr::null(), SC_MANAGER_CONNECT);
        if manager.is_null() {
            return None;
        }
        let service = OpenServiceW(manager, name.as_ptr(), SERVICE_QUERY_STATUS);
        let ok = !service.is_null() && QueryServiceStatus(service, &mut status) != 0;
        if !service.is_null() {
            CloseServiceHandle(service);
        }
        CloseServiceHandle(manager);
        ok.then_some(status.current_state)
    }
}

/// Start the audio service again. APOs are loaded when a stream's graph is built, so nothing
/// takes effect until this happens *and* something plays.
#[cfg(windows)]
fn start_audio() -> Result<(), SetupError> {
    let _ = std::process::Command::new("net")
        .args(["start", "audiosrv"])
        .status()
        .map_err(|e| SetupError::Win32("start audiosrv", e))?;
    if audio_service_reaches(SERVICE_RUNNING) {
        Ok(())
    } else {
        Err(SetupError::HelperSaid(
            "the Windows audio service did not start again - restart Windows if there is no sound".into(),
        ))
    }
}


/// Remove CAGEq from every endpoint and from the machine, then say what is left.
///
/// Scans **every** slot of **every** endpoint for our CLSID rather than trusting a list:
/// the point of a reset is to work when the state is already wrong, and a reset that only
/// undoes what it expected to find is no use precisely when it is needed.
#[cfg(windows)]
fn reset() -> Result<(), SetupError> {
    with_audio_stopped(stop_audio, reset_with_audio_stopped, start_audio)
}

/// [`reset`]'s steps, while the audio service is down.
#[cfg(windows)]
fn reset_with_audio_stopped() -> Result<(), SetupError> {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let mut cleared = 0usize;
    let mut restored = 0usize;
    // Every failure is collected rather than swallowed. An earlier version skipped an endpoint
    // it could not open and deleted values with the result ignored, so "reset" reported success
    // while leaving the machine exactly as it was — which is the one outcome a reset must never
    // produce silently.
    let mut problems: Vec<String> = Vec::new();

    // Every render endpoint the registry knows, not just the active ones `list_render_devices`
    // returns: headphones unplugged when Reset runs still carry CAGEq's registration, and
    // whatever it displaced. Only the endpoints with something of CAGEq's to undo are touched.
    let names: std::collections::HashMap<String, String> =
        cageq_backend::list_render_devices().into_iter().map(|d| (d.id, d.name)).collect();
    let ids: Vec<String> = match hklm.open_subkey(RENDER_KEY) {
        Ok(render) => render.enum_keys().flatten().collect(),
        Err(e) => {
            problems.push(format!("could not list the audio endpoints: {e}"));
            Vec::new()
        }
    };
    for id in ids {
        let path = format!(r"{RENDER_KEY}\{id}\FxProperties");
        let name = names.get(&id).cloned().unwrap_or_else(|| id.clone());
        if !carries_cageq(&hklm, &id) && displaced_effect(&id).is_none() && disabled_sysfx(&id).is_none() {
            continue;
        }
        struct Endpoint {
            id: String,
            name: String,
        }
        let d = Endpoint { id, name };
        let fx = match open_fx(&d.id, &path) {
            Ok(fx) => fx,
            Err(e) => {
                problems.push(format!("{}: could not open FxProperties for writing: {e}", d.name));
                continue;
            }
        };

        for slot in ALL_SLOTS {
            let name = format!("{FX_CLSID_PROP},{slot}");
            let is_ours = fx
                .get_value::<String, _>(&name)
                .is_ok_and(|v| v.trim().eq_ignore_ascii_case(CLSID));
            if !is_ours {
                continue;
            }
            match fx.delete_value(&name) {
                Ok(()) => cleared += 1,
                Err(e) => problems.push(format!("{}: slot {slot} would not clear: {e}", d.name)),
            }
        }

        let (back, failed) = restore_displaced(&d.id, &fx);
        restored += back;
        problems.extend(failed.into_iter().map(|p| format!("{}: {p}", d.name)));
        // And the disabled-system-effects flag, exactly as found, as detach puts it back.
        if let Some(value) = disabled_sysfx(&d.id) {
            match fx.set_raw_value(FX_DISABLE_SYSFX, &value) {
                Ok(()) => forget_disabled_sysfx(&d.id),
                Err(e) => problems.push(format!("{}: could not restore the disabled-system-effects value: {e}", d.name)),
            }
        }
    }

    // Best-effort, but reported: a reset that stops at the first thing already gone would
    // leave the rest behind.
    let installed = installed_dll();
    if installed.exists() {
        match std::process::Command::new("regsvr32").args(["/s", "/u"]).arg(&installed).status() {
            Ok(s) if s.success() => {}
            Ok(s) => problems.push(format!("regsvr32 could not unregister the effect (code {})", s.code().unwrap_or(-1))),
            Err(e) => problems.push(format!("could not run regsvr32: {e}")),
        }
        if let Err(e) = std::fs::remove_file(&installed) {
            problems.push(format!("could not delete {}: {e}", installed.display()));
        }
    }
    // Describes a DLL that is gone; harmless if it stays.
    let _ = std::fs::remove_file(installed_version_path());
    let _ = std::fs::remove_dir(install_dir()); // only if empty
    // `regsvr32 /u` needs the DLL to do its work. Where that was already gone, or failed, the
    // registration is taken out by hand.
    for list in [CLSID_KEY, APO_LIST_KEY] {
        let key = format!(r"{list}\{CLSID}");
        if hklm.open_subkey(&key).is_ok()
            && let Err(e) = hklm.delete_subkey_all(&key)
        {
            problems.push(format!("could not remove the registration {key}: {e}"));
        }
    }
    remove_corrections(&cageq_apo::config::config_dir());

    let found_open = hklm
        .open_subkey(SETUP_KEY)
        .and_then(|k| k.get_value::<u32, _>(GATE_FOUND_OPEN))
        .ok()
        .map(|v| v == 1);
    if gate_should_close(gate_is_open(), found_open, eqapo_installed()) {
        let closed = hklm
            .open_subkey_with_flags(AUDIO_KEY, winreg::enums::KEY_SET_VALUE)
            .and_then(|key| delete_if_present(&key, DG_VALUE));
        if let Err(e) = closed {
            problems.push(format!("could not clear DisableProtectedAudioDG: {e}"));
        }
    }

    // Last, and only once everything is undone: a retry needs these records to undo the rest.
    if problems.is_empty() && hklm.open_subkey(SETUP_KEY).is_ok() {
        if let Err(e) = hklm.delete_subkey_all(SETUP_KEY) {
            problems.push(format!("could not delete setup's records: {e}"));
        }
        let _ = hklm.delete_subkey(r"SOFTWARE\CAGEq"); // only if empty
    }

    if !problems.is_empty() {
        // Every detail goes into the ERROR, not to stdout. When the helper self-elevates it
        // has no console, and only text carried back through the log reaches the caller —
        // printing the problems would discard exactly the information needed.
        return Err(SetupError::HelperSaid(format!(
            "reset incomplete - cleared {cleared} slot(s), restored {restored}, but:\n  {}",
            problems.join("\n  "),
        )));
    }
    Ok(())
}

/// Is CAGEq in any effect slot of this endpoint?
#[cfg(windows)]
fn carries_cageq(hklm: &winreg::RegKey, endpoint_id: &str) -> bool {
    hklm.open_subkey(format!(r"{RENDER_KEY}\{endpoint_id}\FxProperties")).is_ok_and(|fx| {
        ALL_SLOTS.iter().any(|slot| {
            fx.get_value::<String, _>(format!("{FX_CLSID_PROP},{slot}"))
                .is_ok_and(|v| v.trim().eq_ignore_ascii_case(CLSID))
        })
    })
}

/// Delete the corrections in `dir`, then `dir` and its parent if nothing else is in them.
///
/// By name, not the whole tree: everyone may write there, and this runs elevated, so a directory
/// swapped for a link must not turn it into "delete whatever is over there".
fn remove_corrections(dir: &Path) {
    let is_link = |p: &Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink());
    if is_link(dir) || dir.parent().is_some_and(is_link) {
        return;
    }
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let id = name.strip_suffix(".cfg").or_else(|| name.strip_suffix(".cfg.tmp"));
        if id.is_some_and(|id| cageq_apo::config::normalize_endpoint_id(id).is_some()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    let _ = std::fs::remove_dir(dir);
    if let Some(parent) = dir.parent() {
        let _ = std::fs::remove_dir(parent);
    }
}

/// What [`Action::Reset`] would still have to remove from this machine, one line each. Empty when
/// the uninstaller has no need to ask for administrator rights. Needs none itself.
#[cfg(windows)]
pub fn leftovers() -> Vec<String> {
    let hklm = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE);
    let mut out = Vec::new();
    if let Ok(render) = hklm.open_subkey(RENDER_KEY) {
        let attached = render.enum_keys().flatten().filter(|id| carries_cageq(&hklm, id)).count();
        if attached > 0 {
            out.push(format!("CAGEq's audio engine is attached to {attached} device(s)"));
        }
    }
    let registered = [CLSID_KEY, APO_LIST_KEY].iter().any(|list| hklm.open_subkey(format!(r"{list}\{CLSID}")).is_ok());
    if registered {
        out.push("the audio engine is registered with Windows".into());
    }
    if installed_dll().exists() {
        out.push(format!("{} is installed", installed_dll().display()));
    }
    if !exposed_endpoints().is_empty() {
        out.push("an earlier version left device settings open to every program".into());
    }
    if hklm.open_subkey(SETUP_KEY).is_ok() {
        out.push("setup's records of what to restore are still there".into());
    }
    out
}

#[cfg(not(windows))]
pub fn leftovers() -> Vec<String> {
    Vec::new()
}

#[cfg(windows)]
fn restart_audio() -> Result<(), SetupError> {
    with_audio_stopped(stop_audio, || Ok(()), start_audio)
}

// ---------------------------------------------------------------------------
// Effects keys left open by earlier versions
// ---------------------------------------------------------------------------

/// Endpoints whose effects key lets ordinary programs do more than Windows does (see
/// [`crate::key_access`]). Unplugged and long detached ones too: the opening stays with the key.
#[cfg(windows)]
fn exposed_endpoints() -> Vec<String> {
    let hklm = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE);
    let Ok(render) = hklm.open_subkey(RENDER_KEY) else { return Vec::new() };
    let mut ids: Vec<String> =
        render.enum_keys().flatten().filter(|id| crate::key_access::fx_is_exposed(&render, id)).collect();
    ids.sort();
    ids
}

/// Close them again. Says which could not be.
#[cfg(windows)]
fn repair_exposed_endpoints() -> Result<(), SetupError> {
    let hklm = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE);
    let mut problems = Vec::new();
    for id in exposed_endpoints() {
        let path = format!(r"{RENDER_KEY}\{id}");
        match crate::key_access::repair_fx(&hklm, &path) {
            Err(e) => problems.push(format!("{id}: {e}")),
            Ok(()) if crate::key_access::fx_is_exposed(&hklm, &path) => {
                problems.push(format!("{id}: the permissions did not stay as they were set"));
            }
            Ok(()) => {}
        }
    }
    if problems.is_empty() {
        Ok(())
    } else {
        Err(SetupError::HelperSaid(format!("could not repair the permissions of:\n  {}", problems.join("\n  "))))
    }
}

// ---------------------------------------------------------------------------
// Launching the helper elevated — runs in the app
// ---------------------------------------------------------------------------

/// Run `action` in the elevated helper, waiting for it to finish.
///
/// One UAC prompt per call. [`SetupError::Declined`] when the user cancels it, which is an
/// ordinary outcome and not something to report as a failure.
#[cfg(windows)]
pub fn run_elevated(action: &Action) -> Result<String, SetupError> {
    run_elevated_at(&helper_path()?, action)
}

/// Re-launch **this** executable elevated for `action` — how the helper self-elevates when
/// someone runs it by hand from an ordinary prompt.
///
/// Split from [`run_elevated`] because the two resolve a different executable: the app
/// launches the helper beside it, the helper relaunches itself.
#[cfg(windows)]
pub fn run_elevated_self(action: &Action) -> Result<String, SetupError> {
    let me = std::env::current_exe().map_err(|e| SetupError::Win32("current_exe", e))?;
    run_elevated_at(&me, action)
}

/// Is this process running with administrator rights?
///
/// Used to decide whether an action needs a prompt at all. Asked rather than assumed, because
/// the helper is invoked both ways: already elevated from the app's `runas`, and plainly from
/// a console where nothing has elevated it.
#[cfg(windows)]
pub fn is_elevated() -> bool {
    type Handle = *mut std::ffi::c_void;
    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_ELEVATION: i32 = 20;

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
        fn GetTokenInformation(
            token: Handle,
            class: i32,
            info: *mut std::ffi::c_void,
            len: u32,
            ret_len: *mut u32,
        ) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> Handle;
        fn CloseHandle(h: Handle) -> i32;
    }

    let mut token: Handle = std::ptr::null_mut();
    // SAFETY: `token` receives a handle closed below.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return false;
    }
    let mut elevated: u32 = 0;
    let mut len: u32 = 0;
    // SAFETY: TOKEN_ELEVATION is a single u32.
    let ok = unsafe {
        GetTokenInformation(
            token,
            TOKEN_ELEVATION,
            (&mut elevated as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
            &mut len,
        )
    };
    unsafe { CloseHandle(token) };
    ok != 0 && elevated != 0
}

#[cfg(not(windows))]
pub fn is_elevated() -> bool {
    false
}

#[cfg(windows)]
pub fn run_elevated_at(exe: &std::path::Path, action: &Action) -> Result<String, SetupError> {
    use std::os::windows::ffi::OsStrExt;

    type Handle = *mut std::ffi::c_void;
    const SEE_MASK_NOCLOSEPROCESS: u32 = 0x0000_0040;
    const SW_HIDE: i32 = 0;
    const ERROR_CANCELLED: i32 = 1223;
    const INFINITE: u32 = 0xFFFF_FFFF;

    #[repr(C)]
    struct ShellExecuteInfoW {
        cb_size: u32,
        mask: u32,
        hwnd: Handle,
        verb: *const u16,
        file: *const u16,
        parameters: *const u16,
        directory: *const u16,
        show: i32,
        inst_app: Handle,
        id_list: *mut std::ffi::c_void,
        class: *const u16,
        key_class: Handle,
        hot_key: u32,
        icon_or_monitor: Handle,
        process: Handle,
    }

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteExW(info: *mut ShellExecuteInfoW) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn WaitForSingleObject(h: Handle, ms: u32) -> u32;
        fn GetExitCodeProcess(h: Handle, code: *mut u32) -> i32;
        fn CloseHandle(h: Handle) -> i32;
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let file: Vec<u16> = exe.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    // The child writes what it would have printed to a file named by this token — an elevated
    // process launched through ShellExecuteEx has its own console (here, none at all), so its
    // output cannot reach us any other way.
    let token = log_token();
    let log = log_path_for(&token).ok_or(SetupError::HelperMissing)?;
    let _ = std::fs::remove_file(&log);
    let mut argv = action.argv();
    argv.push("--log".into());
    argv.push(token);
    // Quoted: an endpoint GUID is brace-wrapped and paths may contain spaces.
    let params = wide(&argv.iter().map(quoted).collect::<Vec<_>>().join(" "));
    let verb = wide("runas"); // the elevation prompt

    let mut info = ShellExecuteInfoW {
        cb_size: std::mem::size_of::<ShellExecuteInfoW>() as u32,
        mask: SEE_MASK_NOCLOSEPROCESS,
        hwnd: std::ptr::null_mut(),
        verb: verb.as_ptr(),
        file: file.as_ptr(),
        parameters: params.as_ptr(),
        directory: std::ptr::null(),
        show: SW_HIDE,
        inst_app: std::ptr::null_mut(),
        id_list: std::ptr::null_mut(),
        class: std::ptr::null(),
        key_class: std::ptr::null_mut(),
        hot_key: 0,
        icon_or_monitor: std::ptr::null_mut(),
        process: std::ptr::null_mut(),
    };

    // SAFETY: every pointer above outlives the call.
    if unsafe { ShellExecuteExW(&mut info) } == 0 {
        let err = std::io::Error::last_os_error();
        return if err.raw_os_error() == Some(ERROR_CANCELLED) {
            Err(SetupError::Declined)
        } else {
            Err(SetupError::Win32("ShellExecuteEx", err))
        };
    }

    // SAFETY: SEE_MASK_NOCLOSEPROCESS means `process` is a handle we own and must close.
    let mut code: u32 = 0;
    unsafe {
        WaitForSingleObject(info.process, INFINITE);
        GetExitCodeProcess(info.process, &mut code);
        CloseHandle(info.process);
    }
    // Whatever the child printed, so a caller can show the real reason rather than a number.
    let output = std::fs::read_to_string(&log).unwrap_or_default();
    let _ = std::fs::remove_file(&log);
    if code == 0 {
        Ok(output)
    } else if output.trim().is_empty() {
        Err(SetupError::HelperFailed(code as i32))
    } else {
        Err(SetupError::HelperSaid(output.trim().to_string()))
    }
}

/// Quote one argument for a `ShellExecuteEx` parameter string.
fn quoted(a: &String) -> String {
    format!("\"{a}\"")
}

#[cfg(not(windows))]
pub fn run_elevated(_action: &Action) -> Result<String, SetupError> {
    Err(SetupError::HelperMissing)
}


/// Where the elevated child writes what it would have printed.
///
/// An elevated process launched through `ShellExecuteEx` gets its own console — or, with
/// `SW_HIDE`, none at all — so its stdout never reaches the caller. Without this a failure
/// surfaces as a bare exit code, which is no use to a person at a prompt and no use to a
/// wizard trying to explain what went wrong.
///
/// **The child picks the directory, the parent only supplies a token.** That asymmetry is the
/// point: letting an *unelevated* caller name a path an *elevated* process then writes to is a
/// classic way to turn a helper into an arbitrary-file-write primitive. The token is validated
/// as hex and used only as a filename, rooted in the child's own temp directory.
pub fn log_path_for(token: &str) -> Option<PathBuf> {
    if token.is_empty()
        || token.len() > 32
        || !token.chars().all(|c| c.is_ascii_hexdigit())
    {
        return None;
    }
    Some(std::env::temp_dir().join(format!("cageq-apo-setup-{token}.log")))
}

/// A token for [`log_path_for`]. Not a secret — it only stops two concurrent runs colliding,
/// and the security property comes from the validation above, not from unpredictability.
fn log_token() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64 ^ d.as_secs())
        .unwrap_or(0);
    format!("{:08x}{:08x}", std::process::id(), nanos & 0xffff_ffff)
}
/// Where the helper executable lives: beside the application.
pub fn helper_path() -> Result<PathBuf, SetupError> {
    let exe = std::env::current_exe().map_err(|e| SetupError::Win32("current_exe", e))?;
    let helper = exe.with_file_name("cageq-apo-setup.exe");
    if helper.exists() { Ok(helper) } else { Err(SetupError::HelperMissing) }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The SDDL must actually parse — a typo here would silently leave the config directory
    /// unsecured (or `secure_config_dir` erroring instead of fixing anything), and the whole
    /// point of this string is the ACL that a real install's very first correction depends on.
    #[test]
    fn the_config_dir_sddl_is_valid() {
        let psd = security_descriptor(CONFIG_DIR_SDDL);
        assert!(psd.is_some(), "CONFIG_DIR_SDDL failed to parse: {CONFIG_DIR_SDDL}");
        if let Some(psd) = psd {
            unsafe { LocalFree(psd) };
        }
    }

    /// The log token names a file an ELEVATED process writes, chosen by an UNELEVATED one.
    /// If the parent could supply a path rather than a token, the helper would become an
    /// arbitrary-file-write primitive for anything running as the user — so the token is
    /// validated as hex and only ever used as a filename inside the child's own temp
    /// directory.
    #[test]
    fn the_log_token_cannot_name_a_path() {
        assert!(log_path_for("a1b2c3d4").is_some());

        for bad in [
            "",
            "../../windows/system32/x",
            r"..\..\evil",
            "a/b",
            r"a\b",
            "C:/x",
            "has space",
            "semi;colon",
            "nothex!",
            &"f".repeat(33),
        ] {
            assert!(log_path_for(bad).is_none(), "accepted token {bad:?}");
        }

        // Whatever it does accept stays inside temp, under our own name.
        let p = log_path_for("deadbeef").unwrap();
        assert_eq!(p.parent(), Some(std::env::temp_dir().as_path()));
        assert!(
            p.file_name().unwrap().to_string_lossy().starts_with("cageq-apo-setup-"),
            "{p:?}",
        );
    }

    /// The helper runs elevated, so its argument handling is a trust boundary of sorts: it
    /// must round-trip exactly and refuse anything it does not recognise rather than guessing.
    #[test]
    fn actions_round_trip_through_the_command_line() {
        let cases = [
            Action::RegisterServer,
            Action::UnregisterServer,
            Action::OpenGate,
            Action::CloseGate,
            Action::Attach("{6cafe423-cde5-4ec1-a1e2-e3fcec778349}".into()),
            Action::AttachIn("{6cafe423-cde5-4ec1-a1e2-e3fcec778349}".into(), FxSlot::Mfx),
            Action::AttachIn("{6cafe423-cde5-4ec1-a1e2-e3fcec778349}".into(), FxSlot::Efx),
            Action::Detach("{6cafe423-cde5-4ec1-a1e2-e3fcec778349}".into()),
        ];
        for action in cases {
            assert_eq!(Action::from_argv(&action.argv()), Some(action.clone()), "{action:?}");
            assert!(!action.describe().is_empty());
        }
        assert_eq!(Action::from_argv(&[]), None);
        assert_eq!(Action::from_argv(&["nonsense".into()]), None);
        // `attach` without a device must not be read as some other action.
        assert_eq!(Action::from_argv(&["attach".into()]), None);
        // Nor an unknown slot as the default one.
        assert_eq!(Action::from_argv(&["attach".into(), "{6cafe423-cde5-4ec1-a1e2-e3fcec778349}".into(), "sfx".into()]), None);
    }

    /// Equalizer APO's rule for its post-mix part: MFX on a combined Bluetooth endpoint, where
    /// EFX does not run, EFX everywhere else.
    #[test]
    fn a_combined_bluetooth_endpoint_gets_the_mfx_slot() {
        assert_eq!(FxSlot::for_endpoint(true), FxSlot::Mfx);
        assert_eq!(FxSlot::for_endpoint(false), FxSlot::Efx);
        assert_eq!(FxSlot::Mfx.index(), "6");
        assert_eq!(FxSlot::Efx.index(), "7");
    }

    /// The step order is the point of `next_step`: attaching an endpoint while the gate is
    /// shut *looks* like it worked and silently does nothing, so the UI must never offer it
    /// first. This is the failure that cost a VM cycle during stage B.
    #[test]
    fn setup_steps_are_offered_in_an_order_that_can_actually_work() {
        let ep = "{6cafe423-cde5-4ec1-a1e2-e3fcec778349}";
        let nothing = SetupStatus::default();
        assert_eq!(nothing.next_step(ep), Some(Action::RegisterServer));
        assert!(!nothing.machine_ready());

        let registered = SetupStatus {
            registered_dll: Some(PathBuf::from("C:/x/CAGEqApo.dll")),
            dll_present: true,
            dll_current: true,
            ..Default::default()
        };
        assert_eq!(registered.next_step(ep), Some(Action::OpenGate), "gate before attach");
        assert!(!registered.machine_ready());

        let gated = SetupStatus { gate_open: true, ..registered.clone() };
        assert_eq!(gated.next_step(ep), Some(Action::Attach(ep.into())));
        assert!(gated.machine_ready());

        let done = SetupStatus { attached: vec![ep.to_string()], ..gated.clone() };
        assert_eq!(done.next_step(ep), None, "fully set up");
        // A different endpoint is still not attached.
        assert!(done.next_step("{11112222-3333-4444-5555-666677778888}").is_some());
    }

    /// A registration pointing at a deleted DLL reads as "registered" in the registry and
    /// fails silently at load. It has to come back as work still to do.
    #[test]
    fn a_registration_pointing_at_a_missing_dll_is_not_ready() {
        let stale = SetupStatus {
            registered_dll: Some(PathBuf::from("C:/gone/CAGEqApo.dll")),
            dll_present: false,
            gate_open: true,
            ..Default::default()
        };
        assert!(!stale.machine_ready());
        assert_eq!(stale.next_step("{6cafe423-cde5-4ec1-a1e2-e3fcec778349}"), Some(Action::RegisterServer));
    }

    /// **The bug this fixes.** An app update can ship a newer `CAGEqApo.dll` while an OLD one
    /// is still registered, attached, and working — `dll_present` alone cannot tell, since the
    /// stale file is genuinely still there. Before `dll_current`, `next_step` considered this
    /// endpoint fully set up forever: nothing ever re-offered `RegisterServer` (the same action
    /// that already always re-copies the shipped DLL — see its own doc), so the old file just
    /// kept running, unannounced, however many releases later.
    #[test]
    fn a_stale_dll_is_offered_register_again_even_though_everything_else_looks_done() {
        let ep = "{6cafe423-cde5-4ec1-a1e2-e3fcec778349}";
        let stale_but_attached = SetupStatus {
            registered_dll: Some(PathBuf::from("C:/x/CAGEqApo.dll")),
            dll_present: true,
            dll_current: false,
            dll_readable: None,
            gate_open: true,
            attached: vec![ep.to_string()],
            effects_disabled: vec![],
            modes_missing: vec![],
            wrong_slot: vec![],
            exposed: vec![],
        };
        assert!(!stale_but_attached.machine_ready(), "a stale DLL is not \"ready\", even though it is running");
        assert_eq!(
            stale_but_attached.next_step(ep),
            Some(Action::RegisterServer),
            "re-offered exactly the action that refreshes the DLL, ahead of gate/attach checks \
             that are already satisfied and would otherwise make this read as fully done",
        );
    }

    /// `parse_version_marker` itself, isolated from the file read `installed_version` wraps it
    /// in: a plain number parses, surrounding whitespace (a trailing newline, say, from
    /// however the marker got written) doesn't break it, and garbage is `None` rather than a
    /// panic — a corrupted marker must read as "not confirmed current", not take down the
    /// whole unelevated status read.
    #[test]
    fn parse_version_marker_handles_whitespace_and_garbage() {
        assert_eq!(parse_version_marker("1"), Some(1));
        assert_eq!(parse_version_marker("  2\n"), Some(2), "surrounding whitespace must not break it");
        assert_eq!(parse_version_marker(""), None, "empty is not a version");
        assert_eq!(parse_version_marker("not a number"), None, "garbage must not panic");
        assert_eq!(parse_version_marker("1.5"), None, "APO_VERSION is a plain integer, not semver");
    }

    /// **The bug this guards**: a DLL registered by hand against a dev build output directory
    /// (`regsvr32`'d directly, bypassing `register` entirely) looked identical to a proper
    /// install as far as `dll_current` was concerned — the version marker at
    /// `installed_version_path()` was untouched by the rogue registration, so it still matched
    /// from an earlier *legitimate* run, and status reported "current" for a DLL that was not
    /// the one anyone had actually checked. `registered_at_expected_location` is the fix.
    #[test]
    fn registered_at_expected_location_rejects_anything_but_the_installed_path() {
        let expected = PathBuf::from(r"C:\Program Files\CAGEq\CAGEqApo.dll");
        assert!(registered_at_expected_location(&expected, &expected), "the exact path must match itself");
        assert!(
            registered_at_expected_location(
                &PathBuf::from(r"c:\program files\cageq\cageqapo.dll"),
                &expected
            ),
            "Windows paths are case-insensitive"
        );
        assert!(
            !registered_at_expected_location(
                &PathBuf::from(r"C:\Users\micha\Documents\CAGE\cageq-apo\build\CAGEqApo.dll"),
                &expected
            ),
            "a dev build output path must not count as the expected install location"
        );
    }

    /// An endpoint with the effect chain switched off needs fixing even when the APO is
    /// already attached to it — attaching alone achieves nothing there.
    #[test]
    fn an_endpoint_with_effects_disabled_still_needs_work() {
        let ep = "{6cafe423-cde5-4ec1-a1e2-e3fcec778349}";
        let status = SetupStatus {
            registered_dll: Some(PathBuf::from("C:/x/CAGEqApo.dll")),
            dll_present: true,
            dll_current: true,
            dll_readable: None,
            gate_open: true,
            attached: vec![ep.to_string()],
            effects_disabled: vec![ep.to_string()],
            modes_missing: vec![],
            wrong_slot: vec![],
            exposed: vec![],
        };
        assert_eq!(status.next_step(ep), Some(Action::Attach(ep.into())));
    }

    /// An endpoint attached but missing the processing-modes value needs the same fix as one
    /// with effects disabled — attaching alone looks done here too, and Windows skips the APO
    /// anyway (see `attach`'s own comment on why this value is written at all).
    #[test]
    fn an_endpoint_missing_the_modes_value_still_needs_work() {
        let ep = "{6cafe423-cde5-4ec1-a1e2-e3fcec778349}";
        let status = SetupStatus {
            registered_dll: Some(PathBuf::from("C:/x/CAGEqApo.dll")),
            dll_present: true,
            dll_current: true,
            dll_readable: None,
            gate_open: true,
            attached: vec![ep.to_string()],
            effects_disabled: vec![],
            modes_missing: vec![ep.to_string()],
            wrong_slot: vec![],
            exposed: vec![],
        };
        assert_eq!(status.next_step(ep), Some(Action::Attach(ep.into())));
    }

    /// Same for an endpoint attached in a slot that does not run there (a combined Bluetooth
    /// device still in EFX from before the slot choice): attached looks done, nothing loads,
    /// and re-attaching is the fix.
    #[test]
    fn an_endpoint_attached_in_the_wrong_slot_still_needs_work() {
        let ep = "{6cafe423-cde5-4ec1-a1e2-e3fcec778349}";
        let status = SetupStatus {
            registered_dll: Some(PathBuf::from("C:/x/CAGEqApo.dll")),
            dll_present: true,
            dll_current: true,
            dll_readable: None,
            gate_open: true,
            attached: vec![ep.to_string()],
            effects_disabled: vec![],
            modes_missing: vec![],
            wrong_slot: vec![ep.to_string()],
            exposed: vec![],
        };
        assert_eq!(status.next_step(ep), Some(Action::Attach(ep.into())));
    }

    /// A confirmed-unreadable DLL is not "ready", even though every registry check passes —
    /// the whole point of checking the file ACL at all.
    #[test]
    fn an_unreadable_dll_is_not_machine_ready() {
        let status = SetupStatus {
            registered_dll: Some(PathBuf::from("C:/x/CAGEqApo.dll")),
            dll_present: true,
            dll_current: true,
            dll_readable: Some(false),
            gate_open: true,
            attached: vec![],
            effects_disabled: vec![],
            modes_missing: vec![],
            wrong_slot: vec![],
            exposed: vec![],
        };
        assert!(!status.machine_ready());
    }

    /// An *inconclusive* ACL check must not read the same as a confirmed block — otherwise a
    /// diagnostic that merely couldn't run would report the machine as broken.
    #[test]
    fn an_undetermined_dll_readable_check_does_not_block_machine_ready() {
        let status = SetupStatus {
            registered_dll: Some(PathBuf::from("C:/x/CAGEqApo.dll")),
            dll_present: true,
            dll_current: true,
            dll_readable: None,
            gate_open: true,
            attached: vec![],
            effects_disabled: vec![],
            modes_missing: vec![],
            wrong_slot: vec![],
            exposed: vec![],
        };
        assert!(status.machine_ready());
    }

    /// Status must be readable without elevation and without panicking, whatever this
    /// machine's registry looks like.
    #[test]
    fn reading_status_needs_no_privileges() {
        let s = status();
        assert!(s.attached.windows(2).all(|w| w[0] <= w[1]), "attached should be sorted");
    }

    /// **The bug this fixes.** `attach` deletes `FX_DISABLE_SYSFX` unconditionally so its own
    /// APO can run, but used to never record what it deleted — `detach` had nothing to put
    /// back, so an endpoint that had system effects deliberately disabled came out of a
    /// detach with them silently, permanently re-enabled. The encode/decode round trip below
    /// is the part that can be tested without a real (HKLM-privileged) registry key; the
    /// registry I/O around it (`remember_disabled_sysfx`/`disabled_sysfx`) is exercised for
    /// real on the setup VM alongside the rest of attach/detach.
    #[test]
    fn the_disabled_sysfx_value_round_trips_through_its_encoding() {
        use winreg::RegValue;
        use winreg::enums::RegType::*;

        for original in [
            RegValue { bytes: vec![], vtype: REG_NONE },
            RegValue { bytes: 1u32.to_le_bytes().to_vec(), vtype: REG_DWORD },
            RegValue { bytes: vec![0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x01], vtype: REG_BINARY },
            RegValue { bytes: 1u64.to_le_bytes().to_vec(), vtype: REG_QWORD },
        ] {
            let encoded = encode_disabled_sysfx(&original);
            let decoded = decode_disabled_sysfx(&encoded).expect("must decode what was just encoded");
            assert_eq!(decoded.vtype, original.vtype, "vtype must round-trip");
            assert_eq!(decoded.bytes, original.bytes, "raw bytes must round-trip exactly");
        }
    }

    /// Garbage (too short to even hold the vtype prefix) must decode to `None`, not panic —
    /// this runs against whatever a real registry read hands back.
    #[test]
    fn decoding_a_too_short_disabled_sysfx_value_is_none_not_a_panic() {
        assert!(decode_disabled_sysfx(&[]).is_none());
        assert!(decode_disabled_sysfx(&[1, 2, 3]).is_none());
    }

    /// `regtype_from_u32` covers exactly the variants `RegType` has — every one of them must
    /// survive `as u32` and back, and nothing outside that set is accepted.
    #[test]
    fn regtype_from_u32_inverts_the_as_u32_cast_for_every_known_variant() {
        use winreg::enums::RegType::*;
        for t in [
            REG_NONE, REG_SZ, REG_EXPAND_SZ, REG_BINARY, REG_DWORD, REG_DWORD_BIG_ENDIAN, REG_LINK,
            REG_MULTI_SZ, REG_RESOURCE_LIST, REG_FULL_RESOURCE_DESCRIPTOR,
            REG_RESOURCE_REQUIREMENTS_LIST, REG_QWORD,
        ] {
            assert_eq!(regtype_from_u32(t.clone() as u32), Some(t));
        }
        assert_eq!(regtype_from_u32(0xFFFF_FFFF), None, "unknown values must not silently pick a variant");
    }

    // --- Found by the 2026-11-14 code review.

    /// Audio comes back whatever the steps in between did. It used to stay off after every
    /// failure but regsvr32's own.
    #[test]
    fn audio_comes_back_after_a_failed_step() {
        let started = std::cell::Cell::new(false);
        let r: Result<(), &str> = with_audio_stopped(|| Ok(()), || Err("copy failed"), || {
            started.set(true);
            Ok(())
        });
        assert_eq!(r, Err("copy failed"), "the step's own error is the one reported");
        assert!(started.get(), "audio was left off");

        // A failure to restart is reported when the steps themselves succeeded.
        let r: Result<u8, &str> = with_audio_stopped(|| Ok(()), || Ok(7), || Err("start failed"));
        assert_eq!(r, Err("start failed"));
        // And nothing runs if audio wouldn't stop — but it is still told to start, in case it goes
        // down late.
        let ran = std::cell::Cell::new(false);
        let r: Result<(), &str> = with_audio_stopped(|| Err("stop failed"), || {
            ran.set(true);
            Ok(())
        }, || {
            started.set(true);
            Ok(())
        });
        assert_eq!(r, Err("stop failed"));
        assert!(!ran.get());
        assert!(started.get(), "audio was left to go down late, with nothing starting it again");
    }

    // --- Found by the 2026-12-21 code review.

    /// The state comes from the service manager, whatever language Windows is in.
    #[test]
    #[cfg(windows)]
    fn the_audio_service_state_can_be_read() {
        assert!(audio_service_state().is_some_and(|s| (1..=7).contains(&s)));
    }

    /// Uninstalling mustn't break Equalizer APO, or a machine that had the gate open already.
    #[test]
    fn the_gate_closes_only_when_nothing_else_needs_it() {
        assert!(gate_should_close(true, Some(false), false));
        assert!(gate_should_close(true, None, false), "set up by a version that kept no record");
        assert!(!gate_should_close(true, Some(true), false));
        assert!(!gate_should_close(true, Some(false), true), "Equalizer APO came later and needs it");
        assert!(!gate_should_close(false, Some(false), false));
    }

    #[test]
    fn only_corrections_are_deleted() {
        let base = std::env::temp_dir().join(format!("cageq-remove-{}", std::process::id()));
        let dir = base.join("CAGEq").join("apo");
        let id = "{6cafe423-cde5-4ec1-a1e2-e3fcec778349}";
        let fill = || {
            std::fs::create_dir_all(&dir).unwrap();
            for name in [format!("{id}.cfg"), format!("{id}.cfg.tmp")] {
                std::fs::write(dir.join(name), "x").unwrap();
            }
        };
        fill();
        std::fs::write(dir.join("notes.cfg"), "x").unwrap();
        remove_corrections(&dir);
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left, ["notes.cfg"], "someone else's file, and so the folder, stay");

        std::fs::remove_file(dir.join("notes.cfg")).unwrap();
        fill();
        remove_corrections(&dir);
        assert!(base.exists() && !base.join("CAGEq").exists(), "empty folders go too");
        std::fs::remove_dir(&base).unwrap();
    }

    /// An open key is closed before anything else is offered, on whichever device it is.
    #[test]
    fn an_exposed_key_is_the_first_thing_to_fix() {
        let status = SetupStatus { exposed: vec!["{some-other-device}".into()], ..SetupStatus::default() };
        assert_eq!(status.next_step("{this-one}"), Some(Action::Repair));
        assert_eq!(Action::from_argv(&Action::Repair.argv()), Some(Action::Repair));
    }

    /// Attaching again adds to what an earlier attach put aside; it used to replace it.
    #[test]
    fn a_second_attach_keeps_what_the_first_displaced() {
        assert_eq!(merge_displaced(None, "5={eq-apo}"), "5={eq-apo}");
        assert_eq!(merge_displaced(Some("5={eq-apo},6={other}"), "5={eq-apo-2}"), "5={eq-apo-2},6={other}");
        assert_eq!(merge_displaced(Some("6={other}"), "13={eq-apo}"), "6={other},13={eq-apo}");
        assert_eq!(merge_displaced(Some(" 5 = {a} ,, junk"), "6={b}"), "5={a},6={b}", "malformed entries are dropped");
    }

}
