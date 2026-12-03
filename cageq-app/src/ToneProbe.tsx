import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ScrubNumber } from "./ScrubNumber";
import {
  fracToHz,
  hzToFrac,
  tone,
  TONE_HZ_MAX,
  TONE_HZ_MIN,
  TONE_LEVEL_MAX,
  TONE_LEVEL_MIN,
  TONE_NOISE_BAND,
  TONE_SPREAD_MAX,
  TONE_SPREAD_MIN,
  useTone,
} from "./toneStore";

const fmtHz = (v: number) => (v >= 1000 ? `${+(v / 1000).toFixed(2)}k` : `${Math.round(v)}`);

/** The spread in octaves, as the familiar fraction where it is one (⅓, ½, ...). */
const FRACTIONS: [number, string][] = [
  [1 / 12, "1/12"],
  [1 / 8, "1/8"],
  [1 / 6, "1/6"],
  [1 / 4, "1/4"],
  [1 / 3, "1/3"],
  [1 / 2, "1/2"],
  [2 / 3, "2/3"],
  [3 / 4, "3/4"],
  [1, "1"],
];
const fmtOct = (v: number) => FRACTIONS.find(([f]) => Math.abs(v / f - 1) < 0.015)?.[1] ?? v.toFixed(2);

/** A small pictogram in the strip glyphs' style (20×14, stroked). */
function Glyph({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 20 14" width="20" height="14" aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
const GLYPH_SINE = "M2,7 C4.5,0.5 7.5,0.5 10,7 S15.5,13.5 18,7";
const GLYPH_NOISE = "M2,8 L3.8,4 L5.3,10 L6.8,3 L8.3,11.5 L9.8,5 L11.3,9 L12.8,2.5 L14.3,12 L15.8,6 L18,8";
/** Three bars, the middle one tallest: the probe and a neighbour either side. */
const GLYPH_ALTERNATE = "M4,12 V6.5 M10,12 V2 M16,12 V6.5";

/** Arrow-key steps on the grip, in octaves: plain, with Shift (coarse), with Ctrl (fine). */
const STEP_OCT = 1 / 24;
const STEP_OCT_COARSE = 1 / 6;
const STEP_OCT_FINE = 1 / 96;

/** The boost / cut buttons' pictograms: the band strip's Peaking glyph, and the same shape upside
 *  down for a cut. */
function BumpGlyph({ sign }: { sign: 1 | -1 }) {
  return <Glyph d={sign > 0 ? "M2,11 L7,11 L10,3 L13,11 L18,11" : "M2,3 L7,3 L10,11 L13,3 L18,3"} />;
}

/** The header's Tone toggle. Lives outside the chart so it stays put on every view; the tone keeps
 *  playing across a view switch (only the probe line needs a frequency axis to draw on). */
export function ToneToggle({ device }: { device: string | null }) {
  const { t } = useTranslation();
  const { on } = useTone();
  return (
    <div className="chart-view" style={{ margin: 0 }}>
      <button
        type="button"
        className={on ? "on tone-on" : ""}
        aria-pressed={on}
        title={t("tone.toggleTitle")}
        onClick={() => (on ? tone.stop() : tone.start(device))}
      >
        {t("tone.toggle")}
      </button>
    </div>
  );
}

/**
 * The tone's probe line over the Eq and Spectrum views (both draw the same full-bleed 20 Hz –
 * 20 kHz log axis, so one overlay serves both). Everything but the grip and the readout lets the
 * pointer through, so the chart underneath keeps every gesture it had.
 *
 * Tuned only by the grip on the frequency axis (dragged, or ←/→ while focused) and the readout's
 * own frequency field: a plain drag across the plot would retune with every stray mouse movement.
 * The grip sends each move with its event's own `timeStamp` (see toneStore).
 */
export function ToneProbe({
  onInsert,
  insertDisabled,
  insertDisabledTitle,
  onDetach,
}: {
  /** Add a narrow band at the tone's frequency: a boost (+1) or a cut (-1). */
  onInsert: (sign: 1 | -1) => void;
  insertDisabled?: boolean;
  insertDisabledTitle?: string;
  /** The user retuned the tone by hand: it no longer follows a band. */
  onDetach: () => void;
}) {
  const { t } = useTranslation();
  const { on, hz, levelDb, noise, alternate, spread } = useTone();
  const boxRef = useRef<HTMLDivElement>(null);
  const gripRef = useRef<HTMLDivElement>(null);
  // While dragging: the pointer's offset from the line at the press, as a fraction of the width, so
  // grabbing the grip a few pixels off-centre doesn't jump the tone to the pointer.
  const drag = useRef<number | null>(null);

  // Turning the tone on from the header hands the keyboard to the grip, so ←/→ tune straight away.
  // Not when it was started from a band strip's T: the keyboard stays with the strip, whose Fc the
  // tone then follows.
  useEffect(() => {
    if (!on) return;
    const a = document.activeElement;
    if (!a || a === document.body || a.closest(".chart-view")) gripRef.current?.focus({ preventScroll: true });
  }, [on]);

  if (!on) return null;
  const x = hzToFrac(hz);
  const frac = (clientX: number) => {
    const r = boxRef.current!.getBoundingClientRect();
    return (clientX - r.left) / r.width;
  };

  // The noise band's extent, and the neighbours' lines while alternating.
  const band = noise ? [hzToFrac(hz * 2 ** (-TONE_NOISE_BAND / 2)), hzToFrac(hz * 2 ** (TONE_NOISE_BAND / 2))] : null;
  const refs = alternate ? [hz * 2 ** -spread, hz * 2 ** spread].filter((f) => f >= TONE_HZ_MIN && f <= TONE_HZ_MAX) : [];

  return (
    <div className="tp" ref={boxRef}>
      {band && (
        <div
          className="tp-band"
          style={{
            left: `${band[0] * 100}%`,
            width: `${(band[1] - band[0]) * 100}%`,
          }}
        />
      )}
      {refs.map((f, i) => (
        <div key={i} className="tp-line tp-ref" style={{ left: `${hzToFrac(f) * 100}%` }} />
      ))}
      <div className="tp-line" style={{ left: `${x * 100}%` }} />
      <div
        ref={gripRef}
        className="tp-grip"
        style={{ left: `${x * 100}%` }}
        role="slider"
        tabIndex={0}
        aria-label={t("tone.gripAria")}
        aria-valuemin={TONE_HZ_MIN}
        aria-valuemax={TONE_HZ_MAX}
        aria-valuenow={Math.round(hz)}
        aria-valuetext={`${fmtHz(hz)} Hz`}
        title={t("tone.gripTitle")}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          gripRef.current!.focus({ preventScroll: true });
          gripRef.current!.setPointerCapture(e.pointerId);
          drag.current = frac(e.clientX) - x;
          onDetach();
        }}
        onPointerMove={(e) => {
          if (drag.current == null) return;
          tone.retune(fracToHz(frac(e.clientX) - drag.current), e.timeStamp);
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            tone.stop();
            return;
          }
          const dir = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
          if (!dir) return;
          e.preventDefault();
          const oct = e.shiftKey ? STEP_OCT_COARSE : e.ctrlKey ? STEP_OCT_FINE : STEP_OCT;
          onDetach();
          tone.retune(hz * 2 ** (dir * oct), e.timeStamp);
        }}
      />
      <div className={`tp-pill${x > 0.6 ? " tp-pill-left" : ""}`} style={{ left: `${x * 100}%` }}>
        <div className="tp-row">
          <ScrubNumber
            className="tp-num tp-hz"
            value={hz}
            min={TONE_HZ_MIN}
            max={TONE_HZ_MAX}
            mode="mult"
            arrowStep={1.02}
            decimals={0}
            format={fmtHz}
            suffix=" Hz"
            name="tone-hz"
            ariaLabel={t("tone.hzAria")}
            onInput={(v) => {
              onDetach();
              tone.retune(v);
            }}
            onCommit={(v) => tone.retune(v)}
          />
          <ScrubNumber
            className="tp-num tp-level"
            value={levelDb}
            min={TONE_LEVEL_MIN}
            max={TONE_LEVEL_MAX}
            mode="add"
            arrowStep={1}
            decimals={0}
            suffix=" dBFS"
            name="tone-level"
            ariaLabel={t("tone.levelAria")}
            onInput={(v) => tone.setLevel(v)}
            onCommit={(v) => tone.setLevel(v)}
          />
          <button
            type="button"
            disabled={insertDisabled}
            aria-label={t("tone.addPeak")}
            title={insertDisabled ? insertDisabledTitle : t("tone.addPeakTitle")}
            onClick={() => onInsert(1)}
          >
            <BumpGlyph sign={1} />
          </button>
          <button
            type="button"
            disabled={insertDisabled}
            aria-label={t("tone.addNotch")}
            title={insertDisabled ? insertDisabledTitle : t("tone.addNotchTitle")}
            onClick={() => onInsert(-1)}
          >
            <BumpGlyph sign={-1} />
          </button>
        </div>
        <div className="tp-row">
          <div className="tp-seg" role="group" aria-label={t("tone.waveAria")}>
            <button
              type="button"
              className={noise ? "" : "on"}
              aria-pressed={!noise}
              aria-label={t("tone.sine")}
              title={t("tone.sineTitle")}
              onClick={() => tone.setMode({ noise: false })}
            >
              <Glyph d={GLYPH_SINE} />
            </button>
            <button
              type="button"
              className={noise ? "on" : ""}
              aria-pressed={noise}
              aria-label={t("tone.noise")}
              title={t("tone.noiseTitle")}
              onClick={() => tone.setMode({ noise: true })}
            >
              <Glyph d={GLYPH_NOISE} />
            </button>
          </div>
          <button
            type="button"
            className={alternate ? "on" : ""}
            aria-pressed={alternate}
            aria-label={t("tone.alternate")}
            title={t("tone.alternateTitle")}
            onClick={() => tone.setMode({ alternate: !alternate })}
          >
            <Glyph d={GLYPH_ALTERNATE} />
          </button>
          <ScrubNumber
            className="tp-num tp-spread"
            value={spread}
            min={TONE_SPREAD_MIN}
            max={TONE_SPREAD_MAX}
            mode="mult"
            arrowStep={1.1}
            decimals={2}
            format={fmtOct}
            suffix=" oct"
            name="tone-spread"
            ariaLabel={t("tone.spreadAria")}
            disabled={!alternate}
            onInput={(v) => tone.setMode({ spread: v })}
            onCommit={(v) => tone.setMode({ spread: v })}
          />
        </div>
      </div>
    </div>
  );
}
