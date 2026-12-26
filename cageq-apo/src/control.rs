//! The live control channel's **protocol**: a fixed-layout shared block, a seqlock, and the
//! validation that stands between an unelevated writer and audiodg's real-time thread.
//!
//! (The shared-memory plumbing itself — creating the `Global\` section, its DACL and
//! mandatory label — is separate. This module is the part that decides what a byte pattern
//! is allowed to mean, and is testable without touching the OS.)
//!
//! ## What it is for
//! The persistent config ([`crate::config`]) already gives the APO a correction to apply
//! with CAGEq not running, and the cascade carries filter state across any coefficient
//! change, so a reload from disk is *already* free of Equalizer APO's cold-start bloom. The
//! channel exists for one reason the file cannot serve: **edit latency**. Dragging a filter
//! node should not mean a disk write, a watcher, and a re-parse per frame.
//!
//! ## Coefficients, not bands
//! The writer sends finished biquad coefficients. Two consequences, both deliberate:
//!
//! * The real-time thread does no trigonometry — an update is a bounded copy.
//! * **Stability becomes directly checkable.** A biquad is stable iff its poles lie inside
//!   the unit circle, i.e. `|a2| < 1` and `|a1| < 1 + a2`. That is a far stronger guarantee
//!   than bounding Q and centre frequency and hoping the combination is sane, and it matters
//!   because an unstable filter's output grows without bound — a hearing and speaker hazard
//!   that arrives long before anyone reaches a debugger.
//!
//! ## Torn reads
//! The writer is an ordinary user process; the reader is audiodg's RT thread. They are not
//! synchronised, and the reader may not block, spin or allocate. A seqlock gives consistency
//! without either: the writer bumps `seq` to odd, writes, bumps it to even; the reader
//! checks `seq` before and after and discards the snapshot if it moved or was odd. A
//! discarded update simply means the previous coefficients stay in force for another buffer
//! — inaudible, and the correct failure mode for something that must never stall.

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

use crate::dsp::{Coeffs, MAX_BANDS};

/// `"CAGQ"` — guards against mapping something that is not our block at all.
pub const CONTROL_MAGIC: u32 = 0x4341_4751;
/// Layout version. A mismatch is refused rather than interpreted: this describes what
/// someone is listening to, and a half-understood layout is not worth guessing at.
///
/// Bump whenever `ControlBlock`'s layout changes size or shape — e.g. `dsp::MAX_BANDS`
/// changing resizes `coeffs`, and an old DLL and a new app (or vice versa) disagreeing about
/// that size must not be allowed to interpret each other's memory.
pub const CONTROL_VERSION: u32 = 7;

/// Preamp bounds mirroring [`crate::config`]'s, for the same reason: attenuation is
/// harmless, gain is a hazard, and the writer is not trusted merely because it is ours.
const MIN_PREAMP_DB: f64 = -120.0;
const MAX_PREAMP_DB: f64 = 12.0;

/// One biquad's coefficients as they cross the boundary. Plain `f64`s in a fixed layout —
/// no pointers, no lengths that could lie about how much memory to touch.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct RawCoeffs {
    pub b0: f64,
    pub b1: f64,
    pub b2: f64,
    pub a1: f64,
    pub a2: f64,
}

impl RawCoeffs {
    /// Is this a filter that is safe to run?
    ///
    /// Finite, and **stable**: for `1 + a1·z⁻¹ + a2·z⁻²` the poles are inside the unit circle
    /// exactly when `|a2| < 1` and `|a1| < 1 + a2`. An unstable biquad's output grows without
    /// bound, so this is a safety check before it is a correctness one.
    ///
    /// The numerator is only checked for finiteness — any finite `b` is a bounded gain, and
    /// bounding *how much* gain is the preamp's job, not each stage's.
    fn is_safe(&self) -> bool {
        let finite = self.b0.is_finite()
            && self.b1.is_finite()
            && self.b2.is_finite()
            && self.a1.is_finite()
            && self.a2.is_finite();
        finite && self.a2.abs() < 1.0 && self.a1.abs() < 1.0 + self.a2
    }

    fn to_coeffs(self) -> Coeffs {
        Coeffs { b0: self.b0, b1: self.b1, b2: self.b2, a1: self.a1, a2: self.a2 }
    }
}

