//! Perceptual curve morphing for tonal transitions.
//!
//! Equalizer APO's native 10 ms crossfade structurally rules out a *click*,
//! but it is far too fast for a large tonal jump — swapping two very different curves
//! (a bass-boost preset for a treble-boost one, or slot A for slot B) is audible as a
//! harsh lurch. This module supplies the two pieces needed to slew such a change over
//! a perceptually-scaled time instead:
//!
//!   1. [`tonal_distance_db`] — *how far apart* two curves are, in dB, and
//!   2. [`lerp_bands`] — the intermediate band set at a point along the way.
//!
//! ## Why this distance metric
//!
//! The pre-gain ramp slews a **scalar** (the preamp); a tonal morph slews a
//! **vector** (the whole curve). For the two to be one mechanism rather than two
//! unrelated ones, the curve norm must collapse back to `|Δpreamp|` when the change
//! happens to be a uniform shift. A **weighted mean** does exactly that — a constant
//! passes straight through it — so this uses the K-weighted, bandwidth-corrected RMS
//! of `Δ(f) = curve_b(f) - curve_a(f)`, reusing the very same weighting the
//! loudness match is built on (`w_k` for audibility, `Δf/f` for the pink/per-octave
//! Jacobian — see the sidecar's `loudness_target_db` and the bug note there).
//!
//! That weighting also buys perceptual fairness for free: a razor-thin high-Q notch
//! spans almost no octaves and barely moves the metric, while a broad gentle tilt
//! counts in full. `max|Δ(f)|` (L-infinity) satisfies the collapse property too, but
//! would let one inaudible high-Q band dictate the pace of every transition.
//!
//! ## Why gains are interpolated and frequencies are not
//!
//! [`lerp_bands`] takes the **union** of both band sets, holds every band's `Fc`/`Q`
//! fixed, and moves only `gain_db` (a band absent on one side counts as 0 dB there).
//! A's bands fade out where they stand while B's fade in where they stand.
//!
//! The tempting alternative — pairing bands up and interpolating `Fc` — is what
//! *creates* the artefact it is meant to avoid: a 100 Hz peak interpolated towards
//! 5 kHz literally sweeps a resonance across the spectrum. That is a filter sweep, an
//! effect in its own right. Gain-only morphing has no moving parts.

use cageq_backend::ResponseModel;
use cageq_config_writer::{Filter, FilterType};
use std::sync::OnceLock;

/// Sample rate the filters are defined against (matches the sidecar's `fs` default).
const FS: f64 = 48_000.0;
/// Grid resolution. Coarser than the chart's 480 points — this feeds a scalar norm,
/// not a drawing, and it is evaluated once per morph frame.
const GRID_POINTS: usize = 192;
const F_MIN: f64 = 20.0;
const F_MAX: f64 = 20_000.0;

/// ITU-R BS.1770-4 K-weighting biquads at 48 kHz: stage 1 the high-shelf ("head"),
/// stage 2 the RLB high-pass. Same reference values as the sidecar's copy.
const KW_S1_B: [f64; 3] = [1.53512485958697, -2.69169618940638, 1.19839281085285];
const KW_S1_A: [f64; 3] = [1.0, -1.69065929318241, 0.73248077421585];
const KW_S2_B: [f64; 3] = [1.0, -2.0, 1.0];
const KW_S2_A: [f64; 3] = [1.0, -1.99004745483398, 0.99007225036621];

/// The frequency grid plus its per-bin perceptual weight, built once.
struct Grid {
    f: Vec<f64>,
    /// `w_k(f) * Δf/f` — audibility times pink-noise bin energy, normalised to sum 1.
    w: Vec<f64>,
}

fn grid() -> &'static Grid {
    static GRID: OnceLock<Grid> = OnceLock::new();
    GRID.get_or_init(|| {
        let ratio = (F_MAX / F_MIN).ln();
        let f: Vec<f64> = (0..GRID_POINTS)
            .map(|i| F_MIN * (ratio * i as f64 / (GRID_POINTS - 1) as f64).exp())
            .collect();

        // Bin energy of pink noise: density (1/f) times bin width. On this log grid the
        // width is proportional to f, so the 1/f cancels and every bin carries equal
        // energy — but deriving it from the actual spacing keeps the metric correct if
        // the grid ever changes (the Jacobian lesson, applied up front).
        let w: Vec<f64> = f
            .iter()
            .enumerate()
            .map(|(i, &fi)| {
                let lo = if i == 0 { f[0] } else { f[i - 1] };
                let hi = if i == GRID_POINTS - 1 { f[GRID_POINTS - 1] } else { f[i + 1] };
                let width = (hi - lo) / if i == 0 || i == GRID_POINTS - 1 { 1.0 } else { 2.0 };
                k_weight_power(fi) * width / fi
            })
            .collect();

        let sum: f64 = w.iter().sum();
        let w = w.into_iter().map(|x| x / sum).collect();
        Grid { f, w }
    })
}

