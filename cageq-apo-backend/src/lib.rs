//! The [`EqBackend`] implementation that drives **CAGEq's own APO** — the
//! app-side half of the thing `cageq-apo/` is the audio-side half of.
//!
//! ## Two paths, deliberately
//! Every [`EqBackend::apply`] does two things, and they answer different questions:
//!
//! * **Writes the per-endpoint config file.** This is what makes the correction survive: the
//!   APO loads it at `LockForProcess`, so EQ is live from boot whether or not CAGEq is
//!   running — matching what EqualizerAPO does from `config.txt`, and the behaviour users
//!   already have.
//! * **Pushes coefficients down the control channel.** This is what makes editing feel live:
//!   the APO picks them up on its next buffer, with filter state carried and coefficients
//!   ramped, instead of waiting for a reload.
//!
//! Neither is a fallback for the other. Without the file the correction would exist only
//! while the app is open; without the channel every drag frame would be a disk round trip.
//! The channel is absent whenever no stream is running on that endpoint — an ordinary state,
//! not an error, and the file covers it.
//!
//! ## Why it depends on the APO crate
//! It renders the config with the APO's own writer and computes coefficients with the APO's
//! own `dsp::coefficients`. That is the point: the two halves cannot drift into disagreeing
//! about the file format or the filter math, because there is only one of each.

use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

use cageq_apo::channel::ControlChannel;
use cageq_apo::config::{self, ApoConfig};
use cageq_apo::control::RawCoeffs;
use cageq_apo::dsp::{self, Band, FilterKind};
use cageq_backend::{
    BackendError, Capabilities, DeviceConfig, EqBackend, Filter, FilterType, StartupDecision,
};
use sha2::{Digest, Sha256};

/// CAGEq's own APO, as registered. Must match `CLSID_CageqApo` in `cageq-apo/shim/` and
/// `scripts/register.ps1` — if these three drift, `drives_endpoint` starts lying.
const CAGEQ_APO_CLSID: &str = "{530052E1-2CD4-400A-AC2B-0D19273AD5B7}";

/// Marker line carrying the content hash, written into each config file.
///
/// A comment, so the APO's parser skips it — the format already ignores `#` lines, and this
/// deliberately does not become a directive the audio side has to understand. It exists only
/// for the startup-integrity check.
const HASH_PREFIX: &str = "# cageq-hash=";

#[derive(Debug, thiserror::Error)]
pub enum ApoBackendError {
    #[error("'{0}' is not an endpoint GUID")]
    BadEndpointId(String),
    #[error("could not write {path}: {source}")]
    Write {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    /// The APO has not published a sample rate, so coefficients cannot be computed for it.
    /// Only reachable with a channel open, which means an APO instance is locked. Almost always
    /// a race on the very first buffer after `LockForProcess` (the section exists the instant
    /// `CreateFileMappingW` returns, before the rest of lock setup — including `set_sample_rate`
    /// — has run). See `ControlBlock`'s own doc for why this field's offset is now guaranteed
    /// stable across a [`dsp::MAX_BANDS`] change, so a *stale build* is no longer a plausible
    /// cause of this specific symptom the way it used to be.
    #[error("the APO on {0} published no sample rate — try again shortly")]
    NoSampleRate(String),
    /// The live control channel refused the correction outright — too many bands
    /// (`dsp::MAX_BANDS`), an unsafe/unstable coefficient, or an out-of-range preamp (see
    /// `control::publish`'s own checks). The config *file* still wrote (checked strictly
    /// before this), so the correction is durably saved and will be retried at the endpoint's
    /// next `LockForProcess` — where it will be refused there too, for the same reason,
    /// equally invisibly (that boundary can't report back to the app at all, see
    /// `cageq_apo_load_config`'s own doc). Surfacing it now, while there's still a channel
    /// open to tell a refusal apart from "nothing playing," is the only chance the app gets.
    #[error("the correction for {0} was refused by CAGEq's own engine (too many bands, an unsafe filter, or too loud as a whole) — saved to disk, but not live")]
    LivePushRefused(String),
}

/// How long a live push waits for the engine's verdict (see `cageq_apo::control::await_verdict`):
/// a buffer is ~10 ms, so with audio flowing the answer is usually back well inside this.
const VERDICT_WAIT: std::time::Duration = std::time::Duration::from_millis(30);

/// How long a config file's write waits for the endpoint's edits to go quiet before it
/// actually happens — see [`CageqApoBackend::queue_write`]'s own doc for why it waits at all.
/// Well past the app's own ~60-70 ms live-edit coalescing cadence (so ordinary dragging never
/// triggers a mid-drag write), short enough that "settled" reads as immediate to a person.
const WRITE_DEBOUNCE: std::time::Duration = std::time::Duration::from_millis(500);

/// Applies filters through CAGEq's own APO. Holds the directory corrections live in;
/// everything else is derived from an endpoint id.
///
/// `slots`: per-endpoint live-push slot assignment ("identity-matched ramps") — see
/// [`SlotAssignment`]'s own doc for what it's for. `Mutex`, not `RefCell`: [`EqBackend::apply`]
/// takes `&self`, so this is the interior mutability that needs, and the app already shares one
/// `CageqApoBackend` behind an `Arc` rather than cloning it — nothing actually needed `Clone`,
/// which a bare `Mutex` field can't derive anyway.
///
/// Endpoint id -> `(safe_epoch at queue time, rendered text)`. The epoch is what lets a flush
/// refuse a write that has been superseded by a safe-state trip since it was queued — see
/// [`CageqApoBackend::queue_write`] and [`CageqApoBackend::write_safe_state`].
type PendingMap = std::collections::HashMap<String, (u64, String)>;
/// One drained `PendingMap` entry: the endpoint id, and the epoch and config text queued for it.
type PendingWrite = (String, (u64, String));

/// `pending`/`write_tx`: the debounced half of persistence — see [`CageqApoBackend::queue_write`].
#[derive(Debug)]
pub struct CageqApoBackend {
    config_dir: PathBuf,
    slots: std::sync::Mutex<std::collections::HashMap<String, SlotAssignment>>,
    /// Endpoint id -> the exact text that endpoint's file will have once the debounced writer
    /// catches up. Overlaid on top of whatever is already on disk wherever the two disagree —
    /// see [`CageqApoBackend::effective_endpoint_ids`] and [`CageqApoBackend::applied_hash`],
    /// both of which need "what was just applied", not "what has physically hit the disk yet".
    pending: std::sync::Arc<std::sync::Mutex<PendingMap>>,
    /// Bumped by [`EqBackend::write_safe_state`], before it does anything else. Every
    /// `queue_write` stamps its entry with whatever this reads *at the time it is queued*, and
    /// a flush refuses to write any entry stamped with an older epoch than this reads *at flush
    /// time* — closing a real race: a live edit's queued write landing debounced, *after* a
    /// safe-state write, would otherwise silently overwrite the safe state just written.
    /// Shared with the background writer via the same `Arc` `pending` already needs.
    safe_epoch: std::sync::Arc<std::sync::atomic::AtomicU64>,
    /// Held for every config-file write, by the background flush (across draining `pending`,
    /// the epoch check and the writes) and by [`EqBackend::write_safe_state`] (across the epoch
    /// bump and its writes). Checking the epoch and writing used to be two separate steps: a
    /// trip landing between them had its safe-state file overwritten by the correction it was
    /// meant to remove, and an entry already drained from `pending` but not yet on disk was in
    /// neither place the trip looks. It also keeps the two from sharing a temp file at once.
    disk_lock: std::sync::Arc<std::sync::Mutex<()>>,
    /// Wakes the background writer thread on every [`CageqApoBackend::queue_write`] — it
    /// doesn't matter *what* is sent, only that something was; see that thread's own doc for
    /// how the debounce itself works. Dropping this (with `CageqApoBackend` itself) is what
    /// tells the thread to flush one last time and exit.
    write_tx: std::sync::mpsc::Sender<()>,
}

impl Default for CageqApoBackend {
    fn default() -> Self {
        CageqApoBackend::new(config::config_dir())
    }
}

impl CageqApoBackend {
    /// Target `config_dir` — normally `%ProgramData%\CAGEq\apo` via [`Default`]. Injectable
    /// so tests can drive a temp directory rather than the machine's real configuration.
    pub fn new(config_dir: impl Into<PathBuf>) -> Self {
        let config_dir = config_dir.into();
        let pending = std::sync::Arc::new(std::sync::Mutex::new(PendingMap::new()));
        let safe_epoch = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let disk_lock = std::sync::Arc::new(std::sync::Mutex::new(()));
        let (write_tx, write_rx) = std::sync::mpsc::channel::<()>();
        spawn_debounced_writer(
            config_dir.clone(),
            std::sync::Arc::clone(&pending),
            std::sync::Arc::clone(&safe_epoch),
            std::sync::Arc::clone(&disk_lock),
            write_rx,
        );
        CageqApoBackend {
            config_dir,
            slots: std::sync::Mutex::new(std::collections::HashMap::new()),
            pending,
            safe_epoch,
            disk_lock,
            write_tx,
        }
    }

    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    /// Every config file currently in the directory, sorted by name.
    ///
    /// Sorted because the aggregate hash is computed over them in order and must not depend
    /// on how the filesystem happens to enumerate. Unreadable directory reads as empty, which
    /// is the same as "nothing applied".
    fn config_files(&self) -> Vec<PathBuf> {
        let Ok(entries) = fs::read_dir(&self.config_dir) else {
            return Vec::new();
        };
        let mut paths: Vec<PathBuf> = entries
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x == "cfg"))
            .collect();
        paths.sort();
        paths
    }

    /// Every endpoint id that has a correction right now, on disk or still queued — see
    /// [`CageqApoBackend::queue_write`]. Neither source alone is enough: a brand-new endpoint
    /// whose very first write hasn't landed yet has no file at all. Used where "what was just
    /// applied" means specifically *persisted or about-to-be* content — [`Self::applied_hash`].
    fn effective_endpoint_ids(&self) -> Vec<String> {
        let mut ids: std::collections::HashSet<String> = self
            .config_files()
            .iter()
            .filter_map(|p| p.file_stem().and_then(|s| s.to_str()).map(str::to_string))
            .collect();
        ids.extend(self.pending.lock().unwrap().keys().cloned());
        let mut ids: Vec<String> = ids.into_iter().collect();
        ids.sort();
        ids
    }

    /// Every endpoint [`EqBackend::write_safe_state`] must cover — broader than
    /// [`Self::effective_endpoint_ids`]: it also includes every endpoint `push_live` has *ever*
    /// live-pushed to this session (`self.slots`'s keys), even one whose very first correction
    /// was an isolate audition and so was never written or queued at all (isolate is
    /// live-only by design — see `is_isolate_filters`'s own doc). Audio can be live on that
    /// endpoint, running the boosted narrow bandpass isolate pushes, with nothing in
    /// `effective_endpoint_ids` to show for it; a safe-state write landing at that exact moment
    /// must not skip silencing it just because no *file-worthy* correction ever existed there.
    fn endpoints_needing_safe_state(&self) -> Vec<String> {
        let mut ids: std::collections::HashSet<String> = self.effective_endpoint_ids().into_iter().collect();
        ids.extend(self.slots.lock().unwrap().keys().cloned());
        let mut ids: Vec<String> = ids.into_iter().collect();
        ids.sort();
        ids
    }

    /// Hash of everything currently applied, across every endpoint.
    ///
    /// One hash for many files, because settings.json remembers exactly one for the startup check. Built
    /// from filename *and* content so that adding, removing or renaming a device's correction
    /// all register as a change — content alone would miss a file being deleted when another
    /// identical one exists.
    ///
    /// Reads a queued-but-not-yet-flushed endpoint's *pending* text rather than its (older, or
    /// absent) file — this is what makes [`EqBackend::apply`]'s returned hash describe what was
    /// just applied rather than what has physically hit disk yet. At startup, before anything
    /// in this session has queued a write, `pending` is empty and this reduces to reading disk
    /// exactly as it always did — which is exactly what [`EqBackend::startup_decision`] needs.
    fn applied_hash(&self) -> String {
        // The endpoint list first, on its own: `effective_endpoint_ids` takes `pending`'s lock
        // itself, and `self.pending`'s `Mutex` is not re-entrant — holding it across that call
        // would deadlock this thread against itself.
        let ids = self.effective_endpoint_ids();
        let pending = self.pending.lock().unwrap();
        // A pending entry stamped older than the *current* safe-state epoch is stale — it was
        // superseded by a safe-state trip since it was queued (see `safe_epoch`'s own doc) and
        // will never actually be written (`flush_batch` drops it on the same check). Trusting
        // it here would report the hash of a correction that is not, and will not become, what
        // is on disk — falling back to disk instead is what actually landed, or will.
        let current_epoch = self.safe_epoch.load(std::sync::atomic::Ordering::SeqCst);
        let mut hasher = Sha256::new();
        for id in ids {
            hasher.update(format!("{id}.cfg").as_bytes());
            let body = match pending.get(&id) {
                Some((epoch, text)) if *epoch >= current_epoch => Some(text.clone()),
                _ => fs::read_to_string(config::config_path_in(&self.config_dir, &id)).ok(),
            };
            if let Some(body) = body {
                hasher.update(strip_hash_line(&body).as_bytes());
            }
        }
        short_hex(&hasher.finalize())
    }

    /// Write one endpoint's correction, and push it live if the APO is running there.
    /// Write one endpoint's correction, and push it live if the APO is running there.
    ///
    /// **Except for the isolate audition, which is live-only — never written to disk, not
    /// even queued.** It is transient monitoring state, not "the correction": persisting it
    /// would leave the *audition* as what the startup check resumes into next launch if
    /// CAGEq crashed mid-drag, not the real correction underneath it.
    fn apply_one(&self, cfg: &DeviceConfig) -> Result<(), ApoBackendError> {
        let id = config::normalize_endpoint_id(&cfg.device)
            .ok_or_else(|| ApoBackendError::BadEndpointId(cfg.device.clone()))?;
        let apo_config = to_apo_config(cfg);

        if !is_isolate_filters(&cfg.filters) {
            self.queue_write(&id, &apo_config);
        }
        // No channel simply means nothing is playing on that endpoint — the queued write is
        // the whole job in that case, and the APO will read the file it eventually becomes at
        // its next `LockForProcess`; for isolate specifically, nothing to audition against
        // means nothing to do at all. A genuine refusal is different: the live engine has
        // explicitly declined to run this correction (see `LivePushRefused`'s own doc for why
        // that's worth surfacing rather than swallowing — this used to be indistinguishable
        // from the benign "no channel" case, both discarded the same way, silently).
        match self.push_live(&id, &apo_config, true)? {
            PushOutcome::NoChannel | PushOutcome::Published => Ok(()),
            PushOutcome::Refused => Err(ApoBackendError::LivePushRefused(id)),
        }
    }

    /// Render `apo_config` exactly as [`CageqApoBackend::write_config`] would, hash line and
    /// all — shared so the debounced and the direct-write paths can never drift into producing
    /// different bytes for the same input.
    fn render_with_hash(apo_config: &ApoConfig) -> String {
        let body = config::render(apo_config);
        format!("{HASH_PREFIX}{}\n{body}", short_hex(&Sha256::digest(body.as_bytes())))
    }

    /// Queue `apo_config` to be written for `id` once the endpoint's edits go quiet
    /// ([`WRITE_DEBOUNCE`]), instead of writing it — `fs::write` + `fs::rename` — on this call.
    ///
    /// **Why defer at all.** The config file exists purely for restart persistence (see this
    /// module's own doc) — nothing about *live* editing needs it; that is the control channel's
    /// job, and it is already fast (an in-memory push, no disk touched). Before this, every
    /// single throttled push — including every isolate-style live drag tick — paid a
    /// synchronous file write before the frame it was answering could even finish, serialized
    /// behind the app's own one-write-at-a-time gate: on a fast or erratic drag that backlog
    /// visibly and audibly compounded into multi-second lag. Batching every rapid edit down to
    /// one write, timed to when the user has actually stopped, removes that disk round trip
    /// from the live-edit path entirely — the ordinary case (someone actively tuning a filter)
    /// now touches disk once they pause, not once per frame.
    ///
    /// The write itself happens on a dedicated background thread (spawned in [`Self::new`]),
    /// not on whatever thread calls this — so this call is a map insert and a channel send,
    /// both effectively free, and returns immediately regardless of the debounce window or
    /// however slow the eventual disk write turns out to be.
    ///
    /// **What this does not weaken.** `applied_hash`/`effective_endpoint_ids` read `pending`
    /// directly, so nothing that depends on "what was just applied" (the startup check's resume hash, the
    /// safe-state writer covering every live endpoint) can observe a gap just because the
    /// physical write hasn't happened yet — see both their own docs. The one real trade-off is
    /// an abrupt process kill inside the debounce window losing the last unsettled edit; a
    /// clean exit does not have to (see [`CageqApoBackend::flush_pending`]).
    fn queue_write(&self, id: &str, apo_config: &ApoConfig) {
        let text = Self::render_with_hash(apo_config);
        // Stamped with the epoch *now*, so a flush that happens after a later safe-state trip
        // can recognise this entry as pre-dating it — see `safe_epoch`'s own doc.
        let epoch = self.safe_epoch.load(std::sync::atomic::Ordering::SeqCst);
        self.pending.lock().unwrap().insert(id.to_string(), (epoch, text));
        // The receiver can only be gone if `self` itself is mid-drop; either way there is
        // nothing to do about a failed send here, and `Drop`'s own final flush (via the
        // channel disconnecting) covers the pending entry regardless.
        let _ = self.write_tx.send(());
    }

    /// Write out everything currently queued right now, synchronously, without waiting for
    /// [`WRITE_DEBOUNCE`] to elapse on its own. Two callers: tests (which need deterministic
    /// timing rather than a real sleep) and a clean app shutdown, so the very last edit before
    /// closing isn't left to a debounce window the process may not stay alive to finish.
    ///
    /// Reports the first failure encountered (matching the old, synchronous `write_config`'s
    /// contract as closely as a batch operation can), but does not stop at it — every other
    /// endpoint in the batch still gets its own attempt, and whichever ones fail (for any
    /// reason, including having been superseded by a safe-state trip since they were queued —
    /// see [`Self::safe_epoch`]) are put back into `pending` rather than silently dropped, so
    /// the next flush (debounced or explicit) retries them instead of losing the edit outright.
    pub fn flush_pending(&self) -> Result<(), ApoBackendError> {
        match flush(&self.config_dir, &self.pending, &self.safe_epoch, &self.disk_lock, true) {
            None => Ok(()),
            Some(e) => Err(e),
        }
    }

    fn write_config(&self, id: &str, apo_config: &ApoConfig) -> Result<(), ApoBackendError> {
        let path = config::config_path_in(&self.config_dir, id);
        write_atomic(&path, &Self::render_with_hash(apo_config))
    }

    /// Push a correction down the live control channel, if one is open.
    ///
    /// The endpoint's sample rate comes from the APO rather than being assumed: coefficients
    /// depend on it, and a correction computed for the wrong rate lands at the wrong
    /// frequencies while looking entirely healthy.
    ///
    /// A method (not a free function) so it can reach `self.slots` — see [`SlotAssignment`]'s
    /// own doc for why the ramp needs it: `Cascade::start_ramp` pairs `start[i]`/`target[i]`
    /// purely by array position, and reordering `cfg.bands` into a *stable* position — the same
    /// band keeping the same slot across an edit — has to happen here, before it is flattened
    /// into the raw coefficients the channel actually carries, because only here does a band
    /// still have the identity (kind/Fc/Q) needed to recognise it as "the same band" at all.
    ///
    /// `allow_crossfade` exists for exactly one caller — [`Self::write_safe_state`] passes
    /// `false` — because its target (`safe_state()`) is the mute, and only the plain path
    /// (`Cascade::apply_coeffs`) recognises it as one and lands it in the mute's own 10 ms fade.
    /// A crossfade would take its pre-roll and fade instead, and before the APO fixed crossfades
    /// to zero bands (2026-11-14) it did nothing to the running audio at all.
    fn push_live(
        &self,
        endpoint_id: &str,
        cfg: &ApoConfig,
        allow_crossfade: bool,
    ) -> Result<PushOutcome, ApoBackendError> {
        let Ok(channel) = ControlChannel::open(endpoint_id) else {
            return Ok(PushOutcome::NoChannel);
        };
        let Some(rate) = cageq_apo::control::sample_rate(channel.block()) else {
            return Err(ApoBackendError::NoSampleRate(endpoint_id.to_string()));
        };

        // Isolate is the one place `cfg.bands` is always exactly one `Bandpass` — see
        // `is_isolate_audition`'s own doc. A push that *crosses* that boundary (starting or
        // ending an isolate audition) is a wholesale replacement of the correction, which
        // `Cascade::start_ramp` cannot do safely: it pairs `start[i]`/`target[i]` purely by
        // slot. Bands fading toward `PASSTHROUGH` on one shared clock once summed into a real
        // spike (+22 dB on a real correction); ramping to each band's neutral twin fixed that
        // (`cageq-apo::dsp`'s `a_coefficient_ramp_no_longer_spikes_on_this_real_correction`),
        // but a swap to something unrelated is still a crossfade's job. `start_crossfade` does
        // that cleanly; an in-place edit (an isolate drag's own continuation, or an ordinary
        // tone edit, or an A/B slot switch — deliberately unaffected, see that test's own doc)
        // still wants the ramp, so this only fires on the actual boundary crossing.
        //
        // Entering/leaving isn't the only boundary, though: a drag that jumps far enough
        // between throttled pushes that `slot_reusable` refuses to reuse the sweep's own slot
        // (see its own doc — over an octave, or a big enough Q change) opens a *fresh* slot for
        // the new position and leaves the old one an independent fading gap — the exact same
        // "unrelated bands sharing one ramp clock" shape as the boundary case, just entirely
        // inside an isolate session (`is_isolate` stays `true` throughout, so that check alone
        // misses it). `isolate_boundary_crossed` covers both — driven by whether the isolate
        // band's *slot index itself* changed (`SlotAssignment::assign_isolate`), not by array
        // length: length alone missed the case where a drag swings back near an abandoned slot
        // (see that method's own doc for the real, reported bug this closes).
        let is_isolate = is_isolate_audition(&cfg.bands);
        let (assigned, crossfade) = {
            let mut slots = self.slots.lock().unwrap();
            let entry = slots.entry(endpoint_id.to_string()).or_default();
            // Re-read the engine's real layout whenever this assignment can no longer vouch for
            // it — see `engine_layout`'s own doc for how the two part ways.
            if entry.last_seq != Some(cageq_apo::control::sequence(channel.block())) {
                let file = config::load_from(&config::config_path_in(&self.config_dir, endpoint_id)).ok().flatten();
                entry.adopt(engine_layout(channel.block(), rate, cfg, file.as_ref()));
            }
            let was_isolate = entry.was_isolate;
            let prev_isolate_slot = entry.isolate_slot;
            let out = entry.assign(&cfg.bands);
            let isolate_slot_changed = entry.isolate_slot != prev_isolate_slot;
            let crossfade =
                allow_crossfade && isolate_boundary_crossed(was_isolate, is_isolate, isolate_slot_changed);
            entry.was_isolate = is_isolate;
            (out, crossfade)
        };
        // Every push *within* an active isolate sweep (not itself a boundary crossing) is a
        // plain `apply_coeffs` call, same as any other in-place edit — `Cascade::start_ramp`
        // handles the timing on its own (see its own doc): a request arriving within
        // `GESTURE_GAP_MS` of the last one truncates to the `RAMP_MS` floor automatically, no
        // signal needed from here to say "this one's part of a fast gesture." A narrow, high-Q
        // isolate bandpass moving even a little used to read as a huge change on the plain
        // ramp's distance-scaled duration, so real drags (ticking roughly every 70 ms) kept
        // landing 100-300 ms ramps that never finished before the next tick replaced them — the
        // coefficients spent the whole gesture chasing the pointer instead of tracking it
        // (measured directly: up to ~18x behind — see `cageq-apo::dsp`'s
        // `set_bands_tracks_the_pointer_closely_through_a_real_isolate_drag`, replaying a real
        // captured drag).
        let coeffs: Vec<RawCoeffs> = assigned
            .iter()
            .map(|slot| {
                let c = match slot {
                    Some(b) => dsp::coefficients_in(b, rate as f64, cfg.model),
                    // A slot whose band is gone this push — held here (not dropped from the
                    // array) so whatever is running in it fades to identity in place, the same
                    // "ramp toward PASSTHROUGH" `Cascade::start_ramp` already does when a
                    // correction merely gets *shorter*, just now happening mid-array instead of
                    // only at the tail.
                    None => dsp::Coeffs::PASSTHROUGH,
                };
                RawCoeffs { b0: c.b0, b1: c.b1, b2: c.b2, a1: c.a1, a2: c.a2 }
            })
            .collect();

        // The channel validates against the same limits the APO itself would, so a refusal here
        // means the correction was unsafe to run and the previous one is still in force — the
        // config file was written either way, which is the durable record of what the user
        // asked for, but the caller decides whether a refusal is worth surfacing (`apply_one`
        // does).
        let published = channel.publish(cfg.preamp_db, &coeffs, crossfade);
        // Then the engine's own verdict: the channel's checks see each filter alone, and only
        // the engine can say whether the chain as a whole is under its loudness ceiling. No
        // answer in time means nothing is flowing through it right now; that counts as applied,
        // as it did before verdicts were read, and the engine applies it once audio flows.
        let seq = cageq_apo::control::sequence(channel.block());
        let refused = !published
            || cageq_apo::control::await_verdict(channel.block(), seq, VERDICT_WAIT)
                == Some(cageq_apo::control::ACK_TOO_LOUD);
        // The stream restarted at another rate meanwhile: what was published is for the old one, and
        // the engine may already have dropped it (`adopt_block`). Once more, for the new rate.
        if cageq_apo::control::sample_rate(channel.block()) != Some(rate) {
            drop(channel);
            return self.push_live(endpoint_id, cfg, allow_crossfade);
        }
        // Vouch for the layout only if the engine took it; a refused push left the engine as it
        // was, which the next push then re-reads.
        if let Some(entry) = self.slots.lock().unwrap().get_mut(endpoint_id) {
            entry.last_seq = (!refused).then_some(seq);
        }
        Ok(if refused { PushOutcome::Refused } else { PushOutcome::Published })
    }
}