/// The shared block, exactly as it sits in mapped memory.
///
/// `#[repr(C)]` and fixed-size throughout: the writer is a separate process, so the layout is
/// an ABI. Nothing here is a pointer or a length the reader would have to trust — the only
/// count is bounds-checked against a compile-time array.
///
/// **`coeffs` is declared last, deliberately, and must stay that way.** It is the one field
/// whose size moves whenever [`MAX_BANDS`] does, so putting it last keeps every other field's
/// *byte offset* stable across a `MAX_BANDS` change — which matters because [`CONTROL_VERSION`]
/// stops a version-mismatched pair from *processing* each other's data, but it cannot stop the
/// writer from opening the section and reading `sample_rate`/`heartbeat`/etc. at its own
/// compiled offsets first, since that happens before `publish` ever gets a chance to notice
/// anything is wrong. A real case: `RegisterServer` stops and restarts `audiosrv` to swap the
/// DLL, so the APO side of a `MAX_BANDS` bump is live the moment a stream re-locks — but nothing
/// about that rebuilds the *app* process hosting this code, which native Rust has no way to do
/// to itself. Before this field was last, a still-running old build reading a since-grown
/// section landed inside the middle of the new (larger) `coeffs` array instead of the real
/// `sample_rate`, and read back plausible-looking garbage instead of failing cleanly. With
/// `coeffs` last, that same old build instead reads its own genuinely-correct, unmoved
/// `sample_rate`/etc. — `publish` still gets refused by the newer reader's version check
/// exactly as it always would, just without first taking a wrong turn on the way there. This
/// only helps as of the version where it shipped; it does nothing for a mismatch straddling an
/// older build that never had this ordering.
#[repr(C)]
pub struct ControlBlock {
    pub magic: u32,
    pub version: u32,
    /// Seqlock counter. Odd = a write is in progress. See the module doc.
    pub seq: AtomicU32,
    /// Bands actually in use, `<= MAX_BANDS`. Validated on every read.
    pub band_count: u32,
    pub preamp_db: f64,
    /// Incremented by the APO so the app can see it is alive and being processed. Purely
    /// outbound; the reader never trusts it.
    pub heartbeat: AtomicU64,
    /// What the APO did with the most recent update it looked at: `seq << 32 | code`.
    ///
    /// Outbound, like the heartbeat. It exists because the writer cannot predict the
    /// answer: `publish` only checks what a writer can know — finite, stable, in range — but
    /// the loudness ceiling is a property of the *combined* chain and is enforced in the
    /// engine. A +39 dB filter is perfectly stable, so it publishes happily and is then
    /// declined, and without this the writer would report success for a correction that
    /// never took effect.
    ///
    /// Packed into one atomic so the sequence and its verdict can never be read out of step.
    pub ack: AtomicU64,
    /// The rate this APO instance locked to, in Hz. Outbound.
    ///
    /// The writer computes coefficients, and coefficients depend on the sample rate — so it
    /// has to know the endpoint's rate, and getting it wrong is not an error but something
    /// worse: a correction silently applied at the wrong frequencies. The APO is the only
    /// party that authoritatively knows (it is handed the locked format), so it publishes it
    /// rather than leaving the writer to guess or to re-derive it through WASAPI.
    pub sample_rate: AtomicU32,
    /// Unix time the loaded DLL was compiled. Outbound.
    ///
    /// Answers "is audiodg running the build I just made?", which is otherwise unanswerable
    /// from outside: the registered DLL lives in %ProgramFiles% and is only refreshed by
    /// `cageq-apo-setup register`, so a freshly built DLL sitting in a working folder is not
    /// the one being loaded. Mistaking one for the other has twice sent a hunt for DSP bugs
    /// that were already fixed.
    pub build_stamp: AtomicU64,
    /// Nonzero: apply this update via [`crate::dsp::Cascade::start_crossfade`] rather than
    /// [`crate::dsp::Cascade::apply_coeffs`]'s plain coefficient ramp. Inbound, seqlock-guarded
    /// alongside `preamp_db`/`band_count`/`coeffs` — not a separate atomic like the outbound
    /// fields above, since it is part of the same payload the writer publishes atomically.
    ///
    /// Set by `cageq-apo-backend::push_live` exactly when a push crosses the isolate
    /// boundary (a single `Bandpass`-only band list starting or ending) — see its own doc for
    /// why a plain ramp is unsafe there: several bands independently fading toward
    /// `PASSTHROUGH` on one shared clock can sum into a real spike, measured directly at over
    /// +20 dB above both endpoints on a real correction. An ordinary edit or an A/B slot
    /// switch — neither side ever `Bandpass` — always publishes 0 and keeps the ramp, which
    /// remains the right tool for an in-place change (see `retuning_live_does_not_splatter...`
    /// in dsp.rs for why that decision was already made and re-litigating it is out of scope
    /// here).
    pub crossfade: u32,
    /// See this struct's own doc: kept last so its size (the one thing that moves when
    /// [`MAX_BANDS`] does) never disturbs any other field's offset.
    pub coeffs: [RawCoeffs; MAX_BANDS],
}

