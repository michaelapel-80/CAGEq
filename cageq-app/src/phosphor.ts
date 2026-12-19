/**
 * Phosphor persistence accumulator — the decay half of the CRT look, shared by the scope views.
 *
 * The caller draws only *this frame's* trace, into a scratch 2D canvas handed back by `begin()`,
 * using whatever 2D drawing it likes (the scopes' velocity-bucketed strokes, splines, whatever).
 * `commit()` then decays the accumulated history, adds that trace to it, and presents the result.
 * So all the drawing code stays plain Canvas 2D; only the fade-and-composite step lives here.
 *
 * ## Why this exists
 * The obvious implementation — draw onto a canvas and fade it in place with `destination-out` — is
 * multiplicative, so it never reaches zero, and in 8-bit storage it stalls outright: alpha below
 * ~0.5/(1-keep) LSB rounds back to itself and freezes forever. That threshold scales with the decay
 * rate: invisible (~0.7%) at a 0.05 s trail, a permanent ~7% ghost at 0.6 s. It's why the scopes'
 * trail sliders were only usable at their short end.
 *
 * Several fixes were tried and rejected before this one (kept here so they aren't re-attempted):
 *   • an SVG alpha-floor filter via `ctx.filter = url(#id)` — silently inert in this WebView2 build;
 *   • a periodic full clear — bounded the residue but wiped live layers with it, build-up-then-pop;
 *   • redrawing the whole trail from timestamped history every frame (what SpectrumScope and
 *     EqChart's backdrop do, successfully) — correct, but a scope stamp is ~768 connected
 *     sample-pairs across up to 15 velocity buckets rather than 240 points and one stroke, and
 *     re-stroking the live window every frame dropped frames at default settings on a large tube;
 *   • a WebGL accumulator with 8-bit textures plus a linear drain term — measured a ~30 s tail and
 *     was abandoned unexplained. A standalone spike later found the cause: **the storage type, not
 *     the math.** Doing the decay in float in the shader achieves nothing when the result is
 *     rounded straight back into an `UNSIGNED_BYTE` texture on write — it lands in the identical
 *     8-bit trap. The drain was a workaround for a bug that didn't need one, and its visible
 *     flicker was that workaround's own quantisation dithering near zero.
 *
 * Hence: **half-float storage**, which removes the stall at its source with no drain hack — and
 * measured dramatically faster than the canvas accumulator besides. (32-bit now where available, as
 * half-float has a subtler version of the same trap at long trails: see `accumTexType`.)
 *
 * ## Getting the *look* back after removing the bug
 * Removing the stall turned out to remove something wanted along with it. The residue the 8-bit
 * accumulator parked on screen was, visually, a long faint afterglow — the objection was only ever
 * that it never left. A clean single exponential has no such tail, so the trail read thin and had
 * to be compensated with more glow. Two corrections restore it deliberately rather than by
 * accident: the accumulator is clamped to 1.0 (matching the old one, so bright dwells don't hold
 * clipped-white longer than they used to — except in linear light, see FS_ACCUM), and the decay
 * rate is brightness-dependent — see FS_ACCUM — so faint content lingers on its own slower
 * constant while still terminating.
 *
 * ## Fallback
 * `EXT_color_buffer_half_float` is near-universal on desktop WebView2 but not guaranteed — a
 * blocklisted GPU falling back to SwiftShader is the realistic miss. Rather than leave the view
 * broken, `create()` transparently returns a Canvas2D-backed accumulator with the same API and the
 * old 8-bit behaviour (i.e. the faint long-trail ghost comes back, and nothing else changes).
 * Callers don't branch; `precise` reports which backend they got, for tuning copy or diagnostics.
 *
 * ## What must NOT be drawn through this
 * `commit()` is **additive** — that's what produces dwell saturation, where overlapping passes
 * stack toward white. Anything drawn at a constant alpha every frame (Vectorscope's resting spot,
 * TimeScope's peak-hold lines) must therefore live on its own non-accumulating canvas layer, or it
 * will pile up frame over frame instead of holding steady.
 *
 * This used to also offer an `over` blend (self-limiting, converges on its own colour instead of
 * stacking toward white) for EqChart's spectrum backdrop, a background element that needed to not
 * bloom and fight the curves drawn over it — and a `punch` dial partway between the two. Removed
 * once tuning alone (the same defaults-driven approach the meter already relied on) turned out
 * sufficient to keep that backdrop from blowing out on plain `add`, the same as every other caller
 * — see git history if the self-limiting behaviour is ever needed again.
 *
 * ## Bloom
 * Opt-in per call (`commit()`'s `bloomIntensity`/`bloomWide`, both default 0/off unless a caller
 * says otherwise) — EqChart's backdrop should never get it (same "don't fight the curves drawn
 * over it" reasoning as the removed `over` blend above). Confirmed live and shipped enabled, each
 * with its own tuned numbers rather than sharing one set: Vectorscope (a dwelling point/curve),
 * and — despite starting as the one shape this seemed least likely to suit, a log-frequency curve
 * rather than anything that dwells — SpectrumScope too, which fit better than expected. Wired into
 * TimeScope as well but left off there pending its own live check.
 *
 * Two tiers, modelling two different physical things, so each gets its own colour treatment AND
 * its own compositing operator (see `FS_COMPOSITE`'s own doc for the operators) — both whole-frame,
 * not per-primitive, see `commit()`'s own doc for why that specifically matters for a resting spot:
 *   1. **Tight** (`bloomIntensity`, white-valued — see `FS_TIGHT`): a bright core overloading
 *      and washing toward white, the same way a real CRT/camera bloom does (colour-tinted read as
 *      "saturates to the beam's own hue, not white" — reported live, wrong). Bright-pass (keep
 *      only what's above `BLOOM_THRESHOLD`) on a quarter-resolution copy of the accumulator,
 *      separable blur, composited in ADDITIVELY — an overload genuinely adds light on top.
 *   2. **Wide** (`bloomWide`, colour-preserving — see `FS_BRIGHTPASS`): the beam's own light
 *      scattering into the surrounding dark, sampled fresh from the sharp accumulator (not chained
 *      from tier 1's grayscale result). Composited with `max()`, not addition — additive here was
 *      reported live as "brightens dense areas to white blobs" instead of doing what ambient
 *      scatter should: raise the FLOOR of the faint space around a bright feature without pushing
 *      the feature's own already-bright pixels any brighter.
 *
 *      Internally a *cascade*, not one blur: bright-pass into `BLOOM_WIDE_SIZE` (fixed, not a
 *      fraction of the canvas, so real trail shapes survive as shapes — see that constant's own
 *      "too small, not too generous" doc), a small safe blur there, then a further minification
 *      into `BLOOM_FAR_SIZE` and another small safe blur. The actual "covers roughly a third of
 *      the tube" reach comes from that second downsample, not from a wider single-stage blur —
 *      widening one stage's own tap spacing for more reach was tried and produced a visible grid
 *      (textbook under-sampling: sparse fixed taps on a still-detailed texture alias instead of
 *      blurring it), reverted in favour of this cascade, which only ever samples texels next to
 *      each other and gets its width from shrinking the canvas onto a tiny target instead.
 *
 * **Both tiers' bright-passes read a shared prefilter, not the accumulator directly** — see the
 * doc at its point of use in `commit()`. The accumulator is NEAREST-filtered (deliberately, for
 * its own 1:1 exactness), and sampling that straight into a much smaller target is point-sampling,
 * not averaging: it skips most source texels in a perfectly regular pattern, which produced the
 * same grid artefact as the wide tier's own first mistake, just faint enough at low `bloomIntensity`
 * to go unnoticed until it was turned up. The prefilter is one exact 2x2 box-average halving (see
 * `GLSL_DOWN2`) that both tiers then reduce further from, the same way, in 2x steps.
 *
 * Both tiers together are still only a handful of GL passes, all on small (or, for the wide tier's
 * far stage, tiny) targets, on top of the existing accumulate+blit — see
 * `BLOOM_WIDE_SIZE`/`BLOOM_FAR_SIZE`'s own docs for the cost reasoning. 8-bit storage for the bloom
 * textures (not half-float): they're soft blurred layers, not the precise accumulator, and don't
 * need the precision or the render-to-half-float capability check.
 */

/** Brightness at which the decay has fully handed over to the fast (bright) rate; below it the
 *  slow tail rate blends in, taking over completely at zero. Raised from an initial 0.12, which
 *  confined the tail to a sliver at the very bottom of the curve and read as barely there. */
const TAIL_KNEE = 0.3;
/** Absolute decay floor, per second, on top of the multiply — guarantees the tail reaches true zero
 *  however slow it's set. Kept well under the faint end it's protecting: at an earlier 0.01 it
 *  dominated below ~2% brightness (removing twice what the multiply did at 1 LSB), so the mechanism
 *  guaranteeing termination was itself eating the tail it was meant to let exist. */
const TAIL_FLOOR_PER_SEC = 0.0015;

/** Reference frame rate the "dose" (this frame's contribution to the accumulator) is normalized
 *  against — see `commit()`'s `dt`-scaling of it below for why this exists at all. 240, not a
 *  rounder 60, because it's the refresh rate of the machine every glow/tau default in these views
 *  was actually tuned on this session — anchoring here means that machine's look is EXACTLY
 *  unchanged by this fix (dt/DOSE_REF_DT == 1 there), and it's every *other* refresh rate that gets
 *  compensated to match it, rather than the reverse.
 *
 *  THE BUG this fixes: decay is correctly time-integrated (`keep = exp(-dt/tau)`, below, scales
 *  properly with `dt`), but the dose ADDED each commit was a flat per-frame amount independent of
 *  `dt` — so its contribution *per second* scaled with how often `commit()` gets called, i.e. with
 *  the display's refresh rate. Reported live: the Spectrum view read much darker on a 60Hz machine
 *  than on a 240Hz one at the identical `glow` setting, and turning `glow` up to its 1.0 maximum on
 *  the slower machine still couldn't match it. The other three views (TimeScope/Vectorscope/
 *  EqChart's backdrop) share this same accumulator and are equally affected in principle, but their
 *  much higher default `glow` already pushes their steady-state brightness past the accumulator's
 *  1.0 clamp on both machines, so the same underlying refresh-rate sensitivity has no visible effect
 *  there — Spectrum's much lower default (tuned to sit well below the clamp, for headroom on real
 *  peaks) is the one view where it shows.
 *
 *  The fix: scale the dose by `dt / DOSE_REF_DT` before adding it. At steady state (dose added every
 *  `dt` seconds, decaying at `exp(-dt/tau)` between additions), the accumulated brightness is then
 *  `(glow * dt/DOSE_REF_DT) / (1 - exp(-dt/tau))` — for `dt` small relative to `tau` (true here at
 *  any plausible refresh rate), that's within a couple percent of `glow * tau / DOSE_REF_DT`,
 *  independent of `dt` — i.e. independent of refresh rate. Verified numerically before landing:
 *  at tau=0.15s, steady-state brightness units at glow=0.15 go from 5.48 (240Hz) vs. 1.43 (60Hz) —
 *  a 3.8x gap — under the OLD fixed-dose behaviour, to 5.48 vs. 5.71 under this fix. */
// Exported so a caller computing its own `doseMult` (see commit()'s doc) can derive a ratio against
// the same reference rather than hardcoding a second copy of 240 that could silently drift from
// this one.
export const DOSE_REF_FPS = 240;
const DOSE_REF_DT = 1 / DOSE_REF_FPS;

/** A polyline drawn as one stroked path — see `Phosphor.strokeTrace`. */
export type TraceStroke = {
  /** Interleaved x, y per point, in the target canvas's pixels (y down). */
  points: Float32Array;
  /** How many points of `points` to draw. */
  count: number;
  /** Line width, px. Joins and caps are round, as with Canvas 2D's `"round"` `lineJoin`/`lineCap`. */
  width: number;
  /** Colour, 0..255 per channel. */
  rgb: readonly [number, number, number];
  /** A vertical alpha gradient: `alphaBottom` at `yBottom`, `alphaTop` at `yTop`, linear between
   *  and held beyond — Canvas 2D's `createLinearGradient(0, yBottom, 0, yTop)` with those two stops. */
  yBottom: number;
  yTop: number;
  alphaBottom: number;
  alphaTop: number;
};

/** The area between a curve and a horizontal baseline below it — see `Phosphor.fillTrace`. */
export type TraceFill = {
  /** Interleaved x, y per point along the curve, x ascending, in the target canvas's pixels (y down). */
  points: Float32Array;
  /** How many points of `points` to use. */
  count: number;
  /** The baseline's y, px: the fill runs from the curve down to here. */
  baseY: number;
  /** Colour, 0..255 per channel. */
  rgb: readonly [number, number, number];
  /** Flat alpha. */
  alpha: number;
};

/** Separate line segments, each with its own brightness — see `Phosphor.addSegments`. */
export type TraceSegments = {
  /** Five floats per segment: x0, y0, x1, y1 (the target canvas's pixels, y down) and its alpha. */
  data: Float32Array;
  /** How many segments of `data` to draw. */
  count: number;
  /** Line width, px. Flat ends, as Canvas 2D's `"butt"` `lineCap`. */
  width: number;
  /** Colour, 0..255 per channel. */
  rgb: readonly [number, number, number];
  /** The beam spot's length along the segment, px (default 1, a pixel): each end fades in and out
   *  over this instead of over one pixel — the deposit spread by a spot that has length, not just
   *  width, with its total unchanged. Ignored when `round`. */
  spot?: number;
  /** A round beam instead: a Gaussian spot, `width` across in every direction (see FS_SEG), for a
   *  path that turns. The default spot is a box aligned with each segment, which turns with it, so
   *  at a bend the inside of the corner gets both segments' ends and the outside neither — a dot at
   *  every join. Fine for a path that never turns (the meter's), wrong for one that does. */
  round?: boolean;
  /** The same `data` and `count` as the last call, unchanged since: skips the upload when the
   *  GPU still holds them (a view redrawing its last trace — TimeScope's held trace). */
  reuse?: boolean;
};

/** A trace moving from one shape to another, as the smear its beam leaves — see `Phosphor.addSweeps`. */
export type TraceSweeps = {
  /** Six floats per piece: its start shape's y at either end, its target shape's y at either end,
   *  then the x of both ends (shared by the shapes), in the target canvas's pixels, y down. Pieces
   *  no wider than about a pixel: x and y are spread independently within one (see FS_SWEEP). */
  data: Float32Array;
  /** How many pieces of `data` to draw. */
  count: number;
  /** The stretches of the motion to draw, three floats each: how much of the way from target back to
   *  start is left at the stretch's beginning and at its end (1 = the start shape, 0 the target),
   *  and the stretch's brightness. Equal ends: the shape at rest. */
  steps: Float32Array;
  stepCount: number;
  /** How the light divides along a stretch: as (what is left of the way)^-dwell. An exponential
   *  approach slows down as it goes, so its light per distance grows as 1 / what is left (1), and
   *  an older part has faded more under the trail (+ the approach's time constant / the trail's). */
  dwell: number;
  /** The round spot's width, px, as `TraceSegments.width` with `round`. */
  width: number;
  /** Brightness per length goes as (horizontal step / length)^dim: 1 a beam of constant sweep rate,
   *  0 an evenly drawn line. */
  dim: number;
  rgb: readonly [number, number, number];
  /** The same `data` and `count` as the last call, unchanged since (as `TraceSegments.reuse`). */
  reuse?: boolean;
};

/** A scrolling picture held as pixel columns — see `Phosphor.addColumns` (TimeScope's roll mode,
 *  rollScope.ts). */
export type TraceColumns = {
  /** `ringCols` columns of `height` values each, column-major: column slot s's rows at
   *  [s·height, (s+1)·height), row 0 at the top. Each value is that pixel's deposit, as an alpha. */
  data: Float32Array;
  ringCols: number;
  height: number;
  /** The slots changed since the last call, or `null` when all of them may have. */
  dirty: number[] | null;
  /** Where the right edge falls, in columns (fractional), within [0, ringCols): the slot whose
   *  column is the newest is floor(head). */
  head: number;
  /** How many columns back from `head` hold data; older slots read as empty. */
  valid: number;
  /** The beam spot's horizontal spread, sigma in columns (px). */
  sigma: number;
  /** Multiplies every value (TimeScope's Glow). */
  gain: number;
  rgb: readonly [number, number, number];
};