/// `|H(e^{-jω})|²` for one biquad, evaluated without a complex-number dependency.
fn biquad_power(b: &[f64; 3], a: &[f64; 3], w: f64) -> f64 {
    let (c1, s1) = (w.cos(), w.sin());
    let (c2, s2) = ((2.0 * w).cos(), (2.0 * w).sin());
    // z = e^{-jω}, so the imaginary parts pick up the minus sign.
    let num_re = b[0] + b[1] * c1 + b[2] * c2;
    let num_im = -(b[1] * s1 + b[2] * s2);
    let den_re = a[0] + a[1] * c1 + a[2] * c2;
    let den_im = -(a[1] * s1 + a[2] * s2);
    (num_re * num_re + num_im * num_im) / (den_re * den_re + den_im * den_im)
}

/// The K-weighting *power* response `|H_k(f)|²` — the two-stage cascade.
fn k_weight_power(f: f64) -> f64 {
    let w = 2.0 * std::f64::consts::PI * f / FS;
    biquad_power(&KW_S1_B, &KW_S1_A, w) * biquad_power(&KW_S2_B, &KW_S2_A, w)
}

/// The composed EQ curve of `bands` in dB on the module's shared grid (a biquad cascade
/// adds in dB), realised in `model`.
pub(crate) fn curve_db(bands: &[Filter], model: ResponseModel) -> Vec<f64> {
    curve_db_on(bands, &grid().f, model)
}

/// The same curve on an arbitrary frequency grid. Split out so a cross-language test can
/// evaluate it on exactly the grid it feeds the reference Python (`peq.py`) and compare
/// point-for-point.
///
/// Coefficients come from `cageq-biquad` (the single source of truth — this module used to
/// carry its own RBJ transcription), evaluated in the numerically-stable `φ` form AutoEq's
/// `PEQFilter.fr` uses. Expands any `Tilt` band into its constituent shelf pair first
/// (`cageq_backend::expand_tilts`) — no model has a single-stage tilt, by construction: see
/// `expand_tilts`'s doc.
pub(crate) fn curve_db_on(bands: &[Filter], freqs: &[f64], model: ResponseModel) -> Vec<f64> {
    let expanded = cageq_backend::expand_tilts(bands);
    let mut total = vec![0.0; freqs.len()];
    for band in &expanded {
        let c = cageq_biquad::design(&crate::biquad_band(band), FS, crate::biquad_model(model));
        for (i, &f) in freqs.iter().enumerate() {
            total[i] += c.db(2.0 * std::f64::consts::PI * f / FS);
        }
    }
    total
}

/// The curve's positive peak — the clipping ceiling input for an intermediate
/// frame, computed exactly rather than interpolated (the union curve can briefly peak
/// above *both* endpoints, so guessing here would risk clipping mid-morph).
pub(crate) fn curve_peak_db(curve: &[f64]) -> f64 {
    curve.iter().copied().fold(0.0_f64, f64::max)
}

/// Loudness compensation for an already-evaluated curve — the same K-weighted
/// pink-noise energy model the sidecar uses, so intermediate frames stay level-matched
/// and a morph doesn't swell in the middle.
pub(crate) fn loudness_target_db(curve: &[f64]) -> f64 {
    let g = grid();
    // `g.w` is normalised to sum 1, so the dry reference power is exactly 1.
    let wet: f64 = g.w.iter().zip(curve).map(|(w, c)| w * 10.0_f64.powf(c / 10.0)).sum();
    -10.0 * wet.log10()
}