/// A validated snapshot, ready to hand to the cascade. Fixed-size so taking one allocates
/// nothing on the real-time path.
#[derive(Debug, Clone, Copy)]
pub struct Snapshot {
    pub preamp_db: f64,
    pub band_count: usize,
    /// See [`ControlBlock::crossfade`]'s doc.
    pub crossfade: bool,
    pub coeffs: [Coeffs; MAX_BANDS],
}

impl Default for Snapshot {
    fn default() -> Self {
        Snapshot { preamp_db: 0.0, band_count: 0, crossfade: false, coeffs: [Coeffs::PASSTHROUGH; MAX_BANDS] }
    }
}

/// Why a read did not produce a usable snapshot. Every variant means "keep using the
/// coefficients you already have" — none is a reason to stall or to silence the endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadOutcome {
    /// A consistent, valid snapshot. `seq` is its sequence number, so the caller can skip
    /// re-applying an update it has already seen.
    Updated(u32),
    /// The writer was mid-update, or finished one while we were reading. Normal and
    /// expected; the next buffer will pick it up.
    Torn,
    /// Not our block, or a layout we do not speak.
    Unrecognised,
    /// Structurally intact but describing something unsafe to run — an out-of-range band
    /// count, a non-finite value, an unstable filter, an absurd preamp.
    Rejected,
}

/// The block's current sequence number, as one atomic load.
///
/// Lets the audio path skip [`try_read`] entirely when nothing has been published since it
/// last looked — which is almost every buffer. Steady-state cost of having a control channel
/// at all is therefore one load, not a scan and validation of every band.
pub fn sequence(block: &ControlBlock) -> u32 {
    block.seq.load(Ordering::Acquire)
}

/// Record that the APO is alive and processing, for the writer's benefit. Purely outbound;
/// nothing on this side ever reads it back.
pub fn bump_heartbeat(block: &ControlBlock) {
    block.heartbeat.fetch_add(1, Ordering::Relaxed);
}


/// When the running APO was built (Unix seconds), and the constant it reports.
pub const BUILD_STAMP: &str = env!("CAGEQ_APO_BUILD");

/// Publish the build stamp so a writer can tell which DLL is actually loaded.
pub fn set_build_stamp(block: &ControlBlock) {
    block.build_stamp.store(BUILD_STAMP.parse().unwrap_or(0), Ordering::Relaxed);
}

/// The loaded APO's build time, or `None` if it published none.
pub fn build_stamp(block: &ControlBlock) -> Option<u64> {
    match block.build_stamp.load(Ordering::Relaxed) {
        0 => None,
        v => Some(v),
    }
}
/// Publish the rate this APO locked to, so the writer can compute coefficients for it.
pub fn set_sample_rate(block: &ControlBlock, hz: u32) {
    block.sample_rate.store(hz, Ordering::Relaxed);
}

/// The endpoint's sample rate, or `None` if no APO has published one yet.
///
/// The writer must not fall back to a guess: coefficients computed for the wrong rate produce
/// a correction silently applied at the wrong frequencies, which is worse than not applying
/// one at all because nothing looks broken.
pub fn sample_rate(block: &ControlBlock) -> Option<u32> {
    match block.sample_rate.load(Ordering::Relaxed) {
        0 => None,
        hz => Some(hz),
    }
}

/// Take over a block for an engine locked at `hz`, and return the sequence number it should count
/// as already seen.
///
/// A new block is all zeros: nothing published, so 0. One that was already there keeps its last
/// correction (0, so the engine applies it), unless it was made for another rate: those
/// coefficients would put every filter at the wrong frequency. They are dropped then, and the
/// engine keeps the correction it computed from its config file. The sequence moves on so the
/// writer sees that the block changed under it.
///
/// Called at lock time, before audio runs. The rate is stored first, so a writer publishing at the
/// same moment can tell from it that it used the old one.
pub fn adopt_block(block: &mut ControlBlock, hz: u32) -> u32 {
    let before = block.sample_rate.swap(hz, Ordering::SeqCst);
    if before == 0 || before == hz || sequence(block) == 0 {
        return 0;
    }
    let writing = block.seq.load(Ordering::Relaxed) | 1;
    block.seq.store(writing, Ordering::Relaxed);
    std::sync::atomic::fence(Ordering::Release);
    // Volatile for the same reason as in `publish`.
    unsafe { std::ptr::write_volatile(&mut block.magic, 0) };
    let seq = writing.wrapping_add(1);
    block.seq.store(seq, Ordering::Release);
    set_ack(block, seq, ACK_APPLIED); // nothing is waiting to be applied
    seq
}

/// Verdicts the APO reports back through [`ControlBlock::ack`].
pub const ACK_APPLIED: u32 = 0;
/// Structurally valid, but the combined chain would exceed the engine's loudness ceiling.
/// The correction was NOT applied; whatever was running still is.
pub const ACK_TOO_LOUD: u32 = 1;