/** Shared surface of both backends — see the module comment for why the fallback exists. */
export type Phosphor = {
  /** Clear and return the 2D context for this frame's trace. Sized to the target canvas. */
  begin(): CanvasRenderingContext2D;
  /**
   * Draw this frame's trace on the GPU, *instead of* `begin()` and a 2D stroke. Canvas 2D
   * rasterizes a long, thick, anti-aliased path on the CPU (in the browser's GPU process) every
   * frame, and that, not the upload or the accumulator, was the measured cost of these views: ~3 ms
   * of CPU per frame for SpectrumScope's maximised curve, so most of a core at 240 Hz. Here each
   * segment is a quad, anti-aliased in the shader from its distance to the segment, rendered
   * straight into the trace texture; MAX blending merges the overlapping round caps into one
   * covered shape, the way a single stroked path covers each pixel once.
   *
   * Only on the GL backend, and only where the GPU has what it needs (instancing, MAX blending):
   * absent otherwise, so a caller keeps its 2D path for that case.
   */
  strokeTrace?(stroke: TraceStroke): void;
  /** `strokeTrace`'s counterpart for a filled area under a curve (EqChart's spectrum wash), into the
   *  same trace; its top edge anti-aliased by the distance to the curve. Present when `strokeTrace` is. */
  fillTrace?(fill: TraceFill): void;
  /**
   * Draw a stroke over the frame `commit()` just presented, *without* it entering the accumulator —
   * for a line that must show only where the signal is now (EqChart's spectrum edge), which used to
   * be a separate 2D canvas layered on top. Same coverage as `strokeTrace` (rendered the same way,
   * one coverage per pixel), then composited with ordinary "over" blending, as that layer was. Call
   * after `commit()` in the same frame. Present when `strokeTrace` is.
   */
  overlayStroke?(stroke: TraceStroke): void;
  /**
   * Add separate segments into this frame's trace, each adding its own light: where segments cross
   * or overlap, their alphas sum (the colour stays the stroke's), the way a beam deposits energy
   * wherever it passes — Vectorscope's trace, a beam's path drawn sample to sample with its
   * brightness falling as it speeds up. Coverage is the segment's own box-filtered area per pixel,
   * along it and across it, so a zero-length segment adds nothing and two segments continuing in a
   * line sum to full coverage at the point they share, not double — or, with `round`, a Gaussian
   * spot swept along it, which sums exactly at a bend too. Present when `strokeTrace` is.
   */
  addSegments?(segs: TraceSegments): void;
  /**
   * Add a moving trace's light into this frame's trace: each piece swept from where it starts to
   * where it ends, its energy spread over everything it passes, in closed form. What `addSegments`
   * converges on for ever more in-between copies, without the copies: however far the trace moves,
   * no separate lines, and one upload. Present when `strokeTrace` is.
   */
  addSweeps?(sweeps: TraceSweeps): void;
  /**
   * Add a scrolling picture held as pixel columns into this frame's trace (TimeScope's roll mode):
   * the columns stay on the GPU, so a frame uploads only the ones that changed, and the sub-pixel
   * part of the scroll is drawn here — each pixel gathers the columns around its own position,
   * weighted by the spot's horizontal Gaussian, so the picture moves smoothly rather than a whole
   * pixel at a time. Added into the trace as `addSegments` adds. Needs float textures; absent
   * otherwise, or wherever `addSegments` is.
   */
  addColumns?(cols: TraceColumns): void;
  /**
   * Decay the history (time constant `tau` seconds over `dt`), add this frame's trace, present.
   * `tail` multiplies `tau` for *faint* content only (1 = a plain single exponential), giving the
   * long low-level afterglow a real phosphor has — see FS_ACCUM. Ignored by the 2D fallback, which
   * can only apply one global fade.
   *
   * `doseMult` (default 1) is a further multiplier on top of the built-in `dt/DOSE_REF_DT` dose
   * normalization — for a caller that redraws more (or less) often per second than the update rate
   * its own per-trace alpha was tuned against (e.g. EqChart's spectrum backdrop, now redrawn every
   * animation frame instead of only when a fresh payload lands — DOSE_REF_DT alone only corrects for
   * the caller's own render rate, it has no notion of "how many of those frames actually carried new
   * content"). Deliberately a multiplier on `uDose` in the shader (full float precision), not
   * something the caller pre-applies via `ctx.globalAlpha` on the 2D trace: `begin()`'s scratch
   * canvas is always 8-bit regardless of this accumulator's own half-float storage, and a `doseMult`
   * well under 1 pushes a smooth gradient's own alpha down into a handful of discrete 8-bit levels —
   * exactly the regime Chromium's own anti-banding dither becomes visible in, which read live as a
   * stippled, almost-dithered texture across the backdrop. Scaling in the shader instead means the
   * canvas always draws its trace at its original, undiminished alpha (whatever precision that had
   * before), and the correction lands in the same lossless float multiply `uDose` already is.
   *
   * `bloomIntensity` (default 0 = off) adds a soft halo, tight-radius (quarter resolution), around
   * whatever in the accumulated frame is bright enough to clear `BLOOM_THRESHOLD` — a small extra
   * GL pass, not a different rendering stack (see the module doc's "Bloom" section). `bloomWide`
   * (default 0 = off) is a second, much broader and fainter tier at a fixed small size
   * (`BLOOM_WIDE_SIZE`) rather than a fraction of the canvas, downsampled further from the tight
   * tier's own result — the two read as genuinely different things (a crisp inner glow vs. a wide
   * ambient haze), which is why they're separate knobs rather than one radius slider. Both are
   * whole-frame post-processes, not a per-primitive glow baked into how the caller's own trace is
   * drawn: that keeps a stationary bright spot blooming by the same modest amount as a moving
   * trace, proportional to its own brightness, rather than ballooning the way a per-segment glow
   * quad sized for a moving line does when the segment collapses to near-zero length. Ignored by
   * the 2D fallback, which has no cheap way to blur.
   */
  commit(dt: number, tau: number, tail?: number, doseMult?: number, bloomIntensity?: number, bloomWide?: number): void;
  /**
   * The tone of a linear-light accumulator (PhosphorOptions' `linearLight`; ignored otherwise), in
   * effect from the next `commit()`. In the order the light meets them:
   *   * `saturation` (k, 0 = none): the phosphor saturating as it's excited — it has only so many
   *     centres to excite, so the more already are, the less a further dose adds, levelling off at
   *     1 / (1 − e^(−k)) of full. On a dark screen a dose E lights (1 − e^(−k·E)) / (1 − e^(−k)):
   *     still 0 at 0 and 1 at full, a softer and softer shoulder as k rises. In the accumulator, at
   *     the deposit (see FS_ACCUM), so an overdriven trace starts fading from the next frame on.
   *   * `headroom` (1 = none): how much light the phosphor gives before it saturates, against the
   *     display's white — the curve stretched by this along both axes, H·sat(E/H), so its start
   *     (the faint end, where Glow sets the brightness) stays exactly where it was and only its
   *     ceiling moves, to H / (1 − e^(−k)). Past white a dense core overexposes and washes toward
   *     white (see DISPLAY_SHOULDER). No effect without saturation, which has no ceiling to move.
   *   * `contrast` (gamma, 1 = none): the eye's or a camera's response, intensity^gamma, applied
   *     to the intensity (not per channel, so the beam keeps its hue) against the trace's own colour
   *     at full excitation, so a full trace shows exactly its colour at any contrast. ~2.2 is the
   *     look this module had before linear light, which presented energy as an encoded value:
   *     light ∝ E^2.2. (It used to be against the display's white instead, which also dimmed every
   *     trace by its colour's own brightness to the power gamma − 1: the accent's to ~0.64 at 2.2, a
   *     dim wash's to ~0.2 — see `contrastRetuneScale`.)
   * Then the display's own limit, per channel (DISPLAY_SHOULDER, `setCeiling`). And `bloomWhite` (0 = none), not
   * part of the light's path but of the look: how far the tight bloom tier turns from the beam's
   * hue to white of the same brightness (see FS_TIGHT).
   */
  setTone?(saturation: number, contrast: number, headroom?: number, bloomWhite?: number): void;
  /**
   * The most light a channel may show, against the display's white (1, the default), in effect from
   * the next `commit()`. Above 1 the canvas holds half-float values that go on past white, for an
   * HDR screen (hdrScreen.ts): the shoulder reaches that much higher, and everything up to
   * DISPLAY_SHOULDER stays as it is. Cheap to call every frame. False if the browser can't give the
   * canvas such a buffer: it goes on showing up to white. Only with `linearLight`. `backdrop`: the
   * colour behind the canvas, 0..255, on an HDR screen — at any ceiling, see GLSL_TONE's `shown`.
   */
  setCeiling?(ceiling: number, backdrop?: readonly [number, number, number] | null): boolean;
  /** True for the half-float GL backend; false when running the 8-bit canvas fallback. */
  readonly precise: boolean;
  dispose(): void;
};