/// Flushes whatever is still queued when the backend goes away, so a clean app shutdown never
/// loses the last unsettled edit to [`WRITE_DEBOUNCE`]'s window — the background writer would
/// eventually catch it too (its own `Disconnected` arm does the same flush), but that thread
/// outliving process shutdown by even a few hundred ms is not something to rely on. Effectively
/// a no-op in the ordinary case and a safety net only if a `queue_write` call raced this one.
impl Drop for CageqApoBackend {
    fn drop(&mut self) {
        let _ = self.flush_pending();
    }
}

impl EqBackend for CageqApoBackend {
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            // No reload to collide with: coefficients are pushed into a running filter, so
            // there is no minimum spacing to respect (`cageq-config-writer`'s `EQAPO_MIN_WRITE_SPACING` doesn't apply).
            min_write_spacing: std::time::Duration::ZERO,
            // The APO ramps coefficients in place with filter state carried, paced to the size
            // of the change (`ramp_ms_for` in dsp.rs, not the fixed 8 ms this comment used to
            // say — that was the floor for a live-drag-sized nudge even then), which the core
            // cannot better from outside. So the core must NOT emulate a transition by writing
            // intermediate frames — that would be two transitions fighting.
            owns_transitions: true,
            // Nothing else writes these files; there is no shared config surface to collide
            // over, which is one of the things dropping the EqAPO dependency buys.
            manages_foreign_config: false,
            // The engine runs whatever coefficients it is handed (live) or computes them with
            // the model its config names (at load), so the warping-corrected model is ours to
            // offer here — unlike EqAPO, which designs its own RBJ filters from text.
            analog_matched: true,
        }
    }

    fn apply(&self, configs: &[DeviceConfig]) -> Result<String, BackendError> {
        fs::create_dir_all(&self.config_dir)
            .map_err(|e| ApoBackendError::Write { path: self.config_dir.clone(), source: e })
            .map_err(BackendError::backend)?;

        for cfg in configs {
            self.apply_one(cfg).map_err(BackendError::backend)?;
        }
        Ok(self.applied_hash())
    }

    fn write_safe_state(&self) -> Result<(), BackendError> {
        // Silences every endpoint CAGEq has a correction for — which is exactly the set it can
        // affect, so enumerating audio devices (which can fail) is not needed on a path that
        // has to be as close to infallible as possible. `endpoints_needing_safe_state`, not
        // `config_files`, so neither an endpoint whose very first correction is still sitting
        // in `pending` (never yet reached disk — see `queue_write`) nor one whose *only* live
        // push ever was an isolate audition (deliberately never written or queued at all —
        // see `is_isolate_filters`'s own doc, and that method's own doc) is missed just because
        // neither has a file yet; a fail-safe can arrive at any moment, including
        // immediately after a live edit or mid-isolate-drag.
        //
        // Bumped *before* touching anything else: every `queue_write` from here on stamps its
        // entry with the new epoch, and every entry already queued keeps the old one — which is
        // exactly the distinction the debounced flush needs (`flush_batch`) to refuse writing a
        // pre-trip edit over the safe state this call is about to write, however that edit's
        // queue and this trip happen to interleave in real time. `applied_hash` makes the same
        // check on the read side, so a stale entry lingering in `pending` afterwards (nothing
        // here removes it — the epoch alone is enough) cannot be mistaken for what is on disk
        // either.
        //
        // Under the disk lock (see `disk_lock`), so no flush is between its epoch check and its
        // write, or holding an entry it has drained but not written, while this runs.
        let safe = safe_state();
        // Both halves matter: the file makes the safe state survive a restart, and the live
        // push makes it take effect *now*, which is the entire point of a fail-safe.
        // Waiting for the next `LockForProcess` would be no fail-safe at all. Written directly
        // (not queued) — a fail-safe has to land now, not after a debounce window. Every
        // endpoint, whatever happens to one of them: a file that won't write is no reason to
        // leave the next endpoint playing, and its own live push is still worth making.
        let mut first_err = None;
        let ids = {
            let _disk = self.disk_lock.lock().unwrap();
            self.safe_epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let ids = self.endpoints_needing_safe_state();
            for id in &ids {
                if let Err(e) = self.write_config(id, &safe) {
                    first_err.get_or_insert(e);
                }
            }
            ids
        };
        // Outside the lock: each push waits for the engine's verdict.
        for id in &ids {
            // `allow_crossfade: false` — see `push_live`'s own doc: only the plain path lands
            // the mute in its own fast fade.
            let _ = self.push_live(id, &safe, false);
        }
        match first_err {
            None => Ok(()),
            Some(e) => Err(BackendError::backend(e)),
        }
    }

    fn startup_decision(&self, expected_hash: Option<&str>) -> Result<StartupDecision, BackendError> {
        let files = self.config_files();
        if files.is_empty() {
            return Ok(StartupDecision::FirstRun);
        }
        let actual = self.applied_hash();
        if expected_hash == Some(actual.as_str()) {
            return Ok(StartupDecision::ResumeTrusted);
        }
        // Every configured endpoint silenced means the shutdown was active at exit.
        // Checked by *content* rather than by a remembered hash, because the safe-state
        // writer deliberately does not update settings.json's resume hash — there would be
        // nothing to resume to if it did.
        let all_safe = files.iter().all(|p| {
            fs::read_to_string(p)
                .ok()
                .and_then(|t| config::parse(strip_hash_line(&t).as_str()).ok())
                .is_some_and(is_safe_state)
        });
        Ok(if all_safe {
            StartupDecision::SafeStateStillActive
        } else {
            StartupDecision::ExternallyModified
        })
    }

    fn drives_endpoint(&self, device_id: &str) -> bool {
        cageq_backend::endpoint_has_apo(device_id, &[CAGEQ_APO_CLSID])
    }

    fn location(&self) -> String {
        self.config_dir.display().to_string()
    }

    fn applied_text(&self) -> Option<String> {
        // Re-read from disk rather than returning what was rendered: this is the UI's
        // end-to-end proof that the write landed, so it has to observe the files.
        let mut out = String::new();
        for path in self.config_files() {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("?");
            let _ = writeln!(out, "# {name}");
            out.push_str(&fs::read_to_string(&path).unwrap_or_default());
            out.push('\n');
        }
        Some(out)
    }
}

