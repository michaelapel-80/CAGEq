/**
 * Biquad response maths for the chart, the undistort inverse filters and every other
 * client-side curve.
 *
 * **Coefficients come from `cageq-biquad`, compiled to WebAssembly** (`cageq-biquad-wasm`,
 * built into `src/wasm/` by `npm run wasm`) — the very code the APO and the fit run, in either
 * {@link ResponseModel}. There used to be a TypeScript transcription of the RBJ formulas here;
 * one source of truth means the chart cannot quietly disagree with what is being heard. Only
 * the *evaluation* (AutoEq's numerically-stable `phi` form of `PEQFilter.fr`) stays in TS.
 *
 * Every function takes the model explicitly and it is required: it must be the *effective*
 * model the core reports (`ApplyResult.model`), and a forgotten argument would otherwise draw
 * RBJ over a warping-corrected correction without anyone noticing.
 *
 * Computing this client-side is what makes dragging instant — no IPC round-trip per
 * frame (performance rule: a drag recomputes only the additive curve).
 * {@link initBiquad} must have resolved before any of it runs (`main.tsx` awaits it before
 * rendering).
 */

import initWasm from "./wasm/cageq_biquad.wasm?init";

export type FilterKind = "Peaking" | "LowShelf" | "HighShelf" | "Bandpass" | "Tilt" | "HighPass";
/** `slope` (dB/oct, one of {@link HP_SLOPES}) marks a user-facing `HighPass` band; see
 *  {@link expandHighPass}. A `HighPass` without it is one second-order section at `q` — what the
 *  backend receives and hands back. `gain_db` means nothing on either. */
export type Band = { kind: FilterKind; freq_hz: number; gain_db: number; q: number; slope?: number };
/** How bands are realised — mirrors `cageq_backend::ResponseModel` (serde's unit-variant names). */
export type ResponseModel = "Rbj" | "AnalogMatched";

type WasmExports = {
  memory: WebAssembly.Memory;
  biquad_design: (kind: number, freqHz: number, gainDb: number, q: number, fs: number, model: number) => number;
};
let wasm: WasmExports | null = null;

/** Instantiate the design module. Resolve before rendering anything that draws a curve. */
export async function initBiquad(): Promise<void> {
  const instance = await initWasm({});
  wasm = instance.exports as unknown as WasmExports;
}

const KIND_CODE: Record<Exclude<FilterKind, "Tilt">, number> = { Peaking: 0, LowShelf: 1, HighShelf: 2, Bandpass: 3, HighPass: 4 };
const MODEL_CODE: Record<ResponseModel, number> = { Rbj: 0, AnalogMatched: 1 };

/** The high-pass slopes on offer, dB/oct — even orders only, so each is a whole number of
 *  second-order sections (Equalizer APO has no first-order high-pass to round one out with). */
export const HP_SLOPES = [12, 24, 36, 48] as const;
/** What a band becomes when switched to a high-pass: low enough to keep everything audible, steep
 *  enough to matter for infrasound under a bass boost. */
export const HP_DEFAULT = { freq_hz: 20, slope: 24 } as const;

/** The Qs of the second-order sections of an even-order Butterworth high-pass of `slope` dB/oct:
 *  `1 / (2·cos((2k−1)·π / 2n))`, k = 1…n/2, for order n = slope/6. Maximally flat — no resonance
 *  anywhere, −3 dB at Fc for every order. */
export function butterworthQs(slope: number): number[] {
  const n = Math.max(2, 2 * Math.round(slope / 12));
  return Array.from({ length: n / 2 }, (_, i) => 1 / (2 * Math.cos(((2 * i + 1) * Math.PI) / (2 * n))));
}

/**
 * Expand every user-facing `HighPass` band (one carrying a `slope`) into its Butterworth sections
 * — one second-order `HighPass` per 12 dB/oct, all at the band's Fc — passing everything else
 * through. The backend only ever sees sections: App.tsx expands before applying, so the applied
 * filter list (and `ApplyResult.filters`) holds sections, while the stages keep the one band the
 * user edits.
 */