const VS_QUAD = `attribute vec2 aPos; varying vec2 vUv;
void main(){ vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

// `addColumns`: the columns texture holds one column per texture row (x = pixel row, y = ring slot).
// A pixel at x px from the left sits `width − x` columns behind the head, fractionally; it gathers
// the columns within the spot's reach, each weighted by the Gaussian of its centre's distance —
// the spot spread across columns, and the sub-pixel scroll, in one. Columns newer than the head's or
// older than `uValid` are empty.
const FS_COLS = `precision highp float;
uniform sampler2D uCols; uniform vec2 uSize; uniform float uRing, uHead, uValid, uSigma, uGain; uniform vec3 uRgb;
void main(){
  float cf = uHead - (uSize.x - gl_FragCoord.x);
  float base = floor(cf);
  float t = ((uSize.y - gl_FragCoord.y)) / uSize.y;
  float newest = floor(uHead);
  float sum = 0.0;
  float wsum = 0.0;
  for (int k = -3; k <= 3; k++) {
    float c = base + float(k);
    float d = c + 0.5 - cf;
    float w = exp(-0.5 * d * d / (uSigma * uSigma));
    wsum += w;
    if (c > newest || uHead - c > uValid) continue;
    float slot = mod(c, uRing);
    sum += w * texture2D(uCols, vec2(t, (slot + 0.5) / uRing)).r;
  }
  gl_FragColor = vec4(uRgb, uGain * sum / wsum);
}`;

// sRGB's transfer curve (the exact piecewise one), both ways: an encoded value, what a canvas and
// the display carry, to the light it stands for, and back. See PhosphorOptions' `linearLight`.
const GLSL_SRGB = `
vec3 srgbToLinear(vec3 c){ return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
vec3 linearToSrgb(vec3 c){ return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
float linearToSrgb1(float x){ return x < 0.0031308 ? x * 12.92 : 1.055 * pow(x, 1.0 / 2.4) - 0.055; }`;

// Overexposure: the display can't show more light than its white, per channel, so where the
// trace's light exceeds it (`Phosphor.setTone`'s headroom, energy stacked past full — see
// FS_ACCUM), the brightest channel tops out first while the others keep rising, and the core
// washes toward white — what an eye or a camera sees of an overdriven trace, whatever the
// phosphor's colour. A soft shoulder from this much of the white up, not a hard clip, so the hue
// turns smoothly rather than with a kink where each channel hits the top; below it, untouched
// (the app's accent at full excitation reaches ~0.69 there). On an HDR screen the top is higher
// (uCeiling, see `Phosphor.setCeiling`), and the hue turns that much later.
const DISPLAY_SHOULDER = 0.8;

// The linear-light display stages (see `Phosphor.setTone`). A texel is premultiplied light, rgb =
// the colour's light x N, alpha = N, the phosphor's excitation (already saturated — see FS_ACCUM).
// Contrast works on the intensity: the brightest channel (the same proxy FS_ACCUM's decay uses)
// against the trace colour's own (uColourMax, see `noteColour`), which for one hue is N — and
// works the same on halo light, which has no N of its own. `overexpose` is the display's limit,
// per channel (see DISPLAY_SHOULDER).
const GLSL_TONE = `uniform float uContrast, uColourMax, uCeiling; uniform vec4 uBackdrop;
vec3 contrastLight(vec3 l){ float m = max(l.r, max(l.g, l.b)) / uColourMax; return m > 0.0 ? l * pow(m, uContrast - 1.0) : l; }
vec3 overexpose(vec3 l){
  const float S = ${DISPLAY_SHOULDER.toFixed(2)};
  return min(l, S) + (uCeiling - S) * (1.0 - exp(-max(l - S, 0.0) / (uCeiling - S)));
}
float toneAlpha(float n){ return linearToSrgb1(min(pow(n, uContrast), 1.0)); }
// What the canvas gets: the light encoded, and its cover of the backdrop. Halo light covers nothing
// by itself (it's added, see FS_COMPOSITE), and the browser adds it over the page as it is. Not once
// there's an HDR canvas anywhere on the page, though, which makes it blend every canvas, 8-bit ones
// too, another way: light with no alpha was dropped (the halo ended in a hard edge), and with just a
// little its colour shifted. So there (uBackdrop.a) it covers as much as it lights, and brings along
// the backdrop it covers.
vec4 shown(vec3 l, float n){
  vec3 c = linearToSrgb(overexpose(contrastLight(l)));
  float a = toneAlpha(n);
  if (uBackdrop.a < 0.5) return vec4(c, a);
  float cover = max(a, min(max(c.r, max(c.g, c.b)), 1.0));
  return vec4(c + (cover - a) * uBackdrop.rgb, cover);
}`;

// What a frame shows of the accumulator: the light's mean over the time the frame stays on screen,
// not its value at the frame's start. A display holds each frame until the next, and the eye
// integrates what it holds; a real phosphor's light keeps decaying over that time. The accumulator
// holds the light just after this frame's deposit, its peak, so showing it as is held that peak for
// the whole frame, and the longer the frame the more the peak overstates what a real tube would
// have shown: with TimeScope's 20 ms trail, 1.9x the light at 30 fps that 240 Hz showed, 1.4x at
// 60. Decaying by k over the frame, the light's mean is (1 − k)/(−ln k) of its start (k per pixel,
// FS_ACCUM's brightness-dependent mix of the two rates); taken against the same at DOSE_REF_FPS,
// the dose's own reference, so 240 Hz shows exactly what it did and every other rate shows the
// same mean light (simulated within 2% from 30 to 360 Hz). The
// frame's own `dt` stands in for how long it will stay up, which a steady rate makes exact. A
// long trail barely changes (the EQ chart's 1.5 s: under 1% at 30 fps).
//
// `uMean`: keep and keepTail over this frame's dt, then over DOSE_REF_DT (`frameMeanUniform`).
const GLSL_FRAME_MEAN = `uniform vec4 uMean;
float decayMean(float k){ float x = -log(k); return x < 1e-4 ? 1.0 - 0.5 * x : (1.0 - k) / x; }
vec4 frameMean(vec4 c){
  float s = smoothstep(0.0, ${TAIL_KNEE.toFixed(2)}, max(max(c.r, c.g), c.b));
  return c * (decayMean(mix(uMean.y, uMean.x, s)) / decayMean(mix(uMean.w, uMean.z, s)));
}`;

/** GLSL_FRAME_MEAN's `uMean` for a frame of `dt` (s). */
function frameMeanUniform(dt: number, tau: number, tail: number): [number, number, number, number] {
  const tailTau = tau * Math.max(1, tail);
  return [Math.exp(-dt / tau), Math.exp(-dt / tailTau), Math.exp(-DOSE_REF_DT / tau), Math.exp(-DOSE_REF_DT / tailTau)];
}

/** GLSL_FRAME_MEAN on the CPU, for an excitation whose brightest channel's light is `v`. */
function frameMeanScale(mean: readonly [number, number, number, number], v: number): number {
  const s = Math.min(1, Math.max(0, v / TAIL_KNEE));
  const w = s * s * (3 - 2 * s);
  const decayMean = (k: number) => {
    const x = -Math.log(k);
    return x < 1e-4 ? 1 - 0.5 * x : (1 - k) / x;
  };
  return decayMean(mean[1] + (mean[0] - mean[1]) * w) / decayMean(mean[3] + (mean[2] - mean[3]) * w);
}

// Decay the history and add this frame's trace. `uKeep` is exp(-dt/tau).
//
// The trace arrives *unpremultiplied* and is premultiplied here rather than at upload: this build
// treats `UNPACK_PREMULTIPLY_ALPHA_WEBGL` as a no-op, and relying on it turned the composite
// additive in straight RGB — every frame stacking full-strength colour regardless of alpha until it
// clipped to white. Doing it in three characters of shader we control sidesteps that entirely.
// Clamped to 1.0, matching the 8-bit canvas accumulator this replaced. Half-float *can* hold
// values above full brightness, and letting it looked appealing on paper ("a real tube
// overexposes") — but it changes the dynamics asymmetrically: a dwell summing to 3.0 stores 3.0 and
// stays clipped-white until decay drags it back under 1.0, where the old accumulator clamped at 1.0
// on every write and began fading immediately. That made bright content bloom harder and hold
// longer, which raises the apparent floor and forces glow up before the faint end reads against it.
// The point of this module is a trail that reaches zero, not a different look.
// In linear light (PhosphorOptions' `linearLight`) the store is the phosphor's excitation instead,
// and saturates as a phosphor does, at the deposit: of the uNmax it can hold, a dose excites a share
// of what's left, N + (uNmax − N)(1 − e^(−dose/uNmax)) (`Phosphor.setTone`'s saturation and
// headroom). It can hold more than the display's white, so a dense core overexposes (see
// DISPLAY_SHOULDER), but no more than that: an overdriven trace sits at its ceiling and fades from
// the next frame on, so the newest trace stays the brightest. Saturating the light at display time
// instead, on energy stored without a bound, held every overdriven pixel at its ceiling until decay
// had worked through the excess — the last several frames of a concentrated trace (a band-limited
// bass, ~10x full a frame) all showed alike, and a moving one smeared into equal copies. Without
// saturation (uNmax 0) the dose just adds, up to LINEAR_ENERGY_CAP (only there to keep half-float
// finite).
const LINEAR_ENERGY_CAP = 1024;
const FS_ACCUM = `precision highp float; varying vec2 vUv;
uniform sampler2D uPrev, uTrace; uniform float uKeep, uKeepTail, uKnee, uFloor, uDose, uLinear, uNmax, uGain;
${GLSL_SRGB}
void main(){
  vec4 prev = texture2D(uPrev, vUv);
  // Brightness-dependent decay rate: bright content falls at uKeep, faint content at the slower
  // uKeepTail, blended across uKnee. A single exponential is the wrong model — real phosphors decay
  // with a long low-level tail, and *that tail is what the old 8-bit accumulator was accidentally
  // faking* by stalling. Removing the stall removed the tail with it, which read as a loss of
  // richness (and had to be compensated with more glow). This puts the tail back deliberately,
  // with a rate that still terminates instead of parking residue on screen forever.
  float v = max(max(prev.r, prev.g), prev.b);
  float k = mix(uKeepTail, uKeep, smoothstep(0.0, uKnee, v));
  // Tiny absolute floor so the tail is guaranteed to reach true zero however slow uKeepTail is.
  // This is the same idea as the "drain" that flickered in the 8-bit attempt — harmless here
  // because half-float has no quantisation left to dither against near zero.
  vec4 cur = texture2D(uTrace, vUv);
  // uDose (dt/DOSE_REF_DT, set in commit()) makes this frame's contribution frame-rate-independent
  // — see DOSE_REF_DT's own doc above for why: without it, a dose added once every dt seconds
  // contributes proportionally MORE per second on a higher-refresh display, purely because commit()
  // gets called more often, not because anything drawn is actually brighter.
  cur.a *= uDose;
  vec4 decayed = max(prev * k - uFloor, 0.0);
  // Linear light: the trace's colour is an encoded one, so the light it deposits is its linear
  // value times the excitation it adds (see PhosphorOptions' \`linearLight\`) — saturating against
  // what the phosphor already holds (see LINEAR_ENERGY_CAP's doc).
  if (uLinear > 0.5) {
    float dose = cur.a * uGain;
    float n0 = decayed.a;
    float n1 = uNmax > 0.0 ? n0 + (uNmax - n0) * (1.0 - exp(-dose / uNmax)) : min(n0 + dose, ${LINEAR_ENERGY_CAP.toFixed(1)});
    gl_FragColor = vec4(decayed.rgb + srgbToLinear(cur.rgb) * (n1 - n0), n1);
    return;
  }
  cur.rgb *= cur.a;
  // Stacks toward saturation and has no hue ceiling — the overdraw every caller wants (see the
  // module doc's "What must NOT be drawn through this" for the one thing that rules out: anything
  // meant to hold a *constant* brightness needs its own non-accumulating layer instead).
  gl_FragColor = min(decayed + cur, 1.0);
}`;

const FS_BLIT = `precision highp float; varying vec2 vUv; uniform sampler2D uTex;
void main(){ gl_FragColor = texture2D(uTex, vUv); }`;

// The present pass without bloom: FS_BLIT, plus the encode a linear-light accumulator needs (see
// PhosphorOptions' `linearLight`) — its colour per channel, its alpha (the energy, which is how
// much of the backdrop the light covers) the same way, so it stays premultiplied.
const FS_PRESENT = `precision highp float; varying vec2 vUv; uniform sampler2D uTex; uniform float uLinear;
${GLSL_SRGB}
${GLSL_TONE}
${GLSL_FRAME_MEAN}
void main(){
  vec4 c = frameMean(texture2D(uTex, vUv));
  gl_FragColor = uLinear > 0.5 ? shown(c.rgb, c.a) : c;
}`;

// `strokeTrace`'s segments, one instance each: the shared quad (`aPos`, ±1 along and across the
// segment) stretched over the segment from `aP0` to `aP1` (canvas px, y down), reaching `uR` past
// it on every side — half the line width plus the anti-aliasing fringe. Instance i reads points i
// and i+1 of the one point buffer (the same buffer bound twice, 8 bytes apart), so consecutive
// segments share their ends.
const VS_LINE = `attribute vec2 aPos; attribute vec2 aP0, aP1;
uniform vec2 uSize; uniform float uR;
varying vec2 vP, vA, vB;
void main(){
  vec2 d = aP1 - aP0;
  float len = length(d);
  vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
  vec2 p = 0.5 * (aP0 + aP1) + dir * aPos.x * (0.5 * len + uR) + vec2(-dir.y, dir.x) * aPos.y * uR;
  vP = p; vA = aP0; vB = aP1;
  gl_Position = vec4(p.x / uSize.x * 2.0 - 1.0, 1.0 - p.y / uSize.y * 2.0, 0.0, 1.0);
}`;

// `fillTrace`'s quads, one per curve segment, instanced like VS_LINE: from the curve between
// `aP0` and `aP1` down to the baseline `uBase` (`aPos.y` +1 at the curve, -1 at the baseline). The
// curve edge is pushed up far enough for its anti-aliasing fringe, which for a steep segment is
// further than a pixel straight up. `vEdge` is the curve's y at the fragment's x (linear in x
// across the quad, so interpolation reproduces it exactly), `vSlant` the factor turning a
// vertical distance from it into a perpendicular one.
const VS_FILL = `attribute vec2 aPos; attribute vec2 aP0, aP1;
uniform vec2 uSize; uniform float uBase;
varying vec2 vP; varying float vEdge, vSlant;
void main(){
  float dx = max(aP1.x - aP0.x, 1e-4);
  float slope = (aP1.y - aP0.y) / dx;
  float slant = sqrt(1.0 + slope * slope);
  vec2 e = mix(aP0, aP1, aPos.x * 0.5 + 0.5);
  float y = aPos.y > 0.0 ? min(e.y - slant, uBase) : uBase + 1.0;
  vec2 p = vec2(e.x, y);
  vP = p; vEdge = e.y; vSlant = slant;
  gl_Position = vec4(p.x / uSize.x * 2.0 - 1.0, 1.0 - p.y / uSize.y * 2.0, 0.0, 1.0);
}`;

// Full coverage below the curve, fading over one pixel across its edge (by perpendicular distance)
// and across the baseline. Unpremultiplied, like FS_LINE.
const FS_FILL = `precision highp float;
varying vec2 vP; varying float vEdge, vSlant;
uniform float uBase, uAlpha; uniform vec3 uRgb;
void main(){
  float cov = clamp((vP.y - vEdge) / vSlant + 0.5, 0.0, 1.0) * clamp(uBase - vP.y + 0.5, 0.0, 1.0);
  gl_FragColor = vec4(uRgb, cov * uAlpha);
}`;

// `addSegments`' segments, one instance each: the shared quad stretched over the segment from
// `aSeg.xy` to `aSeg.zw` (canvas px, y down), reaching past its ends by `uReachU` and to either side
// by `uReachV` — as far as the spot's coverage goes (set in `addSegments`). `vU`/`vV` are the
// fragment's position along and across the segment, px.
const VS_SEG = `attribute vec2 aPos; attribute vec4 aSeg; attribute float aAlpha;
uniform vec2 uSize; uniform float uReachU, uReachV;
varying float vU, vV, vLen, vAlpha;
void main(){
  vec2 d = aSeg.zw - aSeg.xy;
  float len = length(d);
  vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float u = aPos.x > 0.0 ? len + uReachU : -uReachU;
  float v = aPos.y * uReachV;
  vec2 p = aSeg.xy + dir * u + nrm * v;
  vU = u; vV = v; vLen = len; vAlpha = aAlpha;
  gl_Position = vec4(p.x / uSize.x * 2.0 - 1.0, 1.0 - p.y / uSize.y * 2.0, 0.0, 1.0);
}`;

// The segment's deposit at the fragment: the spot swept along the segment's own extent ([0, len]).
//
// Box spot (`uSigma` 0): the overlap of a box around the fragment with that extent — along it a box
// the spot's length (at least a pixel), its overlap divided by that length; across it
// ([-half, half]) a pixel box: exact box-filtered coverage for an axis-aligned segment, a close one
// otherwise. Along, it integrates to exactly `len`, so the spot spreads the deposit without
// changing its total, and a segment shorter than the spot reaches only `len / spot` of its alpha.
// The box is aligned with the segment, so it turns with it: segments continuing in a line sum
// exactly, but at a bend they don't (see TraceSegments' `round`).
//
// Round spot (`uSigma` > 0): a Gaussian of standard deviation sigma. Isotropic, so it separates in
// the segment's own frame whatever its direction, and the sweep has a closed form — a Gaussian
// across, a difference of two erfs along. Segments then sum exactly at any join, bends included:
// each is just its share of one integral along the whole path. Scaled so the across profile still
// integrates to the width (the same total deposit as the box), which with sigma = width / sqrt(2pi)
// also peaks at 1, as the box does; the display's own response is folded into sigma (see
// DISPLAY_SIGMA), so a thin beam doesn't alias.
const FS_SEG = `precision highp float;
varying float vU, vV, vLen, vAlpha;
uniform float uHalf, uSpotHalf, uSigma; uniform vec3 uRgb;
// erf, Abramowitz & Stegun 7.1.26 (absolute error under 1.5e-7).
float erf1(float x){
  float t = 1.0 / (1.0 + 0.3275911 * abs(x));
  float y = 1.0 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-x * x);
  return x < 0.0 ? -y : y;
}
void main(){
  float along, across;
  if (uSigma > 0.0) {
    float k = 0.70710678 / uSigma;
    along = 0.5 * (erf1(vU * k) - erf1((vU - vLen) * k));
    across = 2.0 * uHalf / (2.5066283 * uSigma) * exp(-0.5 * vV * vV / (uSigma * uSigma));
  } else {
    along = clamp(min(vU + uSpotHalf, vLen) - max(vU - uSpotHalf, 0.0), 0.0, 2.0 * uSpotHalf) / (2.0 * uSpotHalf);
    across = clamp(min(vV + 0.5, uHalf) - max(vV - 0.5, -uHalf), 0.0, 1.0);
  }
  gl_FragColor = vec4(uRgb, along * across * vAlpha);
}`;

// `addSweeps`' pieces, one instance each, for one stretch of the motion (`uFrom` to `uTo`, see
// TraceSweeps' `steps`). The piece covers a range of heights at the stretch's start and another at
// its end; `lo`/`hi` bound everything between. Its light over y is a uniform spread along the piece
// smeared by a uniform sweep (the rest of the range): two boxes, whose convolution is a
// trapezoid. Exact when both ends move alike; where the piece also tilts on the way, a trapezoid of
// the right total over the right range.
//
// A fragment's height also says where its light comes from: how far along the piece (so a slope is a
// slanted streak rather than an upright blob, `vLean`) and how far into the stretch (so the light
// per distance can follow the motion's slowing, `vWhen`). Both are the expected position given the
// height, i.e. their covariance with it over its variance, clamped to the piece and the stretch; the
// piece's own width in x gives up the spread that accounts for. The slowing counts only as far as
// the height tells the moment at all (`vTrust`, their squared correlation): not for a piece at rest.
const VS_SWEEP = `attribute vec2 aPos; attribute vec4 aY; attribute vec2 aX;
uniform vec2 uSize; uniform float uReach, uFrom, uTo, uGlow, uDim, uWidth, uSigma;
varying vec2 vP; varying vec3 vX; varying vec3 vY; varying float vE, vLean, vWhen, vTrust;
float energy(float dx, float dy){
  float len = length(vec2(dx, dy));
  return uDim >= 1.0 ? dx : len * pow(dx / len, uDim);
}
void main(){
  vec2 a = mix(aY.zw, aY.xy, uFrom), b = mix(aY.zw, aY.xy, uTo);
  float lo = min(min(a.x, a.y), min(b.x, b.y)), hi = max(max(a.x, a.y), max(b.x, b.y));
  float dx = aX.y - aX.x, da = abs(a.y - a.x), db = abs(b.y - b.x);
  float along = min(0.5 * (da + db), hi - lo), sweep = hi - lo - along;
  float slant = 0.5 * (a.y - a.x + b.y - b.x), move = 0.5 * (b.x - a.x + b.y - a.y);
  float var12 = along * along + sweep * sweep + 12.0 * uSigma * uSigma; // twelve times the height's variance
  vLean = dx * slant / var12;
  vWhen = move / var12;
  vTrust = move * vWhen;
  float left = max(dx * sqrt(max(0.0, 1.0 - slant * slant / var12)), 0.1 * uSigma);
  vX = vec3(0.5 * (aX.x + aX.y), 0.5 * left, 0.5 * dx);
  vY = vec3(0.5 * (lo + hi), max(along, sweep), min(along, sweep));
  vE = uGlow * uWidth * (energy(dx, da) + 4.0 * energy(dx, slant) + energy(dx, db)) / (6.0 * left); // Simpson, over the stretch
  vP = vec2(aPos.x > 0.0 ? aX.y + uReach : aX.x - uReach, aPos.y > 0.0 ? hi + uReach : lo - uReach);
  gl_Position = vec4(vP.x / uSize.x * 2.0 - 1.0, 1.0 - vP.y / uSize.y * 2.0, 0.0, 1.0);
}`;

// The deposit: that trapezoid under the round spot's Gaussian, times the piece's own extent in x
// under the same Gaussian. A box convolved with a Gaussian is a difference of two of its integrals;
// two boxes, a second difference of its double integral (`ramp`). A box narrower than the spot is
// folded into the Gaussian's variance instead, where those differences would cancel to rounding.
const FS_SWEEP = `precision highp float;
varying vec2 vP; varying vec3 vX; varying vec3 vY; varying float vE, vLean, vWhen, vTrust;
uniform float uSigma, uFrom, uTo, uDwell, uDwellNorm; uniform vec3 uRgb;
// The normal distribution's integral (A&S 7.1.26, as erf1 in FS_SEG).
float cdf(float z){
  float x = abs(z) * 0.70710678;
  float t = 1.0 / (1.0 + 0.3275911 * x);
  float q = 0.5 * ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-x * x);
  return z < 0.0 ? q : 1.0 - q;
}
float ramp(float z){ return z * cdf(z) + 0.39894228 * exp(-0.5 * z * z); }
void main(){
  float y = vP.y - vY.x, big = vY.y, small = vY.z, dens;
  float x = vP.x - vX.x - clamp(vLean * y, -vX.z, vX.z);
  float left = mix(uFrom, uTo, clamp(0.5 + vWhen * y, 0.0, 1.0));
  if (big < uSigma) {
    float s2 = uSigma * uSigma + (big * big + small * small) / 12.0;
    dens = 0.39894228 / sqrt(s2) * exp(-0.5 * y * y / s2);
  } else if (small < uSigma) {
    float s = sqrt(uSigma * uSigma + small * small / 12.0);
    dens = (cdf((y + 0.5 * big) / s) - cdf((y - 0.5 * big) / s)) / big;
  } else {
    float p = 0.5 * (big + small), q = 0.5 * (big - small), k = 1.0 / uSigma;
    y = -abs(y); // symmetric: the side where the terms are small, so their differences keep precision
    dens = (ramp((y + p) * k) - ramp((y + q) * k) - ramp((y - q) * k) + ramp((y - p) * k)) * uSigma / (big * small);
  }
  float cover = cdf((x + vX.y) / uSigma) - cdf((x - vX.y) / uSigma);
  gl_FragColor = vec4(uRgb, max(0.0, vE * cover * dens * mix(1.0, uDwellNorm * pow(left, -uDwell), vTrust)));
}`;

// `overlayStroke`'s composite: the stroke's (unpremultiplied) coverage texture, premultiplied for
// "over" blending (ONE, ONE_MINUS_SRC_ALPHA) onto the presented frame.
const FS_OVER = `precision highp float; varying vec2 vUv; uniform sampler2D uTex;
void main(){ vec4 c = texture2D(uTex, vUv); gl_FragColor = vec4(c.rgb * c.a, c.a); }`;

// Coverage from the pixel centre's distance to the segment: full within half the width, falling
// to nothing across one pixel at the edge — the analytic counterpart of Canvas 2D's anti-aliased
// stroke. Unpremultiplied, like the uploaded canvas this stands in for (FS_ACCUM premultiplies).
// The capsule ends make the round joins and caps; MAX blending keeps their overlaps from adding.
const FS_LINE = `precision highp float;
varying vec2 vP, vA, vB;
uniform float uHalf; uniform vec3 uRgb; uniform vec4 uGrad;
void main(){
  vec2 ab = vB - vA;
  float l2 = dot(ab, ab);
  float t = l2 > 0.0 ? clamp(dot(vP - vA, ab) / l2, 0.0, 1.0) : 0.0;
  float cov = clamp(uHalf + 0.5 - length(vP - (vA + ab * t)), 0.0, 1.0);
  float g = clamp((vP.y - uGrad.x) / (uGrad.y - uGrad.x), 0.0, 1.0);
  gl_FragColor = vec4(uRgb, cov * mix(uGrad.z, uGrad.w, g));
}`;

/** The wide (broad, faint halo) tier's target, in *fixed* pixels, not a fraction of the canvas —
 *  deliberately: the point of this tier is maximum softness/spread, and a fraction of a large
 *  canvas can still be too many pixels wide to read as genuinely broad, where a small fixed size
 *  guarantees the downsample+upscale alone does most of the spreading, whatever the tube size.
 *  Allocated once (not on resize, unlike the tight tier) because it never depends on the target's
 *  own size.
 *
 *  **40 (this tier's first value) was too small, not too generous.** A phosphor trail commonly
 *  covers a real fraction of the tube (Trail persistence spreads it there on purpose), so
 *  downsampling it into a texture this tiny didn't spread a bright *feature's* light outward —
 *  it averaged away *where* the trail even was, degenerating toward one global brightness number
 *  reprojected everywhere. That reads as "accumulates" and blows out broad sections precisely
 *  because it stopped being spatial: everywhere lit, evenly, in proportion to how much of the
 *  screen the trail already covers, not to any one bright point. Raised so real trail shapes
 *  survive the downsample as actual shapes for the blur to spread — still tiny next to a real
 *  canvas, still cheap. */
const BLOOM_WIDE_SIZE = 112;
/** How many horizontal+vertical blur passes the wide tier runs at its own resolution, ping-
 *  ponging its own tiny textures. Small and safe on purpose — see `BLOOM_FAR_SIZE`'s own doc for
 *  why real reach comes from a second downsample stage, not from widening this one's taps. This
 *  pass just smooths the bright-pass output before that downsample happens. */
const BLOOM_WIDE_BLUR_PASSES = 2;
/** The wide tier's own tap spacing, in texels — kept at 1 (adjacent texels, no gaps) rather than
 *  widened for more reach.
 *
 *  **Widening this was tried and reverted.** Reach does scale with tap spacing, but a fixed 5-tap
 *  kernel with wide gaps between them is under-sampling, not blurring: it reads the source at only
 *  a handful of far-apart points and reconstructs everything between them by assumption, and any
 *  real structure at a finer scale than the gap aliases — reported live as a visible grid pattern,
 *  the textbook symptom. Real width has to come from *actually reducing resolution* first (which
 *  band-limits the content as a side effect of minification, the way a photograph blurs when
 *  shrunk) and blurring the now-safely-coarse result, not from sampling a still-detailed texture
 *  sparsely — see `BLOOM_FAR_SIZE`. */
const BLOOM_WIDE_BLUR_STEP = 1;
/** A second, further downsample of the wide tier's own (safely blurred) result, in fixed texels —
 *  this, not a wider blur on `BLOOM_WIDE_SIZE`'s own texture, is what actually reaches "covers
 *  roughly a third of the tube": a small texture stretched across the whole canvas is inherently
 *  that broad, and shrinking into it is a genuine minification (bilinear-averaging many source
 *  texels per destination one), which band-limits the content instead of skipping over it the way
 *  wide taps on a same-size texture do. Small enough that even a short, small-spacing blur here
 *  (`BLOOM_FAR_BLUR_PASSES`) reads as broad and soft once upscaled. */
const BLOOM_FAR_SIZE = 28;
/** Passes for the far tier's own blur — small and safe (1-texel spacing, like the wide tier's),
 *  since `BLOOM_FAR_SIZE` already does almost all of the actual spreading; this just rounds off
 *  any residual blockiness from the downsample itself. */
const BLOOM_FAR_BLUR_PASSES = 2;
/** Only content this bright (post-accumulation, 0..1 range) contributes to the bloom — a plain
 *  `max(c - threshold, 0)` subtractive knee, not a hard cutoff, so the transition isn't a visible
 *  edge. Keeps the halo tied to the beam/spot rather than smearing the whole faint trail outward.
 *  **Picked without live verification, unlike this file's other constants** — 0.6 in a 0..1
 *  accumulator that only reaches 1.0 at hard saturation left bloom invisible on real (non-blown-
 *  out) content at every intensity, reported live. Lowered to sit under typical steady-state
 *  trail brightness at default `glow` instead of only at the clamp — re-tune from here once seen
 *  live, not guessed again. */
const BLOOM_THRESHOLD = 0.2;
/** The display's own spot, px: a Gaussian this wide convolved into a round beam spot (in quadrature
 *  with the beam's own, see FS_SEG). Pixels are the finest detail the screen can show, so light has
 *  to be band-limited to them before anything non-linear sees it. A spot narrower than that lands
 *  on one pixel or spreads over two depending on where it falls between pixel centres — the same
 *  total, but a linear-light tone (`Phosphor.setTone`) shows the two differently, and a sloped thin
 *  line beaded along its length. Measured on a sloped line through saturation 2 / contrast 2.2,
 *  peak-to-peak brightness along it: 17% at sigma 0.38 px (a 0.6 px beam with only the pixel's box
 *  variance, as before), 3% at 0.66, 2% at 0.86; linear light alone stayed within 3% throughout. A
 *  thinner beam now draws as the finest spot the display can show, with its energy unchanged. */
const DISPLAY_SIGMA = 0.8;
/** The round beam spot's sigma for a beam `width` px across, as `addSegments` draws it (FS_SEG):
 *  the beam's own Gaussian and the display's, combined. */
export const spotSigma = (width: number) => Math.sqrt((width * width) / (2 * Math.PI) + DISPLAY_SIGMA * DISPLAY_SIGMA);

// Every reduction in the bloom chain is an exact box average of the source texels the target texel
// covers, computed from `gl_FragCoord` rather than left to the sampler: `uFactor` (1 or 2 per axis)
// texels per axis, each read at its own centre, where NEAREST and LINEAR agree. The sampler gets
// this wrong in two ways, both part of a beaded, dashed halo along steep flanks (reported live):
//   * The accumulator is NEAREST (half-float LINEAR filtering is an extension; see its setup), so
//     a "2x halving" sampled at the shared corner of four texels returns ONE of them, not their
//     mean: a thin steep line pulses as it drifts across the skipped columns.
//   * Even LINEAR is only an exact 2x2 mean when the size ratio is exactly 2; at a rounded size it
//     drifts toward point-sampling across the target.
// Target sizes are therefore ceil(source / factor), so the ratio is exact; the last texel's
// missing neighbour clamps to the edge. A target then covers slightly more than the canvas (up to
// factor - 1 texels), which the composite and the wide tier's final resample correct for by
// scaling their texture coordinates, so the halos stay registered with the trace.
//
// Each shader defines `tap()`, what one source texel contributes, before including this.
// highp: these are texel coordinates of textures thousands of texels wide, beyond mediump.
const GLSL_DOWN2 = `uniform vec2 uSrcSize, uFactor;
vec3 down2(sampler2D t){
  vec2 c = floor(gl_FragCoord.xy) * uFactor + 0.5;
  vec2 d = uFactor - 1.0;
  return 0.25 * (tap(t, c / uSrcSize) + tap(t, (c + vec2(d.x, 0.0)) / uSrcSize)
    + tap(t, (c + vec2(0.0, d.y)) / uSrcSize) + tap(t, (c + d) / uSrcSize));
}`;

const GLSL_TAP_PLAIN = `vec3 tap(sampler2D t, vec2 uv){ return texture2D(t, uv).rgb; }`;

// A plain reduction step (the wide tier's chain), no threshold.
const FS_DOWN2 = `precision highp float;
uniform sampler2D uTex;
${GLSL_TAP_PLAIN}
${GLSL_DOWN2}
void main(){ gl_FragColor = vec4(down2(uTex), 1.0); }`;

// Bilinear resample with the coordinates scaled by `uUvScale`: the wide chain's last level onto
// BLOOM_WIDE_SIZE (at most a 2x reduction, which bilinear covers), keeping only the part of the
// level that maps onto the canvas — see GLSL_DOWN2's doc.
const FS_RESAMPLE = `precision highp float; varying vec2 vUv;
uniform sampler2D uTex; uniform vec2 uUvScale;
void main(){ gl_FragColor = texture2D(uTex, vUv * uUvScale); }`;

// The bright-pass, shared by both tiers: thresholds every accumulator texel on its own, THEN
// averages them into the half-resolution prefilter. Thresholding after a reduction instead (as
// this used to) is the other half of the beaded halo: a thin line's average over a block depends
// on where the line sits within it, the threshold turns that small variation into all or nothing,
// and a steep line drifting across the block grid lit up in segments. In this order everything
// after the threshold is linear, so the halo is the same wherever the line falls.
//
// Preserves hue by scaling the whole colour down by how much of its own brightness cleared the
// threshold — the wide tier keeps the beam's own colour as it bleeds into the surrounding dark (an
// ambient scatter, not a saturating overload — see FS_COMPOSITE's own doc for why that also means
// a different *compositing* operator, not just a different colour). The tight tier collapses it
// to white afterwards (FS_TIGHT). Same `max(r,g,b)` brightness proxy FS_ACCUM's own decay math
// already uses, for consistency within this file.
// In linear light it's the light instead, all of it (see FS_COMPOSITE).
const FS_BRIGHTPASS = `precision highp float;
uniform sampler2D uTex; uniform float uThreshold, uLinear;
${GLSL_FRAME_MEAN}
vec3 tap(sampler2D t, vec2 uv){
  vec3 c = frameMean(texture2D(t, uv)).rgb;
  if (uLinear > 0.5) return c;
  float v = max(c.r, max(c.g, c.b));
  return v > 0.0 ? c * (max(v - uThreshold, 0.0) / v) : vec3(0.0);
}
${GLSL_DOWN2}
void main(){ gl_FragColor = vec4(down2(uTex), 1.0); }`;

// Tight tier's reduction off the (already thresholded) prefilter. Collapses to a single brightness
// value (replicated across RGB) rather than keeping the source's own hue: real bloom/halation at a
// bright *core* washes out toward white as it saturates, it doesn't just intensify the same
// colour, and it's what "seems to not saturate to white but full saturation again" was reporting
// when this kept the coloured channels. For a single hue, the brightest channel of the hue-scaled
// excess is exactly the excess itself.
// In linear light (PhosphorOptions' `linearLight`) it keeps the hue instead: there the bloom is
// plain scatter, see FS_COMPOSITE — unless `bloomWhite` (`Phosphor.setTone`) turns it toward this
// white again, which is not the physics but was much of this module's look: it is what washed a
// bright trace pale and lifted its brightness (white of a blue's brightest channel is several
// times its luminance).
const FS_TIGHT = `precision highp float;
uniform sampler2D uTex; uniform float uLinear, uBloomWhite;
${GLSL_TAP_PLAIN}
${GLSL_DOWN2}
void main(){
  vec3 c = down2(uTex);
  float b = max(c.r, max(c.g, c.b));
  gl_FragColor = vec4(uLinear > 0.5 ? mix(c, vec3(b), uBloomWhite) : vec3(b), 1.0);
}`;

// Separable 5-tap approx-Gaussian (weights sum to 1): run once with a horizontal uOffset, once
// with a vertical one, ping-ponging the two small bloom targets. Two passes of this instead of one
// wide-kernel pass for the standard reason a separable blur exists at all — an NxN kernel's cost
// split into two 1D passes of N taps each, not one 2D pass of N².
const FS_BLUR = `precision mediump float; varying vec2 vUv;
uniform sampler2D uTex; uniform vec2 uOffset;
void main(){
  vec3 sum = texture2D(uTex, vUv).rgb * 0.4026;
  sum += texture2D(uTex, vUv + uOffset).rgb * 0.2442;
  sum += texture2D(uTex, vUv - uOffset).rgb * 0.2442;
  sum += texture2D(uTex, vUv + uOffset * 2.0).rgb * 0.0545;
  sum += texture2D(uTex, vUv - uOffset * 2.0).rgb * 0.0545;
  gl_FragColor = vec4(sum, 1.0);
}`;

// Replaces the plain FS_BLIT present pass when bloom is on. The two tiers are deliberately
// composited by different operators, not just different textures — they model different physical
// things:
//   * Tight (`uBloom`, white-valued — see FS_TIGHT): a bright core overloading and washing
//     toward white. ADDITIVE, same as FS_ACCUM's own stacking, because that overload genuinely
//     adds light on top of what's already there.
//   * Wide (`uBloomWide`, colour-preserving — see FS_BRIGHTPASS): the beam's own light
//     scattering into the surrounding dark. Reported live that additive here "brightens dense
//     areas to white blobs" instead of doing what ambient scatter actually does — lift the FLOOR
//     of the faint space around a bright feature, without pushing the feature's own already-bright
//     pixels any brighter. `max()` (a lighten/screen-style blend) is exactly that: in a pixel
//     that's already brighter than the wide halo would be, `max` leaves it untouched; only in a
//     pixel darker than the halo does the halo actually raise it. Composited AFTER the tight
//     additive step (against `withTight`, not the bare `sharpC`) so it can't be undercut by
//     tight's own bloom pushing a pixel just high enough to dodge the comparison.
// Both bilinearly upscaled on sample — see the bloom textures' own LINEAR filtering. Carries the
// sharp texture's own alpha through unchanged — bloom is extra light, not extra coverage.
//
// In linear light (PhosphorOptions' `linearLight`) all of the above gives way to the physical
// thing: halation, a fraction of *all* the emitted light scattering in the faceplate. Linear, so no
// threshold (commit() passes 0) — a threshold switched the halo on only where the trace crossed it,
// which picked out a beam's slowest points as hot spots — in the beam's own colour (FS_TIGHT), and
// simply added. Added light in linear terms is also what keeps it from blowing out dense areas, the
// reason `max()` was needed above: a halo a few percent of a bright core's light barely moves its
// encoded value, while it lifts the dark around it visibly. The contrast and the encode come last,
// as in FS_PRESENT (see `Phosphor.setTone`).
const FS_COMPOSITE = `precision highp float; varying vec2 vUv;
uniform sampler2D uSharp, uBloom, uBloomWide; uniform float uIntensity, uIntensityWide, uLinear;
uniform vec2 uBloomUv; // the canvas's share of the tight texture — see GLSL_DOWN2's doc
${GLSL_SRGB}
${GLSL_TONE}
${GLSL_FRAME_MEAN}
void main(){
  vec4 sharpC = frameMean(texture2D(uSharp, vUv));
  vec3 tightC = uIntensity * texture2D(uBloom, vUv * uBloomUv).rgb;
  vec3 wideC = uIntensityWide * texture2D(uBloomWide, vUv).rgb;
  if (uLinear > 0.5) {
    vec3 light = sharpC.rgb + tightC + wideC;
    gl_FragColor = shown(light, sharpC.a);
    return;
  }
  vec3 withTight = min(sharpC.rgb + tightC, 1.0);
  gl_FragColor = vec4(max(withTight, wideC), sharpC.a);
}`;

// Logged on failure, not just returned null: every caller of link()/compile() otherwise fails
// completely silently (a program that never does anything, with zero trace of why) — fine for
// the original accum/blit pair, whose shaders never changed after they were first proven to
// compile, but the bloom passes are new and unverified on whatever GL/ANGLE build is actually
// running, so a compile or link error here needs to be visible, not just inferred from "bloom
// does nothing."
/** An encoded sRGB value (0..1) as light. */
function srgbToLinear1(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** The factor that keeps a linear-light look tuned before contrast was measured against the trace's
 *  own colour (see `Phosphor.setTone`): scaling glow and headroom by it shows exactly what the
 *  old, white-referenced contrast did — the excitation scaled so that its gamma-th power carries the
 *  colour's lost brightness, colourMax^((gamma − 1) / gamma). For settings migrations and retuned
 *  defaults. `rgb`: the trace colour, 0..255. */
export function contrastRetuneScale(contrast: number, rgb: readonly [number, number, number]): number {
  const m = srgbToLinear1(Math.max(rgb[0], rgb[1], rgb[2]) / 255);
  return m > 0 && contrast > 0 ? Math.pow(m, (contrast - 1) / contrast) : 1;
}

/** App.css's `--accent`, the colour every instrument draws its trace in. */
export const ACCENT_RGB = [0x39, 0x6c, 0xd8] as const;

/** The excitation (FS_ACCUM's N) at which a linear-light trace of this colour reaches `level` on
 *  screen, encoded (0..1). FS_PRESENT inverted, on the trace's brightest channel. */
export function excitationShowing(level: number, contrast: number, rgb: readonly [number, number, number]): number {
  return Math.pow(srgbToLinear1(level) / srgbToLinear1(Math.max(rgb[0], rgb[1], rgb[2]) / 255), 1 / contrast);
}

/** How long a linear-light trail takes to settle once nothing new is drawn, ms: from well past full
 *  down to half a step of an 8-bit display, at the slower (tail) rate throughout. For a view that
 *  stops drawing when its picture has stopped changing (restLoop.ts). */
export function settleMs(tau: number, tail: number, contrast: number, rgb: readonly [number, number, number]): number {
  return 1000 * tau * Math.max(1, tail) * Math.log(4 / Math.min(1, excitationShowing(0.5 / 255, contrast, rgb)));
}

/** A vertical strip of a linear-light phosphor on the CPU: FS_ACCUM's excitation over a box spot,
 *  one value per canvas row, in step with `Phosphor`'s own calls. For a view that has to know where
 *  its light is. Reading the GPU back would tell it exactly, but WebGL 1 can only do that by
 *  stalling on the pipeline, every frame, and these rows cost next to nothing. */
export type PhosphorColumn = {
  /** Match the canvas's height. A change starts the column dark, as a canvas resize does. */
  setRows(rows: number): void;
  /** One of `addSegments`' segments, y only: canvas px, y down, alpha per px. */
  deposit(y0: number, y1: number, alpha: number): void;
  /** `commit` and `setTone`'s values, plus the segments' spot (px). */
  commit(dt: number, tau: number, tail: number, doseMult: number, saturation: number, headroom: number, spot: number): void;
  /** The topmost row showing at `minN` or above (GLSL_FRAME_MEAN applied), or -1. */
  top(minN: number): number;
};

export function createPhosphorColumn(rgb: readonly [number, number, number]): PhosphorColumn {
  const colourMax = srgbToLinear1(Math.max(rgb[0], rgb[1], rgb[2]) / 255);
  let excitation = new Float64Array(0);
  // A segment's share of each row: the rows it fills as a slope (the change from the row above), so
  // a long one costs no more than a short one, and the partial ones at its ends as a mass.
  let mass = new Float64Array(0);
  let slope = new Float64Array(0);
  let cum = new Float64Array(0);
  let mean: [number, number, number, number] = [1, 1, 1, 1];
  return {
    setRows(rows) {
      if (rows === excitation.length) return;
      excitation = new Float64Array(rows);
      mass = new Float64Array(rows);
      slope = new Float64Array(rows + 1);
      cum = new Float64Array(rows + 1);
    },
    deposit(y0, y1, alpha) {
      const rows = excitation.length;
      const lo = Math.max(0, Math.min(y0, y1));
      const hi = Math.min(rows, Math.max(y0, y1));
      if (hi <= lo) return;
      const a = Math.floor(lo);
      const b = Math.min(rows - 1, Math.floor(hi));
      if (a === b) {
        mass[a] += alpha * (hi - lo);
        return;
      }
      mass[a] += alpha * (a + 1 - lo);
      mass[b] += alpha * (hi - b);
      slope[a + 1] += alpha;
      slope[b] -= alpha;
    },
    commit(dt, tau, tail, doseMult, saturation, headroom, spot) {
      const rows = excitation.length;
      const keep = Math.exp(-dt / tau);
      const keepTail = Math.exp(-dt / (tau * Math.max(1, tail)));
      const floor = TAIL_FLOOR_PER_SEC * dt;
      // See applyTone.
      const sat = saturation > 1e-4;
      const nMax = sat ? headroom / (1 - Math.exp(-saturation)) : 0;
      const gain = sat ? saturation / (1 - Math.exp(-saturation)) : 1;
      const dose = (dt / DOSE_REF_DT) * doseMult * gain;
      mean = frameMeanUniform(dt, tau, tail);
      let run = 0;
      for (let r = 0; r < rows; r++) {
        run += slope[r];
        cum[r + 1] = cum[r] + mass[r] + run;
        mass[r] = 0;
        slope[r] = 0;
      }
      slope[rows] = 0;
      const half = Math.floor(Math.max(1, spot) / 2);
      for (let r = 0; r < rows; r++) {
        const s = Math.min(1, (excitation[r] * colourMax) / TAIL_KNEE);
        const k = keepTail + (keep - keepTail) * s * s * (3 - 2 * s);
        const n0 = Math.max(excitation[r] * k - floor, 0);
        const e = ((cum[Math.min(rows, r + half + 1)] - cum[Math.max(0, r - half)]) / (2 * half + 1)) * dose;
        excitation[r] = e <= 0 ? n0 : nMax > 0 ? n0 + (nMax - n0) * (1 - Math.exp(-e / nMax)) : Math.min(n0 + e, LINEAR_ENERGY_CAP);
      }
    },
    top(minN) {
      for (let r = 0; r < excitation.length; r++) {
        const n = excitation[r];
        if (n > 0 && n * frameMeanScale(mean, n * colourMax) >= minN) return r;
      }
      return -1;
    },
  };
}

/** A view's stored settings brought across contrast becoming relative to the trace's colour (see
 *  `contrastRetuneScale`): glow and headroom scaled for the stored contrast, so they look as they
 *  did. For a settings migration from the version before it, in the accent. */
export function retuneForRelativeContrast(stored: Record<string, unknown>, defaultContrast: number): Record<string, unknown> {
  const s = contrastRetuneScale(typeof stored.contrast === "number" ? stored.contrast : defaultContrast, ACCENT_RGB);
  const out = { ...stored };
  if (typeof out.glow === "number") out.glow = Number((out.glow * s).toPrecision(3));
  if (typeof out.headroom === "number") out.headroom = Number((out.headroom * s).toPrecision(3));
  return out;
}

function compile(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (gl.getShaderParameter(sh, gl.COMPILE_STATUS)) return sh;
  console.warn("[phosphor] shader compile failed:", gl.getShaderInfoLog(sh));
  return null;
}

function link(gl: WebGLRenderingContext, fsSrc: string, vsSrc = VS_QUAD, attribs = ["aPos"]): WebGLProgram | null {
  const vs = compile(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!vs || !fs || !prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  attribs.forEach((a, i) => gl.bindAttribLocation(prog, i, a));
  gl.linkProgram(prog);
  // Flagged now, freed with the program: a linked program doesn't need its shaders, and kept they
  // leaked two per program on a context that outlives the phosphor (see `dispose`).
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (gl.getProgramParameter(prog, gl.LINK_STATUS)) return prog;
  console.warn("[phosphor] program link failed:", gl.getProgramInfoLog(prog));
  gl.deleteProgram(prog);
  return null;
}

/** A canvas of the drawing's own: the page's, or in a render worker (no `document` there) an
 *  `OffscreenCanvas`. Typed as the page's — what's used of either is the same API. */
function newCanvas(): HTMLCanvasElement {
  return typeof document !== "undefined" ? document.createElement("canvas") : (new OffscreenCanvas(1, 1) as unknown as HTMLCanvasElement);
}

/** The scratch canvas both backends hand out from `begin()`, kept in step with the target's size. */
function makeScratch(target: HTMLCanvasElement) {
  const cv = newCanvas();
  const ctx = cv.getContext("2d");
  const sync = () => {
    if (cv.width !== target.width || cv.height !== target.height) {
      cv.width = target.width; // also clears, which is what we want on a resize
      cv.height = target.height;
      return true;
    }
    return false;
  };
  return { cv, ctx, sync };
}

function createGl(target: HTMLCanvasElement, linear: boolean): Phosphor | null {
  const gl = target.getContext("webgl", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false,
  });
  if (!gl) return null;

  // Both are required: the first to *hold* half-float texels, the second to render into them.
  const half = gl.getExtension("OES_texture_half_float");
  const halfRender = gl.getExtension("EXT_color_buffer_half_float");
  if (!half || !halfRender) return null;

  const accum = link(gl, FS_ACCUM);
  const blit = link(gl, FS_BLIT);
  const present = link(gl, FS_PRESENT);
  const quad = gl.createBuffer();
  if (!accum || !blit || !present || !quad) return null;

  const uKeep = gl.getUniformLocation(accum, "uKeep");
  const uKeepTail = gl.getUniformLocation(accum, "uKeepTail");
  const uKnee = gl.getUniformLocation(accum, "uKnee");
  const uFloor = gl.getUniformLocation(accum, "uFloor");
  const uDose = gl.getUniformLocation(accum, "uDose");
  const uPrev = gl.getUniformLocation(accum, "uPrev");
  const uTrace = gl.getUniformLocation(accum, "uTrace");
  const uTex = gl.getUniformLocation(blit, "uTex");
  const uPresentTex = gl.getUniformLocation(present, "uTex");
  const uPresentMean = gl.getUniformLocation(present, "uMean");
  gl.useProgram(accum);
  gl.uniform1f(gl.getUniformLocation(accum, "uLinear"), linear ? 1 : 0);
  gl.useProgram(present);
  gl.uniform1f(gl.getUniformLocation(present, "uLinear"), linear ? 1 : 0);
  // The tone (see `setTone`), per program that applies part of it: the accumulator (saturation,
  // headroom) and present here, the bloom's below. A uniform a program lacks is skipped (null location).
  const tonePrograms: WebGLProgram[] = [accum, present];
  let tone: [number, number, number, number] = [0, 1, 1, 0];
  // The trace colour's brightest channel, in light — what contrast measures against (GLSL_TONE).
  // Taken from the colour the caller draws with: one per phosphor in every view.
  let colourMax = 1;
  // The display's limit (`setCeiling`), and whether the canvas's own buffer is half-float for it.
  let ceiling = 1;
  let backdrop: readonly [number, number, number] | null = null;
  let deepCanvas = false;
  const applyTone = (prog: WebGLProgram) => {
    const [k, contrast, headroom, bloomWhite] = tone;
    // FS_ACCUM's ceiling and initial slope: on a dark screen, N = uNmax (1 − e^(−uGain·E/uNmax))
    // = headroom (1 − e^(−k·E/headroom)) / (1 − e^(−k)). No saturation: no ceiling, slope 1.
    const sat = k > 1e-4;
    gl.useProgram(prog);
    gl.uniform1f(gl.getUniformLocation(prog, "uNmax"), sat ? headroom / (1 - Math.exp(-k)) : 0);
    gl.uniform1f(gl.getUniformLocation(prog, "uGain"), sat ? k / (1 - Math.exp(-k)) : 1);
    gl.uniform1f(gl.getUniformLocation(prog, "uContrast"), contrast);
    gl.uniform1f(gl.getUniformLocation(prog, "uColourMax"), colourMax);
    gl.uniform1f(gl.getUniformLocation(prog, "uBloomWhite"), bloomWhite); // FS_TIGHT's
    gl.uniform1f(gl.getUniformLocation(prog, "uCeiling"), ceiling);
    const [r, g, b] = backdrop ?? [0, 0, 0];
    gl.uniform4f(gl.getUniformLocation(prog, "uBackdrop"), r / 255, g / 255, b / 255, backdrop ? 1 : 0);
  };
  for (const prog of tonePrograms) applyTone(prog);
  // The canvas's buffer: half-float, or the 8-bit one it starts with. It keeps its format when the
  // canvas is resized.
  const RGBA16F = 0x881a;
  const RGBA8 = 0x8058;
  const setDeepCanvas = (deep: boolean): boolean => {
    const g = gl as WebGLRenderingContext & {
      drawingBufferStorage?: (format: number, width: number, height: number) => void;
      drawingBufferToneMapping?: (options: { mode: "standard" | "extended" }) => void;
    };
    if (!g.drawingBufferStorage || !g.drawingBufferToneMapping) return false;
    while (gl.getError() !== gl.NO_ERROR && !gl.isContextLost()); // an older error isn't this call's
    g.drawingBufferStorage(deep ? RGBA16F : RGBA8, target.width, target.height);
    if (gl.getError() !== gl.NO_ERROR) return false;
    g.drawingBufferToneMapping({ mode: deep ? "extended" : "standard" }); // extended: above 1 is brighter than white
    deepCanvas = deep;
    return true;
  };
  const noteColour = (rgb: readonly [number, number, number]) => {
    const m = srgbToLinear1(Math.max(rgb[0], rgb[1], rgb[2]) / 255);
    if (m <= 0 || m === colourMax) return;
    colourMax = m;
    for (const prog of tonePrograms) applyTone(prog);
  };

  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); // one flip on upload, none on present — orientations agree
  // Upload the canvas's values verbatim. The default is BROWSER_DEFAULT_WEBGL, which permits the
  // implementation to colour-convert canvas→texture — a silent brightness/saturation shift on
  // exactly the path this module depends on being exact.
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  gl.disable(gl.BLEND); // every pass writes its whole target; compositing is the shader's job

  const scratch = makeScratch(target);
  if (!scratch.ctx) return null;

  const mkTexSized = (type: number, w: number, h: number, filter: number) => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, type, null);
    return t;
  };
  // NEAREST — 1:1 texel:pixel, exact, unlike the bloom textures' own LINEAR (see ensureBloom).
  const mkTex = (type: number) => mkTexSized(type, target.width, target.height, gl.NEAREST);

  let texTrace = mkTex(gl.UNSIGNED_BYTE); // uploads come from a 2D canvas, so always 8-bit
  // What the GPU drawing calls render into instead — float: additive segments (`addSegments`) sum
  // many small amounts, which 8 bits would round away pass by pass and clip at full within the frame,
  // before the dose is even applied. 32-bit where the GPU can render into and blend it, since even
  // half-float stalls: with a 10-bit mantissa its step reaches 0.004 by a sum of 4, so a pass under
  // half that rounds to nothing, and the meter's beam can pass the same height many times a window.
  // Half-float otherwise (the accumulator already requires it).
  let gpuTraceType =
    gl.getExtension("OES_texture_float") && gl.getExtension("WEBGL_color_buffer_float") && gl.getExtension("EXT_float_blend")
      ? gl.FLOAT
      : half.HALF_FLOAT_OES;
  let texGpuTrace = mkTex(gpuTraceType);
  // The accumulator: 32-bit where the GPU can render into it. Half-float's step is ~1/1000 of the
  // value, and at a long trail a frame's change is smaller than that, so what it stores isn't what
  // the shader worked out. Measured, on a GPU that acts as if it rounds down: a pixel stops short of
  // what its dose should reach (0.23 against 0.39 at 240 Hz, 0.34 at 60, so brightness depended on
  // the refresh rate), and a long tail goes out in about half its time (10.8 s against 19.6 at
  // 240 Hz). Worst, a pixel stopped short only climbs on the odd long frame, whose bigger dose
  // survives: an area lit for longer stayed brighter than one lit later, under the same light, so a
  // spectrum left its shape in the fill when the level rose, until the level fell below it (old area
  // 46 against 36 a minute after, where 32-bit has them level in 20 s).
  let accumTexType =
    gl.getExtension("OES_texture_float") && gl.getExtension("WEBGL_color_buffer_float") ? gl.FLOAT : half.HALF_FLOAT_OES;
  let ping = [0, 1].map(() => ({ tex: mkTex(accumTexType), fbo: gl.createFramebuffer() }));
  let src = 0;
  let sizedW = target.width;
  let sizedH = target.height;

  // `strokeTrace`: renders into `texGpuTrace` through its own framebuffer instead of uploading the
  // scratch canvas. Offered only when instancing, MAX blending and the program are all there.
  const instancing = gl.getExtension("ANGLE_instanced_arrays");
  const minmax = gl.getExtension("EXT_blend_minmax");
  const lineProg = instancing && minmax ? link(gl, FS_LINE, VS_LINE, ["aPos", "aP0", "aP1"]) : null;
  const lineU = lineProg && {
    size: gl.getUniformLocation(lineProg, "uSize"),
    r: gl.getUniformLocation(lineProg, "uR"),
    half: gl.getUniformLocation(lineProg, "uHalf"),
    rgb: gl.getUniformLocation(lineProg, "uRgb"),
    grad: gl.getUniformLocation(lineProg, "uGrad"),
  };
  const fillProg = lineProg ? link(gl, FS_FILL, VS_FILL, ["aPos", "aP0", "aP1"]) : null;
  const fillU = fillProg && {
    size: gl.getUniformLocation(fillProg, "uSize"),
    base: gl.getUniformLocation(fillProg, "uBase"),
    alpha: gl.getUniformLocation(fillProg, "uAlpha"),
    rgb: gl.getUniformLocation(fillProg, "uRgb"),
  };
  const overProg = lineProg ? link(gl, FS_OVER) : null;
  const segProg = lineProg ? link(gl, FS_SEG, VS_SEG, ["aPos", "aSeg", "aAlpha"]) : null;
  const segU = segProg && {
    size: gl.getUniformLocation(segProg, "uSize"),
    half: gl.getUniformLocation(segProg, "uHalf"),
    spotHalf: gl.getUniformLocation(segProg, "uSpotHalf"),
    sigma: gl.getUniformLocation(segProg, "uSigma"),
    reachU: gl.getUniformLocation(segProg, "uReachU"),
    reachV: gl.getUniformLocation(segProg, "uReachV"),
    rgb: gl.getUniformLocation(segProg, "uRgb"),
  };
  const overTex = overProg && gl.getUniformLocation(overProg, "uTex");
  const sweepProg = lineProg ? link(gl, FS_SWEEP, VS_SWEEP, ["aPos", "aY", "aX"]) : null;
  const sweepU = sweepProg && {
    size: gl.getUniformLocation(sweepProg, "uSize"),
    reach: gl.getUniformLocation(sweepProg, "uReach"),
    from: gl.getUniformLocation(sweepProg, "uFrom"),
    to: gl.getUniformLocation(sweepProg, "uTo"),
    glow: gl.getUniformLocation(sweepProg, "uGlow"),
    dim: gl.getUniformLocation(sweepProg, "uDim"),
    dwell: gl.getUniformLocation(sweepProg, "uDwell"),
    dwellNorm: gl.getUniformLocation(sweepProg, "uDwellNorm"),
    width: gl.getUniformLocation(sweepProg, "uWidth"),
    sigma: gl.getUniformLocation(sweepProg, "uSigma"),
    rgb: gl.getUniformLocation(sweepProg, "uRgb"),
  };
  const lineBuf = lineProg ? gl.createBuffer() : null;
  const traceFbo = gl.createFramebuffer();
  const attachTrace = () => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, traceFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texGpuTrace, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return ok;
  };
  // What this frame's trace is: nothing yet, the scratch canvas (`begin()`, uploaded to `texTrace`),
  // or rendered straight into `texGpuTrace` (the GPU calls). `commit()` uploads, keeps or clears it
  // to match.
  let trace: "none" | "canvas" | "gpu" = "none";

  // Status must be read while the FBO in question is *bound* — checking after unbinding inspects
  // the default framebuffer, which is always COMPLETE, so the validation silently passes and the
  // renderer then draws into an incomplete FBO every frame. That took down the GPU process (a
  // Chromium crash page, nothing in the console, since the failure is below JS).
  const attach = () => {
    let ok = true;
    for (const pp of ping) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, pp.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pp.tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) ok = false;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return ok;
  };
  if (!attachTrace() && gpuTraceType === gl.FLOAT) {
    // Offered but not renderable after all: half-float, as without the extensions.
    gl.deleteTexture(texGpuTrace);
    gpuTraceType = half.HALF_FLOAT_OES;
    texGpuTrace = mkTex(gpuTraceType);
  }
  if (!attach() && accumTexType === gl.FLOAT) {
    // Likewise.
    accumTexType = half.HALF_FLOAT_OES;
    for (const pp of ping) {
      gl.deleteTexture(pp.tex);
      pp.tex = mkTex(accumTexType);
    }
  }
  if (!attach() || !attachTrace()) {
    for (const pp of ping) {
      gl.deleteTexture(pp.tex);
      gl.deleteFramebuffer(pp.fbo);
    }
    gl.deleteFramebuffer(traceFbo);
    return null;
  }

  // Set if a reallocation ever yields an incomplete FBO. `commit` then does nothing rather than
  // issuing draws against it — a frozen trail is a bad frame, but drawing into an incomplete
  // framebuffer every frame is a GPU-process crash.
  let dead = false;

  const resize = () => {
    if (target.width === sizedW && target.height === sizedH) return;
    if (target.width === 0 || target.height === 0) return; // mid-layout; nothing valid to allocate
    sizedW = target.width;
    sizedH = target.height;
    gl.deleteTexture(texTrace);
    gl.deleteTexture(texGpuTrace);
    for (const pp of ping) gl.deleteTexture(pp.tex);
    texTrace = mkTex(gl.UNSIGNED_BYTE);
    texGpuTrace = mkTex(gpuTraceType);
    ping = ping.map((pp) => ({ tex: mkTex(accumTexType), fbo: pp.fbo }));
    dead = !attach() || !attachTrace(); // fresh textures are zero-filled, so a resize also clears the trail
  };

  // Bloom's four programs (brightpass/blur are shared between both tiers) and two pairs of small
  // ping-pong targets — compiled/allocated lazily on first use, not up front, so a caller that
  // never passes bloomIntensity/bloomWide (EqChart and Meter don't; Vectorscope, TimeScope and
  // SpectrumScope do) pays nothing extra at all, not even the small textures.
  // A program reading through GLSL_DOWN2, with its two extra uniforms.
  type Down2Prog = { prog: WebGLProgram; uSrcSize: WebGLUniformLocation | null; uFactor: WebGLUniformLocation | null };
  let bloomProg: {
    down2: Down2Prog; uDown2Tex: WebGLUniformLocation | null;
    resample: WebGLProgram; uResampleTex: WebGLUniformLocation | null; uUvScale: WebGLUniformLocation | null;
    brightPass: Down2Prog; uThreshold: WebGLUniformLocation | null; uBPTex: WebGLUniformLocation | null; uBPMean: WebGLUniformLocation | null;
    tight: Down2Prog; uTightTex: WebGLUniformLocation | null;
    blur: WebGLProgram; uOffset: WebGLUniformLocation | null; uBlurTex: WebGLUniformLocation | null;
    composite: WebGLProgram;
    uSharp: WebGLUniformLocation | null; uBloom: WebGLUniformLocation | null; uBloomWide: WebGLUniformLocation | null;
    uIntensity: WebGLUniformLocation | null; uIntensityWide: WebGLUniformLocation | null;
    uBloomUv: WebGLUniformLocation | null;
    uCompositeMean: WebGLUniformLocation | null;
  } | null = null;
  type BloomTarget = { tex: WebGLTexture; fbo: WebGLFramebuffer };
  type BloomPair = [BloomTarget, BloomTarget];
  let bloomTex: BloomPair | null = null; // tight tier — resized with the caller's own canvas
  let bloomWideTex: BloomPair | null = null; // wide tier — fixed BLOOM_WIDE_SIZE, allocated once
  let bloomFarTex: BloomPair | null = null; // wide tier's further downsample — fixed BLOOM_FAR_SIZE
  let bloomPrefilterTex: BloomTarget | null = null; // see its own doc at the point of use
  // The wide tier's reduction chain from the prefilter down towards BLOOM_WIDE_SIZE — see its own
  // doc at the point of use. Rebuilt with the prefilter. `fx`/`fy` is the reduction from the
  // previous level (the prefilter, for the first), `sx`/`sy` the canvas pixels one texel covers.
  type ChainLevel = { t: BloomTarget; w: number; h: number; fx: number; fy: number; sx: number; sy: number };
  let wideChain: ChainLevel[] = [];
  let bloomW = 0;
  let bloomH = 0;
  let prefilterW = 0;
  let prefilterH = 0;

  // LINEAR, not the main accumulator's NEAREST: every bloom texture is sampled both smaller (each
  // tier's own downsample step) and larger (the composite's upscale back to full res, and the wide
  // tier's own downsample *from* the tight tier's result) than its actual resolution, and LINEAR is
  // what makes all of that a cheap, smooth filter instead of a blocky one — exactly what a
  // *precise* 1:1 accumulator must NOT have, but a soft bloom layer wants.
  // Half-float in linear light where the GPU can filter it: there the light runs past full where
  // the trace overexposes (see DISPLAY_SHOULDER), and an 8-bit halo would clip at full first, so an
  // overexposed core would scatter no more than one just at white.
  const bloomType = linear && gl.getExtension("OES_texture_half_float_linear") ? half.HALF_FLOAT_OES : gl.UNSIGNED_BYTE;
  const mkBloomTex = (w: number, h: number): BloomTarget | null => {
    const tex = mkTexSized(bloomType, w, h, gl.LINEAR);
    const fbo = gl.createFramebuffer();
    if (!fbo) return null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      console.warn("[phosphor] bloom framebuffer incomplete:", status.toString(16));
      return null;
    }
    return { tex, fbo };
  };
  const mkBloomPair = (w: number, h: number): BloomPair | null => {
    const a = mkBloomTex(w, h);
    const b = mkBloomTex(w, h);
    return a && b ? [a, b] : null;
  };

  // `w`/`h` (the tight tier's own size) re-checked, and its targets reallocated if they've
  // drifted, on every call rather than hooked into `resize()`: the two are already independent —
  // bloom's own size is a fraction of whatever the caller's actual canvas is this frame, so it
  // self-corrects the next time this runs, with no need to coordinate with the main accumulator's
  // own resize logic. The wide tier never depends on the caller's size at all (see
  // BLOOM_WIDE_SIZE's own doc), so it's allocated once and left alone.
  const ensureBloom = (canvasW: number, canvasH: number): boolean => {
    // Half the caller's actual canvas — see its own doc at the point of use (in commit()) for why
    // every bright-pass reads this instead of the accumulator directly — and the tight tier half
    // of that again. Rounded up, see GLSL_DOWN2's doc.
    const pw = Math.ceil(canvasW / 2);
    const ph = Math.ceil(canvasH / 2);
    const w = Math.ceil(pw / 2);
    const h = Math.ceil(ph / 2);
    if (!bloomProg) {
      const down2 = link(gl, FS_DOWN2);
      const resample = link(gl, FS_RESAMPLE);
      const brightPass = link(gl, FS_BRIGHTPASS);
      const tight = link(gl, FS_TIGHT);
      const blur = link(gl, FS_BLUR);
      const composite = link(gl, FS_COMPOSITE);
      if (!down2 || !resample || !brightPass || !tight || !blur || !composite) return false;
      gl.useProgram(composite);
      gl.uniform1f(gl.getUniformLocation(composite, "uLinear"), linear ? 1 : 0);
      gl.useProgram(tight);
      gl.uniform1f(gl.getUniformLocation(tight, "uLinear"), linear ? 1 : 0);
      gl.useProgram(brightPass);
      gl.uniform1f(gl.getUniformLocation(brightPass, "uLinear"), linear ? 1 : 0);
      tonePrograms.push(tight, composite);
      applyTone(tight);
      applyTone(composite);
      const d2 = (prog: WebGLProgram): Down2Prog => ({
        prog,
        uSrcSize: gl.getUniformLocation(prog, "uSrcSize"),
        uFactor: gl.getUniformLocation(prog, "uFactor"),
      });
      bloomProg = {
        down2: d2(down2),
        uDown2Tex: gl.getUniformLocation(down2, "uTex"),
        resample,
        uResampleTex: gl.getUniformLocation(resample, "uTex"),
        uUvScale: gl.getUniformLocation(resample, "uUvScale"),
        brightPass: d2(brightPass),
        uThreshold: gl.getUniformLocation(brightPass, "uThreshold"),
        uBPTex: gl.getUniformLocation(brightPass, "uTex"),
        uBPMean: gl.getUniformLocation(brightPass, "uMean"),
        tight: d2(tight),
        uTightTex: gl.getUniformLocation(tight, "uTex"),
        blur,
        uOffset: gl.getUniformLocation(blur, "uOffset"),
        uBlurTex: gl.getUniformLocation(blur, "uTex"),
        composite,
        uSharp: gl.getUniformLocation(composite, "uSharp"),
        uBloom: gl.getUniformLocation(composite, "uBloom"),
        uBloomWide: gl.getUniformLocation(composite, "uBloomWide"),
        uIntensity: gl.getUniformLocation(composite, "uIntensity"),
        uIntensityWide: gl.getUniformLocation(composite, "uIntensityWide"),
        uBloomUv: gl.getUniformLocation(composite, "uBloomUv"),
        uCompositeMean: gl.getUniformLocation(composite, "uMean"),
      };
    }
    if (!bloomTex || bloomW !== w || bloomH !== h) {
      if (bloomTex) {
        for (const b of bloomTex) {
          gl.deleteTexture(b.tex);
          gl.deleteFramebuffer(b.fbo);
        }
      }
      bloomTex = mkBloomPair(w, h);
      if (!bloomTex) return false;
      bloomW = w;
      bloomH = h;
    }
    if (!bloomWideTex) {
      bloomWideTex = mkBloomPair(BLOOM_WIDE_SIZE, BLOOM_WIDE_SIZE);
      if (!bloomWideTex) return false;
    }
    if (!bloomFarTex) {
      bloomFarTex = mkBloomPair(BLOOM_FAR_SIZE, BLOOM_FAR_SIZE);
      if (!bloomFarTex) return false;
    }
    if (!bloomPrefilterTex || prefilterW !== pw || prefilterH !== ph) {
      if (bloomPrefilterTex) {
        gl.deleteTexture(bloomPrefilterTex.tex);
        gl.deleteFramebuffer(bloomPrefilterTex.fbo);
      }
      bloomPrefilterTex = mkBloomTex(pw, ph);
      if (!bloomPrefilterTex) return false;
      prefilterW = pw;
      prefilterH = ph;
      for (const c of wideChain) {
        gl.deleteTexture(c.t.tex);
        gl.deleteFramebuffer(c.t.fbo);
      }
      wideChain = [];
      // Halve each dimension while it is still more than twice BLOOM_WIDE_SIZE, so the last level
      // is within 2x of the wide target and the final bilinear resample is safe too. Always at
      // least one level (1:1 on an axis that is already small enough), so the resample has one.
      let cw = pw;
      let ch = ph;
      let sx = 2;
      let sy = 2;
      do {
        const fx = cw > 2 * BLOOM_WIDE_SIZE ? 2 : 1;
        const fy = ch > 2 * BLOOM_WIDE_SIZE ? 2 : 1;
        cw = Math.ceil(cw / fx);
        ch = Math.ceil(ch / fy);
        sx *= fx;
        sy *= fy;
        const t = mkBloomTex(cw, ch);
        if (!t) return false;
        wideChain.push({ t, w: cw, h: ch, fx, fy, sx, sy });
      } while (cw > 2 * BLOOM_WIDE_SIZE || ch > 2 * BLOOM_WIDE_SIZE);
    }
    return true;
  };

  // Bind the trace texture's framebuffer, empty first if `clearIt` (the first GPU draw of a frame
  // starts from an empty trace, as `begin()` does). False when there's nothing valid to draw into.
  const bindTrace = (clearIt: boolean): boolean => {
    resize();
    const W = target.width;
    const H = target.height;
    if (dead || W === 0 || H === 0 || gl.isContextLost()) return false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, traceFbo);
    gl.viewport(0, 0, W, H);
    if (clearIt) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    return true;
  };

  // One instance per segment of `points` (point i and i + 1 of the same buffer, bound twice 8
  // bytes apart) over the shared quad on attribute 0, MAX-blended into whatever is bound; then back
  // to the state every other pass here assumes: no blending, plain attribute 0. The program and its
  // uniforms are the caller's.
  // What `lineBuf` holds from `addSegments` or `addSweeps`, for their `reuse`; anything else uploaded clears it.
  let segResident: Float32Array | null = null;
  let segResidentCount = 0;
  const drawSegments = (points: Float32Array, count: number) => {
    if (!instancing || !minmax) return;
    segResident = null;
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
    gl.bufferData(gl.ARRAY_BUFFER, points.subarray(0, count * 2), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 8, 0);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 8, 8);
    instancing.vertexAttribDivisorANGLE(1, 1);
    instancing.vertexAttribDivisorANGLE(2, 1);
    gl.enable(gl.BLEND);
    gl.blendEquation(minmax.MAX_EXT);
    instancing.drawArraysInstancedANGLE(gl.TRIANGLE_STRIP, 0, 4, count - 1);
    gl.disable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    instancing.vertexAttribDivisorANGLE(1, 0);
    instancing.vertexAttribDivisorANGLE(2, 0);
    gl.disableVertexAttribArray(1);
    gl.disableVertexAttribArray(2);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  };

  const drawStroke = (st: TraceStroke) => {
    if (!lineProg || !lineU || st.count < 2) return;
    gl.useProgram(lineProg);
    const halfW = st.width / 2;
    gl.uniform2f(lineU.size, target.width, target.height);
    gl.uniform1f(lineU.r, halfW + 1);
    gl.uniform1f(lineU.half, halfW);
    gl.uniform3f(lineU.rgb, st.rgb[0] / 255, st.rgb[1] / 255, st.rgb[2] / 255);
    gl.uniform4f(lineU.grad, st.yBottom, st.yTop, st.alphaBottom, st.alphaTop);
    drawSegments(st.points, st.count);
  };

  // All three GPU drawing calls, or none: views branch on `strokeTrace` alone.
  const gpuTrace = !!(lineProg && fillProg && overProg && segProg && sweepProg && lineBuf && instancing && minmax);

  const strokeTrace = gpuTrace
    ? (st: TraceStroke) => {
        if (!bindTrace(trace !== "gpu")) return;
        trace = "gpu";
        noteColour(st.rgb);
        drawStroke(st);
      }
    : undefined;

  const fillTrace = gpuTrace
    ? (f: TraceFill) => {
        if (!bindTrace(trace !== "gpu")) return;
        trace = "gpu";
        noteColour(f.rgb);
        if (!fillProg || !fillU || f.count < 2) return;
        gl.useProgram(fillProg);
        gl.uniform2f(fillU.size, target.width, target.height);
        gl.uniform1f(fillU.base, f.baseY);
        gl.uniform1f(fillU.alpha, f.alpha);
        gl.uniform3f(fillU.rgb, f.rgb[0] / 255, f.rgb[1] / 255, f.rgb[2] / 255);
        drawSegments(f.points, f.count);
      }
    : undefined;

  const addSegments = gpuTrace
    ? (sg: TraceSegments) => {
        if (!bindTrace(trace !== "gpu")) return;
        trace = "gpu";
        noteColour(sg.rgb);
        if (!segProg || !segU || !instancing || sg.count < 1) return;
        gl.useProgram(segProg);
        const halfW = sg.width / 2;
        const spotHalf = Math.max(1, sg.spot ?? 1) / 2;
        // The round spot's sigma (see FS_SEG), and the quad's reach: four sigma for it (the rest is
        // below 1e-4 of the peak), otherwise a pixel past the box.
        const sigma = sg.round ? Math.sqrt((sg.width * sg.width) / (2 * Math.PI) + DISPLAY_SIGMA * DISPLAY_SIGMA) : 0;
        gl.uniform2f(segU.size, target.width, target.height);
        gl.uniform1f(segU.half, halfW);
        gl.uniform1f(segU.spotHalf, spotHalf);
        gl.uniform1f(segU.sigma, sigma);
        gl.uniform1f(segU.reachU, sg.round ? 4 * sigma : spotHalf + 1);
        gl.uniform1f(segU.reachV, sg.round ? 4 * sigma : halfW + 1);
        gl.uniform3f(segU.rgb, sg.rgb[0] / 255, sg.rgb[1] / 255, sg.rgb[2] / 255);
        gl.bindBuffer(gl.ARRAY_BUFFER, quad);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
        if (!sg.reuse || segResident !== sg.data || segResidentCount !== sg.count) {
          gl.bufferData(gl.ARRAY_BUFFER, sg.data.subarray(0, sg.count * 5), gl.DYNAMIC_DRAW);
          segResident = sg.data;
          segResidentCount = sg.count;
        }
        gl.enableVertexAttribArray(1);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 20, 0);
        gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 20, 16);
        instancing.vertexAttribDivisorANGLE(1, 1);
        instancing.vertexAttribDivisorANGLE(2, 1);
        // Alpha adds; the colour is the same for every segment, so it's simply written.
        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(gl.ONE, gl.ZERO, gl.ONE, gl.ONE);
        instancing.drawArraysInstancedANGLE(gl.TRIANGLE_STRIP, 0, 4, sg.count);
        gl.disable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ZERO);
        instancing.vertexAttribDivisorANGLE(1, 0);
        instancing.vertexAttribDivisorANGLE(2, 0);
        gl.disableVertexAttribArray(1);
        gl.disableVertexAttribArray(2);
        gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      }
    : undefined;

  const addSweeps = gpuTrace
    ? (sw: TraceSweeps) => {
        if (!bindTrace(trace !== "gpu")) return;
        trace = "gpu";
        noteColour(sw.rgb);
        if (!sweepProg || !sweepU || !instancing || sw.count < 1) return;
        gl.useProgram(sweepProg);
        const sigma = spotSigma(sw.width);
        gl.uniform2f(sweepU.size, target.width, target.height);
        gl.uniform1f(sweepU.reach, 4 * sigma);
        gl.uniform1f(sweepU.sigma, sigma);
        gl.uniform1f(sweepU.width, sw.width);
        gl.uniform1f(sweepU.dim, sw.dim);
        gl.uniform3f(sweepU.rgb, sw.rgb[0] / 255, sw.rgb[1] / 255, sw.rgb[2] / 255);
        gl.bindBuffer(gl.ARRAY_BUFFER, quad);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
        if (!sw.reuse || segResident !== sw.data || segResidentCount !== sw.count) {
          gl.bufferData(gl.ARRAY_BUFFER, sw.data.subarray(0, sw.count * 6), gl.DYNAMIC_DRAW);
          segResident = sw.data;
          segResidentCount = sw.count;
        }
        gl.enableVertexAttribArray(1);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 24, 16);
        instancing.vertexAttribDivisorANGLE(1, 1);
        instancing.vertexAttribDivisorANGLE(2, 1);
        gl.enable(gl.BLEND); // as addSegments: alpha adds, the colour is written
        gl.blendFuncSeparate(gl.ONE, gl.ZERO, gl.ONE, gl.ONE);
        for (let i = 0; i < sw.stepCount; i++) {
          // Kept clear of 0, which the shader raises to a negative power: after a long frame at a
          // short ease so little is left that the GPU may round it down to that.
          const from = Math.max(1e-6, sw.steps[3 * i]);
          const to = Math.max(1e-6, sw.steps[3 * i + 1]);
          // Normalised so the stretch's light sums to its brightness (the mean of left^-dwell is 1).
          const q = from - to > 1e-4 ? sw.dwell : 0;
          const mean = q === 0 ? 1 : Math.abs(q - 1) < 1e-3 ? Math.log(from / to) / (from - to) : (to ** (1 - q) - from ** (1 - q)) / ((q - 1) * (from - to));
          gl.uniform1f(sweepU.from, from);
          gl.uniform1f(sweepU.to, to);
          gl.uniform1f(sweepU.dwell, q);
          gl.uniform1f(sweepU.dwellNorm, 1 / mean);
          gl.uniform1f(sweepU.glow, sw.steps[3 * i + 2]);
          instancing.drawArraysInstancedANGLE(gl.TRIANGLE_STRIP, 0, 4, sw.count);
        }
        gl.disable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ZERO);
        instancing.vertexAttribDivisorANGLE(1, 0);
        instancing.vertexAttribDivisorANGLE(2, 0);
        gl.disableVertexAttribArray(1);
        gl.disableVertexAttribArray(2);
        gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      }
    : undefined;

  // `addColumns`: its program, and the columns texture (allocated to the caller's ring on first use).
  const colsProg = gpuTrace && gl.getExtension("OES_texture_float") ? link(gl, FS_COLS) : null;
  const colsU = colsProg && {
    cols: gl.getUniformLocation(colsProg, "uCols"),
    size: gl.getUniformLocation(colsProg, "uSize"),
    ring: gl.getUniformLocation(colsProg, "uRing"),
    head: gl.getUniformLocation(colsProg, "uHead"),
    valid: gl.getUniformLocation(colsProg, "uValid"),
    sigma: gl.getUniformLocation(colsProg, "uSigma"),
    gain: gl.getUniformLocation(colsProg, "uGain"),
    rgb: gl.getUniformLocation(colsProg, "uRgb"),
  };
  let colsTex: WebGLTexture | null = null;
  let colsTexW = 0;
  let colsTexH = 0;
  const addColumns =
    colsProg && colsU
      ? (c: TraceColumns) => {
          if (c.ringCols < 1 || c.height < 1) return;
          if (!bindTrace(trace !== "gpu")) return;
          trace = "gpu";
          noteColour(c.rgb);
          // Uploads here are raw floats in the caller's own order, not a canvas: no flip.
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.activeTexture(gl.TEXTURE0);
          if (!colsTex || colsTexW !== c.height || colsTexH !== c.ringCols) {
            if (colsTex) gl.deleteTexture(colsTex);
            colsTex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, colsTex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, c.height, c.ringCols, 0, gl.LUMINANCE, gl.FLOAT, c.data.subarray(0, c.height * c.ringCols));
            colsTexW = c.height;
            colsTexH = c.ringCols;
          } else {
            gl.bindTexture(gl.TEXTURE_2D, colsTex);
            if (c.dirty === null) {
              gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, c.height, c.ringCols, gl.LUMINANCE, gl.FLOAT, c.data.subarray(0, c.height * c.ringCols));
            } else {
              for (const slot of c.dirty) {
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, slot, c.height, 1, gl.LUMINANCE, gl.FLOAT, c.data.subarray(slot * c.height, (slot + 1) * c.height));
              }
            }
          }
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
          gl.useProgram(colsProg);
          gl.uniform1i(colsU.cols, 0);
          gl.uniform2f(colsU.size, target.width, target.height);
          gl.uniform1f(colsU.ring, c.ringCols);
          gl.uniform1f(colsU.head, c.head);
          gl.uniform1f(colsU.valid, c.valid);
          gl.uniform1f(colsU.sigma, Math.max(0.3, c.sigma));
          gl.uniform1f(colsU.gain, c.gain);
          gl.uniform3f(colsU.rgb, c.rgb[0] / 255, c.rgb[1] / 255, c.rgb[2] / 255);
          gl.bindBuffer(gl.ARRAY_BUFFER, quad);
          gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
          // Added into the trace as `addSegments` adds: alpha sums, the colour is written.
          gl.enable(gl.BLEND);
          gl.blendFuncSeparate(gl.ONE, gl.ZERO, gl.ONE, gl.ONE);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          gl.disable(gl.BLEND);
          gl.blendFunc(gl.ONE, gl.ZERO);
        }
      : undefined;

  // The trace texture is free again once `commit()` has consumed it, so the overlay borrows it:
  // the stroke's coverage first (one per pixel), then that, composited over the presented frame.
  // Whatever the next frame draws starts it afresh (`begin()`, the first GPU call, or `commit()`).
  const overlayStroke = gpuTrace
    ? (st: TraceStroke) => {
        if (!bindTrace(true)) return;
        drawStroke(st);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, target.width, target.height);
        gl.useProgram(overProg);
        gl.uniform1i(overTex, 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texGpuTrace);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.disable(gl.BLEND);
      }
    : undefined;

  return {
    precise: true,
    begin() {
      resize();
      scratch.sync();
      scratch.ctx!.clearRect(0, 0, target.width, target.height);
      trace = "canvas";
      return scratch.ctx!;
    },
    strokeTrace,
    fillTrace,
    overlayStroke,
    addSegments,
    addSweeps,
    addColumns,
    setTone(saturation, contrast, headroom = 1, bloomWhite = 0) {
      if (tone[0] === saturation && tone[1] === contrast && tone[2] === headroom && tone[3] === bloomWhite) return;
      tone = [saturation, contrast, headroom, bloomWhite];
      for (const prog of tonePrograms) applyTone(prog);
    },
    setCeiling(value, behind = null) {
      const deep = linear && value > 1;
      if (deep !== deepCanvas && !setDeepCanvas(deep)) return false;
      const next = deep ? value : 1;
      if (next !== ceiling || String(behind) !== String(backdrop)) {
        ceiling = next;
        backdrop = behind;
        for (const prog of tonePrograms) applyTone(prog);
      }
      return deep === value > 1;
    },
    commit(dt, tau, tail = 1, doseMult = 1, bloomIntensity = 0, bloomWide = 0) {
      // Here too, not only where a frame draws: a canvas resized while nothing is drawn (a paused
      // scope, a spectrum without signal) otherwise ran the accumulator at the new size over
      // textures still at the old one, shifting the trail toward a corner every frame.
      resize();
      const W = target.width;
      const H = target.height;
      if (dead || W === 0 || H === 0 || gl.isContextLost()) return;
      const dst = 1 - src;

      // This frame's trace: upload the scratch canvas, keep what `strokeTrace` rendered, or clear
      // it when nothing was drawn at all.
      if (trace === "none") {
        gl.bindFramebuffer(gl.FRAMEBUFFER, traceFbo);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, trace === "canvas" ? texTrace : texGpuTrace);
      if (trace === "canvas") gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, scratch.cv);
      trace = "none";

      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      gl.bindFramebuffer(gl.FRAMEBUFFER, ping[dst].fbo);
      gl.viewport(0, 0, W, H);
      gl.useProgram(accum);
      gl.uniform1f(uKeep, Math.exp(-dt / tau));
      gl.uniform1f(uKeepTail, Math.exp(-dt / (tau * Math.max(1, tail))));
      gl.uniform1f(uKnee, TAIL_KNEE);
      gl.uniform1f(uFloor, TAIL_FLOOR_PER_SEC * dt);
      gl.uniform1f(uDose, (dt / DOSE_REF_DT) * doseMult);
      const mean = frameMeanUniform(dt, tau, tail); // GLSL_FRAME_MEAN, for every pass reading the result
      gl.uniform1i(uPrev, 0);
      gl.uniform1i(uTrace, 1);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, ping[src].tex);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      const bloomReady = (bloomIntensity > 0 || bloomWide > 0) && ensureBloom(W, H);

      if (bloomReady && bloomProg && bloomTex && bloomWideTex && bloomFarTex && bloomPrefilterTex) {
        const [a, b] = bloomTex;
        const [wa, wb] = bloomWideTex;
        const [fa, fb] = bloomFarTex;
        const pf = bloomPrefilterTex;

        // Bind `p`, point it at a `srcW`x`srcH` source reduced by `fx`/`fy` — see GLSL_DOWN2.
        const useDown2 = (p: Down2Prog, srcW: number, srcH: number, fx: number, fy: number) => {
          gl.useProgram(p.prog);
          gl.uniform2f(p.uSrcSize, srcW, srcH);
          gl.uniform2f(p.uFactor, fx, fy);
        };

        // Prefilter: the bright-pass at full resolution, box-averaged to half (see FS_BRIGHTPASS for
        // why in that order), which both tiers reduce further from instead of reading `ping[dst].tex`
        // directly. Sampling the accumulator straight into a much smaller target is point-sampling,
        // not averaging — it skips most source texels in a perfectly regular pattern, which is
        // exactly what produced a visible grid at high bloom intensity. Each step from here on is an
        // exact 2x2 average (see GLSL_DOWN2), so every texel of the accumulator contributes to both
        // tiers.
        useDown2(bloomProg.brightPass, W, H, 2, 2);
        gl.uniform1f(bloomProg.uThreshold, linear ? 0 : BLOOM_THRESHOLD); // see FS_COMPOSITE
        gl.uniform4f(bloomProg.uBPMean, ...mean);
        gl.uniform1i(bloomProg.uBPTex, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, pf.fbo);
        gl.viewport(0, 0, prefilterW, prefilterH);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, ping[dst].tex);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        gl.bindFramebuffer(gl.FRAMEBUFFER, a.fbo);
        gl.viewport(0, 0, bloomW, bloomH);
        useDown2(bloomProg.tight, prefilterW, prefilterH, 2, 2);
        gl.uniform1i(bloomProg.uTightTex, 0);
        gl.bindTexture(gl.TEXTURE_2D, pf.tex);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        // Separable blur, ping-ponging the two small targets (a -> b horizontally, b -> a
        // vertically) — cheap because the targets are small, not because the kernel is. `a` ends
        // up holding the tight tier's finished result, already white-valued (see FS_TIGHT).
        gl.useProgram(bloomProg.blur);
        gl.uniform1i(bloomProg.uBlurTex, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo);
        gl.uniform2f(bloomProg.uOffset, 1 / bloomW, 0);
        gl.bindTexture(gl.TEXTURE_2D, a.tex);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        gl.bindFramebuffer(gl.FRAMEBUFFER, a.fbo);
        gl.uniform2f(bloomProg.uOffset, 0, 1 / bloomH);
        gl.bindTexture(gl.TEXTURE_2D, b.tex);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        // Wide tier: off the prefilter too (NOT chained from `a`, which is already grayscale — this
        // tier keeps the beam's colour, see FS_BRIGHTPASS).
        //
        // Reduced in 2x steps (`wideChain`), not in one jump onto the fixed BLOOM_WIDE_SIZE: that
        // was a 7x reduction at an ordinary tube size and ~13x on a maximised window, sampled
        // bilinearly, which averages only 2x2 texels per sample and skipped the rest in a regular
        // pattern growing with the canvas. The last level (within 2x of the target) is resampled
        // onto it.
        for (let i = 0; i < wideChain.length; i++) {
          const from = i > 0 ? wideChain[i - 1] : { t: pf, w: prefilterW, h: prefilterH };
          const to = wideChain[i];
          useDown2(bloomProg.down2, from.w, from.h, to.fx, to.fy);
          gl.uniform1i(bloomProg.uDown2Tex, 0);
          gl.bindFramebuffer(gl.FRAMEBUFFER, to.t.fbo);
          gl.viewport(0, 0, to.w, to.h);
          gl.bindTexture(gl.TEXTURE_2D, from.t.tex);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
        const last = wideChain[wideChain.length - 1];
        gl.useProgram(bloomProg.resample);
        gl.uniform1i(bloomProg.uResampleTex, 0);
        gl.uniform2f(bloomProg.uUvScale, W / (last.w * last.sx), H / (last.h * last.sy));
        gl.bindFramebuffer(gl.FRAMEBUFFER, wa.fbo);
        gl.viewport(0, 0, BLOOM_WIDE_SIZE, BLOOM_WIDE_SIZE);
        gl.bindTexture(gl.TEXTURE_2D, last.t.tex);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        // BLOOM_WIDE_BLUR_PASSES horizontal+vertical pairs, ping-ponging wa/wb — small, safe
        // 1-texel spacing (BLOOM_WIDE_BLUR_STEP). This is a pre-smooth, not the reach control —
        // see BLOOM_FAR_SIZE's own doc for where the actual "covers a third of the tube" width
        // comes from.
        gl.useProgram(bloomProg.blur);
        gl.uniform1i(bloomProg.uBlurTex, 0);
        const wideStep = BLOOM_WIDE_BLUR_STEP / BLOOM_WIDE_SIZE;
        for (let i = 0; i < BLOOM_WIDE_BLUR_PASSES; i++) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, wb.fbo);
          gl.uniform2f(bloomProg.uOffset, wideStep, 0);
          gl.bindTexture(gl.TEXTURE_2D, wa.tex);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

          gl.bindFramebuffer(gl.FRAMEBUFFER, wa.fbo);
          gl.uniform2f(bloomProg.uOffset, 0, wideStep);
          gl.bindTexture(gl.TEXTURE_2D, wb.tex);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }

        // Far tier: a genuine minification of the wide tier's result into BLOOM_FAR_SIZE — this,
        // not a wider blur on the same-size texture, is where the real reach comes from (see that
        // constant's own doc). A 4x bilinear reduction samples only part of `wa`, which is safe
        // here only because the blur above has already band-limited it to well below this
        // stage's resolution.
        gl.useProgram(blit);
        gl.uniform1i(uTex, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fa.fbo);
        gl.viewport(0, 0, BLOOM_FAR_SIZE, BLOOM_FAR_SIZE);
        gl.bindTexture(gl.TEXTURE_2D, wa.tex);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        // BLOOM_FAR_BLUR_PASSES more, small and safe the same way, just rounding off residual
        // blockiness from the downsample rather than doing the spreading itself.
        gl.useProgram(bloomProg.blur);
        gl.uniform1i(bloomProg.uBlurTex, 0);
        const farStep = 1 / BLOOM_FAR_SIZE;
        for (let i = 0; i < BLOOM_FAR_BLUR_PASSES; i++) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, fb.fbo);
          gl.uniform2f(bloomProg.uOffset, farStep, 0);
          gl.bindTexture(gl.TEXTURE_2D, fa.tex);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

          gl.bindFramebuffer(gl.FRAMEBUFFER, fa.fbo);
          gl.uniform2f(bloomProg.uOffset, 0, farStep);
          gl.bindTexture(gl.TEXTURE_2D, fb.tex);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }

        // Composite straight to the visible canvas: sharp accumulator + both halos.
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, W, H);
        gl.useProgram(bloomProg.composite);
        gl.uniform4f(bloomProg.uCompositeMean, ...mean);
        gl.uniform1f(bloomProg.uIntensity, bloomIntensity);
        gl.uniform1f(bloomProg.uIntensityWide, bloomWide);
        gl.uniform2f(bloomProg.uBloomUv, W / (4 * bloomW), H / (4 * bloomH));
        gl.uniform1i(bloomProg.uSharp, 0);
        gl.uniform1i(bloomProg.uBloom, 1);
        gl.uniform1i(bloomProg.uBloomWide, 2);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, ping[dst].tex);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, a.tex);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, fa.tex);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.activeTexture(gl.TEXTURE0); // restore the convention every other pass here assumes
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, W, H);
        gl.useProgram(present);
        gl.uniform4f(uPresentMean, ...mean);
        gl.uniform1i(uPresentTex, 0);
        gl.bindTexture(gl.TEXTURE_2D, ping[dst].tex);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      src = dst;
    },
    dispose() {
      gl.deleteTexture(texTrace);
      gl.deleteTexture(texGpuTrace);
      gl.deleteFramebuffer(traceFbo);
      if (lineBuf) gl.deleteBuffer(lineBuf);
      if (lineProg) gl.deleteProgram(lineProg);
      if (fillProg) gl.deleteProgram(fillProg);
      if (overProg) gl.deleteProgram(overProg);
      if (segProg) gl.deleteProgram(segProg);
      if (sweepProg) gl.deleteProgram(sweepProg);
      if (colsProg) gl.deleteProgram(colsProg);
      if (colsTex) gl.deleteTexture(colsTex);
      for (const pp of ping) {
        gl.deleteTexture(pp.tex);
        gl.deleteFramebuffer(pp.fbo);
      }
      if (bloomTex) {
        for (const b of bloomTex) {
          gl.deleteTexture(b.tex);
          gl.deleteFramebuffer(b.fbo);
        }
      }
      if (bloomWideTex) {
        for (const b of bloomWideTex) {
          gl.deleteTexture(b.tex);
          gl.deleteFramebuffer(b.fbo);
        }
      }
      if (bloomFarTex) {
        for (const b of bloomFarTex) {
          gl.deleteTexture(b.tex);
          gl.deleteFramebuffer(b.fbo);
        }
      }
      if (bloomPrefilterTex) {
        gl.deleteTexture(bloomPrefilterTex.tex);
        gl.deleteFramebuffer(bloomPrefilterTex.fbo);
      }
      for (const c of wideChain) {
        gl.deleteTexture(c.t.tex);
        gl.deleteFramebuffer(c.t.fbo);
      }
      if (bloomProg) {
        gl.deleteProgram(bloomProg.down2.prog);
        gl.deleteProgram(bloomProg.resample);
        gl.deleteProgram(bloomProg.brightPass.prog);
        gl.deleteProgram(bloomProg.tight.prog);
        gl.deleteProgram(bloomProg.blur);
        gl.deleteProgram(bloomProg.composite);
      }
      gl.deleteProgram(accum);
      gl.deleteProgram(blit);
      gl.deleteProgram(present);
      gl.deleteBuffer(quad);
      // Deliberately NOT `WEBGL_lose_context.loseContext()`: the canvas element outlives this
      // accumulator (React keeps it across a StrictMode double-mount, and across chart-view
      // switches), and `getContext` on a canvas whose context was lost hands back that same dead
      // context — so losing it here would poison every later mount on the same element.
    },
  };
}

/** Can this GPU actually *render into* half-float? Probed on a throwaway 2×2 canvas, deliberately
 *  not on the caller's: a canvas is bound to one context type for life, so attempting WebGL on the
 *  real canvas and then giving up would leave it unable to provide the 2D fallback either. Extension
 *  presence alone isn't sufficient — the FBO completeness check is the part that actually matters. */
/** Settled once per process: the answer can't change, and each probe costs a context. */
let halfFloatProbe: boolean | undefined;
function halfFloatRenderable(): boolean {
  halfFloatProbe ??= probeHalfFloat();
  return halfFloatProbe;
}
function probeHalfFloat(): boolean {
  try {
    const probe = newCanvas();
    probe.width = probe.height = 2;
    const gl = probe.getContext("webgl");
    if (!gl) return false;
    const half = gl.getExtension("OES_texture_half_float");
    if (!half || !gl.getExtension("EXT_color_buffer_half_float")) return false;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, half.HALF_FLOAT_OES, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    // And the core programs, which can fail to compile or link on a driver: found out here, on
    // the throwaway, the real canvas can still take the 2D fallback. Found out on the real canvas,
    // it couldn't — a canvas that has given out a WebGL context never gives out a 2D one.
    const programs = [link(gl, FS_ACCUM), link(gl, FS_PRESENT)];
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE && programs.every((p) => p !== null);
    gl.getExtension("WEBGL_lose_context")?.loseContext(); // throwaway — release it now, not at GC
    return ok;
  } catch {
    return false;
  }
}

/** The 8-bit path — today's behaviour, including its long-trail ghost. Additive blitting is
 *  associative, so routing the trace through a scratch canvas and adding it in one go is
 *  equivalent to having stroked it straight onto the accumulator. */
function create2d(target: HTMLCanvasElement): Phosphor | null {
  const ctx = target.getContext("2d");
  const scratch = makeScratch(target);
  if (!ctx || !scratch.ctx) return null;
  return {
    precise: false,
    begin() {
      scratch.sync();
      scratch.ctx!.clearRect(0, 0, target.width, target.height);
      return scratch.ctx!;
    },
    // _bloomIntensity/_bloomWide ignored: no GL context here to blur with, and the module doc's
    // own "nothing else changes" philosophy for this fallback covers bloom the same as everything
    // else.
    commit(dt, tau, _tail = 1, doseMult = 1, _bloomIntensity = 0, _bloomWide = 0) {
      const W = target.width;
      const H = target.height;
      ctx.globalCompositeOperation = "destination-out";
      ctx.fillStyle = `rgba(0,0,0,${1 - Math.exp(-dt / tau)})`;
      ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = "lighter";
      // Same dt-normalized dose as the GL path (see DOSE_REF_DT's doc), further scaled by
      // `doseMult` (see commit()'s own doc) — `globalAlpha` can't exceed 1 (the spec ignores an
      // out-of-range assignment rather than clamping it), so a dose scale above 1 — any refresh rate
      // below DOSE_REF_FPS, or a caller-supplied doseMult above 1 — is spread across that many
      // additive draws of the same frame instead of one draw at an alpha it can't express.
      const doseScale = (dt / DOSE_REF_DT) * doseMult;
      const passes = Math.max(1, Math.ceil(doseScale));
      ctx.globalAlpha = doseScale / passes;
      for (let i = 0; i < passes; i++) ctx.drawImage(scratch.cv, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    },
    dispose() {},
  };
}

export type PhosphorOptions = {
  /** Accumulate light, not encoded values. The accumulator adds and decays what it's given, and a
   *  beam's energy is light: half the energy, half the light. But the canvas and the display carry
   *  sRGB-encoded values, where half the value is about a fifth of the light — so presenting the
   *  energy as the value, as this module always has, shows every partial deposit far too dark: a
   *  stroke given 1/20 of a dwell's energy came out at ~1/200 of its light instead of 1/20, turning
   *  a beam's slow points into isolated dots against strokes that all but vanished. With this, the
   *  trace's colour is converted to light before it's deposited, everything after (decay, bloom)
   *  works on light, and the result is encoded once, at present. At full energy a trace keeps
   *  exactly its colour; everything fainter reads brighter, as it physically is. The 8-bit canvas
   *  fallback ignores it. */
  linearLight?: boolean;
};

/** Half-float GL accumulator, or the 8-bit canvas fallback when the GPU can't render half-float.
 *  Capability is settled on a throwaway canvas first (see `halfFloatRenderable`) so the caller's
 *  canvas is only ever bound to the context type actually being used — it keeps that type for life.
 *  Returns null only if even a 2D context is unobtainable. */
/** What a phosphor draws into: a page canvas, or a render worker's `OffscreenCanvas` (the same API
 *  as far as this uses it — contexts, size, context-loss events). */
export type PhosphorCanvas = HTMLCanvasElement | OffscreenCanvas;

export function createPhosphor(canvas: PhosphorCanvas, opts: PhosphorOptions = {}): Phosphor | null {
  const target = canvas as HTMLCanvasElement;
  if (halfFloatRenderable()) {
    try {
      const gl = createGl(target, opts.linearLight ?? false);
      if (gl) return restorable(target, opts.linearLight ?? false, gl);
    } catch (e) {
      console.warn("[phosphor] half-float accumulator failed, using the 8-bit fallback", e);
    }
  }
  return create2d(target);
}

/**
 * `first`, rebuilt whenever its WebGL context comes back after being lost. A GPU-process crash, a
 * driver reset or the browser's limit on live contexts loses it, and everything made on it with
 * it; without this a view stayed black until the app restarted. The caller keeps the object it
 * was given, so none of them has to know.
 */
function restorable(target: HTMLCanvasElement, linear: boolean, first: Phosphor): Phosphor {
  let impl = first;
  // Without this the browser never restores the context at all.
  const onLost = (e: Event) => e.preventDefault();
  const onRestored = () => {
    try {
      const fresh = createGl(target, linear);
      if (fresh) impl = fresh;
      else console.warn("[phosphor] could not rebuild after the WebGL context was restored");
    } catch (e) {
      console.warn("[phosphor] could not rebuild after the WebGL context was restored", e);
    }
  };
  target.addEventListener("webglcontextlost", onLost);
  target.addEventListener("webglcontextrestored", onRestored);
  const p: Phosphor = {
    get precise() {
      return impl.precise;
    },
    begin: () => impl.begin(),
    commit: (dt, tau, tail, doseMult, bloomIntensity, bloomWide) => impl.commit(dt, tau, tail, doseMult, bloomIntensity, bloomWide),
    dispose: () => {
      target.removeEventListener("webglcontextlost", onLost);
      target.removeEventListener("webglcontextrestored", onRestored);
      impl.dispose();
    },
  };
  // The same optional methods as `first`: callers decide their drawing path from which exist.
  if (first.strokeTrace) p.strokeTrace = (stroke) => impl.strokeTrace?.(stroke);
  if (first.fillTrace) p.fillTrace = (fill) => impl.fillTrace?.(fill);
  if (first.overlayStroke) p.overlayStroke = (stroke) => impl.overlayStroke?.(stroke);
  if (first.addSegments) p.addSegments = (segs) => impl.addSegments?.(segs);
  if (first.addSweeps) p.addSweeps = (sweeps) => impl.addSweeps?.(sweeps);
  if (first.addColumns) p.addColumns = (cols) => impl.addColumns?.(cols);
  if (first.setTone) p.setTone = (saturation, contrast, headroom, bloomWhite) => impl.setTone?.(saturation, contrast, headroom, bloomWhite);
  if (first.setCeiling) p.setCeiling = (ceiling, backdrop) => impl.setCeiling?.(ceiling, backdrop) ?? false;
  return p;
}

/** The `--accent` colour `el` sees, as [r,g,b]; [`ACCENT_RGB`] if it isn't a `#rrggbb`. Every view
 *  draws its trace in it. */