/// How far apart two curves are perceptually, in dB — see the module header. Zero for
/// identical band sets; exactly `|Δgain|` for a uniform shift.
pub(crate) fn tonal_distance_db(a: &[Filter], b: &[Filter], model: ResponseModel) -> f64 {
    let (ca, cb) = (curve_db(a, model), curve_db(b, model));
    let g = grid();
    let ms: f64 = g.w.iter().zip(ca.iter().zip(&cb)).map(|(w, (x, y))| w * (y - x).powi(2)).sum();
    ms.sqrt()
}

/// Identity of a band for morph pairing: same type, centre and Q. Bands that match
/// keep a single entry whose gain slews; everything else fades in or out in place.
/// Quantised so float round-tripping through JSON can't split a band in two.
fn key(f: &Filter) -> (u8, i64, i64) {
    let kind = match f.kind {
        FilterType::LowShelf => 0,
        FilterType::HighShelf => 1,
        FilterType::Peaking => 2,
        FilterType::Bandpass => 3,
        FilterType::Tilt => 4,
        FilterType::HighPass => 5,
    };
    (kind, (f.freq_hz * 1000.0).round() as i64, (f.q * 1000.0).round() as i64)
}

/// The band set partway (`t` in `0..=1`) from `a` to `b`: the union of both, with each
/// band's gain interpolated between its value on either side (0 dB where absent).
/// `t = 0` reproduces `a`'s curve, `t = 1` reproduces `b`'s.
///
/// A [`FilterType::HighPass`] section has no gain to fade, so one present on only one side
/// would otherwise sit in every frame — fully on from the first frame of a morph that adds it.
/// It switches at the midpoint instead: in the frames up to `t = ½` if it is `a`'s, from there
/// on if it is `b`'s. Not smooth, but each write is still crossfaded by the backend, and the
/// step lands where the rest of the curve is halfway too.
pub(crate) fn lerp_bands(a: &[Filter], b: &[Filter], t: f64) -> Vec<Filter> {
    // Order: `a`'s bands first (stable, so the written config stays recognisable
    // through the morph), then whatever `b` adds. Repeated keys on one side accumulate
    // — two identical bands really do sum in dB.
    let mut out: Vec<Filter> = Vec::with_capacity(a.len() + b.len());
    let mut gains: Vec<(f64, f64)> = Vec::with_capacity(a.len() + b.len());
    // Which side(s) each entry came from — only the gainless high-pass needs to know.
    let mut sides: Vec<(bool, bool)> = Vec::with_capacity(a.len() + b.len());

    let mut push = |band: &Filter, to_side: bool| {
        let k = key(band);
        match out.iter().position(|o| key(o) == k) {
            Some(i) => {
                if to_side {
                    gains[i].1 += band.gain_db;
                    sides[i].1 = true;
                } else {
                    gains[i].0 += band.gain_db;
                    sides[i].0 = true;
                }
            }
            None => {
                out.push(*band);
                gains.push(if to_side { (0.0, band.gain_db) } else { (band.gain_db, 0.0) });
                sides.push((!to_side, to_side));
            }
        }
    };
    for band in a {
        push(band, false);
    }
    for band in b {
        push(band, true);
    }

    let mut frame = Vec::with_capacity(out.len());
    for ((mut band, (ga, gb)), (in_a, in_b)) in out.into_iter().zip(gains).zip(sides) {
        if band.kind == FilterType::HighPass && !(if t < 0.5 { in_a } else { in_b }) {
            continue;
        }
        band.gain_db = ga + (gb - ga) * t;
        frame.push(band);
    }
    frame
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peak(freq_hz: f64, gain_db: f64, q: f64) -> Filter {
        Filter { kind: FilterType::Peaking, freq_hz, gain_db, q }
    }
    fn approx(a: f64, b: f64, tol: f64) {
        assert!((a - b).abs() < tol, "{a} != {b} (tol {tol})");
    }

    /// The property the whole design rests on: for a *uniform* curve shift the metric
    /// must collapse to the plain dB difference, so the tonal morph and the preamp
    /// ramp are one mechanism at different dimensionality rather than two constants.
    /// A very wide, very low-Q shelf pair is the closest thing to a broadband offset we
    /// can build out of real bands.
    #[test]
    fn uniform_shift_collapses_to_the_scalar_difference() {
        let g = grid();
        let flat = vec![0.0_f64; g.f.len()];
        let shifted = vec![6.0_f64; g.f.len()];
        // Feed the norm directly to test the metric rather than the band synthesis.
        let ms: f64 = g
            .w
            .iter()
            .zip(flat.iter().zip(&shifted))
            .map(|(w, (x, y))| w * (y - x).powi(2))
            .sum();
        approx(ms.sqrt(), 6.0, 1e-9);
    }

    #[test]
    fn identical_curves_are_zero_apart() {
        let bands = vec![peak(1000.0, 4.0, 1.4), peak(80.0, -3.0, 0.7)];
        approx(tonal_distance_db(&bands, &bands, ResponseModel::Rbj), 0.0, 1e-12);
    }

    /// A narrow notch and a broad tilt of the *same* peak gain are not the same event:
    /// the bandwidth term must make the wide one dominate, or one inaudible high-Q band
    /// would set the pace for every transition.
    #[test]
    fn narrow_bands_move_the_metric_far_less_than_wide_ones() {
        let narrow = vec![peak(4000.0, 12.0, 12.0)];
        let wide = vec![peak(4000.0, 12.0, 0.5)];
        let d_narrow = tonal_distance_db(&[], &narrow, ResponseModel::Rbj);
        let d_wide = tonal_distance_db(&[], &wide, ResponseModel::Rbj);
        assert!(d_wide > 3.0 * d_narrow, "wide={d_wide} narrow={d_narrow}");
    }

    #[test]
    fn lerp_endpoints_reproduce_each_side() {
        let a = vec![peak(100.0, 6.0, 0.7)];
        let b = vec![peak(5000.0, 6.0, 0.7)];
        approx(tonal_distance_db(&lerp_bands(&a, &b, 0.0), &a, ResponseModel::Rbj), 0.0, 1e-9);
        approx(tonal_distance_db(&lerp_bands(&a, &b, 1.0), &b, ResponseModel::Rbj), 0.0, 1e-9);
    }

    /// The anti-swoosh guarantee: morphing a low peak into a high one must never move a
    /// band's centre frequency — the union keeps both in place and only trades gain.
    #[test]
    fn lerp_never_moves_a_centre_frequency() {
        let a = vec![peak(100.0, 6.0, 0.7)];
        let b = vec![peak(5000.0, 6.0, 0.7)];
        let mid = lerp_bands(&a, &b, 0.5);
        assert_eq!(mid.len(), 2, "union of two disjoint bands");
        let mut freqs: Vec<f64> = mid.iter().map(|f| f.freq_hz).collect();
        freqs.sort_by(|x, y| x.partial_cmp(y).unwrap());
        approx(freqs[0], 100.0, 1e-9);
        approx(freqs[1], 5000.0, 1e-9);
        for f in &mid {
            approx(f.gain_db, 3.0, 1e-9); // both half-way, neither displaced
        }
    }

    /// Bands that exist on both sides pair up instead of duplicating, so a tone change
    /// on top of a fixed AutoEq fit slews only what actually changed.
    #[test]
    fn shared_bands_pair_up_rather_than_duplicating() {
        let a = vec![peak(1000.0, 0.0, 1.0), peak(200.0, 4.0, 0.7)];
        let b = vec![peak(1000.0, 8.0, 1.0), peak(200.0, 4.0, 0.7)];
        let mid = lerp_bands(&a, &b, 0.5);
        assert_eq!(mid.len(), 2, "shared Fc/Q must not split into four bands");
        let shared = mid.iter().find(|f| f.freq_hz == 1000.0).unwrap();
        approx(shared.gain_db, 4.0, 1e-9);
        let untouched = mid.iter().find(|f| f.freq_hz == 200.0).unwrap();
        approx(untouched.gain_db, 4.0, 1e-9);
    }

    /// Cross-check the Rust curve maths against the values `biquad.ts` (and therefore
    /// AutoEq's `peq.py`) produce for the same band — three copies of this model now
    /// exist, and they have to agree or the chart, the fit and the morph would disagree
    /// about what is being written.
    #[test]
    fn curve_matches_the_reference_biquad_model() {
        let g = grid();
        // A peaking band's response at its own centre frequency is its gain.
        let c = curve_db(&[peak(1000.0, 6.0, 1.0)], ResponseModel::Rbj);
        let i = g.f.iter().enumerate().min_by(|(_, a), (_, b)| {
            (*a - 1000.0).abs().partial_cmp(&(*b - 1000.0).abs()).unwrap()
        });
        approx(c[i.unwrap().0], 6.0, 0.05);
        // ...and it decays to nothing far away.
        approx(c[0], 0.0, 0.05);
    }

    /// A `Tilt` band is a straight line in dB over log frequency through 0 dB at its pivot,
    /// within the ladder's ripple, in either model (`cageq_backend::expand_tilts`).
    #[test]
    fn tilt_curve_is_a_straight_line_through_its_pivot() {
        let freqs: Vec<f64> = (0..=400).map(|i| 10.0 * 2400f64.powf(i as f64 / 400.0)).collect();
        for model in [ResponseModel::Rbj, ResponseModel::AnalogMatched] {
            for (pivot, slope) in [(1000.0, 1.0), (1000.0, -3.0), (300.0, 2.0), (4000.0, -0.5)] {
                let c = curve_db_on(&[Filter { kind: FilterType::Tilt, freq_hz: pivot, gain_db: slope, q: 0.0 }], &freqs, model);
                let line = |f: f64| slope * (f / pivot).log2();
                let at = |hz: f64| c[freqs.iter().position(|&f| f >= hz).unwrap()];
                let tag = format!("{model:?} {slope:+} dB/oct @ {pivot} Hz");
                let m = slope.abs();
                // On the line through the middle: RBJ within 0.1 dB per dB/oct (its top shelves
                // cramp toward Nyquist, which already shows by 5 kHz), the matched model 0.02.
                let tol = if model == ResponseModel::Rbj { 0.1 } else { 0.02 } * m + 0.005;
                for (&f, &db) in freqs.iter().zip(&c) {
                    if (100.0..=5000.0).contains(&f) {
                        assert!((db - line(f)).abs() <= tol, "{tag}: {:+.3} dB off the line at {f:.0} Hz", db - line(f));
                    }
                }
                let at_pivot = curve_db_on(&[Filter { kind: FilterType::Tilt, freq_hz: pivot, gain_db: slope, q: 0.0 }], &[pivot], model)[0];
                assert!(at_pivot.abs() <= tol, "{tag}: {at_pivot:+.3} dB at the pivot");
                // The ends round off (the shelves' skirts: ~0.46 dB per dB/oct at 20 Hz) and the
                // slope fades out below 20 Hz rather than carrying on into infrasound.
                assert!((at(20.0) - line(20.0)).abs() <= 0.5 * m, "{tag}: 20 Hz {:+.2} off the line", at(20.0) - line(20.0));
                assert!((at(20.0) - at(10.0)).abs() <= 0.35 * m, "{tag}: still {:+.2} dB/oct below 20 Hz", at(20.0) - at(10.0));
            }
        }
    }

    /// A high-pass section has no gain to fade, so a one-sided one switches at the midpoint
    /// rather than being fully in place from a morph's first frame (or to its last).
    #[test]
    fn a_one_sided_high_pass_switches_at_the_midpoint() {
        let hp = Filter { kind: FilterType::HighPass, freq_hz: 20.0, gain_db: 0.0, q: std::f64::consts::FRAC_1_SQRT_2 };
        let a = vec![peak(1000.0, 3.0, 1.0)];
        let b = vec![peak(1000.0, 3.0, 1.0), hp];
        let has_hp = |bands: &[Filter]| bands.iter().any(|f| f.kind == FilterType::HighPass);
        assert!(!has_hp(&lerp_bands(&a, &b, 0.0)));
        assert!(!has_hp(&lerp_bands(&a, &b, 0.49)));
        assert!(has_hp(&lerp_bands(&a, &b, 0.5)));
        assert!(has_hp(&lerp_bands(&a, &b, 1.0)));
        // ...and the reverse direction, removing it.
        assert!(has_hp(&lerp_bands(&b, &a, 0.49)));
        assert!(!has_hp(&lerp_bands(&b, &a, 0.5)));
        // On both sides it simply stays.
        assert!(has_hp(&lerp_bands(&b, &b, 0.3)));
    }

    /// Loudness of a flat curve is exactly level-neutral, and a broadband boost is
    /// compensated one-for-one (the invariants, re-checked on this grid).
    #[test]
    fn loudness_model_is_level_neutral_and_linear() {
        let g = grid();
        approx(loudness_target_db(&vec![0.0; g.f.len()]), 0.0, 1e-12);
        approx(loudness_target_db(&vec![6.0; g.f.len()]), -6.0, 1e-9);
    }
}