export function expandHighPass<B extends Band>(bands: B[]): Band[] {
  const out: Band[] = [];
  for (const b of bands) {
    if (b.kind === "HighPass" && b.slope !== undefined) {
      for (const q of butterworthQs(b.slope)) out.push({ kind: "HighPass", freq_hz: b.freq_hz, gain_db: 0, q });
    } else {
      out.push(b);
    }
  }
  return out;
}

/** The highest high-pass corner in `bands` (0 without one). Below it the curve is a stopband that
 *  plunges as far as the slope takes it, so chart auto-ranging starts here — otherwise a 48 dB/oct
 *  cut would zoom the whole axis out to show its own skirt. */
export const highPassFc = (bands: Band[]): number => bands.reduce((m, b) => (b.kind === "HighPass" ? Math.max(m, b.freq_hz) : m), 0);

/** Every composite band expanded into the biquads that realise it. */
const expandBands = (bands: Band[]): Band[] => expandTilts(expandHighPass(bands));

/**
 * The bands an undistort view can invert — every biquad except high-pass sections. A high-pass has
 * its zeros at DC, so its inverse has poles there and grows without bound; and what it removed is
 * gone anyway. So the undistort views restore the signal as it was before every *other* filter,
 * with the high-pass's cut still in it — which is also the honest picture of what reaches the ear.
 */
export const undistortable = (bands: Band[]): Band[] => expandBands(bands).filter((b) => b.kind !== "HighPass");

/** A tilt's band: constant slope from here to {@link TILT_HI_HZ}, flat outside. */
export const TILT_LO_HZ = 20;
export const TILT_HI_HZ = 20000;
/** Octaves each shelf of a tilt's ladder covers. */
export const TILT_SPACING_OCTAVES = 2;
/** Every ladder shelf's Q: an RBJ shelf at 0.5 has a double real pole and zero — two coincident
 *  first-order sections, the building block of a constant-slope ladder. */
export const TILT_SECTION_Q = 0.5;
/** The highest a ladder shelf sits (Hz): `cageq_backend::TILT_SHELF_MAX_HZ`, whose doc says why. */
export const TILT_SHELF_MAX_HZ = 19000;
/** The most shelves one tilt ever expands to, wherever its pivot sits. */
export const TILT_MAX_SECTIONS = 6;
/** The slope limit, ±dB/oct. */
export const TILT_MAX_SLOPE = 3;

/**
 * Expand every `Tilt` band into the ladder of shelves that realises it, passing every other band
 * through unchanged. A tilt is `gain_db` dB/oct through 0 dB at its pivot `freq_hz`, over
 * {@link TILT_LO_HZ}–{@link TILT_HI_HZ}; it has no Q (`q` is 0). Mirrors
 * `cageq_backend::expand_tilts` (Rust, which has the design) and the sidecar's `_tilt_sections`;
 * keep the three in step. {@link coefficients} has no tilt formula of its own: every entry point
 * below that walks a `Band[]` expands first (via `expandBands`, which also splits a high-pass
 * into sections).
 */
export function expandTilts<B extends Band>(bands: B[]): Band[] {
  const out: Band[] = [];
  for (const b of bands) {
    if (b.kind === "Tilt") out.push(...tiltSections(b.freq_hz, b.gain_db));
    else out.push(b);
  }
  return out;
}

/** The band is cut at the pivot and every {@link TILT_SPACING_OCTAVES} outward; each step gets one
 *  shelf at its middle worth the slope across it. The outermost steps are clipped by the band
 *  edges, and their gain with them, so the shelves move continuously as the pivot is dragged. */