// ---------------------------------------------------------------------------
// Free helpers — pure where possible, so the decisions are testable without a filesystem.
// ---------------------------------------------------------------------------

/// CAGEq's safe state: effective silence, no filters.
///
/// −120 dB rather than "no correction", because the neutral state of this APO is a
/// *passthrough* — full-volume audio. A safe state that removed the correction would make a
/// runaway louder, not quieter.
pub fn safe_state() -> ApoConfig {
    ApoConfig { preamp_db: -120.0, bands: Vec::new(), model: dsp::ResponseModel::Rbj }
}

fn is_safe_state(cfg: ApoConfig) -> bool {
    cfg.bands.is_empty() && cfg.preamp_db <= -119.9
}

/// Translate the neutral domain type into the APO's own. Expands any `Tilt` filter into
/// its ladder of shelves first (`cageq_backend::expand_tilts`) — the engine's own
/// `FilterKind` has no tilt of its own, by construction: see `expand_tilts`'s doc.
pub fn to_apo_config(cfg: &DeviceConfig) -> ApoConfig {
    ApoConfig {
        preamp_db: cfg.preamp_db,
        bands: cageq_backend::expand_tilts(&cfg.filters).iter().map(to_band).collect(),
        model: match cfg.model {
            cageq_backend::ResponseModel::Rbj => dsp::ResponseModel::Rbj,
            cageq_backend::ResponseModel::AnalogMatched => dsp::ResponseModel::AnalogMatched,
        },
    }
}

fn to_band(f: &Filter) -> Band {
    Band {
        kind: match f.kind {
            FilterType::Peaking => FilterKind::Peaking,
            FilterType::LowShelf => FilterKind::LowShelf,
            FilterType::HighShelf => FilterKind::HighShelf,
            FilterType::Bandpass => FilterKind::Bandpass,
            FilterType::HighPass => FilterKind::HighPass,
            FilterType::Tilt => unreachable!("expand_tilts runs before to_band is ever called"),
        },
        freq_hz: f.freq_hz,
        gain_db: f.gain_db,
        q: f.q,
    }
}

/// What happened when trying to push a correction down an endpoint's live control channel —
/// three states, not two: whoever calls `push_live` needs to tell "there was nothing to push
/// to" apart from "there was, and it said no," and a plain `bool` can't do that (see
/// `ApoBackendError::LivePushRefused`'s own doc for why the difference matters).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushOutcome {
    /// No stream is running on that endpoint — ordinary, not a problem; the config file is
    /// the whole job in this case.
    NoChannel,
    /// A channel was open and the correction was accepted.
    Published,
    /// A channel was open, but the correction was refused (see `control::publish`'s checks —
    /// too many bands, an unsafe/unstable coefficient, or an out-of-range preamp). The
    /// previous correction is still running; nothing was left half-applied.
    Refused,
}

/// Is `filters` the isolate audition — a bandpass-only substitute for the real correction,
/// used to hear one filter's region in isolation? Always bandpass sections only (the core's
/// `isolate_filters` cascade); anything else (an ordinary correction, a shelf/peaking band alone,
/// a bandpass alongside other bands) is not. Works over
/// `cageq_backend::Filter`/`FilterType` rather than the APO's own `Band`/`FilterKind` because
/// `apply_one` sees `cfg.filters` *before* `to_apo_config` converts it — a second copy rather
/// than a shared one, the same tradeoff [`band_key`]'s own doc already makes for this exact
/// pair of types.
fn is_isolate_filters(filters: &[Filter]) -> bool {
    !filters.is_empty() && filters.iter().all(|f| f.kind == FilterType::Bandpass)
}

/// Identity of a band for [`SlotAssignment`] — same reasoning as `cageq-core::morph::key()`
/// (same type, quantised centre and Q means "the same band" for matching purposes), a second
/// copy rather than a shared one because it works over `cageq_apo::dsp::Band`, not
/// `cageq_backend::Filter` — the two crates don't share a type, the same tradeoff already made
/// for e.g. the K-weighting constants duplicated across the sidecar/`morph.rs`/`biquad.ts`.
/// Quantised (not compared as raw floats) so a value that round-tripped through JSON/config text
/// can't fail to match itself by a float-formatting ULP.
fn band_key(b: &Band) -> (u8, i64, i64) {
    (kind_code(b.kind), (b.freq_hz * 1000.0).round() as i64, (b.q * 1000.0).round() as i64)
}

/// The kind half of [`band_key`].
fn kind_code(kind: FilterKind) -> u8 {
    match kind {
        FilterKind::LowShelf => 0,
        FilterKind::HighShelf => 1,
        FilterKind::Peaking => 2,
        FilterKind::Bandpass => 3,
        FilterKind::HighPass => 4,
    }
}

/// Is `bands` the isolate audition — a bandpass-only substitute for the real correction,
/// used to hear one filter's region in isolation? Always bandpass sections only (the core's
/// `isolate_filters` cascade); anything else (an ordinary correction, a shelf/peaking band alone,
/// a bandpass alongside other bands) is not.
fn is_isolate_audition(bands: &[Band]) -> bool {
    !bands.is_empty() && bands.iter().all(|b| b.kind == FilterKind::Bandpass)
}

/// Should *this* push cross the wire as a crossfade (see `cageq_apo::control::ControlBlock`'s
/// `crossfade` field doc) rather than a plain ramp?
///
/// Two independent triggers, both the same underlying problem: an old band and a new,
/// unrelated one ending up on *different* slots that fade toward/from `PASSTHROUGH` on
/// `Cascade`'s one shared ramp clock.
///
///  1. **Entering or leaving isolate** (`is_isolate != was_isolate`) — the obvious case: the
///     whole correction is replaced by (or restored from) a single bandpass.
///  2. **`isolate_slot_changed` while *staying* inside isolate** — less obvious, easy to miss: a
///     drag that jumps far enough between throttled pushes that [`slot_reusable`] refuses to
///     hand the sweep its own slot back (over an octave, or too big a Q change — see that
///     function's own doc), *or* one that swings back near an earlier, already-abandoned slot
///     (see [`SlotAssignment::assign_isolate`]'s own doc for the exact reported bug this
///     catches — array length alone missed it), lands the band on a genuinely different slot
///     index than it held a moment ago. `is_isolate` stays `true` on both sides of that push,
///     so trigger 1 alone would miss it entirely — this session never "left" isolate, it just
///     briefly ran two unrelated bandpasses on two different, clock-sharing slots.
fn isolate_boundary_crossed(was_isolate: bool, is_isolate: bool, isolate_slot_changed: bool) -> bool {
    is_isolate != was_isolate || (is_isolate && isolate_slot_changed)
}

/// How far a genuinely new band's centre may sit from a freed slot's last known centre before
/// [`SlotAssignment::assign`] will reuse that slot for it, rather than opening a fresh one.
///
/// The identity match above only fires on an exact `band_key` hit; everything else used to be
/// "any free slot, any new band" — but a slot's coefficients don't teleport, `Cascade::start_ramp`
/// interpolates straight from whatever was last there to the new target. Reusing a slot that
/// was e.g. a 100 Hz band for an unrelated 8 kHz one makes that interpolation sweep audibly
/// through every octave in between, which is a worse artefact than the "phasing" this whole
/// mechanism exists to avoid, not a fix for it. One octave either way: close enough that a
/// direct ramp is a reasonable description of what happened to that region of the spectrum,
/// far enough to still catch same-band Q/gain-only edits (which don't move `Fc` at all).
const MAX_REUSE_FC_RATIO: f64 = 2.0;

/// Same idea as [`MAX_REUSE_FC_RATIO`], for `Q`. A slot that held a broad, gentle band and one
/// about to hold a narrow, sharp one (or vice versa) are not "the same band" just because their
/// centres happen to land close together — interpolating raw coefficients between two very
/// different bandwidths is audibly its own shape change, the same "sweep through everything in
/// between" artefact the Fc gate exists to avoid, just along the other axis a biquad has. Wider
/// than the Fc ratio (bandwidth varies more than Fc does across ordinary same-band edits) so an
/// in-place Q drag still reclaims its own slot.
const MAX_REUSE_Q_RATIO: f64 = 4.0;

/// Is `old` — a freed slot's last known identity, or `None` if the slot has never held one —
/// close enough to `band` for [`SlotAssignment::assign`] to reuse that slot? A slot that never
/// held anything is always fair game: there is no live interpolation to sweep away from.
///
/// Three independent gates, all of which must pass: same **filter kind**, [`MAX_REUSE_FC_RATIO`]
/// on `Fc`, and [`MAX_REUSE_Q_RATIO`] on `Q`. The kind check matters even when Fc and Q both look
/// close: a shelf and a peaking/bandpass band don't share a response *shape*, so interpolating
/// their raw coefficients is meaningless regardless of how near their numbers land — this is
/// exactly what let the isolate sweep's narrow bandpass (always `Bandpass`, fixed `Q` — see
/// `SWEEP_Q` in `App.tsx`) reuse an existing shelf's freed slot whenever the sweep passed within
/// an octave of the shelf's own `Fc`, ramping straight from a shelf into a bandpass.
fn slot_reusable(old: &Option<(u8, i64, i64)>, band: &Band) -> bool {
    let Some((old_kind, old_freq_milli_hz, old_q_milli)) = old else { return true };
    let (kind, _, _) = band_key(band);
    if kind != *old_kind {
        return false;
    }
    let old_hz = *old_freq_milli_hz as f64 / 1000.0;
    if !(old_hz > 0.0 && band.freq_hz > 0.0) {
        return false;
    }
    let fc_ratio = (band.freq_hz / old_hz).max(old_hz / band.freq_hz);
    if fc_ratio > MAX_REUSE_FC_RATIO {
        return false;
    }
    let old_q = *old_q_milli as f64 / 1000.0;
    if !(old_q > 0.0 && band.q > 0.0) {
        return false;
    }
    let q_ratio = (band.q / old_q).max(old_q / band.q);
    q_ratio <= MAX_REUSE_Q_RATIO
}

/// Stable per-endpoint slot assignment for the live control channel.
///
/// `Cascade::start_ramp` (dsp.rs) pairs `start[i]`/`target[i]` purely by array position — it has
/// no notion of band identity at all, and cannot: the raw coefficients the control channel
/// carries don't encode Fc/Q/kind, only the finished biquad numbers. Left alone, that means an
/// edit that changes *which* bands are present — toggling one off, adding one, loading a preset
/// — silently reindexes every band after the change point: band N's old slot now holds whatever
/// band ended up at position N in the new list, and the ramp interpolates unrelated bands into
/// each other. Reported live as an audible "phasing" artefact on ordinary edits, not just a full
/// slot swap — the coefficient path has none of the protection `cageq-core::morph::lerp_bands`
/// already has for the EqAPO path (matching by identity before interpolating).
///
/// This fixes it upstream of `Cascade` rather than inside it: identity only exists here, where
/// `cfg.bands` is still symbolic, so the reordering has to happen before it's ever flattened
/// into raw coefficients — see `push_live`'s own doc. A slot whose band was dropped is
/// represented as an explicit `None` (which `push_live` turns into `Coeffs::PASSTHROUGH`) if
/// something *later* in the array is still live, exactly the same "fade toward identity"
/// `start_ramp` already does for a correction that merely gets shorter — this only extends
/// where in the array that can happen, from "the tail" to "anywhere". (`Cascade` itself needed
/// no changes for *this* — reordering upstream is enough. Its later `start_crossfade` addition,
/// for the isolate boundary specifically, is a separate mechanism `push_live` reaches for
/// on top of this reordering, not a change to it.)
///
/// A freed slot isn't fair game for just *any* new band, either — see [`slot_reusable`]. So a
/// slot's remembered identity survives rounds where nothing reused it (it stays fading toward
/// passthrough, untouched), rather than being wiped back to "empty" the moment its own band
/// drops; only [`MAX_BANDS`](dsp::MAX_BANDS)-headroom pays for that, not correctness.
#[derive(Debug, Default)]
struct SlotAssignment {
    /// Index i is the identity last assigned to that slot — kept even once that band is gone
    /// and the slot is fading toward passthrough, so a later unrelated band can't silently
    /// inherit its in-flight ramp (see [`slot_reusable`]). `None` only for a slot that has
    /// never held a band at all.
    slots: Vec<Option<(u8, i64, i64)>>,
    /// Whether the *previous* push to this endpoint was the isolate audition (`cfg.bands`
    /// was bandpass sections only) — `push_live` compares this against the current push to
    /// decide whether the boundary is being crossed (crossfade) or not (plain ramp, as ever).
    was_isolate: bool,
    /// The first slot of the block holding the isolate audition's sections as of the
    /// *previous* push, if any — see [`Self::assign_isolate`]'s own doc for why this needs to be
    /// tracked explicitly rather than left to the generic search in [`Self::assign`].
    isolate_slot: Option<usize>,
    /// The control block's sequence number right after this assignment's last successful
    /// publish — the proof that `slots` still describes what the engine runs. Anything else
    /// (`None` in a fresh app session, or a block another instance or session has moved since)
    /// means the layout must be re-read from the engine first: see [`engine_layout`].
    last_seq: Option<u32>,
}