/// Record what the APO did with update `seq`. Outbound only, and a single relaxed store —
/// it runs on the real-time thread and nothing here is ordered against anything else.
pub fn set_ack(block: &ControlBlock, seq: u32, code: u32) {
    block.ack.store(((seq as u64) << 32) | code as u64, Ordering::Relaxed);
}

/// Read back the APO's verdict as `(seq, code)`.
///
/// The writer compares `seq` against its own publish: an older `seq` simply means the APO has
/// not looked yet, which during normal operation lasts less than one buffer.
pub fn ack(block: &ControlBlock) -> (u32, u32) {
    let packed = block.ack.load(Ordering::Relaxed);
    ((packed >> 32) as u32, packed as u32)
}

/// Wait up to `timeout` for the APO's verdict on update `seq` (an `ACK_` code), or `None` if it
/// hasn't looked by then. The APO reads the block once per audio buffer, so with audio flowing
/// that is at most a buffer away; nothing flowing (an open stream playing nothing) means no
/// answer at all, which a writer has to treat the way it did before verdicts existed.
pub fn await_verdict(block: &ControlBlock, seq: u32, timeout: std::time::Duration) -> Option<u32> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let (acked, code) = ack(block);
        if acked == seq {
            return Some(code);
        }
        if std::time::Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
}

/// Take a consistent snapshot, if there is one.
///
/// **Runs on the real-time thread**: bounded work, no allocation, no locking, and it never
/// retries — a torn read is discarded and the previous coefficients stay in force for one
/// more buffer, which is inaudible and cannot stall the audio callback.
///
/// Validation happens *after* the seqlock check, so a value being validated cannot have been
/// changing while it was inspected.
pub fn try_read(block: &ControlBlock, out: &mut Snapshot) -> ReadOutcome {
    // Acquire: nothing below may be hoisted above this read.
    let before = block.seq.load(Ordering::Acquire);
    if !before.is_multiple_of(2) {
        return ReadOutcome::Torn; // writer mid-update
    }

    // Every payload field below is read via `read_volatile`, not a plain field load. `block` is
    // mapped shared memory: the writer touching it is a *different process*, invisible to this
    // compilation's own aliasing/data-race analysis, so nothing here can rely on the compiler
    // treating a `&ControlBlock` the way it would treat an ordinary, privately-owned reference
    // (in particular: never assuming a plain field keeps returning the same value on a second
    // read, or reordering a plain load across the atomic fences above/below). The surrounding
    // seqlock fence is necessary but not sufficient for that guarantee on its own — see the
    // struct's own doc for why `heartbeat`/`ack`/`sample_rate`/`build_stamp` are already real
    // atomics rather than plain fields for the identical reason; these fields just have no
    // matching atomic width (`f64`, or a 40-byte `RawCoeffs`), so `read_volatile` is the
    // equivalent tool. Volatile does not by itself defend against a torn *value* — the trailing
    // `seq` recheck below still does that; it only stops the *compiler* from doing something
    // additionally wrong on top of a torn value it never expected to see change at all.
    let magic = unsafe { std::ptr::read_volatile(&block.magic) };
    let version = unsafe { std::ptr::read_volatile(&block.version) };
    if magic != CONTROL_MAGIC || version != CONTROL_VERSION {
        return ReadOutcome::Unrecognised;
    }

    let count = unsafe { std::ptr::read_volatile(&block.band_count) } as usize;
    if count > MAX_BANDS {
        return ReadOutcome::Rejected;
    }
    let preamp = unsafe { std::ptr::read_volatile(&block.preamp_db) };
    let crossfade = unsafe { std::ptr::read_volatile(&block.crossfade) } != 0;

    let mut staged = [Coeffs::PASSTHROUGH; MAX_BANDS];
    for i in 0..count {
        let raw = unsafe { std::ptr::read_volatile(&block.coeffs[i]) };
        if !raw.is_safe() {
            return ReadOutcome::Rejected;
        }
        staged[i] = raw.to_coeffs();
    }

    // Re-check: if the writer touched anything while we copied, everything above is suspect
    // and gets discarded rather than half-applied. The fence keeps the copy above the
    // re-check; an Acquire load alone only keeps what follows it below.
    std::sync::atomic::fence(Ordering::Acquire);
    if block.seq.load(Ordering::Relaxed) != before {
        return ReadOutcome::Torn;
    }

    // Validated last because it does not participate in tearing the same way — but still
    // inside the fence, so the value checked is the value taken.
    if !(preamp.is_finite() && (MIN_PREAMP_DB..=MAX_PREAMP_DB).contains(&preamp)) {
        return ReadOutcome::Rejected;
    }

    out.preamp_db = preamp;
    out.band_count = count;
    out.crossfade = crossfade;
    out.coeffs = staged;
    ReadOutcome::Updated(before)
}