function tiltSections(pivotHz: number, slope: number): Band[] {
  // Not a frequency (a damaged preset): no tilt, rather than a loop that never ends on NaN.
  if (!(Number.isFinite(pivotHz) && pivotHz > 0)) return [];
  const lo = Math.log2(TILT_LO_HZ);
  const hi = Math.log2(TILT_HI_HZ);
  const p = Math.min(hi, Math.max(lo, Math.log2(pivotHz)));
  const out: Band[] = [];
  for (const [dir, kind] of [
    [-1, "LowShelf"],
    [1, "HighShelf"],
  ] as const) {
    for (let k = 0; ; k++) {
      const near = p + dir * k * TILT_SPACING_OCTAVES;
      const far = Math.min(hi, Math.max(lo, p + dir * (k + 1) * TILT_SPACING_OCTAVES));
      const width = (far - near) * dir;
      if (!(width > 1e-9) || k >= TILT_MAX_SECTIONS) break;
      out.push({ kind, freq_hz: Math.min(TILT_SHELF_MAX_HZ, 2 ** ((near + far) / 2)), gain_db: dir * slope * width, q: TILT_SECTION_Q });
    }
  }
  return out;
}

/** Sample rate the filters are defined against (matches the fit's `fs` default). */
export const FS = 48000;

/**
 * One band's coefficients from `cageq-biquad` in AutoEq's `biquad_coefficients()` layout —
 * `[a0, a1, a2, b0, b1, b2]` with `a1`/`a2` negated (its `fr` re-negates them, mirrored in
 * {@link filterResponseDb}) — so everything below evaluates them exactly as before.
 */
function coefficients(kind: FilterKind, fc: number, gainDb: number, q: number, model: ResponseModel, fs: number) {
  if (kind === "Tilt") {
    // No model has a native tilt, by construction — see expandTilts's doc. Every real call
    // site expands first; landing here means one didn't.
    throw new Error("coefficients() called with Tilt — expandTilts must run first");
  }
  if (!wasm) throw new Error("biquad design module not initialised — initBiquad() must resolve first");
  const ptr = wasm.biquad_design(KIND_CODE[kind], fc, gainDb, q, fs, MODEL_CODE[model]);
  if (ptr === 0) throw new Error(`biquad design refused kind ${kind} / model ${model}`);
  // A fresh view per call: cheap, and immune to the memory buffer ever being replaced.
  const [b0, b1, b2, a1, a2] = new Float64Array(wasm.memory.buffer, ptr, 5);
  return [1.0, -a1, -a2, b0, b1, b2] as const;
}

/** Difference-equation coefficients (a0 = 1) for one band's biquad in the direct-form convention
 *  `y = b0·x + b1·x₁ + b2·x₂ − a1·y₁ − a2·y₂` — the a's un-negated from {@link coefficients}. */
export type BiquadCoeffs = { b0: number; b1: number; b2: number; a1: number; a2: number };
export function biquadCoeffs(band: Band, model: ResponseModel, fs = FS): BiquadCoeffs {
  const [, a1, a2, b0, b1, b2] = coefficients(band.kind, band.freq_hz, band.gain_db, band.q, model, fs);
  return { b0, b1, b2, a1: -a1, a2: -a2 };
}

/** The **inverse** biquad: fed a sample that band already filtered, it returns the original —
 *  1/H(z), i.e. numerator and denominator swapped (then renormalised to a0 = 1). Cascade the
 *  inverses of every band (reverse order) to undo an EQ chain in the time domain. Exact for the
 *  minimum-phase EQ this app builds; deep cuts become peaks in the inverse (noise-amplifying). */
export function inverseBiquadCoeffs(band: Band, model: ResponseModel, fs = FS): BiquadCoeffs {
  const { b0, b1, b2, a1, a2 } = biquadCoeffs(band, model, fs);
  return { b0: 1 / b0, b1: a1 / b0, b2: a2 / b0, a1: b1 / b0, a2: b2 / b0 };
}

/** Per-biquad running state for sample-by-sample filtering (Direct Form I), one set per channel —
 *  used to run a cascade (e.g. the inverse cascade above, for undistort) live over a sample stream,
 *  as opposed to the frequency-domain `filterResponseDb`/`composedCurveDb` used for chart curves. */
