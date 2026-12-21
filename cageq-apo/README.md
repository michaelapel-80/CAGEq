# cageq-apo — CAGEq's own Audio Processing Object

CAGEq's own audio engine, the alternative to Equalizer APO. A COM DLL loaded into
`audiodg.exe`, implementing only the subset CAGEq actually uses: peaking, shelf, band-pass
and high-pass biquads (RBJ or warping-corrected) plus a preamp, retuned in place over a live
control channel instead of EqAPO's file-reload model.

Users never touch the scripts below: the app's setup panel drives `cageq-apo-setup.exe`
(`cageq-apo-backend`), which installs, registers and attaches the DLL. The scripts are for
testing a build by hand on a VM.

## Why it is half C++

An APO has to survive audiodg's load handshake, and what reliably does is
`CBaseAudioProcessingObject` from the Windows SDK — format negotiation, connection
validation, buffer bookkeeping. It is a C++ class, and **Rust cannot inherit one**. An
earlier spike hand-wrote the `IAudioProcessingObject` vtables instead: it CoCreated fine,
but audiodg silently discarded it mid-handshake.

So `shim/cageq_apo.cpp` inherits that base class and does COM plumbing *and nothing else*,
forwarding across a C ABI to `src/lib.rs`, where all the DSP, filter state and control-channel
logic lives. If audio logic starts appearing in the shim, the split has stopped paying for itself.

> **The base class is in the plain Windows SDK**, under
> `Include/<ver>/um/baseaudioprocessingobject.h` and
> `Lib/<ver>/um/x64/AudioBaseProcessingObjectV140.lib`. **No WDK is required** — the earlier
> spike assumed it was a driver-kit component and abandoned the base class over it.

## Build

```
build.bat
```

Needs VS2022 with the C++ toolset, the Windows SDK, and cargo. Building is harmless
anywhere: it neither registers the COM server nor touches any audio endpoint.

Produces a **self-contained** `build/CAGEqApo.dll` (x64) — both halves link the CRT
statically, so it imports only OS libraries. That is deliberate: inside audiodg
(LocalService, session 0) a missing `VCRUNTIME140.dll` is a silent load failure that looks
exactly like "our APO is broken".

`LNK4217` about `__stdio_common_vswprintf` during the link is expected and benign — the
SDK's base-class lib was built against the dynamic CRT and imports a symbol we now provide
statically. The linker resolves it correctly.

## ⚠ Registering — snapshotted VM only

`scripts/register.ps1` edits an audio endpoint's effect chain and restarts the audio
service. The APO then runs **inside the process that owns audio for the whole machine**. A
broken one can silence an endpoint.

Take a VM snapshot first. `unregister.ps1` restores the endpoint from a backup this makes,
but the snapshot is the thing that always works.

## Testing a build by hand

The first question for any new build is **does it load into audiodg and pass audio?** Ask it
with no correction written for the endpoint (the APO then passes audio through unchanged), so a
failure isn't mixed up with a filter problem.

On the VM, elevated:

1. `scripts\register.ps1` — lists endpoints. Pick a **scratch** one with `fx=True`.
2. `scripts\register.ps1 -EndpointId <GUID>`
3. Play audio on that endpoint. audiodg only loads APOs once a stream is running.
4. Process Explorer → `audiodg.exe` → lower pane (Ctrl+D, DLL view) → look for `CAGEqApo.dll`.

| Result | Meaning |
|---|---|
| Loaded **and** audio still plays | It loads and passes audio through |
| Not loaded | Check `DisableProtectedAudioDG=1` first (see below) — that is the gate. Then try `-Slot LFX`, then Event Viewer → System |
| Loaded but silence | It loads but the RT path or format negotiation is wrong — the more informative failure |

5. Soak ~10 minutes: start/stop playback, change the endpoint's sample format, switch the
   default device. Watch for glitches, audiodg CPU spikes, crashes.
6. `scripts\unregister.ps1 -EndpointId <GUID>`, then revert the snapshot.

## The load gate — signing is NOT it

Measured, rather than assumed:

| | Result |
|---|---|
| `DisableProtectedAudioDG` = 0 / unset, unsigned | does **not** load |
| `DisableProtectedAudioDG` = 0 / unset, self-signed | does **not** load |
| `DisableProtectedAudioDG` = 1, unsigned | **loads** |

Windows' APO signature check is not satisfiable with a self-signed certificate, and that
registry key disables the check outright. So the deployment requirement is one machine-wide
DWORD, set once at install time (needs admin):

```
HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Audio
    DisableProtectedAudioDG (DWORD) = 1
```

