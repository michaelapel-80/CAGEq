# Deploying CAGEq

**Platform:** Windows x64.

The installer is **self-contained**: the AutoEq fitting pipeline (interpolation, the
peak-detection/slope-limiting curve builder, the SLSQP parametric-EQ solver) and the
measurement/target catalogue fetch are native Rust (`cageq-peq-solver`/`cageq-catalog`), so
the target machine needs **no Python** — the app never spawns one.

## For end users (one-click)

1. **Run `CAGEq_<version>_x64-setup.exe`.** It installs CAGEq and bootstraps the
   Microsoft Edge WebView2 runtime if missing (Windows 11 already has it). The installer isn't
   code-signed (no certificate), so Windows SmartScreen will show an "unknown publisher"
   warning the first time — "More info" → "Run anyway" to proceed.
2. Launch CAGEq and pick your output device. CAGEq needs an audio engine attached to that
   device before **Apply** does anything audible — **installing Equalizer
   APO is no longer required**, there are two options:
   * **CAGEq's own engine** — no separate install. The header's **Engine** button reads red
     ("needs setup") until something is attached; click it and step through the setup panel —
     three elevated steps the first time (register, open the gate, then attach the device;
     each is its own UAC prompt), just one more Attach prompt per additional device after that.
     No reboot: the setup restarts Windows' audio service itself, which interrupts playback
     machine-wide for a moment.
   * **Equalizer APO** — if you already have it, or want its other features too. Install it,
     run its Configurator (`DeviceSelector.exe`) and tick the output device; it restarts the
     audio service the same way, so no reboot either. CAGEq detects and drives it automatically
     once it's there.
3. Pick a headphone + measurement, a target, and **Apply** — audio changes.

To remove CAGEq, uninstall it in Windows' settings. If its own engine is set up, Windows asks for
administrator permission once more, to take that off the machine too (audio cuts out briefly).

That's it. First launch fetches the ~6800-headphone AutoEq index once (~9 s, needs
internet); measurement CSVs are fetched on demand and cached under `%LOCALAPPDATA%\CAGEq\cache`.
With neither engine attached yet, CAGEq still launches normally (it points Equalizer APO's
backend at a harmless scratch folder rather than erroring) and simply waits for setup.

**Note:** with Equalizer APO as the active engine, **Apply** writes to its real config dir,
changing playback there directly — set `CAGEQ_CONFIG_DIR=<folder>` to write to a scratch
folder instead (there's no in-app indicator of this; check the folder itself to confirm).
This override is specific to the Equalizer APO path; CAGEq's own engine always keeps its
per-endpoint configuration under the fixed `%ProgramData%\CAGEq\apo` (not redirectable —
`audiodg` needs to read it as LocalService, the same constraint the DLL's own install location
is under, see "CAGEq's own APO" below). Launching CAGEq twice focuses the existing window (single instance).

## For maintainers (building the installer)

**Automated:** pushing a `v*` tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml),
which does exactly the steps below on a `windows-2022` GitHub-hosted runner and publishes the
resulting installer to that tag's Release. `workflow_dispatch` runs the same pipeline manually
(installer available as a workflow artifact) without publishing anything, for testing the
pipeline itself. What follows is that same process by hand — useful for local testing, or if the
automated one ever needs debugging.

**Before tagging:** update [`RELEASE_NOTES.md`](RELEASE_NOTES.md) with a short, plain-language
summary of *this* release — it's published as the GitHub Release's own description (pre-pended
to the auto-generated commit list, not replacing it), so it's what a reader sees first instead of
having to reconstruct what changed from the raw log. It's overwritten each release, not a
cumulative changelog — the previous release's text is still recoverable from git history if ever
needed.

Build the app (no Python setup needed — `cageq-core` builds and drives the fitting pipeline
directly):

```powershell
# 1. Build CAGEq's own APO + its setup helper into cageq-app\src-tauri\apo\
cd cageq-app
.\scripts\build-apo.ps1
cd ..
# 2. Build the installer
cd cageq-app
npm run tauri build -- --bundles nsis
#   -> src-tauri\target\release\bundle\nsis\CAGEq_<version>_x64-setup.exe  (~4 MB)
```