export type BiquadState = { x1: number; x2: number; y1: number; y2: number };
export const zeroState = (): BiquadState => ({ x1: 0, x2: 0, y1: 0, y2: 0 });
export function stepBiquad(c: BiquadCoeffs, s: BiquadState, x: number): number {
  const y = c.b0 * x + c.b1 * s.x1 + c.b2 * s.x2 - c.a1 * s.y1 - c.a2 * s.y2;
  s.x2 = s.x1;
  s.x1 = x;
  s.y2 = s.y1;
  s.y1 = y;
  return y;
}

/** A built inverse cascade + its own running per-channel state — an "undistort" filter for one
 *  particular EQ, ready to run sample-by-sample. */
export type InverseCascade = { coeffs: BiquadCoeffs[]; stateL: BiquadState[]; stateR: BiquadState[]; gain: number };

export function buildInverseCascade(filters: Band[], preampDb: number, model: ResponseModel, fs: number): InverseCascade {
  const coeffs = undistortable(filters).map((b) => inverseBiquadCoeffs(b, model, fs)).reverse(); // undo in reverse order
  return { coeffs, stateL: coeffs.map(zeroState), stateR: coeffs.map(zeroState), gain: Math.pow(10, preampDb / 20) };
}

function stepInverseCascade(c: InverseCascade, l: number, r: number): [number, number] {
  l /= c.gain; // undo the preamp, then run the inverse cascade sample-by-sample
  r /= c.gain;
  for (let k = 0; k < c.coeffs.length; k++) {
    l = stepBiquad(c.coeffs[k], c.stateL[k], l);
    r = stepBiquad(c.coeffs[k], c.stateR[k], r);
  }
  return [l, r];
}

/** How long the undistort views crossfade an outgoing correction (sample-domain cascade or
 *  frequency-domain curve) into a new one, in ms. Matches the ~10 ms raised-cosine both real
 *  backends use for a slot/dry switch (`DRY_FADE_MS` in `cageq-apo/src/dsp.rs`) — not a claim of
 *  sample-accurate sync with whatever the real engine (a separate process, with no shared clock)
 *  is actually doing at that instant, just close enough that a display stops manufacturing a
 *  discontinuity of its own. */
export const UNDISTORT_FADE_MS = 10;

/**
 * Crossfading pair of {@link InverseCascade}s: retargeting used to swap the running cascade the
 * instant new filters arrived, which is exactly the bug this fixes. A scope/spectrum that snaps
 * to a new inverse filter mid-stream applies the *new* filter's math to samples that are still
 * the *old* filter's real output — a genuine, computable discontinuity that looks exactly like a
 * DSP glitch, even though the real (crossfaded) audio never had one. See `apo-switch-artifacts`
 * memory, "NOT a bug", for how that got mistaken for one.
 *
 * Deliberately simpler than the real engine's mid-switch handling (`Cascade::apply_coeffs`'s
 * `switch_outgoing`, which pins the *original* pre-switch chain even through a retarget): this
 * always fades from whatever the previous target was, so a rapid run of retargets (a live tone
 * drag) just keeps chaining short fades rather than tracking one true origin. That is a visual
 * approximation, not the audio path, so smooth-and-simple wins over exact.
 */
export type FadingInverse = {
  from: InverseCascade | null;
  to: InverseCascade;
  filtersRef: Band[] | null;
  /** The model `to` was built in — callers retarget when it changes, even with the same bands. */
  model: ResponseModel;
  rate: number;
  fadeLeft: number;
  fadeFrames: number;
};

export function retargetFadingInverse(prev: FadingInverse | null, filters: Band[], preampDb: number, model: ResponseModel, rate: number): FadingInverse {
  const to = buildInverseCascade(filters, preampDb, model, rate);
  // No prior cascade, or the sample rate itself changed (a device change, not a filter switch —
  // the old state doesn't even apply at the new rate): nothing to fade from.
  if (!prev || prev.rate !== rate) {
    return { from: null, to, filtersRef: filters, model, rate, fadeLeft: 0, fadeFrames: 1 };
  }
  const fadeFrames = Math.max(1, Math.round(rate * (UNDISTORT_FADE_MS / 1000)));
  return { from: prev.to, to, filtersRef: filters, model, rate, fadeLeft: fadeFrames, fadeFrames };
}