/// Identity of a slot the engine runs but no band this session knows about produced — kept
/// occupied (never [`slot_reusable`], since no real kind code matches it) so it fades out in
/// place instead of being ramped into an unrelated band.
const FOREIGN_SLOT: (u8, i64, i64) = (u8::MAX, 0, 0);

impl SlotAssignment {
    /// Take `layout` — the engine's actual slot occupancy, from [`engine_layout`] — as the
    /// starting point, forgetting whatever this assignment believed before.
    fn adopt(&mut self, mut layout: Vec<Option<(u8, i64, i64)>>) {
        while layout.last().is_some_and(Option::is_none) {
            layout.pop();
        }
        let bandpass = kind_code(FilterKind::Bandpass);
        let isolate = !layout.is_empty() && layout.iter().all(|s| matches!(s, Some((kind, _, _)) if *kind == bandpass));
        self.was_isolate = isolate;
        self.isolate_slot = if isolate { Some(0) } else { None };
        self.slots = layout;
    }

    /// Reorders `bands` into slot order — the isolate audition (bandpass sections only) is
    /// handled separately by [`Self::assign_isolate`]; this is the general path
    /// for everything else. A band whose identity matches a previous slot stays in that exact
    /// slot. Everything else (genuinely new, or a duplicate identity beyond the first match —
    /// rare, and not worth more bookkeeping to handle perfectly) reuses the lowest slot that is
    /// both free *and* [`slot_reusable`] with its last occupant, or opens a fresh one past the
    /// end if none qualifies. Trailing frees are trimmed (the existing count-shrink behaviour
    /// already covers those); a freed slot with something later still live stays as an explicit
    /// gap — and keeps remembering what it held, so it stays off-limits to a distant band for
    /// as long as it takes something close enough to come reclaim it.
    fn assign<'a>(&mut self, bands: &'a [Band]) -> Vec<Option<&'a Band>> {
        if is_isolate_audition(bands) {
            return self.assign_isolate(bands);
        }
        // An ordinary push always ends any isolate session's slot tracking — a *later* isolate
        // press starts fresh rather than risking a stale index into a `self.slots` the generic
        // path below is about to reshuffle for reasons that have nothing to do with isolate.
        self.isolate_slot = None;

        let mut out: Vec<Option<&Band>> = vec![None; self.slots.len()];
        let mut used = vec![false; bands.len()];

        for (i, slot) in self.slots.iter().enumerate() {
            let Some(key) = slot else { continue };
            if let Some(j) = bands.iter().position(|b| band_key(b) == *key)
                && !used[j]
            {
                out[i] = Some(&bands[j]);
                used[j] = true;
            }
        }
        for (j, band) in bands.iter().enumerate() {
            if used[j] {
                continue;
            }
            let reuse_at = out
                .iter()
                .zip(self.slots.iter())
                .position(|(occupant, old)| occupant.is_none() && slot_reusable(old, band));
            match reuse_at {
                Some(i) => out[i] = Some(band),
                None => out.push(Some(band)),
            }
        }
        while out.last().is_some_and(Option::is_none) {
            out.pop();
        }

        // A slot nobody claimed this round keeps whatever identity it last remembered (still
        // fading, still off-limits to a distant band) instead of being wiped to "never used" —
        // only a slot that actually got a new occupant updates its memory.
        self.slots.resize(out.len(), None);
        for (i, occupant) in out.iter().enumerate() {
            if let Some(band) = occupant {
                self.slots[i] = Some(band_key(band));
            }
        }
        out
    }

    /// The isolate half of [`Self::assign`], kept separate because isolate's invariant is
    /// different from an ordinary correction's: there is always at most **one** live isolate
    /// audition, a contiguous block of bandpass sections, and a later push must always retarget
    /// the *same* block the previous one landed in (if every slot in it is still
    /// [`slot_reusable`] compatible) — never fall back to the generic "any matching slot, lowest
    /// index wins" search in [`Self::assign`]. The block moves as a whole: its sections are one
    /// filter, and sections drifting into different slots would ramp independently.
    ///
    /// **The bug this fixes, reported live**: a drag that swings back near an *earlier*,
    /// already-abandoned isolate position (having jumped elsewhere in between, opening a fresh
    /// slot each time it did) could have that generic search reclaim the OLD, abandoned slot —
    /// it still matches by Fc/Q, and sits at a lower index than the band's true current slot —
    /// instead of retargeting where the band actually, audibly is right now. `Cascade` then
    /// ramps the old, stale, already-mid-decay slot's coefficients toward the new target while
    /// the band's real current slot silently starts fading to `PASSTHROUGH` at a *different*
    /// index — an unpredictable jump, worse because it went unnoticed at the slot-assignment
    /// level: the array can *shrink* when this happens (the true current slot becomes the new
    /// trailing gap and gets trimmed), which the old array-length-based crossfade check
    /// (`out.len() > slots_before`) read as "nothing new happened" — the opposite of the truth.
    /// Reported as happening at "medium" drag speed, in either direction: exactly what it takes
    /// to leave several abandoned slots behind (each big-enough jump opens one) and then swing
    /// back near one of them, rather than either settling immediately (slow) or never revisiting
    /// old territory at all (one continuous fast sweep).
    ///
    /// Explicitly never searches for a *match* beyond the tracked block: the audition either
    /// retargets its own block (a plain ramp) or moves. And when it moves, it takes the lowest
    /// block clear of its current one, rather than opening a fresh one past the end. That is safe because
    /// a move is always a crossfade (`isolate_boundary_crossed` sees the slot change): the new
    /// array plays on the cascade's secondary bank, reset fresh, and replaces the primary bank
    /// wholesale when it lands (`Cascade::promote_secondary`), so whatever an earlier slot was
    /// fading toward never reaches the band. It matters because appending grew the array by one
    /// per far jump and nothing trimmed the gaps in between — a long, wild sweep in one press
    /// passed `MAX_BANDS` and the control channel refused the push (reported live: "the
    /// correction ... was refused by CAGEq's own engine" while dragging the frequency finder).
    fn assign_isolate<'a>(&mut self, bands: &'a [Band]) -> Vec<Option<&'a Band>> {
        let n = bands.len();
        let mut out: Vec<Option<&Band>> = vec![None; self.slots.len()];

        let reuse_at = self.isolate_slot.filter(|&s| {
            s + n <= self.slots.len() && bands.iter().enumerate().all(|(k, b)| slot_reusable(&self.slots[s + k], b))
        });
        // Moving: block 0, or right after it when block 0 is where the audition is now.
        let at = reuse_at.unwrap_or_else(|| if self.isolate_slot == Some(0) { n } else { 0 });
        if at + n > out.len() {
            out.resize(at + n, None);
        }
        for (k, b) in bands.iter().enumerate() {
            out[at + k] = Some(b);
        }
        while out.last().is_some_and(Option::is_none) {
            out.pop();
        }

        self.slots.resize(out.len(), None);
        for (i, occupant) in out.iter().enumerate() {
            if let Some(b) = occupant {
                self.slots[i] = Some(band_key(b));
            }
        }
        self.isolate_slot = Some(at);
        out
    }
}

/// What the engine on the other end of `block` is actually running, slot by slot, as
/// [`SlotAssignment`] identities.
///
/// **Why this is needed.** `Cascade::start_ramp` pairs old and new coefficients by slot, so a
/// push is only smooth if the backend's assignment matches the engine's real layout. Within one
/// app session that holds by construction. But the assignment lives in the app process and the
/// engine in audiodg, and the two can part ways: the app starts while the engine already runs a
/// layout from an earlier session or from its config file (or starts while nothing plays, so
/// its first push finds no channel and records nothing), or a stream restarts mid-session and
/// the engine reloads its file. The first push afterwards was then assigned from scratch, every
/// band after a toggled one landed in its neighbour's slot, and the ramp blended unrelated bands
/// into each other (reported live: "the first toggle after starting the app has artefacts,
/// later ones don't").
///
/// There are exactly two possibilities, and the block says which:
///
///   * **A valid published block** — the engine runs those coefficients (an instance re-locking
///     onto an existing block adopts them too). Each slot is identified by matching its
///     coefficients exactly against the bands this push and the config file describe, computed
///     the same way; a slot nothing matches is [`FOREIGN_SLOT`].
///   * **A fresh, never-published block** — the engine runs its config file, bands in file order.
pub(crate) fn engine_layout(
    block: &cageq_apo::control::ControlBlock,
    rate: u32,
    cfg: &ApoConfig,
    file: Option<&ApoConfig>,
) -> Vec<Option<(u8, i64, i64)>> {
    use cageq_apo::control::{try_read, ReadOutcome, Snapshot};
    let mut snap = Snapshot::default();
    if !matches!(try_read(block, &mut snap), ReadOutcome::Updated(_)) {
        return file.map(|f| f.bands.iter().map(|b| Some(band_key(b))).collect()).unwrap_or_default();
    }
    let known: Vec<(Band, dsp::Coeffs)> = std::iter::once(cfg)
        .chain(file)
        .flat_map(|c| c.bands.iter().map(move |b| (*b, dsp::coefficients_in(b, rate as f64, c.model))))
        .collect();
    snap.coeffs[..snap.band_count]
        .iter()
        .map(|c| {
            if *c == dsp::Coeffs::PASSTHROUGH {
                return None;
            }
            Some(known.iter().find(|(_, k)| k == c).map_or(FOREIGN_SLOT, |(b, _)| band_key(b)))
        })
        .collect()
}

