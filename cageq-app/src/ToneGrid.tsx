import { memo, useEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Band, expandTilts, FilterKind, HP_DEFAULT, HP_SLOPES, TILT_MAX_SLOPE } from "./biquad";
import { fcHue, logNorm } from "./fcColor";
import { useGridMotion } from "./gridMotion";
import { ScrubNumber } from "./ScrubNumber";

/**
 * Tone-band editor — the keyboard-first, graphic-EQ-style grid.
 *
 * Each band is a **vertical column** (kind icon · gain fader · Fc · Q · remove), several
 * side by side like a graphic EQ, sorted left→right by centre frequency. Replaces the
 * v1 placeholder of plain horizontal number fields (custom_filter_editor_ux memory):
 *
 *   • **gain** → a vertical fader (the console feel), with a scrub/typeable readout;
 *   • **Fc / Q** → scrubbable values ({@link ScrubNumber}: drag / type / ↑↓), not knobs;
 *   • fully keyboard-navigable: every cell is a real focusable control, Tab flows column
 *     by column.
 *
 * Columns are sorted for *display* only via an index permutation; callbacks always carry
 * the band's **storage** index, and React keys are the storage index — so a band keeps
 * its DOM identity (and thus keyboard focus) even when an Fc edit slides it past a
 * neighbour. That structurally avoids the index-vs-reorder bug class the HTML mockup had
 * to hand-guard against, so no neighbour-clamping is needed here.
 *
 * They are only re-sorted once an edit is confirmed (`holdOrder`), and never while a button is held
 * down on the grid: a column must not move away from under the pointer.
 */

/** A tone band, plus two frontend-only flags:
 *  - `fixed`: the always-present Bass/Treble macro bands (non-removable, type locked);
 *  - `enabled`: `false` bypasses the band (kept in the grid, excluded from what's applied).
 *  Both default off/true when absent. */
export type ToneBand = Band & { fixed?: boolean; enabled?: boolean; macro?: string };

export type ToneGridProps = {
  filters: ToneBand[];
  /** Which bands these are (slot and stage): edits are animated, a switch to others isn't. */
  doc?: string;
  disabled?: boolean;
  /** Presented, not editable (the AutoEq fit stage): every control is inert, the edit
   *  affordances (kind cycle, bypass, remove, add) drop out, but the strips stay full-contrast. */
  readOnly?: boolean;
  /** The active stage's colour — lights the faders / LEDs / lit columns in the stage's hue,
   *  so the grid matches its stage chip (Fit cyan / Content pink / Tone green). */
  accent?: string;
  /** An Fc is being changed and not confirmed yet, here or on the chart: keep the columns' order. */
  holdOrder?: boolean;
  /** Live, throttled — every scrub frame / fader move / keystroke. */
  onInput: (index: number, patch: Partial<ToneBand>) => void;
  /** Final, un-throttled — drag release / blur / Enter / enable toggle. */
  onCommit: (index: number, patch: Partial<ToneBand>) => void;
  onAdd: () => void;
  /** Disables just the Add button (existing bands stay fully editable) — e.g. at MAX_BANDS,
   *  where adding one more would exceed what CAGEq's own APO can run. Separate from the
   *  blanket `disabled` above on purpose: that one also freezes editing/removing. */
  addDisabled?: boolean;
  /** Overrides the Add button's tooltip while `addDisabled` — explains *why*, not just that it
   *  won't respond. Falls back to the ordinary "Add band" title when absent. */
  addDisabledTitle?: string;
  onRemove: (index: number) => void;
  /** Storage index of a just-added band to reveal + focus (its Fc), or null. */
  focusIndex?: number | null;
  /** Bumped per add so the focus fires again even when the index repeats. */
  focusNonce?: number;
  /** Storage index of the band to cross-highlight (the pointer is over its chart node). */
  hoverIndex?: number | null;
  /** Reports the band the pointer is over so the chart can echo the highlight; null on leave. */
  onHover?: (index: number | null) => void;
  /** Solo: storage index of the soloed band (only it is heard within the stage), or null. */
  soloIndex?: number | null;
  /** Toggle solo for a band (its storage index). Absent → no solo affordance. */
  onSolo?: (index: number) => void;
  /** Isolate: storage index of the band whose region is bandpassed (peaking only), or null. */
  isolateIndex?: number | null;
  /** Toggle isolate for a band (its storage index). Shown only for peaking bands. */
  onIsolate?: (index: number) => void;
  /** Tone: storage index of the band the tunable tone sits on (it follows that band's Fc), or null. */
  toneIndex?: number | null;
  /** Toggle the tone on a band (its storage index). Absent → no tone affordance. */
  onTone?: (index: number) => void;
  /** Whether the kind cycle may offer HighPass — false while the slot already has one (App.tsx
   *  allows one per slot). Defaults to true. */
  allowHighPass?: boolean;
  /** Whether the kind cycle may offer Tilt — false while this stage already has one (App.tsx
   *  allows one per stage: each costs up to six biquads). Defaults to true. */
  allowTilt?: boolean;
  /** Biquads still free under the APO's limit (App.tsx's MAX_BANDS less what's applied): a kind
   *  cycle into Tilt, or switching a band back on, is only offered if its sections fit. Absent →
   *  unlimited. */
  sectionsLeft?: number;
};