/** Advance one sample through a `FadingInverse`, returning the (possibly blended) undistorted
 *  L/R pair. Mutates `f` (decrements the fade, drops `from` once it settles) — same "runs down,
 *  then goes away" shape as the real engine's outgoing chain. */
export function stepFadingInverse(f: FadingInverse, l: number, r: number): [number, number] {
  const [tl, tr] = stepInverseCascade(f.to, l, r);
  if (f.from === null || f.fadeLeft <= 0) return [tl, tr];
  const [fl, fr] = stepInverseCascade(f.from, l, r);
  const t = 1 - f.fadeLeft / f.fadeFrames;
  const w = 0.5 - 0.5 * Math.cos(Math.PI * t); // raised cosine, matching the real engines' own crossfade
  f.fadeLeft--;
  if (f.fadeLeft <= 0) f.from = null;
  return [fl + (tl - fl) * w, fr + (tr - fr) * w];
}

/**
 * Frequency-domain analogue of {@link FadingInverse}, for views that only ever have a per-bin dB
 * correction curve — not raw samples to run an actual crossfading filter over (SpectrumScope's
 * trace, EqChart's spectrum backdrop). Same fix, same reasoning: snapping the curve the instant
 * the EQ changes draws a one-frame jump that isn't in the real (crossfaded) audio at all.
 */
export type FadingCurve = { from: Float64Array | null; to: Float64Array; fadeMs: number };

/** `to.length` differing from the previous curve means a bin-count change (a resize), not a
 *  filter switch — nothing meaningful to fade from. */
export function retargetFadingCurve(prev: FadingCurve | null, to: Float64Array): FadingCurve {
  if (!prev || prev.to.length !== to.length) return { from: null, to, fadeMs: UNDISTORT_FADE_MS };
  return { from: prev.to, to, fadeMs: 0 };
}

/** Advance a `FadingCurve` by `dtMs` of wall-clock time (this is frame-rate-driven, not
 *  sample-driven — there's no sample stream here) and return the blended curve. Mutates `f`. */
export function stepFadingCurve(f: FadingCurve, dtMs: number): Float64Array {
  if (f.from === null) return f.to;
  f.fadeMs = Math.min(UNDISTORT_FADE_MS, f.fadeMs + dtMs);
  const t = f.fadeMs / UNDISTORT_FADE_MS;
  const w = 0.5 - 0.5 * Math.cos(Math.PI * t); // raised cosine, matching the real engines' own crossfade
  const out = new Float64Array(f.to.length);
  for (let i = 0; i < out.length; i++) out[i] = f.from[i] + (f.to[i] - f.from[i]) * w;
  if (f.fadeMs >= UNDISTORT_FADE_MS) f.from = null;
  return out;
}

/** One band's magnitude response in dB over `freqs` (mirrors `PEQFilter.fr`). */
export function filterResponseDb(band: Band, freqs: Float64Array, model: ResponseModel, fs = FS): Float64Array {
  let [a0, a1, a2, b0, b1, b2] = coefficients(band.kind, band.freq_hz, band.gain_db, band.q, model, fs);
  a1 = -a1; // AutoEq flips these back before evaluating
  a2 = -a2;

  const bSum = (b0 + b1 + b2) ** 2;
  const aSum = (a0 + a1 + a2) ** 2;
  const out = new Float64Array(freqs.length);
  for (let i = 0; i < freqs.length; i++) {
    const w = (2 * Math.PI * freqs[i]) / fs;
    const phi = 4 * Math.sin(w / 2) ** 2;
    const num = bSum + (b0 * b2 * phi - (b1 * (b0 + b2) + 4 * b0 * b2)) * phi;
    const den = aSum + (a0 * a2 * phi - (a1 * (a0 + a2) + 4 * a0 * a2)) * phi;
    out[i] = 10 * Math.log10(num) - 10 * Math.log10(den);
  }
  return out;
}