/// Drop the hash marker so the remainder is exactly what was hashed.
fn strip_hash_line(text: &str) -> String {
    text.lines()
        .filter(|l| !l.trim_start().starts_with(HASH_PREFIX))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

fn short_hex(digest: &[u8]) -> String {
    let mut s = String::with_capacity(8);
    for b in &digest[..4] {
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// Write via a temp file and rename, so a crash mid-write cannot leave a half-written
/// correction for the APO to parse — it would be refused wholesale, but a torn file that
/// happened to parse would be worse.
fn write_atomic(path: &Path, text: &str) -> Result<(), ApoBackendError> {
    let tmp = path.with_extension("cfg.tmp");
    let fail = |source| ApoBackendError::Write { path: path.to_path_buf(), source };
    fs::write(&tmp, text.as_bytes()).map_err(fail)?;
    fs::rename(&tmp, path).map_err(fail)
}

/// Take everything currently queued in one atomic step, leaving `pending` empty. Used by both
/// the background writer (on its debounce timeout) and [`CageqApoBackend::flush_pending`] — the
/// mutex means only one of them can ever actually drain a given entry, so the two can race each
/// other harmlessly (whichever gets there first does the work; the other finds nothing left)
/// rather than double-writing or losing one.
fn drain(pending: &std::sync::Mutex<PendingMap>) -> Vec<PendingWrite> {
    pending.lock().unwrap().drain().collect()
}

/// Put entries back into `pending` for the next flush to retry — used after a batch comes back
/// with genuine I/O failures (see [`flush_batch`]). `or_insert`, not a blind overwrite: a fresh
/// `queue_write` for the same id may have landed *while* this batch was in flight, and that
/// newer content must win over the stale content that just failed to write, not be clobbered by
/// it.
fn requeue(pending: &std::sync::Mutex<PendingMap>, failed: Vec<PendingWrite>) {
    if failed.is_empty() {
        return;
    }
    let mut p = pending.lock().unwrap();
    for (id, entry) in failed {
        p.entry(id).or_insert(entry);
    }
}

/// Write every `(endpoint id, (epoch, rendered text))` pair to its config file — except an
/// entry stamped with an epoch older than `current_epoch`, which is dropped **silently, not as
/// a failure**: it was legitimately superseded by a safe-state trip since it was queued (see
/// [`CageqApoBackend::safe_epoch`]'s own doc), and writing it now would undo the safe state that
/// trip just wrote.
///
/// Continues past a genuine write failure rather than stopping at the first one — a transient
/// failure for one endpoint (an antivirus scan holding the file, say) must not also block every
/// other endpoint's write. Failed entries are returned for the caller to [`requeue`] rather than
/// losing them outright; the first failure's error is returned too, so at least one still
/// surfaces somewhere instead of vanishing into a background thread with nothing watching it.
fn flush_batch(
    config_dir: &Path,
    current_epoch: u64,
    batch: Vec<PendingWrite>,
) -> (Vec<PendingWrite>, Option<ApoBackendError>) {
    let mut failed = Vec::new();
    let mut first_err = None;
    for (id, (epoch, text)) in batch {
        if epoch < current_epoch {
            continue;
        }
        if let Err(e) = write_atomic(&config::config_path_in(config_dir, &id), &text) {
            eprintln!("[cageq-apo-backend] failed to write config for {id}: {e}");
            if first_err.is_none() {
                first_err = Some(e);
            }
            failed.push((id, (epoch, text)));
        }
    }
    (failed, first_err)
}

/// Drain `pending` and write it, all under `disk_lock` (see [`CageqApoBackend::disk_lock`]), with
/// the epoch read inside it too. Failures go back into `pending` when `requeue_failed`, for the
/// next flush to retry; the first one is returned.
fn flush(
    config_dir: &Path,
    pending: &std::sync::Mutex<PendingMap>,
    safe_epoch: &std::sync::atomic::AtomicU64,
    disk_lock: &std::sync::Mutex<()>,
    requeue_failed: bool,
) -> Option<ApoBackendError> {
    let (failed, first_err) = {
        let _disk = disk_lock.lock().unwrap();
        let epoch = safe_epoch.load(std::sync::atomic::Ordering::SeqCst);
        flush_batch(config_dir, epoch, drain(pending))
    };
    if requeue_failed {
        requeue(pending, failed);
    }
    first_err
}

/// The debounced writer itself: sleeps between pokes from [`CageqApoBackend::queue_write`], and
/// only actually touches disk once [`WRITE_DEBOUNCE`] has passed with no new poke — see that
/// method's own doc for why deferring at all is worth doing. One thread per `CageqApoBackend`,
/// spawned in [`CageqApoBackend::new`]; torn down (after one final flush) when `write_tx` is
/// dropped alongside the backend.
fn spawn_debounced_writer(
    config_dir: PathBuf,
    pending: std::sync::Arc<std::sync::Mutex<PendingMap>>,
    safe_epoch: std::sync::Arc<std::sync::atomic::AtomicU64>,
    disk_lock: std::sync::Arc<std::sync::Mutex<()>>,
    rx: std::sync::mpsc::Receiver<()>,
) {
    std::thread::spawn(move || loop {
        match rx.recv_timeout(WRITE_DEBOUNCE) {
            // Fresh activity. Nothing to do but loop back into `recv_timeout` — restarting the
            // debounce window is *implicit* in calling it again from here rather than from a
            // remembered deadline.
            Ok(()) => continue,
            // Quiet for the full window: whatever is queued has settled — write it.
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                let _ = flush(&config_dir, &pending, &safe_epoch, &disk_lock, true);
            }
            // The backend was dropped. Its `Drop` impl already flushed synchronously before
            // `write_tx` went away, so this is very likely a no-op — but if a `queue_write`
            // call raced the drop, this is the last chance to catch what it queued.
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                // Nothing will ever read `pending` again after this, so a failure here (unlike
                // the timeout arm above) has no next attempt to be requeued for — this really
                // is the last chance.
                let _ = flush(&config_dir, &pending, &safe_epoch, &disk_lock, false);
                return;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const EP: &str = "{6cafe423-cde5-4ec1-a1e2-e3fcec778349}";
    const EP2: &str = "{11112222-3333-4444-5555-666677778888}";
    // Own ids for the live-channel tests below: `ControlChannel::create` opens a machine-wide
    // `Global\` named section keyed by endpoint id, and tests run on separate threads within
    // the same process — reusing EP/EP2 here would race whichever other test runs alongside.
    const EP_LIVE_REFUSED: &str = "{99990001-0001-0001-0001-000000000001}";
    const EP_LIVE_OK: &str = "{99990002-0002-0002-0002-000000000002}";
    const EP_LIVE_ISOLATE_ONLY: &str = "{99990003-0003-0003-0003-000000000003}";
    const EP_LIVE_TOO_LOUD: &str = "{99990004-0004-0004-0004-000000000004}";

    /// A private directory per test, so these never touch the machine's real corrections.
    fn temp_backend(tag: &str) -> (CageqApoBackend, PathBuf) {
        let dir = std::env::temp_dir()
            .join(format!("cageq-apo-backend-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        (CageqApoBackend::new(&dir), dir)
    }

    fn device(id: &str, preamp: f64) -> DeviceConfig {
        DeviceConfig {
            model: Default::default(),
            device: id.to_string(),
            preamp_db: preamp,
            filters: vec![
                Filter { kind: FilterType::Peaking, freq_hz: 105.0, gain_db: 6.0, q: 0.7 },
                Filter { kind: FilterType::HighShelf, freq_hz: 8000.0, gain_db: -3.0, q: 0.7 },
            ],
        }
    }

    /// The end-to-end contract that matters: what this backend writes, the APO's own parser
    /// accepts, and it describes the correction that was asked for. These are the two halves
    /// of one feature living in separate processes, so a round trip through the real parser
    /// is the only thing that proves they agree.
    #[test]
    fn what_the_backend_writes_the_apo_can_read_back() {
        let (backend, dir) = temp_backend("roundtrip");
        backend.apply(&[device(EP, -9.5)]).unwrap();
        backend.flush_pending().unwrap(); // the write is debounced; force it to land now

        let path = config::config_path_in(&dir, EP);
        let text = fs::read_to_string(&path).expect("config file should exist");
        let parsed = config::parse(&text).expect("the APO's own parser must accept it");

        assert_eq!(parsed.preamp_db, -9.5);
        assert_eq!(parsed.bands.len(), 2);
        assert_eq!(parsed.bands[0].freq_hz, 105.0);
        assert_eq!(parsed.bands[0].gain_db, 6.0);
        assert_eq!(parsed.bands[1].kind, FilterKind::HighShelf);
    }

    /// The warping-corrected model is part of the correction, so it must survive the round
    /// trip to the APO's own parser (as a v2 file), give a different integrity hash from the
    /// same bands in RBJ — they sound different — and resume trusted from its own hash.
    #[test]
    fn the_analog_matched_model_is_persisted_and_hashed() {
        let (backend, dir) = temp_backend("model");
        let rbj_hash = backend.apply(&[device(EP, -6.0)]).unwrap();
        let matched = DeviceConfig { model: cageq_backend::ResponseModel::AnalogMatched, ..device(EP, -6.0) };
        let matched_hash = backend.apply(&[matched]).unwrap();
        backend.flush_pending().unwrap();

        let text = fs::read_to_string(config::config_path_in(&dir, EP)).unwrap();
        let parsed = config::parse(&text).expect("the APO's own parser must accept a v2 file");
        assert_eq!(parsed.model, dsp::ResponseModel::AnalogMatched);
        assert_eq!(parsed.bands.len(), 2);
        assert_ne!(rbj_hash, matched_hash, "same bands, different model, must not hash alike");
        assert_eq!(backend.startup_decision(Some(&matched_hash)).unwrap(), StartupDecision::ResumeTrusted);
    }

    /// The generalised version of the isolate fix: it was never really about isolate
    /// specifically — *any* rapid sequence of live edits used to pay a synchronous file write
    /// per push. An ordinary (non-isolate) `apply` must not touch disk immediately either; only
    /// once it settles (`flush_pending`, standing in for the real debounce window landing on
    /// its own) should the file actually appear.
    #[test]
    fn an_ordinary_apply_does_not_write_the_file_before_it_settles() {
        let (backend, dir) = temp_backend("ordinary-debounced");
        backend.apply(&[device(EP, -6.0)]).unwrap();

        assert!(
            !config::config_path_in(&dir, EP).exists(),
            "the write must not have landed yet — it should still be debounced"
        );

        backend.flush_pending().unwrap();
        assert!(
            config::config_path_in(&dir, EP).exists(),
            "once settled (flushed), the write must actually land"
        );
    }

    /// The safety-critical half of the same change: a safe-state write can land at any moment,
    /// including the instant after a live edit whose write hasn't reached disk yet — even, for
    /// a brand-new endpoint, before it has ever had a file at all. `write_safe_state` must still
    /// cover it, not just whatever `config_files` (disk only) happens to already show.
    #[test]
    fn write_safe_state_covers_an_endpoint_whose_write_is_still_only_pending() {
        let (backend, dir) = temp_backend("safe-covers-pending");
        backend.apply(&[device(EP, -6.0)]).unwrap();
        assert!(
            !config::config_path_in(&dir, EP).exists(),
            "sanity check: the write really hasn't landed yet"
        );

        backend.write_safe_state().unwrap();

        let text = fs::read_to_string(config::config_path_in(&dir, EP))
            .expect("write_safe_state must cover a pending-only endpoint, not just files on disk");
        let parsed = config::parse(&text).expect("safe state must still parse");
        assert!(parsed.bands.is_empty(), "safe state should carry no filters");
        assert_eq!(parsed.preamp_db, -120.0, "safe state must silence, not neutralise");
    }

    /// The bug this guards: an endpoint whose very *first* live push was an isolate
    /// audition never enters `pending` at all (isolate is deliberately live-only — see
    /// `is_isolate_filters`'s own doc) and has no file either, so `effective_endpoint_ids`
    /// alone would never see it — even though audio is genuinely running the boosted narrow
    /// bandpass on that endpoint right now (hence a real live channel, like the other
    /// live-channel tests in this file — `self.slots` is only ever populated once `push_live`
    /// gets far enough to reach it, which needs a channel to actually be open). A safe-state write
    /// landing at that moment must still silence it.
    #[test]
    fn write_safe_state_covers_an_endpoint_whose_only_push_was_isolate() {
        let (backend, dir) = temp_backend("safe-covers-isolate-only");
        let Some(channel) = ControlChannel::create(EP_LIVE_ISOLATE_ONLY) else {
            eprintln!("skipping: could not create a Global\\ section (needs SeCreateGlobalPrivilege)");
            return;
        };
        cageq_apo::control::set_sample_rate(channel.block(), 48_000);

        let isolate = DeviceConfig {
            model: Default::default(),
            device: EP_LIVE_ISOLATE_ONLY.to_string(),
            preamp_db: 0.0,
            filters: vec![Filter { kind: FilterType::Bandpass, freq_hz: 31.0, gain_db: 0.0, q: 8.0 }],
        };
        backend.apply(&[isolate]).unwrap();
        assert!(
            !config::config_path_in(&dir, EP_LIVE_ISOLATE_ONLY).exists(),
            "sanity check: isolate must not have written or queued anything"
        );

        backend.write_safe_state().unwrap();

        let text = fs::read_to_string(config::config_path_in(&dir, EP_LIVE_ISOLATE_ONLY)).expect(
            "write_safe_state must cover an endpoint whose only push was isolate, not just \
             endpoints that already had a file-worthy correction",
        );
        let parsed = config::parse(&text).expect("safe state must still parse");
        assert!(parsed.bands.is_empty(), "safe state should carry no filters");
        assert_eq!(parsed.preamp_db, -120.0, "safe state must silence, not neutralise");
    }

    /// **The bug this guards**: a live edit racing a safe-state write must never let its (now
    /// stale, pre-failure) content overwrite the safe state a moment later, once the debounced
    /// writer finally gets to it. `write_safe_state` deliberately does not clear `pending` — the
    /// epoch stamp alone (`safe_epoch`) must be enough to keep a stale entry from ever landing.
    #[test]
    fn write_safe_state_wins_over_a_stale_pending_write_even_if_one_lingers() {
        let (backend, dir) = temp_backend("safe-beats-stale-pending");
        // Queued but not yet flushed — this is the race: a live edit already in flight when the
        // fail-safe fires.
        backend.apply(&[device(EP, -6.0)]).unwrap();

        backend.write_safe_state().unwrap();
        // The stale entry is still sitting in `pending` — nothing removed it. If the epoch
        // guard did not exist, this flush would overwrite the safe state just written above.
        assert!(backend.pending.lock().unwrap().contains_key(EP), "sanity check: the stale entry must still be queued");
        backend.flush_pending().unwrap();

        let text = fs::read_to_string(config::config_path_in(&dir, EP)).unwrap();
        let parsed = config::parse(&text).expect("must still parse");
        assert!(parsed.bands.is_empty(), "the stale pending write must not have overwritten the safe state");
        assert_eq!(parsed.preamp_db, -120.0, "the safe state must survive the stale write");
    }

    /// The pure mechanism behind the test above, isolated: `flush_batch` must silently skip
    /// (not write, not report as a failure) any entry stamped with an epoch older than the
    /// current one, and must still write everything stamped at or after it.
    #[test]
    fn flush_batch_skips_entries_older_than_the_current_epoch() {
        let dir = std::env::temp_dir()
            .join(format!("cageq-apo-backend-{}-flush-batch-epoch", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let batch = vec![
            ("stale-id".to_string(), (0u64, "stale content".to_string())),
            ("fresh-id".to_string(), (5u64, "fresh content".to_string())),
        ];
        let (failed, err) = flush_batch(&dir, 5, batch);
        assert!(failed.is_empty(), "neither entry should count as a *failure*");
        assert!(err.is_none());
        assert!(!dir.join("stale-id.cfg").exists(), "an epoch-stale entry must not be written");
        assert!(dir.join("fresh-id.cfg").exists(), "a current-epoch entry must still be written");
    }

    /// **The bug this guards**: before this, a write that failed (a transient disk/AV issue,
    /// say) was silently dropped — `queue_write` cannot fail at all, and the old
    /// `write_config`'s `Result` no longer reaches anyone once the write is debounced. A failed
    /// entry must be put back into `pending` so the next flush retries it, not lost outright.
    #[test]
    fn a_failed_write_is_requeued_not_lost() {
        let (backend, dir) = temp_backend("failed-write-requeue");
        backend.apply(&[device(EP, -6.0)]).unwrap();

        // Sabotage the write: put a directory exactly where `write_atomic`'s own temp file
        // needs to go, so `fs::write` fails predictably.
        let tmp_path = config::config_path_in(&dir, EP).with_extension("cfg.tmp");
        fs::create_dir_all(&tmp_path).unwrap();

        assert!(backend.flush_pending().is_err(), "the write must fail while the tmp path is a directory");
        assert!(
            backend.pending.lock().unwrap().contains_key(EP),
            "a failed write must be requeued, not lost"
        );

        // Clear the obstruction and retry: the requeued entry must actually land.
        fs::remove_dir(&tmp_path).unwrap();
        backend.flush_pending().unwrap();
        assert!(
            config::config_path_in(&dir, EP).exists(),
            "the requeued write must succeed once retried"
        );
    }

    /// The bug this guards: every isolate drag tick used to pay a synchronous file write
    /// before the live push even started, serialized behind the app's own one-write-at-a-time
    /// gate — compounding into multi-second lag on a fast drag. The isolate audition
    /// (always exactly one `Bandpass`, see `FilterKind::Bandpass`'s own doc) must never touch
    /// the config file at all, live channel or not.
    #[test]
    fn the_isolate_audition_never_writes_the_config_file() {
        let (backend, dir) = temp_backend("isolate-no-write");
        let isolate = DeviceConfig {
            model: Default::default(),
            device: EP.to_string(),
            preamp_db: 0.0,
            filters: vec![Filter { kind: FilterType::Bandpass, freq_hz: 31.0, gain_db: 0.0, q: 8.0 }],
        };
        backend.apply(&[isolate]).unwrap();

        assert!(
            !config::config_path_in(&dir, EP).exists(),
            "an isolate-only apply must never create the config file"
        );
    }

    /// The other half of the same guard: an isolate apply must not silently *stop* writing an
    /// endpoint's real, already-persisted correction — only the isolate push itself is
    /// live-only, an ordinary apply right after it must still behave exactly as before.
    #[test]
    fn an_ordinary_apply_after_an_isolate_one_still_writes_the_file() {
        let (backend, dir) = temp_backend("isolate-then-ordinary");
        let isolate = DeviceConfig {
            model: Default::default(),
            device: EP.to_string(),
            preamp_db: 0.0,
            filters: vec![Filter { kind: FilterType::Bandpass, freq_hz: 31.0, gain_db: 0.0, q: 8.0 }],
        };
        backend.apply(&[isolate]).unwrap();
        backend.apply(&[device(EP, -6.0)]).unwrap();
        backend.flush_pending().unwrap(); // the write is debounced; force it to land now

        let text = fs::read_to_string(config::config_path_in(&dir, EP))
            .expect("the real correction must be written once isolate ends");
        let parsed = config::parse(&text).expect("the APO's own parser must accept it");
        assert_eq!(parsed.bands.len(), 2, "the real two-band correction, not the isolate bandpass");
    }

    /// The device id is normalised, so a bare GUID and a braced one address one endpoint
    /// rather than quietly producing two corrections that fight each other.
    #[test]
    fn endpoint_ids_are_normalised_and_bad_ones_refused() {
        let (backend, dir) = temp_backend("ids");
        backend.apply(&[device("6CAFE423-CDE5-4EC1-A1E2-E3FCEC778349", -3.0)]).unwrap();
        backend.flush_pending().unwrap(); // the write is debounced; force it to land now
        assert!(config::config_path_in(&dir, EP).exists(), "should have normalised to {EP}");
        assert_eq!(backend.config_files().len(), 1);

        assert!(backend.apply(&[device("not-a-guid", 0.0)]).is_err());
    }

    /// Startup integrity, across all four verdicts.
    #[test]
    fn startup_decisions_reflect_what_is_actually_applied() {
        let (backend, _dir) = temp_backend("startup");
        assert_eq!(backend.startup_decision(None).unwrap(), StartupDecision::FirstRun);

        let hash = backend.apply(&[device(EP, -6.0)]).unwrap();
        backend.flush_pending().unwrap(); // the write is debounced; force it to land now
        assert_eq!(
            backend.startup_decision(Some(&hash)).unwrap(),
            StartupDecision::ResumeTrusted,
        );

        // Something else changed the correction.
        assert_eq!(
            backend.startup_decision(Some("deadbeef")).unwrap(),
            StartupDecision::ExternallyModified,
        );

        // A fail-safe silenced things and the app never got to write a resume hash.
        backend.write_safe_state().unwrap();
        assert_eq!(
            backend.startup_decision(Some(&hash)).unwrap(),
            StartupDecision::SafeStateStillActive,
        );
    }

    /// **The safe state must be silence, not the absence of a correction.**
    ///
    /// This APO's neutral state is a passthrough — full-volume audio. Deleting the config
    /// would therefore make a runaway *louder*, which is the opposite of a fail-safe. It has
    /// to write an actively silencing correction instead, and that file must still be one the
    /// APO will accept (a -120 dB preamp sits exactly on its lower bound).
    #[test]
    fn the_safe_state_actively_silences_rather_than_removing_the_correction() {
        let (backend, dir) = temp_backend("safe");
        backend.apply(&[device(EP, -6.0), device(EP2, -3.0)]).unwrap();
        backend.write_safe_state().unwrap();

        for id in [EP, EP2] {
            let text = fs::read_to_string(config::config_path_in(&dir, id)).unwrap();
            let parsed = config::parse(&text).expect("safe state must still parse");
            assert!(parsed.bands.is_empty(), "safe state should carry no filters");
            assert_eq!(parsed.preamp_db, -120.0, "safe state must silence, not neutralise");
        }
        assert_eq!(backend.config_files().len(), 2, "every endpoint must be covered");
    }

    /// **The bug this guards**: `write_safe_state`'s live push must never route through the
    /// crossfade path. Its target (`safe_state()`) always has zero bands, and
    /// `Cascade::start_crossfade`'s secondary bank with zero bands never trips
    /// `Cascade::process`'s dual-bank mix at all (`process_count2 == 0` is the same condition
    /// that gates it off) — a crossfade-routed safe-state push would silently do *nothing* to
    /// the running audio, exactly when the fail-safe's live push most needs to land. Reproduced
    /// directly: an endpoint whose last live push was an isolate audition
    /// (`was_isolate == true`) crosses the isolate boundary on the very next push — which,
    /// without `allow_crossfade: false`, would be the safe-state push itself.
    #[test]
    fn write_safe_state_never_uses_the_crossfade_path() {
        let (backend, _dir) = temp_backend("safe-no-crossfade");
        let Some(channel) = ControlChannel::create(EP_LIVE_OK) else {
            eprintln!("skipping: could not create a Global\\ section (needs SeCreateGlobalPrivilege)");
            return;
        };
        cageq_apo::control::set_sample_rate(channel.block(), 48_000);

        // Put the endpoint into "last live push was isolate" state.
        let isolate = DeviceConfig {
            model: Default::default(),
            device: EP_LIVE_OK.to_string(),
            preamp_db: 0.0,
            filters: vec![Filter { kind: FilterType::Bandpass, freq_hz: 31.0, gain_db: 0.0, q: 8.0 }],
        };
        backend.apply(&[isolate]).unwrap();

        let mut snap = cageq_apo::control::Snapshot::default();
        assert!(
            matches!(cageq_apo::control::try_read(channel.block(), &mut snap), cageq_apo::control::ReadOutcome::Updated(_)),
            "sanity check: entering isolate must publish something readable"
        );
        assert!(snap.crossfade, "sanity check: entering isolate itself must still crossfade");

        backend.write_safe_state().unwrap();

        assert!(matches!(
            cageq_apo::control::try_read(channel.block(), &mut snap),
            cageq_apo::control::ReadOutcome::Updated(_)
        ));
        assert!(!snap.crossfade, "the safe-state push must never route through the crossfade path");
        assert_eq!(snap.band_count, 0, "the safe state itself must still be exactly zero bands");
    }

    /// End-to-end through the real wire: entering and leaving the isolate audition must
    /// cross the wire as a crossfade; a continuation of the same drag (same slot, nearby
    /// frequency) and an ordinary edit must not. (What a continuation's ramp actually *does*
    /// with its timing — truncating to the `RAMP_MS` floor instead of chasing the
    /// distance-scaled duration — is `cageq_apo::dsp::Cascade::start_ramp`'s own concern now,
    /// decided entirely from its own recent-request history with no signal needed from here;
    /// see that method's own doc and `set_bands_tracks_the_pointer_closely_through_a_real_isolate_drag`.)
    #[test]
    fn isolate_boundary_crossings_cross_the_wire_as_a_crossfade() {
        const EP_ISOLATE_WIRE: &str = "{99990004-0004-0004-0004-000000000004}";
        let (backend, _dir) = temp_backend("isolate-boundary-wire");
        let Some(channel) = ControlChannel::create(EP_ISOLATE_WIRE) else {
            eprintln!("skipping: could not create a Global\\ section (needs SeCreateGlobalPrivilege)");
            return;
        };
        cageq_apo::control::set_sample_rate(channel.block(), 48_000);
        let mut snap = cageq_apo::control::Snapshot::default();

        let isolate_at = |freq_hz: f64| DeviceConfig {
            model: Default::default(),
            device: EP_ISOLATE_WIRE.to_string(),
            preamp_db: 0.0,
            filters: vec![Filter { kind: FilterType::Bandpass, freq_hz, gain_db: 0.0, q: 8.0 }],
        };

        // Entering the audition crosses the boundary.
        backend.apply(&[isolate_at(1000.0)]).unwrap();
        assert!(matches!(cageq_apo::control::try_read(channel.block(), &mut snap), cageq_apo::control::ReadOutcome::Updated(_)));
        assert!(snap.crossfade, "entering isolate must crossfade");

        // A continuation of the same drag (same slot, nearby frequency) must not.
        backend.apply(&[isolate_at(1050.0)]).unwrap();
        assert!(matches!(cageq_apo::control::try_read(channel.block(), &mut snap), cageq_apo::control::ReadOutcome::Updated(_)));
        assert!(!snap.crossfade, "an in-drag continuation must not crossfade");

        // Leaving the audition crosses the boundary again.
        backend.apply(&[device(EP_ISOLATE_WIRE, -6.0)]).unwrap();
        assert!(matches!(cageq_apo::control::try_read(channel.block(), &mut snap), cageq_apo::control::ReadOutcome::Updated(_)));
        assert!(snap.crossfade, "leaving isolate must crossfade");

        // An ordinary (non-isolate) edit must not.
        backend.apply(&[device(EP_ISOLATE_WIRE, -3.0)]).unwrap();
        assert!(matches!(cageq_apo::control::try_read(channel.block(), &mut snap), cageq_apo::control::ReadOutcome::Updated(_)));
        assert!(!snap.crossfade, "an ordinary edit must not crossfade");
    }

    /// The aggregate hash has to move whenever what is applied moves — including when a
    /// device is *removed*, which a content-only hash could miss.
    #[test]
    fn the_hash_tracks_every_change_including_removals() {
        let (backend, dir) = temp_backend("hash");
        let one = backend.apply(&[device(EP, -6.0)]).unwrap();
        let same = backend.apply(&[device(EP, -6.0)]).unwrap();
        assert_eq!(one, same, "an unchanged correction must hash the same");

        let changed = backend.apply(&[device(EP, -7.0)]).unwrap();
        assert_ne!(one, changed, "a changed preamp must change the hash");

        let two = backend.apply(&[device(EP, -7.0), device(EP2, -7.0)]).unwrap();
        assert_ne!(changed, two, "adding a device must change the hash");
        backend.flush_pending().unwrap(); // must be off disk, and out of `pending`, to remove

        // Removing a device's file must not read as unchanged.
        fs::remove_file(config::config_path_in(&dir, EP2)).unwrap();
        assert_ne!(two, backend.applied_hash(), "a removed device must change the hash");
    }

    /// The capabilities are the whole reason this backend exists — if these are wrong the
    /// core will emulate transitions on top of the APO's own, and throttle writes it need not.
    #[test]
    fn capabilities_hand_transitions_to_the_apo() {
        let (backend, _dir) = temp_backend("caps");
        let caps = backend.capabilities();
        assert!(caps.owns_transitions, "the APO ramps coefficients itself");
        assert_eq!(caps.min_write_spacing, std::time::Duration::ZERO, "no reload to collide with");
        assert!(!caps.manages_foreign_config, "nothing else writes these files");
    }

    /// A correction with no filters is legitimate (flat, preamp only) and must not be
    /// mistaken for the safe state.
    #[test]
    fn a_flat_correction_is_not_the_safe_state() {
        let (backend, _dir) = temp_backend("flat");
        let flat = DeviceConfig { device: EP.to_string(), preamp_db: 0.0, filters: vec![], model: Default::default() };
        let hash = backend.apply(&[flat]).unwrap();
        backend.flush_pending().unwrap(); // the write is debounced; force it to land now
        assert_eq!(
            backend.startup_decision(Some(&hash)).unwrap(),
            StartupDecision::ResumeTrusted,
        );
        assert_eq!(backend.startup_decision(Some("x")).unwrap(), StartupDecision::ExternallyModified);
    }

    /// **The bug this fixes.** A correction past `dsp::MAX_BANDS` used to write its config file
    /// (unconditionally — no cap at write time) and then have its live push silently discarded
    /// either way, `apply()` still returning `Ok`: the app told the user "applied" while the
    /// live audio never received it, and the *only* other place that would ever have refused it
    /// — the APO's own config-file parser, at its next `LockForProcess`, inside audiodg — cannot
    /// report anything back across that privilege boundary. `apply` must now surface this.
    ///
    /// Creating a `Global\` section needs `SeCreateGlobalPrivilege`, which a normal developer
    /// account does not hold — same as `cageq-apo/src/channel.rs`'s own
    /// `a_real_section_round_trips_a_published_update`, this skips rather than fails when it
    /// cannot create one. (In production the creator is audiodg, which does hold it; CAGEq
    /// itself only ever *opens* an existing section, never creates one.)
    #[test]
    fn apply_reports_a_refused_live_push_instead_of_swallowing_it() {
        let (backend, dir) = temp_backend("live-refused");
        let Some(channel) = ControlChannel::create(EP_LIVE_REFUSED) else {
            eprintln!("skipping: could not create a Global\\ section (needs SeCreateGlobalPrivilege)");
            return;
        };
        cageq_apo::control::set_sample_rate(channel.block(), 48_000);

        let too_many: Vec<Filter> = (0..dsp::MAX_BANDS + 1)
            .map(|i| Filter { kind: FilterType::Peaking, freq_hz: 100.0 + i as f64, gain_db: 1.0, q: 1.0 })
            .collect();
        let cfg = DeviceConfig { device: EP_LIVE_REFUSED.to_string(), preamp_db: -3.0, filters: too_many, model: Default::default() };

        let err = backend.apply(&[cfg]).expect_err("a channel that refuses the push must fail the apply");
        assert!(matches!(err, BackendError::Backend(_)), "should be a backend error, not e.g. a bad-args one");

        // The config file is still the durable record of what was asked for, exactly as before
        // this fix — only the live-push half of `apply_one` changed.
        let path = config::config_path_in(&dir, EP_LIVE_REFUSED);
        let text = fs::read_to_string(&path).expect("the file must still be written despite the refusal");
        assert!(text.contains("Filter"), "the (too-large) correction should still be on disk: {text}");
    }

    /// The positive case, for contrast with the test above: a channel that's open and a
    /// correction well within `MAX_BANDS` must still succeed exactly as before this fix.
    /// Same `SeCreateGlobalPrivilege` caveat as the test above — skips, doesn't fail.
    #[test]
    fn apply_still_succeeds_live_when_the_channel_accepts_it() {
        let (backend, _dir) = temp_backend("live-ok");
        let Some(channel) = ControlChannel::create(EP_LIVE_OK) else {
            eprintln!("skipping: could not create a Global\\ section (needs SeCreateGlobalPrivilege)");
            return;
        };
        cageq_apo::control::set_sample_rate(channel.block(), 48_000);

        backend.apply(&[device(EP_LIVE_OK, -6.0)]).expect("a safe, small correction must still apply");
    }

    fn band(freq_hz: f64, gain_db: f64, q: f64) -> Band {
        Band { kind: FilterKind::Peaking, freq_hz, gain_db, q }
    }

    /// The decision `push_live` bases its crossfade-vs-ramp choice on: only bandpass sections
    /// count, one or a cascade of them. Anything else — empty, a `Bandpass` alongside other bands
    /// (never produced by isolate's own write path, but must still not be misidentified if it
    /// ever arrived), or a single non-`Bandpass` band — is an ordinary correction and must ramp
    /// as it always has.
    #[test]
    fn only_bandpass_sections_count_as_the_isolate_audition() {
        let bandpass = Band { kind: FilterKind::Bandpass, freq_hz: 100.0, gain_db: 0.0, q: 3.5 };
        assert!(is_isolate_audition(std::slice::from_ref(&bandpass)));
        assert!(is_isolate_audition(&[bandpass; 4]), "the isolate cascade is isolate");

        assert!(!is_isolate_audition(&[]), "no bands at all is not isolate");
        assert!(!is_isolate_audition(std::slice::from_ref(&band(1000.0, 3.0, 1.0))), "an ordinary single band is not isolate");
        assert!(!is_isolate_audition(&[bandpass, band(1000.0, 3.0, 1.0)]), "a bandpass alongside other bands is not isolate");
    }

    /// The isolate cascade's sections move as one block: a small sweep step retargets the same
    /// slots (a ramp), a far jump moves the whole block clear of where it was (a crossfade), and
    /// an engine found running only bandpass sections is read back as an isolate audition.
    #[test]
    fn the_isolate_cascade_moves_as_one_block() {
        let cascade = |f: f64| [Band { kind: FilterKind::Bandpass, freq_hz: f, gain_db: 0.0, q: 3.5 }; 4];
        let mut sa = SlotAssignment::default();

        let first = cascade(1000.0);
        let out = sa.assign(&first);
        assert_eq!(out.len(), 4);
        assert!(out.iter().all(Option::is_some));
        assert_eq!(sa.isolate_slot, Some(0));

        let near = cascade(1100.0);
        let out = sa.assign(&near);
        assert_eq!(sa.isolate_slot, Some(0), "a small step must retarget the same block");
        assert!(out.iter().all(|b| b.is_some_and(|b| b.freq_hz == 1100.0)));

        let far = cascade(9000.0);
        let out = sa.assign(&far);
        assert_eq!(sa.isolate_slot, Some(4), "a far jump must move the block clear of its old one");
        assert!(out[..4].iter().all(Option::is_none), "the old block must be gaps now");
        assert!(out[4..].iter().all(|b| b.is_some_and(|b| b.freq_hz == 9000.0)));
        assert!(isolate_boundary_crossed(true, true, true), "and that move is a boundary: a crossfade");

        let back = cascade(1000.0);
        sa.assign(&back);
        assert_eq!(sa.isolate_slot, Some(0), "moving again takes block 0, clear of block 4");

        let mut adopted = SlotAssignment::default();
        adopted.adopt(cascade(500.0).iter().map(|b| Some(band_key(b))).collect());
        assert!(adopted.was_isolate && adopted.isolate_slot == Some(0), "an engine running the cascade is mid-isolate");
    }

    /// The two triggers `isolate_boundary_crossed` covers, and the two things it must leave
    /// alone: an ordinary edit or an A/B slot switch (`is_isolate` false on both sides) never
    /// crossfades regardless of `isolate_slot_changed` — that would re-litigate the already-made
    /// decision to keep those on the ramp (see `cageq-apo::dsp`'s
    /// `retuning_live_does_not_splatter...` for why).
    #[test]
    fn isolate_boundary_crossed_covers_entering_leaving_and_a_far_drag_jump() {
        // Entering: correction -> isolate.
        assert!(isolate_boundary_crossed(false, true, true), "entering isolate must crossfade");
        // Leaving: isolate -> correction.
        assert!(isolate_boundary_crossed(true, false, false), "leaving isolate must crossfade");
        // A drag continuing, but jumping far enough to open a fresh slot instead of reusing the
        // sweep's own one — the bug this test guards: `is_isolate` stays true throughout, so
        // only `isolate_slot_changed` distinguishes this from an ordinary in-place retune.
        assert!(
            isolate_boundary_crossed(true, true, true),
            "a far-enough drag jump mid-isolate must also crossfade, not just entering/leaving"
        );

        // A drag continuing with its own slot reused (the common, smooth case): no crossfade,
        // stay on the cheap ramp.
        assert!(!isolate_boundary_crossed(true, true, false), "an ordinary in-place drag retune must not crossfade");
        // Never isolate on either side, regardless of whether some *other* band's slot opened
        // fresh this round (an ordinary add-a-band edit, or an A/B switch) — out of scope here.
        assert!(!isolate_boundary_crossed(false, false, true), "a non-isolate edit must never crossfade");
        assert!(!isolate_boundary_crossed(false, false, false), "a non-isolate edit must never crossfade");
    }

    /// End-to-end through the actual `SlotAssignment` a drag produces: a bandpass sweeping from
    /// 9000 Hz to 31 Hz in one throttled step (more than an octave — `slot_reusable` correctly
    /// refuses to hand it the sweep's own slot) must be recognised as a boundary crossing, the
    /// same live scenario reported (the click path was fixed; dragging into the low range while
    /// still holding the button reproduced the same artefact because this case was missed).
    #[test]
    fn a_far_drag_jump_through_real_slot_assignment_is_recognised_as_a_boundary() {
        let mut sa = SlotAssignment::default();
        let entry_bandpass = Band { kind: FilterKind::Bandpass, freq_hz: 9000.0, gain_db: 0.0, q: 8.0 };
        let was_isolate = false;
        let is_isolate = is_isolate_audition(std::slice::from_ref(&entry_bandpass));
        let prev_isolate_slot = sa.isolate_slot;
        sa.assign(std::slice::from_ref(&entry_bandpass));
        sa.was_isolate = is_isolate;
        assert!(
            isolate_boundary_crossed(was_isolate, is_isolate, sa.isolate_slot != prev_isolate_slot),
            "entering must crossfade"
        );

        // The drag continues, jumping straight down to 31 Hz — well past `MAX_REUSE_FC_RATIO`.
        let drag_bandpass = Band { kind: FilterKind::Bandpass, freq_hz: 31.0, gain_db: 0.0, q: 8.0 };
        let was_isolate = sa.was_isolate;
        let is_isolate = is_isolate_audition(std::slice::from_ref(&drag_bandpass));
        let prev_isolate_slot = sa.isolate_slot;
        sa.assign(std::slice::from_ref(&drag_bandpass));
        let isolate_slot_changed = sa.isolate_slot != prev_isolate_slot;
        assert!(isolate_slot_changed, "9000 Hz -> 31 Hz must not reuse the same slot");
        assert!(
            isolate_boundary_crossed(was_isolate, is_isolate, isolate_slot_changed),
            "a far jump mid-drag must still be recognised as a boundary crossing"
        );
    }

    /// **The bug this fixes, reported live**: dragging at "medium" speed, in either direction,
    /// could still reproduce the same audible/visible sweep-and-lurch artefact even after the
    /// crossfade fix above shipped — rarer, but the same pattern. Root cause: a drag that jumps
    /// far enough to open a fresh slot (as above) leaves the *old* slot behind as an abandoned,
    /// independently-fading gap — and if the drag later swings back near that old position, the
    /// generic identity search in `SlotAssignment::assign` used to reclaim the OLD, abandoned
    /// slot (still `slot_reusable`-compatible by Fc/Q, and sitting at a lower index) instead of
    /// retargeting the band's actual current slot. The array can *shrink* when that happens (the
    /// true current slot becomes the new trailing gap and gets trimmed), which the old
    /// length-only check (`out.len() > slots_before`) read as "nothing new happened" — exactly
    /// backwards. `assign_isolate` fixes this by tracking the live slot explicitly instead of
    /// searching for any match. (A far jump may now land in an old, abandoned slot again — the
    /// lowest one other than its current — but only as a recognised move, i.e. a crossfade onto a
    /// fresh bank, never as a silent ramp; see `a_wild_sweep_never_grows_the_slot_array`.)
    #[test]
    fn a_drag_that_swings_back_near_an_abandoned_slot_still_tracks_the_current_one() {
        let mut sa = SlotAssignment::default();
        let far = Band { kind: FilterKind::Bandpass, freq_hz: 9000.0, gain_db: 0.0, q: 8.0 };
        let low = Band { kind: FilterKind::Bandpass, freq_hz: 31.0, gain_db: 0.0, q: 8.0 };
        // Close to `far`'s old position (well within an octave), far from `low`'s.
        let back = Band { kind: FilterKind::Bandpass, freq_hz: 8000.0, gain_db: 0.0, q: 8.0 };

        let first = sa.assign(std::slice::from_ref(&far));
        assert_eq!(first.len(), 1);
        let far_slot = sa.isolate_slot;

        let second = sa.assign(std::slice::from_ref(&low));
        assert_eq!(second.len(), 2, "far apart, must open a new slot rather than reuse `far`'s");
        assert!(second[far_slot.unwrap()].is_none(), "the old (far) slot must be an explicit gap now");
        let low_slot = sa.isolate_slot;
        assert_ne!(low_slot, far_slot, "the band's current slot must be the new one, not the old one");

        // Swing back near the FIRST position — close to the old, abandoned `far` slot (8000 Hz
        // vs. its remembered 9000 Hz — well inside `MAX_REUSE_FC_RATIO`), nowhere near where the
        // band actually, currently is (`low`'s slot, at 31 Hz). Since `back` isn't close to the
        // *tracked* slot, this is a genuine move: it must leave `low`'s slot, and that move must
        // be recognised as one (below) — what made the old bug audible was a reclaim that read as
        // an in-place ramp.
        let third = sa.assign(std::slice::from_ref(&back));
        assert!(third.get(low_slot.unwrap()).is_none_or(Option::is_none), "the old (low) slot must become a gap (or be trimmed)");
        let back_slot = sa.isolate_slot.expect("back must have landed somewhere");
        assert_ne!(back_slot, low_slot.unwrap(), "back is not close to low — it must move, not ramp in place");
        assert_eq!(third[back_slot].map(|b| b.freq_hz), Some(8000.0), "back must land in the slot the tracking says");

        // And the actual decision `push_live` makes off this: landing on a different slot than
        // the previous push must still be recognised as a boundary crossing, exactly like the
        // ordinary far-jump case — this is what makes the fix reach the crossfade path at all,
        // not just get the bookkeeping right in isolation.
        assert!(
            isolate_boundary_crossed(true, true, back_slot != low_slot.unwrap()),
            "landing on a different slot than last time must still trigger the crossfade"
        );
    }

    fn block_with(coeffs: &[dsp::Coeffs]) -> Box<cageq_apo::control::ControlBlock> {
        // SAFETY: an all-zero block is exactly what a freshly created section holds.
        let mut block: Box<cageq_apo::control::ControlBlock> = Box::new(unsafe { std::mem::zeroed() });
        if !coeffs.is_empty() {
            let raw: Vec<RawCoeffs> =
                coeffs.iter().map(|c| RawCoeffs { b0: c.b0, b1: c.b1, b2: c.b2, a1: c.a1, a2: c.a2 }).collect();
            assert!(cageq_apo::control::publish(&mut block, -6.0, &raw, false));
        }
        block
    }

    fn rbj(bands: &[Band]) -> ApoConfig {
        ApoConfig { preamp_db: -6.0, bands: bands.to_vec(), model: dsp::ResponseModel::Rbj }
    }

    /// A block nobody has published to means the engine runs its config file: the layout is the
    /// file's bands, in file order.
    #[test]
    fn a_fresh_block_means_the_engine_runs_its_file() {
        let file = rbj(&[band(100.0, 3.0, 1.0), band(1000.0, -2.0, 2.0), band(5000.0, 1.0, 1.0)]);
        let layout = engine_layout(&block_with(&[]), 48_000, &rbj(&[]), Some(&file));
        let keys: Vec<_> = file.bands.iter().map(|b| Some(band_key(b))).collect();
        assert_eq!(layout, keys);
    }

    /// A published block — an earlier app session's last push, gaps and reordering included —
    /// is read back slot by slot: known bands by their exact coefficients, a gap as free, and
    /// coefficients nothing here produced as a foreign occupant that only fades out.
    #[test]
    fn a_published_block_is_read_back_slot_by_slot() {
        let (a, b, c) = (band(100.0, 3.0, 1.0), band(1000.0, -2.0, 2.0), band(5000.0, 1.0, 1.0));
        let stranger = band(7777.0, 4.0, 3.0);
        let co = |b: &Band| dsp::coefficients_in(b, 48_000.0, dsp::ResponseModel::Rbj);
        let block = block_with(&[co(&c), dsp::Coeffs::PASSTHROUGH, co(&stranger), co(&a)]);
        let layout = engine_layout(&block, 48_000, &rbj(&[a, b]), Some(&rbj(&[a, b, c])));
        assert_eq!(layout, vec![Some(band_key(&c)), None, Some(FOREIGN_SLOT), Some(band_key(&a))]);
    }

    /// The reported case end to end: the engine runs its file, the app's assignment knows nothing
    /// (fresh session, or its startup push found no stream), and the first edit toggles a band in
    /// the middle off. Every other band must stay in the slot the engine already has it in, the
    /// toggled one's slot fading out in place — not the whole tail shifting down one slot.
    #[test]
    fn the_first_push_after_startup_keeps_every_band_in_its_engine_slot() {
        let bands = [band(100.0, 3.0, 1.0), band(1000.0, -2.0, 2.0), band(5000.0, 1.0, 1.0), band(9000.0, -1.0, 0.7)];
        let file = rbj(&bands);
        let toggled: Vec<Band> = bands.iter().enumerate().filter(|&(i, _)| i != 1).map(|(_, b)| *b).collect();
        let mut sa = SlotAssignment::default();
        sa.adopt(engine_layout(&block_with(&[]), 48_000, &rbj(&toggled), Some(&file)));
        let out = sa.assign(&toggled);
        assert_eq!(out, vec![Some(&bands[0]), None, Some(&bands[2]), Some(&bands[3])]);
    }

    /// **The bug this fixes, reported live**: holding the frequency finder and swinging it wildly
    /// made every far jump open a fresh slot past the end, and nothing trimmed the gaps in between
    /// — the array grew by one per jump until it passed `MAX_BANDS` and the control channel
    /// refused the push. A move now takes the lowest slot other than the current one, so the
    /// array stays as short as the correction the sweep started from (or two slots), however long
    /// the sweep, and every move is still recognised as a crossfade.
    #[test]
    fn a_wild_sweep_never_grows_the_slot_array() {
        let mut sa = SlotAssignment::default();
        // Enter the sweep from a real 12-band correction, so its slots are there as gaps.
        let cascade: Vec<Band> = (0..12).map(|i| band(40.0 * 1.6f64.powi(i), 2.0, 1.0)).collect();
        sa.assign(&cascade);
        let mut was_isolate = false;
        for k in 0..500 {
            let freq_hz = if k % 2 == 0 { 9000.0 } else { 31.0 };
            let b = Band { kind: FilterKind::Bandpass, freq_hz, gain_db: 0.0, q: 8.0 };
            let prev = sa.isolate_slot;
            let out = sa.assign(std::slice::from_ref(&b));
            assert!(out.len() <= cascade.len(), "push {k}: slot array grew to {}", out.len());
            assert!(
                isolate_boundary_crossed(was_isolate, true, sa.isolate_slot != prev),
                "push {k}: every far jump must still crossfade"
            );
            was_isolate = true;
        }
        // Started from nothing: the array never needs more than two slots.
        let mut fresh = SlotAssignment::default();
        for k in 0..500 {
            let b = Band { kind: FilterKind::Bandpass, freq_hz: if k % 2 == 0 { 9000.0 } else { 31.0 }, gain_db: 0.0, q: 8.0 };
            assert!(fresh.assign(std::slice::from_ref(&b)).len() <= 2, "push {k}");
        }
    }

    /// The bug this whole type exists to fix: dropping a band in the *middle* of the list must
    /// not reindex the ones after it. A plain positional diff would put `high`'s coefficients
    /// where `mid` used to be; this must instead recognise `high` and keep it exactly where it
    /// was, leaving `mid`'s old slot an explicit gap.
    #[test]
    fn removing_a_middle_band_does_not_reindex_the_one_after_it() {
        let mut sa = SlotAssignment::default();
        let low = band(100.0, 3.0, 0.7);
        let mid = band(1000.0, -2.0, 1.0);
        let high = band(8000.0, 4.0, 0.7);

        let all_three = [low, mid, high];
        let first = sa.assign(&all_three);
        assert_eq!(first.len(), 3);
        assert_eq!(first[2].unwrap().freq_hz, 8000.0, "high starts in slot 2");

        // Drop mid. Only low and high remain, in that order — a naive positional rebuild would
        // put high at index 1.
        let low_high = [low, high];
        let second = sa.assign(&low_high);
        assert_eq!(second.len(), 3, "high's slot must stay put, not collapse the array");
        assert_eq!(second[0].unwrap().freq_hz, 100.0, "low keeps its slot");
        assert!(second[1].is_none(), "mid's old slot fades in place instead of being reused yet");
        assert_eq!(second[2].unwrap().freq_hz, 8000.0, "high must still be in slot 2, not slot 1");
    }

    /// A band edited in place (same identity, different gain — a live drag) must keep its slot:
    /// identity is `(kind, Fc, Q)`, not gain, so this is exactly the common "nudge one band"
    /// case the fix must leave alone.
    #[test]
    fn editing_a_bands_gain_keeps_its_own_slot() {
        let mut sa = SlotAssignment::default();
        let a = band(1000.0, 2.0, 1.0);
        let b = band(5000.0, -3.0, 0.7);
        sa.assign(&[a, b]);

        let a_louder = band(1000.0, 6.0, 1.0);
        let louder_pair = [a_louder, b];
        let second = sa.assign(&louder_pair);
        assert_eq!(second[0].unwrap().gain_db, 6.0, "the edited band stays in slot 0");
        assert_eq!(second[1].unwrap().freq_hz, 5000.0, "the untouched band stays in slot 1");
    }

    /// A genuinely new band takes the slot a dropped one freed, rather than growing the array
    /// forever — as long as it's close enough in `Fc` to trust a direct ramp between the two
    /// (see `fc_close_enough`). This one lands well inside `MAX_REUSE_FC_RATIO` of the freed
    /// slot's old centre.
    #[test]
    fn a_new_band_reuses_a_freed_slot_before_growing() {
        let mut sa = SlotAssignment::default();
        let low = band(100.0, 3.0, 0.7);
        let mid = band(1000.0, -2.0, 1.0);
        sa.assign(&[low, mid]);
        sa.assign(&[low]); // drop mid, freeing slot 1

        let near_mid = band(1400.0, 1.0, 1.0);
        let low_near = [low, near_mid];
        let third = sa.assign(&low_near);
        assert_eq!(third.len(), 2, "the new band reused the freed slot instead of appending");
        assert_eq!(third[1].unwrap().freq_hz, 1400.0);
    }

    /// The case the reuse limit exists for: a freed slot must NOT be handed to a new band whose
    /// `Fc` is nowhere near what used to live there — that would make `Cascade::start_ramp`
    /// sweep straight from 1 kHz to 15 kHz instead of two independent fades. The old slot keeps
    /// fading in place (a genuine mid-array gap, per `removing_a_middle_band_...` above — a
    /// two-band drop-the-last-one would just shrink, so `high` has to stay present after `mid`
    /// is dropped to keep this a mid-array gap) and the new band gets a slot of its own.
    #[test]
    fn a_distant_band_does_not_reuse_a_freed_slot() {
        let mut sa = SlotAssignment::default();
        let low = band(100.0, 3.0, 0.7);
        let mid = band(1000.0, -2.0, 1.0);
        let high = band(8000.0, 4.0, 0.7);
        sa.assign(&[low, mid, high]);

        let low_high = [low, high];
        sa.assign(&low_high); // drop mid — slot 1 fades in place, high stays in slot 2

        let distant = band(15000.0, 1.0, 1.0);
        let low_high_distant = [low, high, distant];
        let third = sa.assign(&low_high_distant);
        assert_eq!(third.len(), 4, "the distant band must not reuse mid's slot — it needs its own");
        assert_eq!(third[0].unwrap().freq_hz, 100.0, "low keeps its slot");
        assert!(third[1].is_none(), "mid's old slot keeps fading, untouched by the unrelated band");
        assert_eq!(third[2].unwrap().freq_hz, 8000.0, "high keeps its slot");
        assert_eq!(third[3].unwrap().freq_hz, 15000.0, "the distant band gets a fresh slot instead");

        // And a later band that genuinely is close to what slot 1 used to hold can still
        // reclaim it — the reservation isn't permanent, just distance-gated.
        let reclaim = band(900.0, 1.0, 1.0);
        let low_reclaim_high_distant = [low, reclaim, high, distant];
        let fourth = sa.assign(&low_reclaim_high_distant);
        assert_eq!(fourth.len(), 4, "no new slot needed — the close band reclaimed the old one");
        assert_eq!(fourth[1].unwrap().freq_hz, 900.0, "close enough to mid's old 1 kHz to reuse slot 1");
    }

    /// The bug report this test guards against: the isolate sweep's bandpass (always
    /// `Bandpass`, `Q` fixed at `SWEEP_Q`) passing within an octave of an existing shelf's `Fc`
    /// must NOT reuse that shelf's freed slot — a shelf and a bandpass don't share a response
    /// shape, so `Cascade::start_ramp` interpolating one's raw coefficients into the other's is
    /// audible as a lurch through an unrelated filter, not a "close enough" nudge. The kind gate
    /// must refuse this even though Fc (and here, coincidentally, nothing about Q) would pass.
    #[test]
    fn a_different_filter_kind_does_not_reuse_a_freed_slot_even_at_the_same_fc() {
        let mut sa = SlotAssignment::default();
        let low = band(100.0, 3.0, 0.7);
        let shelf = Band { kind: FilterKind::LowShelf, freq_hz: 120.0, gain_db: 4.0, q: 0.7 };
        let high = band(8000.0, 4.0, 0.7);
        sa.assign(&[low, shelf, high]);
        let low_high = [low, high];
        sa.assign(&low_high); // drop the shelf (a middle band) — its slot fades in place, high stays put

        let bandpass = Band { kind: FilterKind::Bandpass, freq_hz: 120.0, gain_db: 0.0, q: 8.0 };
        let low_bandpass_high = [low, bandpass, high];
        let third = sa.assign(&low_bandpass_high);
        assert_eq!(third.len(), 4, "the bandpass must get its own slot, not the shelf's freed one");
        assert!(third[1].is_none(), "the shelf's old slot keeps fading, untouched by a different kind");
        assert_eq!(third[3].unwrap().kind, FilterKind::Bandpass, "the bandpass lands in a fresh slot");
    }

    /// Same kind and close `Fc`, but a bandwidth so different it isn't "the same band" either —
    /// a broad, gentle band and a sharp, narrow one at nearly the same centre are two different
    /// shapes, and interpolating between them sweeps through everything in between just like an
    /// unchecked `Fc` jump would.
    #[test]
    fn a_wildly_different_q_does_not_reuse_a_freed_slot_even_at_the_same_fc() {
        let mut sa = SlotAssignment::default();
        let low = band(100.0, 3.0, 0.7);
        let broad = band(1000.0, -2.0, 0.5);
        let high = band(8000.0, 4.0, 0.7);
        sa.assign(&[low, broad, high]);
        let low_high = [low, high];
        sa.assign(&low_high); // drop the broad band (a middle band) — its slot fades, high stays put

        let narrow = band(1000.0, 1.0, 6.0); // ratio 12, well past MAX_REUSE_Q_RATIO
        let low_narrow_high = [low, narrow, high];
        let third = sa.assign(&low_narrow_high);
        assert_eq!(third.len(), 4, "the narrow band must get its own slot, not the broad one's");
        assert!(third[1].is_none(), "the broad band's old slot keeps fading, untouched");
        assert_eq!(third[3].unwrap().q, 6.0, "the narrow band lands in a fresh slot");
    }

    /// The actual isolate scenario — a full multi-band correction (a low shelf plus peaking
    /// bands) replaced wholesale by a single isolate bandpass. Entering isolate is always a
    /// crossfade onto the cascade's freshly reset secondary bank (`isolate_boundary_crossed`), so
    /// the bandpass may take the lowest slot even though the shelf held it: nothing of the shelf's
    /// coefficients or state reaches it. What must hold: every other old band becomes a gap, the
    /// array doesn't grow, and the switch is recognised as a crossfade.
    #[test]
    fn a_full_correction_yields_entirely_to_an_isolate_bandpass() {
        let mut sa = SlotAssignment::default();
        let shelf = Band { kind: FilterKind::LowShelf, freq_hz: 100.0, gain_db: 5.0, q: 0.7 };
        let mid = band(1000.0, -2.0, 1.0);
        let high = band(8000.0, 3.0, 0.7);
        let shelf_mid_high = [shelf, mid, high];
        sa.assign(&shelf_mid_high);

        // The bandpass's Fc (150 Hz) sits well within the shelf's old Fc's reuse ratio — this is
        // exactly the case the old Fc-only check would have handed the shelf's slot to.
        let bandpass = Band { kind: FilterKind::Bandpass, freq_hz: 150.0, gain_db: 0.0, q: 8.0 };
        let just_bandpass = [bandpass];
        let prev_isolate_slot = sa.isolate_slot;
        let second = sa.assign(&just_bandpass);
        assert!(second.len() <= 3, "entering isolate must not grow the array");
        assert_eq!(second.iter().flatten().count(), 1, "only the bandpass is live, every other slot is a gap");
        assert_eq!(second.iter().flatten().next().unwrap().kind, FilterKind::Bandpass);
        assert!(
            isolate_boundary_crossed(false, true, sa.isolate_slot != prev_isolate_slot),
            "entering isolate must crossfade"
        );
    }

    /// Trailing frees must still shrink the array — the existing "correction gets shorter"
    /// behaviour this type must not regress, only extend to the middle of the array too.
    #[test]
    fn a_trailing_drop_still_shrinks_the_array() {
        let mut sa = SlotAssignment::default();
        let low = band(100.0, 3.0, 0.7);
        let high = band(8000.0, 1.0, 1.0);
        sa.assign(&[low, high]);

        let low_only = [low];
        let second = sa.assign(&low_only);
        assert_eq!(second.len(), 1, "dropping the last band must shrink, not leave a trailing gap");
    }

    /// The very first assignment (nothing tracked yet) must reproduce the given order exactly —
    /// no behaviour change for the common "first correction after opening a channel" case.
    #[test]
    fn the_first_assignment_preserves_the_given_order() {
        let mut sa = SlotAssignment::default();
        let bands = [band(100.0, 3.0, 0.7), band(1000.0, -2.0, 1.0), band(8000.0, 1.0, 1.0)];
        let out = sa.assign(&bands);
        let freqs: Vec<f64> = out.iter().map(|b| b.unwrap().freq_hz).collect();
        assert_eq!(freqs, vec![100.0, 1000.0, 8000.0]);
    }

    // --- Found by the 2026-11-14 code review.

    /// One endpoint's safe-state file failing to write must not stop the others: the loop used
    /// to return at the first failure. EP2 sorts first, so it is the one made to fail.
    #[test]
    fn a_failed_safe_state_write_does_not_stop_the_others() {
        let (backend, dir) = temp_backend("safe-partial");
        backend.apply(&[device(EP, -6.0), device(EP2, -6.0)]).unwrap();
        backend.flush_pending().unwrap();
        // A directory where EP2's temp file goes, so its write fails.
        fs::create_dir_all(config::config_path_in(&dir, EP2).with_extension("cfg.tmp")).unwrap();

        assert!(backend.write_safe_state().is_err(), "the failure must still be reported");
        let text = fs::read_to_string(config::config_path_in(&dir, EP)).unwrap();
        assert_eq!(config::parse(&text).unwrap().preamp_db, -120.0, "the endpoint after the failure got no safe state");
    }

    /// A trip waits for a flush already under way, so the flush can't write a pre-trip
    /// correction over the safe state between its own epoch check and its write.
    #[test]
    fn a_safe_state_trip_waits_for_a_flush_under_way() {
        let (backend, dir) = temp_backend("trip-waits");
        backend.apply(&[device(EP, -6.0)]).unwrap();
        let flush_under_way = backend.disk_lock.lock().unwrap();
        std::thread::scope(|s| {
            let trip = s.spawn(|| backend.write_safe_state());
            std::thread::sleep(std::time::Duration::from_millis(50));
            assert_eq!(
                backend.safe_epoch.load(std::sync::atomic::Ordering::SeqCst),
                0,
                "the trip went ahead in the middle of a flush"
            );
            drop(flush_under_way);
            trip.join().unwrap().unwrap();
        });
        backend.flush_pending().unwrap();
        let text = fs::read_to_string(config::config_path_in(&dir, EP)).unwrap();
        assert_eq!(config::parse(&text).unwrap().preamp_db, -120.0);
    }

    /// The engine's own verdict is read back: a correction it refuses as too loud as a whole
    /// (which the channel's per-filter checks can't see) is reported, not taken as applied.
    /// Same `SeCreateGlobalPrivilege` caveat as the other live tests — skips, doesn't fail.
    #[test]
    fn apply_reports_a_correction_the_engine_refuses_as_too_loud() {
        let (backend, _dir) = temp_backend("live-too-loud");
        let Some(channel) = ControlChannel::create(EP_LIVE_TOO_LOUD) else {
            eprintln!("skipping: could not create a Global\\ section (needs SeCreateGlobalPrivilege)");
            return;
        };
        cageq_apo::control::set_sample_rate(channel.block(), 48_000);
        let stop = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|s| {
            // The engine's side: refuse whatever arrives.
            s.spawn(|| {
                let engine = ControlChannel::open(EP_LIVE_TOO_LOUD).expect("open the section just created");
                let mut snap = cageq_apo::control::Snapshot::default();
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    if let cageq_apo::control::ReadOutcome::Updated(seq) = cageq_apo::control::try_read(engine.block(), &mut snap) {
                        cageq_apo::control::set_ack(engine.block(), seq, cageq_apo::control::ACK_TOO_LOUD);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
            });
            let result = backend.apply(&[device(EP_LIVE_TOO_LOUD, -6.0)]);
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
            assert!(result.is_err(), "a correction the engine refused was reported as applied");
        });
    }
}

/// Is CAGEq's own APO attached to any playback endpoint on this machine?
///
/// The selection signal for [`CageqApoBackend`] versus the Equalizer APO one. Deliberately
/// asks "is it actually attached", not "is the DLL present": registering the APO against an
/// endpoint is an explicit, elevated install step, so a true here means somebody chose this,
/// and no user is switched between audio engines by an app update alone.
pub fn is_installed() -> bool {
    cageq_backend::list_render_devices()
        .iter()
        .any(|d| cageq_backend::endpoint_has_apo(&d.id, &[CAGEQ_APO_CLSID]))
}

mod dll_acl;
#[cfg(windows)]
mod key_access;
pub mod setup;