const KINDS: FilterKind[] = ["Peaking", "LowShelf", "HighShelf", "Tilt", "HighPass"];
export const GAIN_MIN = -20;
export const GAIN_MAX = 20;
// Gain's tint ramps logarithmically from this floor (dB) up to full at ±GAIN_MAX — the same
// log response Fc/Q already use, so a small boost/cut still registers (no linear dead zone).
const GAIN_TINT_MIN_DB = 1;

// A fixed macro band's Fc is constrained to a sensible window around its corner so its
// label stays meaningful (a "Bass" shelf dragged to 8 kHz is no longer bass). Free bands
// span the whole audible range.
const fcBounds = (f: ToneBand): [number, number] => {
  if (!f.fixed) return [20, 20000];
  switch (f.macro) {
    case "Bass":
      return [40, 250];
    case "Treble":
      return [1500, 8000];
    case "Air":
      return [8000, 16000];
    default:
      return [20, 20000];
  }
};

const fmtHz = (v: number) => (v >= 999.5 ? `${+(v / 1000).toFixed(2)}k` : `${Math.round(v)}`);
// Spoken/label form with the unit attached (kHz / Hz) — the compact `fmtHz` "1.2k" would read
// as "1.2k Hz" once a bare " Hz" is appended, so aria strings carry the full unit here instead.
const fmtHzUnit = (v: number) => (v >= 999.5 ? `${+(v / 1000).toFixed(2)} kHz` : `${Math.round(v)} Hz`);
const fmtGain = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)}`;
const fmtSlope = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(2)}`;
/** A tilt's slope tints from this (dB/oct) up to full at ±TILT_MAX_SLOPE, like gain does. */
const SLOPE_TINT_MIN = 0.1;

// --- value-reactive tints -------------------------------------------------------------
// A hair of colour so a strip's *setting* reads at a glance, without leaving the instrument
// look: gain warms on a boost / cools on a cut; Fc runs spectral (warm low → cool high, the
// bass→treble metaphor); Q departs either way from a neutral 1.0 — violet as it narrows,
// teal as it widens. Each ramps logarithmically to full tint at the extreme — Fc through its
// hue position, gain/Q through the mix amount — so small settings still register. Applied
// inline as a color-mix into the theme text colour, so it stays legible in either theme.
const WARM = "#e8a020"; // gain boost
const COOL = "#3f9bef"; // gain cut
const Q_NARROW = "#b95cf0"; // high Q — surgical / focused (violet)
const Q_WIDE = "#14b8a6"; // low Q — broad / gentle (teal)
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
/** A readout tint: `amt`% of the target hue mixed into the theme text colour, set inline so it
 *  beats the base `input` rule's `color` (which outranks a plain `.tg-num` class). */
const tint = (c: string, amt: number): CSSProperties => ({ color: `color-mix(in srgb, var(--fg), ${c} ${Math.round(amt)}%)` });

/** A tiny pictogram of each filter's shape, so the kind reads at a glance (memory: curve
 *  icons, not "PK/LS/HS" text). Click cycles Peaking → LowShelf → HighShelf → Tilt → HighPass. */