/** The composed EQ curve: every band summed (a biquad cascade adds in dB). */
export function composedCurveDb(bands: Band[], freqs: Float64Array, model: ResponseModel, fs = FS): Float64Array {
  const total = new Float64Array(freqs.length);
  for (const band of expandBands(bands)) {
    const r = filterResponseDb(band, freqs, model, fs);
    for (let i = 0; i < total.length; i++) total[i] += r[i];
  }
  return total;
}

/** Composed **phase** response in degrees over `freqs` — the phase shift the filter chain
 *  introduces (a nerd overlay; the magnitude is what you hear). A cascade multiplies, so
 *  phases add: sum each biquad's arg(H(e^jω)) = arg(numerator) − arg(denominator). Returned
 *  unwrapped (each section's own arg is continuous, so the sum is too); EqChart wraps it to
 *  ±180° for display and uses the unwrapped values to place the breaks.
 *  Uses the same coefficients as {@link filterResponseDb}; the denominator's true a1/a2 are
 *  the negation of what `coefficients()` returns (that helper pre-negates them, a0 = 1). */
export function phaseDeg(bands: Band[], freqs: Float64Array, model: ResponseModel, fs = FS): Float64Array {
  const out = new Float64Array(freqs.length);
  for (const band of expandBands(bands)) {
    const [, a1, a2, b0, b1, b2] = coefficients(band.kind, band.freq_hz, band.gain_db, band.q, model, fs);
    const a1t = -a1;
    const a2t = -a2;
    for (let i = 0; i < freqs.length; i++) {
      const w = (2 * Math.PI * freqs[i]) / fs;
      const c1 = Math.cos(w);
      const s1 = Math.sin(w);
      const c2 = Math.cos(2 * w);
      const s2 = Math.sin(2 * w);
      // e^{-jω} = c1 − j·s1, e^{-2jω} = c2 − j·s2
      const nRe = b0 + b1 * c1 + b2 * c2;
      const nIm = -(b1 * s1 + b2 * s2);
      const dRe = 1 + a1t * c1 + a2t * c2;
      const dIm = -(a1t * s1 + a2t * s2);
      out[i] += Math.atan2(nIm, nRe) - Math.atan2(dIm, dRe);
    }
  }
  for (let i = 0; i < out.length; i++) out[i] *= 180 / Math.PI;
  return out;
}

/** The filter chain's **impulse response** h[n] — a unit impulse cascaded through each
 *  biquad's difference equation (Direct Form I): the time-domain "ring" of the EQ. Exact
 *  (no FFT). `n` samples at `fs`. Same coefficient convention as above. Filtered in place:
 *  each sample is read before it is overwritten and the history lives in x1/x2/y1/y2, so a
 *  long export-length response costs one buffer, not one per section. */
export function impulseResponse(bands: Band[], model: ResponseModel, n = 480, fs = FS): Float64Array {
  const sig = new Float64Array(n);
  sig[0] = 1;
  for (const band of expandBands(bands)) {
    const [, a1, a2, b0, b1, b2] = coefficients(band.kind, band.freq_hz, band.gain_db, band.q, model, fs);
    const a1t = -a1;
    const a2t = -a2;
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < n; i++) {
      const x = sig[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1t * y1 - a2t * y2;
      sig[i] = y;
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
    }
  }
  return sig;
}

/** Log-spaced frequency grid (constant ratio per octave), the audio-standard axis. */
export function logGrid(points = 480, fMin = 20, fMax = 20000): Float64Array {
  const out = new Float64Array(points);
  const ratio = Math.log(fMax / fMin);
  for (let i = 0; i < points; i++) out[i] = fMin * Math.exp((ratio * i) / (points - 1));
  return out;
}