**This is exactly what Equalizer APO's own installer does** (`Setup/Setup.nsi:279`, removed
again on uninstall at `:332`; its `Wiki/Developer.txt` states the purpose outright), and the
shipped `EqualizerAPO.dll` is itself unsigned. So anyone who has Equalizer APO installed
already has this key set; for everyone else the setup panel's "open the gate" step
(`cageq-apo-setup open-gate`) sets it.

## Attaching to an endpoint takes three values, not one

Found the hard way — on a clean machine the APO simply never loaded, with no error anywhere,
until Equalizer APO had been installed once. Per endpoint, in
`…\MMDevices\Audio\Render\{id}\FxProperties`:

| Value | Type | Why |
|---|---|---|
| `{d04e05a6-…},7` | `REG_SZ` = our CLSID | which APO occupies the EFX slot |
| `{d3993a3f-…},7` | `REG_MULTI_SZ` = `{C18E2F7E-933D-4965-B7D1-1EEF228D2AF3}` | **which processing modes it supports — Windows will not load an APO in a slot that doesn't declare them** |
| `{1da5d803-…},5` | absent | `PKEY_AudioEndpoint_Disable_SysFx`; if set, the whole effect chain is bypassed |

The processing-modes value is the one that bites: EqAPO's installer writes it only
`if (!exists)`, so once it had run, our CLSID silently inherited its declaration. On a clean
machine there is nothing to inherit and the APO is skipped in silence. So
`cageq-apo-setup attach` writes all three itself. (`{C18E2F7E-…}` is `AUDIO_SIGNALPROCESSINGMODE_DEFAULT`; slot
index 7 = EFX, 6 = MFX, 5 = SFX — the legacy LFX/GFX slots predate processing modes.)

Trade-off to carry into the UI, quoting EqAPO's own docs: applications requiring a secure
audio path may change behaviour or refuse to output audio.

## The correction it applies

Per endpoint, at `%ProgramData%\CAGEq\apo\{endpoint-guid}.cfg`, loaded at `LockForProcess`:

```
cageq-apo 1
preamp -9.5
band PK 105 6.0 0.70
band HSC 8000 -3.0 0.70
```

Persistent by design: EqualizerAPO reads `config.txt` at load, so a correction is active from
boot whether or not a GUI is running, and an APO driven only by the live control channel would
apply EQ *only while CAGEq is open*. The control channel (`src/control.rs`) layers on top of the
file, for edit latency only. The format, including version 2's `model analog-matched` and the
`HPQ` high-pass token, is documented in `src/config.rs`. Write one by hand with
`scripts\write-config.ps1`.

**This file is parsed inside audiodg — a service account — from a path an unelevated user can
write.** The parser treats it as hostile: reparse points refused (a directory junction needs
no privilege and could aim it at a file the user cannot read), reads capped at 64 KiB (an
unbounded read there is a machine-wide audio outage), errors that never echo file content,
and refuse-don't-clamp bounds on gain, Q, preamp and frequency — the last of which is a
safety limit as much as a security one, since a filter at or above Nyquist can be unstable
and an unstable biquad's output grows without bound.

That is defence in depth, not the fence: **that directory must be ACL'd** so it is not
writable by every user on the machine (`cageq-apo-setup` does this as part of setup;
`write-config.ps1 -Elevated` does it by hand), or one user can silently alter another's EQ
regardless of how careful the parser is.

## Files

| Path | |
|---|---|
| `src/lib.rs` | Rust core — RT contract and the C ABI the shim calls. Everything with judgement in it is under `src/` |
| `src/dsp.rs` | The filter engine: biquad cascade, preamp, coefficient ramps and crossfades |
| `src/config.rs` | The persistent per-endpoint config and its parser |
| `src/control.rs`, `src/channel.rs` | The live control channel: protocol, and the shared-memory plumbing |
| `shim/cageq_apo.cpp` | C++ COM shim — base class, class factory, registration |
| `shim/cageq_apo.def` | DLL exports (the four COM entry points) |
| `build.bat` | Builds both halves into `build/CAGEqApo.dll` |
| `scripts/register.ps1` | Register + attach to one endpoint (**VM only**) |
| `scripts/unregister.ps1` | Detach + unregister, restoring from backup |
| `scripts/write-config.ps1` | Write a correction for one endpoint; `-Elevated` also locks the directory's ACL |
| `scripts/sign.ps1` | Self-signed Authenticode, in-box tooling only (**VM only**) |

CLSID `{530052E1-2CD4-400A-AC2B-0D19273AD5B7}` is declared in `shim/cageq_apo.cpp`,
`cageq-apo-backend` (`setup.rs`, `lib.rs`) and the two registration scripts — keep them in sync.