/// Publish a coefficient set into the block, seqlock-correctly.
///
/// The APO does not call this — CAGEq does, from the other side of the boundary. It lives
/// here so both halves of the protocol are written and tested together; a seqlock whose two
/// sides are implemented in different files by different people is a race waiting to happen.
///
/// Returns `false` without publishing anything if the set would be refused by [`try_read`],
/// so a bug on the writer's side surfaces there rather than as a silently ignored update.
pub fn publish(block: &mut ControlBlock, preamp_db: f64, coeffs: &[RawCoeffs], crossfade: bool) -> bool {
    if coeffs.len() > MAX_BANDS
        || !(preamp_db.is_finite() && (MIN_PREAMP_DB..=MAX_PREAMP_DB).contains(&preamp_db))
        || !coeffs.iter().all(RawCoeffs::is_safe)
    {
        return false;
    }

    // See `try_read`'s matching comment: every payload field is written via `write_volatile`
    // rather than a plain store, for the same cross-process-mutation reason (here: so the
    // compiler cannot elide, merge, or reorder a write the *reader* process depends on
    // actually landing in memory, since nothing in this process's own view of `block` looks
    // like it is ever read back).
    unsafe {
        std::ptr::write_volatile(&mut block.magic, CONTROL_MAGIC);
        std::ptr::write_volatile(&mut block.version, CONTROL_VERSION);
    }

    // Odd: readers now know the payload is in flux. The fence keeps the payload writes below
    // it; a Release store alone only keeps what came before it above.
    //
    // `| 1`, not `+ 1`: a writer that died between these two stores left the count odd, and
    // counting on from there would mark every finished update as one in flux, for good.
    let writing = block.seq.load(Ordering::Relaxed) | 1;
    block.seq.store(writing, Ordering::Relaxed);
    std::sync::atomic::fence(Ordering::Release);

    unsafe {
        std::ptr::write_volatile(&mut block.preamp_db, preamp_db);
        std::ptr::write_volatile(&mut block.band_count, coeffs.len() as u32);
        std::ptr::write_volatile(&mut block.crossfade, crossfade as u32);
        for (i, c) in coeffs.iter().enumerate() {
            std::ptr::write_volatile(&mut block.coeffs[i], *c);
        }
        for slot in block.coeffs.iter_mut().skip(coeffs.len()) {
            std::ptr::write_volatile(slot, RawCoeffs::default());
        }
    }

    // Even again, and Release so a reader that sees this value also sees everything above.
    block.seq.store(writing.wrapping_add(1), Ordering::Release);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A new stream taking over a block the app still held keeps its correction, unless that was
    /// made for another rate: then it's dropped, and the next publish works as usual.
    #[test]
    fn taking_over_a_block_keeps_its_correction_only_at_the_same_rate() {
        let mut snap = Snapshot::default();
        let mut b = zeroed();
        assert_eq!(adopt_block(&mut b, 48_000), 0);
        assert_eq!((sample_rate(&b), sequence(&b)), (Some(48_000), 0));
        assert!(publish(&mut b, -6.0, &[stable()], false));

        let seen = adopt_block(&mut b, 48_000);
        assert_ne!(sequence(&b), seen, "same rate: the engine has to apply it");
        assert!(matches!(try_read(&b, &mut snap), ReadOutcome::Updated(_)));

        let before = sequence(&b);
        let seen = adopt_block(&mut b, 96_000);
        assert_eq!(sample_rate(&b), Some(96_000));
        assert_eq!(sequence(&b), seen, "other rate: nothing left to apply");
        assert_ne!(seen, before, "the writer has to see that the block changed");
        assert_eq!(ack(&b), (seen, ACK_APPLIED));
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Unrecognised);

        assert!(publish(&mut b, -7.0, &[stable()], false));
        assert_ne!(sequence(&b), seen);
        assert!(matches!(try_read(&b, &mut snap), ReadOutcome::Updated(_)));
        assert_eq!(snap.preamp_db, -7.0);
    }

    /// The app can die in the middle of a publish, leaving the count odd. The next one repairs it.
    #[test]
    fn a_publish_recovers_from_a_writer_that_died_in_one() {
        let mut b = zeroed();
        assert!(publish(&mut b, -6.0, &[stable()], false));
        let died_in = b.seq.load(Ordering::Relaxed) + 1;
        b.seq.store(died_in, Ordering::Relaxed);
        let mut snap = Snapshot::default();
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Torn);

        assert!(publish(&mut b, -7.0, &[stable()], false));
        assert!(matches!(try_read(&b, &mut snap), ReadOutcome::Updated(_)));
        assert_eq!(snap.preamp_db, -7.0);
    }

    /// The verdict channel. A writer cannot predict whether an update will be applied: it can
    /// check stability, finiteness and range, but the loudness ceiling is a property of the
    /// combined chain and lives in the engine — so a stable, in-range +39 dB filter publishes
    /// happily and is then declined. Without this the writer reports success for a correction
    /// that never took effect, which is exactly what the VM run showed.
    #[test]
    fn the_apo_can_report_a_verdict_the_writer_could_not_predict() {
        let mut b = zeroed();
        assert!(publish(&mut b, -6.0, &[stable()], false));
        let seq = sequence(&b);

        // Nothing has looked at it yet: the ack still refers to an older sequence.
        assert_ne!(ack(&b).0, seq, "an unexamined update must not read as acknowledged");

        set_ack(&b, seq, ACK_APPLIED);
        assert_eq!(ack(&b), (seq, ACK_APPLIED));

        // A later update declined by the engine.
        assert!(publish(&mut b, -6.0, &[stable(), stable()], false));
        let seq2 = sequence(&b);
        set_ack(&b, seq2, ACK_TOO_LOUD);
        assert_eq!(ack(&b), (seq2, ACK_TOO_LOUD));
        assert_ne!(seq, seq2, "each publish must be separately acknowledgeable");
    }
    /// The verdict a writer waits for: the APO's answer to its own update, not an older one,
    /// and nothing at all once the wait runs out.
    #[test]
    fn a_writer_can_wait_for_the_verdict_on_its_own_update() {
        let b = zeroed();
        set_ack(&b, 4, ACK_APPLIED);
        let wait = std::time::Duration::from_millis(30);
        assert_eq!(await_verdict(&b, 6, wait), None, "an older update's verdict is not this one's");
        std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(5));
                set_ack(&b, 6, ACK_TOO_LOUD);
            });
            assert_eq!(await_verdict(&b, 6, std::time::Duration::from_secs(2)), Some(ACK_TOO_LOUD));
        });
    }

    /// A block in the state a freshly-created mapping would be: all zeroes.
    fn zeroed() -> ControlBlock {
        ControlBlock {
            magic: 0,
            version: 0,
            seq: AtomicU32::new(0),
            band_count: 0,
            preamp_db: 0.0,
            crossfade: 0,
            coeffs: [RawCoeffs::default(); MAX_BANDS],
            heartbeat: AtomicU64::new(0),
            ack: AtomicU64::new(0),
            sample_rate: AtomicU32::new(0),
            build_stamp: AtomicU64::new(0),
        }
    }

    /// A stable, ordinary filter — a gentle peaking band's coefficients.
    fn stable() -> RawCoeffs {
        RawCoeffs { b0: 1.02, b1: -1.9, b2: 0.89, a1: -1.9, a2: 0.91 }
    }

    #[test]
    fn publish_then_read_round_trips() {
        let mut b = zeroed();
        assert!(publish(&mut b, -6.0, &[stable(), stable()], false));

        let mut snap = Snapshot::default();
        match try_read(&b, &mut snap) {
            ReadOutcome::Updated(_) => {}
            other => panic!("expected Updated, got {other:?}"),
        }
        assert_eq!(snap.band_count, 2);
        assert_eq!(snap.preamp_db, -6.0);
        assert_eq!(snap.coeffs[0].b0, 1.02);
        // Unused slots are identity, so a shrinking set cannot leave a stale filter running.
        assert_eq!(snap.coeffs[2].b0, Coeffs::PASSTHROUGH.b0);
        assert!(!snap.crossfade, "the default publish must not request a crossfade");
    }

    /// The `crossfade` flag itself — see `ControlBlock::crossfade`'s doc — round-trips
    /// independently of the coefficients, and toggling it between two publishes is
    /// distinguishable, the same way the sequence number is.
    #[test]
    fn the_crossfade_flag_round_trips_and_is_not_sticky() {
        let mut b = zeroed();
        let mut snap = Snapshot::default();

        assert!(publish(&mut b, 0.0, &[stable()], true));
        assert!(matches!(try_read(&b, &mut snap), ReadOutcome::Updated(_)));
        assert!(snap.crossfade, "a crossfade publish must read back as one");

        // A later ordinary publish must not leave the previous push's flag set — it is part
        // of each publish's own payload, not a persistent mode.
        assert!(publish(&mut b, 0.0, &[stable()], false));
        assert!(matches!(try_read(&b, &mut snap), ReadOutcome::Updated(_)));
        assert!(!snap.crossfade, "crossfade must not stick across an unrelated publish");
    }

    /// A zeroed mapping is not a valid block. This is the state the memory is in before the
    /// writer has ever published, and reading it must not be mistaken for "no filters".
    #[test]
    fn an_unwritten_block_is_unrecognised() {
        let b = zeroed();
        let mut snap = Snapshot::default();
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Unrecognised);
    }

    #[test]
    fn foreign_or_future_layouts_are_refused() {
        let mut b = zeroed();
        publish(&mut b, 0.0, &[stable()], false);

        b.magic = 0xDEAD_BEEF;
        let mut snap = Snapshot::default();
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Unrecognised);

        b.magic = CONTROL_MAGIC;
        b.version = CONTROL_VERSION + 1;
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Unrecognised);
    }

    /// A write in progress, and a write that completes mid-read, must both be discarded
    /// rather than half-applied.
    #[test]
    fn torn_reads_are_detected_not_half_applied() {
        let mut b = zeroed();
        publish(&mut b, -3.0, &[stable()], false);
        let mut snap = Snapshot::default();

        // Writer mid-update: seq is odd.
        b.seq.store(7, Ordering::Release);
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Torn);

        // …and an even counter reads cleanly again once the writer has finished.
        b.seq.store(8, Ordering::Release);
        assert!(matches!(try_read(&b, &mut snap), ReadOutcome::Updated(8)));
    }

    /// The other half of the seqlock: an update that *completes while the read is in flight*
    /// must also be discarded. Exercised for real, with a writer thread racing the reader —
    /// the reader must only ever return snapshots that were internally consistent, never a
    /// mixture of two publishes.
    ///
    /// **Genuinely racing, not just concurrent.** An earlier version of this test put `block`
    /// behind a `Mutex` and had both the writer and the reader lock it around every single
    /// `publish`/`try_read` call — which fully serializes them: the reader could then never
    /// actually observe an in-flight write, so the test would have passed even if `try_read`'s
    /// tear detection were completely broken. This version shares a raw pointer instead, with
    /// no lock around either side at all, mirroring `channel.rs`'s own access pattern (a raw
    /// pointer into shared memory, dereferenced fresh on each call) — synchronised only by the
    /// seqlock itself, which is the actual property under test.
    #[test]
    fn a_racing_writer_never_yields_a_mixed_snapshot() {
        use std::sync::atomic::AtomicBool;
        use std::sync::Arc;

        // Raw pointers aren't `Send`/`Sync` by default; this wrapper asserts what the test is
        // actually exercising — that unsynchronised concurrent access to the pointee is safe
        // *because of the seqlock protocol*, not despite bypassing it.
        struct RacyPtr(*mut ControlBlock);
        unsafe impl Send for RacyPtr {}
        unsafe impl Sync for RacyPtr {}

        // Two publishes distinguishable in *every* field, so any mixture is detectable.
        let a = RawCoeffs { b0: 0.5, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.5 };
        let z = RawCoeffs { b0: 0.9, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.9 };

        let ptr = RacyPtr(Box::into_raw(Box::new(zeroed())));
        let stop = Arc::new(AtomicBool::new(false));

        let writer = {
            let ptr = RacyPtr(ptr.0);
            let stop = Arc::clone(&stop);
            std::thread::spawn(move || {
                // Binds the *whole* wrapper (not just the `.0` field) so 2021 edition's
                // disjoint-capture rules move `RacyPtr` itself into the closure — the point of
                // the wrapper's `unsafe impl Send` — rather than silently capturing the bare
                // `*mut ControlBlock` field instead, which isn't `Send` on its own.
                let ptr = ptr;
                // SAFETY: outlives this thread (joined below, before the block is freed); the
                // reader below only ever calls `try_read`, which touches nothing but through
                // the seqlock-guarded, volatile accesses `publish` itself uses.
                let block = unsafe { &mut *ptr.0 };
                let mut flip = false;
                while !stop.load(Ordering::Relaxed) {
                    if flip {
                        publish(block, -3.0, &[a, a, a], false);
                    } else {
                        publish(block, -9.0, &[z], false);
                    }
                    flip = !flip;
                }
            })
        };

        // SAFETY: same block as the writer thread's, for as long as it runs — see its own
        // comment; `try_read` never assumes exclusive access, by construction.
        let block = unsafe { &*ptr.0 };
        let mut snap = Snapshot::default();
        for _ in 0..200_000 {
            if let ReadOutcome::Updated(_) = try_read(block, &mut snap) {
                // Whatever we got must be one publish or the other, never a blend of the two.
                let consistent = (snap.preamp_db == -3.0
                    && snap.band_count == 3
                    && snap.coeffs[0].b0 == a.b0)
                    || (snap.preamp_db == -9.0
                        && snap.band_count == 1
                        && snap.coeffs[0].b0 == z.b0);
                assert!(consistent, "torn snapshot escaped validation: {snap:?}");
            }
        }

        stop.store(true, Ordering::Relaxed);
        writer.join().unwrap();
        // SAFETY: both threads are done touching it.
        unsafe { drop(Box::from_raw(ptr.0)) };
    }

    /// The core safety property: an unstable filter is refused. Its output grows without
    /// bound, which reaches someone's ears before it reaches a debugger.
    #[test]
    fn unstable_filters_are_refused() {
        let unstable = [
            RawCoeffs { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 1.5 },   // |a2| >= 1
            RawCoeffs { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: -1.0 },  // |a2| == 1, marginal
            RawCoeffs { b0: 1.0, b1: 0.0, b2: 0.0, a1: 2.0, a2: 0.5 },   // |a1| >= 1 + a2
            RawCoeffs { b0: 1.0, b1: 0.0, b2: 0.0, a1: -1.6, a2: 0.5 },  // and the mirror
        ];
        for u in unstable {
            assert!(!u.is_safe(), "accepted an unstable filter: {u:?}");
            let mut b = zeroed();
            assert!(!publish(&mut b, 0.0, &[u], false), "published an unstable filter: {u:?}");
        }
        // A real filter sits comfortably inside the triangle.
        assert!(stable().is_safe());
    }

    #[test]
    fn non_finite_values_are_refused() {
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let mut c = stable();
            c.b0 = bad;
            assert!(!c.is_safe(), "accepted b0 = {bad}");
            let mut c = stable();
            c.a1 = bad;
            assert!(!c.is_safe(), "accepted a1 = {bad}");

            let mut b = zeroed();
            assert!(!publish(&mut b, bad, &[stable()], false), "published preamp = {bad}");
        }
    }

    /// Bounds are enforced on the reader's side too, not just the writer's — the writer is a
    /// separate process and could be a different build, or not ours at all.
    #[test]
    fn the_reader_does_not_trust_the_writer() {
        let mut b = zeroed();
        publish(&mut b, 0.0, &[stable()], false);
        let mut snap = Snapshot::default();

        // A count past the end of the array: the one field that could make the reader walk
        // off the block if it were believed.
        b.band_count = (MAX_BANDS + 1) as u32;
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Rejected);
        b.band_count = u32::MAX;
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Rejected);

        // Dangerous gain written straight into the block, bypassing `publish`.
        b.band_count = 1;
        b.preamp_db = 60.0;
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Rejected);

        // An unstable filter written directly.
        b.preamp_db = 0.0;
        b.coeffs[0] = RawCoeffs { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 2.0 };
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Rejected);
    }

    /// A rejected or torn read must leave the caller's snapshot untouched, so the previous
    /// correction stays in force rather than being partially overwritten.
    #[test]
    fn a_failed_read_does_not_disturb_the_previous_snapshot() {
        let mut b = zeroed();
        publish(&mut b, -6.0, &[stable()], false);
        let mut snap = Snapshot::default();
        assert!(matches!(try_read(&b, &mut snap), ReadOutcome::Updated(_)));
        let good = snap;

        b.coeffs[0].a2 = 5.0; // now unstable
        assert_eq!(try_read(&b, &mut snap), ReadOutcome::Rejected);
        assert_eq!(snap.preamp_db, good.preamp_db);
        assert_eq!(snap.band_count, good.band_count);
        assert_eq!(snap.coeffs[0].b0, good.coeffs[0].b0);
    }

    /// The sequence number lets the caller skip work it has already done — an update is
    /// published once but read on every buffer.
    #[test]
    fn the_sequence_number_identifies_an_update() {
        let mut b = zeroed();
        let mut snap = Snapshot::default();

        publish(&mut b, -1.0, &[stable()], false);
        let ReadOutcome::Updated(first) = try_read(&b, &mut snap) else { panic!("expected Updated") };
        let ReadOutcome::Updated(again) = try_read(&b, &mut snap) else { panic!("expected Updated") };
        assert_eq!(first, again, "an unchanged block must report the same sequence");

        publish(&mut b, -2.0, &[stable()], false);
        let ReadOutcome::Updated(second) = try_read(&b, &mut snap) else { panic!("expected Updated") };
        assert_ne!(first, second, "a new publish must be distinguishable");
    }

    /// Publishing fewer bands than before must actually stop the dropped ones.
    #[test]
    fn shrinking_the_set_clears_the_tail() {
        let mut b = zeroed();
        publish(&mut b, 0.0, &[stable(), stable(), stable()], false);
        publish(&mut b, 0.0, &[stable()], false);

        let mut snap = Snapshot::default();
        assert!(matches!(try_read(&b, &mut snap), ReadOutcome::Updated(_)));
        assert_eq!(snap.band_count, 1);
        assert_eq!(snap.coeffs[1].b0, Coeffs::PASSTHROUGH.b0);
        assert_eq!(b.coeffs[1], RawCoeffs::default(), "stale coefficients left in the block");
    }
}