Step 2 will **refuse to run** (`beforeBuildCommand` → `scripts\check-apo-staleness.ps1 -Block`) if
anything under `cageq-apo`, `cageq-biquad`, `cageq-apo-backend`, or `cageq-backend` is newer than what's staged in
`src-tauri\apo\` — i.e. if step 1 was skipped, or those crates changed after the last time it ran.
Re-run `build-apo.ps1` and try again. (`npm run tauri dev` runs the same check but only warns, so a
frontend-only dev session isn't blocked by an unrelated stale APO build.)

Building `cageq-peq-solver` needs CMake (for `nlopt-sys`'s vendored NLopt build) on top of the
usual MSVC Rust prerequisites — see that crate's own doc if `cargo build` fails looking for it.
The frontend build (`npm run dev`/`npm run build`, and so step 2) also compiles
`cageq-biquad-wasm` to WebAssembly, which needs that target installed once:
`rustup target add wasm32-unknown-unknown`.

A Python 3.10 venv under `cageq-sidecar/.venv` (`autoeq`, `numpy`, `scipy`) is still useful for
development — `cageq-core`'s `tests/*_vs_sidecar.rs` and `cageq-peq-solver`/`cageq-catalog`'s own
comparison tests validate the Rust port against it — but it's dev-only tooling, never bundled
into the installer and never spawned by the shipped app.

## CAGEq's own APO

`build-apo.ps1` stages two files into `src-tauri\apo\`, bundled as a Tauri resource and
therefore installed together:

| file | why it ships |
|---|---|
| `CAGEqApo.dll` | the APO itself — the thing audiodg loads |
| `cageq-apo-setup.exe` | the elevated helper the in-app setup panel drives |

They must stay in the **same** directory: the helper looks for the DLL beside itself, which is
what lets `register` install it without being told a path.

**The DLL is not loaded from where it is installed.** `register` copies it to
`%ProgramFiles%\CAGEq\CAGEqApo.dll` and registers *that*. Two independent reasons, either
sufficient on its own:

* `audiodg` runs as **LocalService**, and Tauri's NSIS default is a **per-user** install into
  `%LOCALAPPDATA%` — which a service account cannot read. The DLL would never load, and
  audiodg says nothing when it skips an APO, so the failure would be silent.
* A DLL loaded into a service process **must not be writable by unprivileged users**, or
  replacing it is a privilege escalation. `%ProgramFiles%` is administrator-write,
  everyone-read, which is the shape required.

It also means updating or moving CAGEq cannot leave a registration pointing at a file that has
gone. `register` re-copies each time, so an app update refreshes the installed DLL while the
registry entry keeps pointing at one fixed path.

**An app update alone does not re-run `register`.** Nothing does it automatically — the app
detects staleness (`dll_current`: `cageq_apo::APO_VERSION`, the number *this build* was compiled
with, against a plain-text marker `register` writes alongside the installed DLL at
`%ProgramFiles%\CAGEq\CAGEqApo.version`) and shows an in-app notice; clicking through it re-runs
the same `RegisterServer` action a first-time setup uses. **Not a hash of the DLL's bytes** —
that was the original mechanism, and it meant every dev rebuild looked like a new release
(compiler output isn't byte-reproducible build to build), nagging to re-run an elevated step for
zero actual behaviour change. The trade-off: bumping `APO_VERSION` by hand in `cageq-apo/src/
lib.rs` is now a **real release step**, not automatic — forgetting it means a genuine APO change
ships without the update prompt ever firing. Bump it for anything a user should actually be
prompted to update for (DSP math, the config format, `control::CONTROL_VERSION`, ramp timing);
don't for anything else. This is exactly why step 2 above refuses to build with a stale staged
DLL: shipping an update whose *bundled* copy is itself stale would make that whole detection
meaningless.

Nothing about this is automatic on install: setup is driven from the app's own panel, because
**attaching is a per-endpoint choice** and at install time nobody knows which device the user
wants (and the answer changes when they buy a DAC). An installer *may* call
`cageq-apo-setup.exe register` and `open-gate` for the machine-wide half; the per-device
`attach` belongs to the app.

**Uninstalling does take the engine along.** The uninstaller (`src-tauri/installer-hooks.nsh`) asks
`cageq-apo-setup leftovers` whether anything of it is on the machine and, if so, runs `reset`
elevated: detached everywhere (unplugged devices too) with whatever it displaced put back,
unregistered, DLL, records and corrections deleted. `DisableProtectedAudioDG` is cleared as well,
except while Equalizer APO is installed or if it was already set when CAGEq was first registered.
If the prompt is declined, the user chooses between trying again, keeping CAGEq, and leaving the
engine behind. An upgrade is not an uninstall, although a newer installer runs the old version's
uninstaller by default: that one runs in place instead of from a temp folder, which is how the hook
tells them apart. So picking "Uninstall" on the installer's own maintenance page removes only the
app; uninstall through Windows' settings to remove everything.