export function accentRgb(el: Element): [number, number, number] {
  return cssRgb(el, "--accent") ?? [...ACCENT_RGB];
}

/** The colour behind the instruments' canvases (`--scope-bg`), as [r,g,b]. */
export function backdropRgb(el: Element): [number, number, number] {
  return cssRgb(el, "--scope-bg") ?? [0, 0, 0];
}

function cssRgb(el: Element, name: string): [number, number, number] | null {
  const m = getComputedStyle(el).getPropertyValue(name).trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The scope stream's nominal cadence: the 60 traces a second `frameDoseMult` is calibrated to. */
const GLOW_REF_HZ = 60;
/** The dose per window `glow` was tuned under, as the stream time it stood for: the old rule's
 *  time since the last window, weighted by the window's samples, measured live on the timer-driven
 *  stream (one 10 ms loopback packet 20% of the time, two 76%, three 4%): 18.7 and 18.9 ms in two
 *  runs. See `windowDoseMult`. */
const GLOW_REF_WINDOW_S = 0.0188;

/**
 * `commit`'s `doseMult` for a view whose trace carries its own time, one deposit per sample
 * (Vectorscope, Meter): each scope window gets the same dose, however long it is and however long
 * since the last, so the light follows the samples and nothing else — not the display's frame rate,
 * not how many windows one frame traces, not the stream's cadence. `DOSE_REF_DT / dt` cancels the
 * frame time `commit` scales by.
 *
 * Before: the dose scaled with the time since the last trace (at GLOW_REF_HZ's calibration),
 * shared by the windows traced in it. That double-counted time — a window's samples already bring
 * it — so the light grew with the windows' length. The dose here is the one a sample got on average
 * under that rule (GLOW_REF_WINDOW_S, 1.13x a 1/60 s window's): the light `glow` was tuned to, so
 * saved values look as they did. The old rule also needed a bound (a trace after a stall carried the whole
 * gap's dose at once); a window's dose no longer depends on the gap at all.
 *
 * `tauRef / trailTau`: Trail/Glow orthogonality — steady-state brightness would otherwise grow
 * with the trail's length; `tauRef` is the view's own anchor (a real 100 ms in each).
 */
/** Each of a frame's `n` substep passes' share of its dose, oldest first: what is left of it at the
 *  frame's end, under the trail's decay (`tau`, s) over `h` s per pass — so the newest is the
 *  brightest, as on a display drawing every pass — normalised to sum to 1. For a view that draws a
 *  moving trace several times a frame (SpectrumScope, TimeScope), so its motion smears as a faster
 *  display would show it, at the brightness one pass per frame would have. */
export function substepWeights(n: number, h: number, tau: number, out: Float64Array): void {
  let sum = 0;
  for (let i = 0; i < n; i++) {
    out[i] = Math.exp(-((n - 1 - i) * h) / tau);
    sum += out[i];
  }
  for (let i = 0; i < n; i++) out[i] /= sum;
}

export function windowDoseMult(dt: number, trailTau: number, tauRef: number): number {
  return dt > 0 ? (DOSE_REF_DT / dt) * GLOW_REF_WINDOW_S * GLOW_REF_HZ * (tauRef / trailTau) : 0;
}

/**
 * `commit`'s `doseMult` for a picture drawn whole every frame at a trail `tau` far under a frame
 * (TimeScope's roll mode: a moving picture, which a trail would only smear): the light a trace
 * redrawn every frame shows under {@link frameDoseMult} at trail `tauRef`, at every frame rate.
 *
 * Constant, though a frame's dose scales with its `dt`: with the trail this short, a frame's light
 * is its own dose alone, and the present shows the mean of it over the frame (GLSL_FRAME_MEAN),
 * which with the trail gone long before the frame ends is that dose over `dt` — the two cancel.
 * Scaled by `1/dt` here as well (as this once was, from the steady state alone), the picture was
 * 4x dimmer at 60 fps than at 240, and flickered 2:1 when frames alternated between one and two
 * refreshes. Simulated: flat from 60 to 240 Hz, ≤1.5% ripple on alternating frame times (the
 * previous frame's light not quite gone at 240 Hz). Equal to the old value at DOSE_REF_DT, so a
 * Glow tuned on a 240 Hz display reads the same.
 */
export function heldDoseMult(tau: number, tauRef: number): number {
  return GLOW_REF_HZ * tauRef * (1 - Math.exp(-DOSE_REF_DT / tau));
}

/**
 * `commit`'s `doseMult` for a stream view that draws a trace every frame whose light stands for
 * time on screen rather than samples (TimeScope: one sweep of the display span, held between
 * windows): `commit`'s own frame-time dose, at the calibration `glow` was tuned under — the
 * light of GLOW_REF_HZ traces a second at a 1/60 s window's dose each.
 */
export function frameDoseMult(trailTau: number, tauRef: number): number {
  return (GLOW_REF_HZ / DOSE_REF_FPS) * (tauRef / trailTau);
}