function KindGlyph({ kind }: { kind: FilterKind }) {
  const d =
    // High-pass: nothing at the bottom, a steep rise, then flat — no low plateau like a shelf.
    kind === "HighPass"
      ? "M4,13 C6,6 8,4 12,4 L18,4"
      : kind === "Peaking"
      ? "M2,11 L7,11 L10,3 L13,11 L18,11"
      : kind === "LowShelf"
        ? "M2,4 L8,4 L11,10 L18,10"
        : kind === "HighShelf"
          ? "M2,10 L8,10 L11,4 L18,4"
          // Tilt: a straight diagonal pivoting through the middle — cut on one side, boost
          // on the other — distinct from the shelves' flat-then-corner shape.
          : "M2,11 L18,3";
  return (
    <svg viewBox="0 0 20 14" width="20" height="14" aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

// Memoized: the app re-renders as a whole on every state change, and the grid was ~40% of each
// such render (~1 ms); the props it gets are stable (see App's `useStableHandler`) unless the
// bands or the grid's own state really changed.
export const ToneGrid = memo(function ToneGrid({
  filters,
  doc = "",
  disabled,
  readOnly,
  accent,
  focusIndex,
  focusNonce,
  hoverIndex,
  onHover,
  soloIndex,
  onSolo,
  isolateIndex,
  onIsolate,
  toneIndex,
  onTone,
  allowHighPass = true,
  allowTilt = true,
  sectionsLeft = Infinity,
  holdOrder,
  onInput,
  onCommit,
  onAdd,
  addDisabled,
  addDisabledTitle,
  onRemove,
}: ToneGridProps) {
  const { t } = useTranslation();
  const inert = disabled || readOnly; // no interaction while read-only, even without `disabled`
  // The band whose fader has moved since its last commit. Committed on release, but also on a
  // key's release (arrows, Page Up/Down, Home/End move it too) and on leaving it (a drag let go
  // outside it): committing on the pointer alone left keyboard changes unsealed in the undo
  // history, or merged into whatever gesture came next.
  const faderMoved = useRef<number | null>(null);
  const commitFader = (i: number, gain: number) => {
    if (faderMoved.current !== i) return;
    faderMoved.current = null;
    onCommit(i, { gain_db: gain });
  };
  // Display order: sort indices by Fc; storage order (and thus the indices we pass back)
  // never changes here, so focus survives a visual reorder.
  const orderRef = useRef<number[]>([]);
  // Pressing on another band leaves the field being edited, which confirms it: sorted right then, the
  // columns would move between the press and its release, and the click would miss.
  const [pressed, setPressed] = useState(false);
  useEffect(() => {
    if (!pressed) return;
    let timer: number | undefined;
    const release = () => (timer = window.setTimeout(() => setPressed(false))); // after the click
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, [pressed]);
  if (!(holdOrder || pressed) || orderRef.current.length !== filters.length) {
    orderRef.current = filters.map((_, i) => i).sort((a, b) => filters[a].freq_hz - filters[b].freq_hz);
  }
  const order = orderRef.current;

  // A newly-added band (keyboard/Add path) is "born selected": scroll its column into view (the
  // outline is gridMotion.ts's). Its Fc field additionally enters edit mode via `beginEditSignal` below, so a
  // frequency can be typed at once (a plain focus wouldn't — the field is readOnly until then).
  // Keyed on the nonce so it re-fires per add; the storage index (= data-idx) survives the sort.
  const gridRef = useRef<HTMLDivElement>(null);
  useGridMotion(gridRef, doc, filters, order);
  useEffect(() => {
    if (focusIndex == null) return;
    const col = gridRef.current?.querySelector<HTMLElement>(`[data-idx="${focusIndex}"]`);
    if (!col) return;
    col.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNonce]);

  // The biquads a band costs once applied (a tilt is a ladder of up to six; see biquad.ts).
  const sections = (f: Band) => expandTilts([f]).length;
  const cycleKind = (i: number, kind: FilterKind) => {
    // A disabled band costs nothing until it's switched back on (where the budget is checked).
    const f = filters[i];
    const on = f.enabled !== false;
    const tiltFits = !on || sections({ ...f, kind: "Tilt", gain_db: 0, q: 0 }) - sections(f) <= sectionsLeft;
    const offered = (k: FilterKind) => k === kind || ((k !== "HighPass" || allowHighPass) && (k !== "Tilt" || (allowTilt && tiltFits)));
    const kinds = KINDS.filter(offered);
    const next = kinds[(kinds.indexOf(kind) + 1) % kinds.length];
    // Entering a high-pass starts it where it protects without taking anything audible (a band
    // cycled from a 1 kHz bell would otherwise become a 1 kHz high-pass); leaving one drops the
    // slope, which only a high-pass carries. A tilt has no Q (0 marks it, see biquad.ts's
    // `expandTilts`) and its `gain_db` is a slope, so it starts flat; leaving one restores a Q.
    const q = kind === "Tilt" ? { q: 0.7 } : {};
    if (next === "HighPass") onCommit(i, { kind: next, ...HP_DEFAULT, gain_db: 0, ...q });
    else if (next === "Tilt") onCommit(i, { kind: next, gain_db: 0, q: 0, slope: undefined });
    else onCommit(i, { kind: next, slope: undefined, ...q });
  };

  return (
    <div className={`tg-grid${readOnly ? " tg-readonly" : ""}`} ref={gridRef} onPointerDown={() => setPressed(true)} role="group" aria-label={t("bands.title")} style={accent ? ({ "--tg": accent } as CSSProperties) : undefined}>
      {order.map((i) => {
        const f = filters[i];
        const macroId = f.fixed ? (f.macro ?? (f.kind === "LowShelf" ? "Bass" : "Treble")) : null;
        const macroLabel = macroId ? t(`macros.${macroId}`) : null;
        const on = f.enabled !== false;
        const name = macroLabel ?? t("bands.bandAt", { hz: fmtHzUnit(f.freq_hz) });
        // Value-reactive tints (see the WARM/COOL block above). The gain readout warms/cools
        // with the setting (log ramp); the fader just shows a static gradient fill up to the thumb.
        // A tilt's gain column is its slope (dB/oct, ±TILT_MAX_SLOPE) rather than a gain.
        const tilt = f.kind === "Tilt";
        const [gMin, gMax] = tilt ? [-TILT_MAX_SLOPE, TILT_MAX_SLOPE] : [GAIN_MIN, GAIN_MAX];
        const gainTint = f.gain_db >= 0 ? WARM : COOL;
        const gainAmt = logNorm(Math.abs(f.gain_db), tilt ? SLOPE_TINT_MIN : GAIN_TINT_MIN_DB, gMax) * 100;
        const fillPct = `${((f.gain_db - gMin) / (gMax - gMin)) * 100}%`;
        // Q tints either way from a neutral 1.0 — violet as it narrows, teal as it widens; the
        // amount is the log-distance from 1, normalised to its end (0.1 or 20) so both reach full.
        const qTint = f.q >= 1 ? Q_NARROW : Q_WIDE;
        const qAmt = f.q > 0 ? clamp01(Math.abs(Math.log(f.q)) / (f.q >= 1 ? Math.log(20) : -Math.log(0.1))) * 100 : 0;
        return (
          <div
            className={`tg-col${f.fixed ? " tg-col-fixed" : ""}${on ? "" : " tg-col-off"}${hoverIndex === i ? " tg-col-hover" : ""}${
              soloIndex === i || isolateIndex === i
                ? " tg-col-solo"
                : soloIndex != null || isolateIndex != null
                  ? " tg-col-solo-off"
                  : ""
            }`}
            key={i}
            data-idx={i}
            onPointerEnter={() => onHover?.(i)}
            onPointerLeave={() => onHover?.(null)}
          >
            {!readOnly && onSolo && (
              <button
                type="button"
                className={`tg-aud tg-aud-l${soloIndex === i ? " on" : ""}`}
                disabled={disabled}
                aria-pressed={soloIndex === i}
                title={soloIndex === i ? t("bands.unsolo") : t("bands.solo", { name })}
                aria-label={soloIndex === i ? t("bands.unsolo") : t("bands.solo", { name })}
                onClick={() => onSolo(i)}
              >
                S
              </button>
            )}
            {!readOnly && onIsolate && f.kind === "Peaking" && !f.fixed && (
              <button
                type="button"
                className={`tg-aud tg-aud-r${isolateIndex === i ? " on" : ""}`}
                disabled={disabled}
                aria-pressed={isolateIndex === i}
                title={isolateIndex === i ? t("bands.unisolate") : t("bands.isolate", { name })}
                aria-label={isolateIndex === i ? t("bands.unisolate") : t("bands.isolate", { name })}
                onClick={() => onIsolate(i)}
              >
                I
              </button>
            )}
            {!readOnly && onTone && (
              <button
                type="button"
                className={`tg-aud tg-aud-t${toneIndex === i ? " on" : ""}`}
                disabled={disabled}
                aria-pressed={toneIndex === i}
                title={toneIndex === i ? t("bands.untone") : t("bands.tone", { name })}
                aria-label={toneIndex === i ? t("bands.untone") : t("bands.tone", { name })}
                onClick={() => onTone(i)}
              >
                T
              </button>
            )}
            {readOnly ? (
              <span className={`tg-enable${on ? " on" : ""}`} aria-hidden="true">
                <span className="tg-led" />
              </span>
            ) : (
              <button
                type="button"
                className={`tg-enable${on ? " on" : ""}`}
                disabled={disabled || (!on && sections(f) > sectionsLeft)}
                role="switch"
                aria-checked={on}
                title={on ? t("bands.bypass", { name }) : !on && sections(f) > sectionsLeft && addDisabledTitle ? addDisabledTitle : t("bands.enable", { name })}
                aria-label={on ? t("bands.bypass", { name }) : t("bands.enable", { name })}
                onClick={() => onCommit(i, { enabled: !on })}
              >
                <span className="tg-led" aria-hidden="true" />
              </button>
            )}

            {readOnly ? (
              <span className="tg-kind" title={f.kind} aria-label={t("bands.kindFixedAria", { macro: name, kind: f.kind })}>
                <KindGlyph kind={f.kind} />
              </span>
            ) : (
              <button
                type="button"
                className="tg-kind"
                disabled={disabled || f.fixed}
                title={f.fixed ? t("bands.kindFixed", { macro: macroLabel, kind: f.kind }) : t("bands.kindCycle", { kind: f.kind })}
                aria-label={f.fixed ? t("bands.kindFixedAria", { macro: macroLabel, kind: f.kind }) : t("bands.kindCycleAria", { kind: f.kind })}
                onClick={() => cycleKind(i, f.kind)}
              >
                <KindGlyph kind={f.kind} />
              </button>
            )}

            {f.kind === "HighPass" ? (
              // No gain on a high-pass: the fader's slot holds its slope instead, as four detents
              // stacked steepest-on-top, so the column keeps its shape and the setting reads at a
              // glance like a fader position.
              <>
                <span className="tg-num tg-gain tg-slope-unit">{t("bands.slopeUnit")}</span>
                <div className="tg-fader-wrap tg-slope" role="radiogroup" aria-label={t("bands.slopeAria", { name })}>
                  {[...HP_SLOPES].reverse().map((s) => (
                    <button
                      key={s}
                      type="button"
                      role="radio"
                      aria-checked={f.slope === s}
                      className={f.slope === s ? "on" : ""}
                      disabled={inert}
                      title={t("bands.slopeTitle", { slope: s })}
                      onClick={() => onCommit(i, { slope: s })}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <ScrubNumber
                  className="tg-num tg-gain"
                  value={f.gain_db}
                  min={gMin}
                  max={gMax}
                  mode="add"
                  arrowStep={tilt ? 0.05 : 0.1}
                  decimals={tilt ? 2 : 1}
                  format={tilt ? fmtSlope : fmtGain}
                  disabled={inert}
                  style={tint(gainTint, gainAmt)}
                  name="band-gain"
                  ariaLabel={t("bands.gainAria", { name, unit: tilt ? "dB/oct" : "dB" })}
                  onInput={(v) => onInput(i, { gain_db: v })}
                  onCommit={(v) => onCommit(i, { gain_db: v })}
                />

                <div className="tg-fader-wrap">
                  <input
                    name="band-gain-fader"
                    type="range"
                    className="tg-fader"
                    min={gMin}
                    max={gMax}
                    step={tilt ? 0.05 : 0.1}
                    value={f.gain_db}
                    disabled={inert}
                    style={{ "--fill": fillPct } as CSSProperties}
                    aria-label={t("bands.gainFaderAria", { name })}
                    title={t("bands.faderTitle")}
                    onChange={(e) => {
                      faderMoved.current = i;
                      onInput(i, { gain_db: Number(e.currentTarget.value) });
                    }}
                    onPointerUp={(e) => commitFader(i, Number(e.currentTarget.value))}
                    onKeyUp={(e) => commitFader(i, Number(e.currentTarget.value))}
                    onBlur={(e) => commitFader(i, Number(e.currentTarget.value))}
                    onDoubleClick={() => !inert && onCommit(i, { gain_db: 0 })}
                  />
                </div>
              </>
            )}

            <label className="tg-cell">
              <span className="tg-lbl">{t("bands.fc")}</span>
              <ScrubNumber
                className="tg-num"
                value={f.freq_hz}
                min={fcBounds(f)[0]}
                max={fcBounds(f)[1]}
                mode="mult"
                arrowStep={1.02}
                decimals={0}
                format={fmtHz}
                disabled={inert}
                style={tint(fcHue(f.freq_hz), 100)}
                name="band-fc"
                ariaLabel={t("bands.fcAria", { kind: f.kind, unit: "Hz" })}
                beginEditSignal={focusIndex === i ? focusNonce : undefined}
                onInput={(v) => onInput(i, { freq_hz: v })}
                onCommit={(v) => onCommit(i, { freq_hz: v })}
              />
            </label>

            {f.kind === "HighPass" ? (
              // Butterworth: no Q to set (see biquad.ts's `butterworthQs`). Kept as a cell so the
              // column lines up with its neighbours.
              <span className="tg-cell" title={t("bands.butterworthTitle")}>
                <span className="tg-lbl">{t("bands.q")}</span>
                <span className="tg-num tg-q-none">{t("bands.butterworth")}</span>
              </span>
            ) : tilt ? (
              // No Q on a tilt either: the cell names the gain column's unit instead.
              <span className="tg-cell" title={t("bands.tiltTitle")}>
                <span className="tg-lbl">{t("bands.slopeLbl")}</span>
                <span className="tg-num tg-q-none">{t("bands.slopeUnit")}</span>
              </span>
            ) : (
              <label className="tg-cell">
                <span className="tg-lbl">{t("bands.q")}</span>
                <ScrubNumber
                  className="tg-num"
                  value={f.q}
                  min={0.1}
                  max={20}
                  mode="mult"
                  arrowStep={1.05}
                  decimals={2}
                  disabled={inert}
                  style={tint(qTint, qAmt)}
                  name="band-q"
                  ariaLabel={t("bands.qAria", { kind: f.kind, hz: fmtHzUnit(f.freq_hz) })}
                  onInput={(v) => onInput(i, { q: v })}
                  onCommit={(v) => onCommit(i, { q: v })}
                />
              </label>
            )}

            {readOnly ? (
              <span className="tg-fixed">
                {f.kind === "Peaking" ? "PK" : f.kind === "LowShelf" ? "LS" : f.kind === "HighShelf" ? "HS" : f.kind === "Tilt" ? "TL" : f.kind === "HighPass" ? "HP" : "BP"}
              </span>
            ) : f.fixed ? (
              <span className="tg-fixed" title={t("bands.fixedTitle", { macro: macroLabel })}>
                {macroLabel}
              </span>
            ) : (
              <button
                type="button"
                className="tg-remove"
                disabled={disabled}
                title={t("bands.removeTitle")}
                aria-label={t("bands.removeAria", { name })}
                onClick={() => onRemove(i)}
              >
                ✕
              </button>
            )}
          </div>
        );
      })}

      {!readOnly && (
        <button
          type="button"
          className="tg-add"
          disabled={disabled || addDisabled}
          onClick={onAdd}
          title={addDisabled && addDisabledTitle ? addDisabledTitle : t("bands.addTitle")}
        >
          <span aria-hidden="true">＋</span>
          <span className="tg-add-lbl">{t("bands.add")}</span>
        </button>
      )}
    </div>
  );
});
