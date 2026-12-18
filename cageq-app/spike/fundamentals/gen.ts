// Signals with known fundamentals, for scoring harmonicSeries.ts (see score.ts for the steps):
// <dir>/sig/<name>.f32 (48 kHz mono) and <dir>/truth.json. `random`: 40 random mixes instead of the
// hand-made set the finder was tuned on.
import { mkdirSync, writeFileSync } from "node:fs";
const dir = process.argv[2] + "/sig", random = process.argv[3] === "random", fs = 48000, TAU = 2 * Math.PI;
mkdirSync(dir, { recursive: true });
type Seg = { t0: number; t1: number; f0: number[]; missing?: number[] };
const truth: Record<string, { segs: Seg[]; group: string }> = {};
let seed = 1; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(TAU * rnd());
const N = (s: number) => Math.round(s * fs);
/** harmonics with amplitudes a(k) at f0 (constant or f(t)), phases random */
function tone(dur: number, f0: number | ((t: number) => number), a: (k: number, f: number) => number, kmax = 400) {
  const n = N(dur), x = new Float64Array(n), f = typeof f0 === "number" ? () => f0 : f0;
  const ph = new Float64Array(n); let p = 0; for (let i = 0; i < n; i++) { ph[i] = p; p += (TAU * f(i / fs)) / fs; }
  const base = f(0);
  for (let k = 1; k <= kmax && k * base < 18000; k++) { const amp = a(k, k * base); if (amp < 1e-5) continue; const q = rnd() * TAU; for (let i = 0; i < n; i++) x[i] += amp * Math.sin(k * ph[i] + q); }
  return x;
}
const add = (...xs: Float64Array[]) => { const y = new Float64Array(Math.max(...xs.map((x) => x.length))); for (const x of xs) for (let i = 0; i < x.length; i++) y[i] += x[i]; return y; };
const gain = (x: Float64Array, db: number) => x.map((v) => v * 10 ** (db / 20));
function pink(dur: number) { const n = N(dur), x = new Float64Array(n); const b = [0, 0, 0, 0, 0, 0, 0]; for (let i = 0; i < n; i++) { const w = gauss() * 0.1; b[0] = 0.99886 * b[0] + w * 0.0555179; b[1] = 0.99332 * b[1] + w * 0.0750759; b[2] = 0.969 * b[2] + w * 0.153852; b[3] = 0.8665 * b[3] + w * 0.3104856; b[4] = 0.55 * b[4] + w * 0.5329522; b[5] = -0.7616 * b[5] - w * 0.016898; x[i] = b[0] + b[1] + b[2] + b[3] + b[4] + b[5] + b[6] + w * 0.5362; b[6] = w * 0.115926; } return x; }
function kicks(dur: number, f: number, every = 0.5) { const n = N(dur), x = new Float64Array(n); for (let i = 0; i < n; i++) { const t = (i / fs) % every; x[i] = Math.sin(TAU * (f * t + 100 * 0.025 * (1 - Math.exp(-t / 0.025)))) * Math.exp(-t / 0.18) + 0.1 * gauss() * Math.exp(-t / 0.005); } return x; }
const saw = (k: number) => 0.3 / k, square = (k: number) => (k % 2 ? 0.3 / k : 0), tri = (k: number) => (k % 2 ? 0.3 / (k * k) : 0);
const lp = (fc: number) => (k: number, f: number) => (0.3 / k) / (1 + (f / fc) ** 2);
const vowel = (F: number[]) => (k: number, f: number) => (0.25 / k) * (0.1 + F.reduce((s, c, i) => s + (3 - i * 0.7) / (1 + ((f - c) / 80) ** 2), 0));
const D = 2.5;
function put(name: string, group: string, x: Float64Array, f0: number[], missing: number[] = [], segs?: Seg[]) { const pk = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0); const g = 0.7 / pk; writeFileSync(`${dir}/${name}.f32`, Buffer.from(Float32Array.from(x, (v) => v * g).buffer)); truth[name] = { group, segs: segs ?? [{ t0: 0.6, t1: D, f0, missing }] }; }
const n2f = (m: number) => 440 * 2 ** ((m - 69) / 12);
const [E1, A1, E2, A2, B2, A3, C4, Eb4, E4, G4, E5] = [28, 33, 40, 45, 47, 57, 60, 63, 64, 67, 76].map(n2f);
if (!random) {
// test tones
put("sine1k", "tone", tone(D, 1000, (k) => (k === 1 ? 0.3 : 0)), [1000]);
put("square1k", "tone", tone(D, 1000, square), [1000]);
put("square100", "tone", tone(D, 100, square), [100]);
put("triangle220", "tone", tone(D, 220, tri), [220]);
put("saw110", "tone", tone(D, 110, saw), [110]);
put("pulse100", "tone", tone(D, 100, (k) => Math.abs(Math.sin(Math.PI * k * 0.1)) / k), [100]);
// bass
put("bassE1", "bass", tone(D, E1, lp(400)), [E1]);
put("bassA1", "bass", tone(D, A1, lp(600)), [A1]);
put("bassE1_weak", "bass", tone(D, E1, (k, f) => lp(500)(k, f) * (k === 1 ? 0.15 : 1)), [E1]);
put("bassE1_missing", "missing", tone(D, E1, (k, f) => (k === 1 ? 0 : lp(500)(k, f))), [], [E1]);
put("bassA1_missing12", "missing", tone(D, A1, (k, f) => (k <= 2 ? 0 : lp(900)(k, f))), [], [A1]);
put("voiceA2_missing", "missing", tone(D, A2, (k, f) => (k === 1 ? 0 : vowel([600, 1100, 2500])(k, f))), [], [A2]);
// voices
put("voice150", "voice", tone(D, (t) => 150 * 2 ** ((0.4 * Math.sin(TAU * 5.5 * t)) / 12), vowel([650, 1080, 2650])), [150]);
put("voice220", "voice", tone(D, (t) => 220 * 2 ** ((0.4 * Math.sin(TAU * 5.5 * t)) / 12), vowel([300, 2200, 2900])), [220]);
// intervals and chords
put("octave_A2A3", "octave", add(tone(D, A2, saw), tone(D, A3 * 1.0005, saw)), [A2, A3]);
put("power_E2B2", "chord", add(tone(D, E2, saw), tone(D, B2, saw)), [E2, B2]);
put("power_sines", "chord", add(tone(D, E2, (k) => +(k === 1)), tone(D, B2, (k) => +(k === 1))), [E2, B2]);
put("major_saw", "chord", add(tone(D, C4, saw), tone(D, E4, saw), tone(D, G4, saw)), [C4, E4, G4]);
put("major_just_sines", "chord", add(...[1, 1.25, 1.5].map((r) => tone(D, 264 * r, (k) => +(k === 1)))), [264, 330, 396]);
put("major_just_soft", "chord", add(...[1, 1.25, 1.5].map((r) => tone(D, 264 * r, (k) => k ** -2.5))), [264, 330, 396]);
put("minor_soft", "chord", add(...[C4, Eb4, G4].map((f) => tone(D, f, (k) => k ** -2))), [C4, Eb4, G4]);
// ringing, beating tones: each a cluster of peaks a few Hz apart, to be listed once
const ring = (f: number, db: number, parts = [[1, 0], [0.9952, -2.5], [1.0071, -10], [1.0119, -10]]) => parts.map(([r, d]) => gain(tone(D, f * r, (k) => +(k === 1)), db + d));
put("ringing", "cluster", add(...ring(2522, 0), ...ring(4750, -6), gain(tone(D, 620, (k) => +(k === 1)), -15), gain(tone(D, 8480, (k) => +(k === 1)), -10), gain(pink(D), -40)), [620, 2522, 4750, 8480]);
// a struck, ringing resonance: noise through it leaves a thicket of spikes on its slopes, among them
// ones at half the frequency of the next tone
const resonate = (x: Float64Array, f: number, r: number) => { const y = new Float64Array(x.length), c = 2 * r * Math.cos((TAU * f) / fs); for (let i = 0; i < x.length; i++) y[i] = x[i] + c * (y[i - 1] ?? 0) - r * r * (y[i - 2] ?? 0); const pk = y.reduce((m, v) => Math.max(m, Math.abs(v)), 0); return y.map((v) => v / pk); };
put("struck", "cluster", add(tone(D, 2520, (k) => +(k === 1)), gain(resonate(pink(D).map((v, i, p) => v - (p[i - 1] ?? 0)), 2520, 0.98), 0), gain(tone(D, 4747, (k) => +(k === 1)), -13), gain(tone(D, 8468, (k) => +(k === 1)), -16), gain(tone(D, 622, (k) => +(k === 1)), -22)).map((v, i) => v * Math.exp(-i / fs / 1.5)), [622, 2520, 4747, 8468]);
put("trill_tones", "cluster", add(tone(D, C4, saw), tone(D, n2f(62), saw)), [C4, n2f(62)]);
// mixes
const K = kicks(D, 50);
put("kick50_bass110", "mix", add(K, gain(tone(D, A2, lp(800)), 8)), [50, A2]);
put("bass_lead", "mix", add(gain(tone(D, A1, lp(600)), 6), tone(D, (t) => E5 * 2 ** ((0.25 * Math.sin(TAU * 5 * t)) / 12), lp(4000)), gain(pink(D), -24)), [A1, E5]);
put("fullmix", "mix", add(K, gain(tone(D, A2, lp(600)), 8), gain(add(...[C4, E4, G4].map((f) => tone(D, f, lp(2500)))), -2), gain(pink(D), -20)), [50, A2, C4, E4, G4]);
{ const notes = [A1, C4 / 4, n2f(38), E2, A1, n2f(43)], d = 0.4; const parts = notes.map((f) => { const y = tone(d, f, lp(700)); for (let i = 0; i < y.length; i++) y[i] *= Math.min(1, i / 240, (y.length - i) / 480); return y; }); const x = new Float64Array(N(d * notes.length)); parts.forEach((y, j) => x.set(y, N(j * d))); put("bassline", "bass", x, [], [], notes.map((f, j) => ({ t0: j * d + 0.3, t1: (j + 1) * d, f0: [f] }))); }
put("pinknoise", "noise", pink(D), []);
} else {
seed = 987654; const R = (a: number, b: number) => a + (b - a) * rnd(), pickOf = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const inst = () => { const roll = R(0.8, 2.2), fc = R(500, 5000), comb = rnd() < 0.25 ? 0.15 : 1, j = Array.from({ length: 401 }, () => 10 ** (R(-5, 5) / 20)); return (k: number, f: number) => ((0.3 * j[k]) / k ** roll) / (1 + (f / fc) ** 2) * (k % 2 ? 1 : comb); };
const vib = (f: number) => { if (rnd() < 0.5) return f; const d = R(0.05, 0.35), r = R(4.5, 6.5); return (t: number) => f * 2 ** ((d * Math.sin(TAU * r * t)) / 12); };
for (let q = 0; q < 40; q++) { const kind = ["duo", "trio", "band", "missing"][q % 4]; const bass = n2f(Math.round(R(28, 45))), used = [bass]; const parts = [gain(tone(D, bass, inst()), R(0, 8))]; let miss: number[] = [];
  if (kind === "missing") { const a = inst(); const m = n2f(Math.round(R(30, 50))); parts.length = 0; used.length = 0; parts.push(tone(D, m, (k, f) => (k === 1 ? 0 : a(k, f)))); miss = [m]; }
  else for (let v = 0; v < (kind === "duo" ? 1 : kind === "trio" ? 2 : 3); v++) { let m; do m = n2f(Math.round(R(50, 79))); while (used.some((u) => Math.abs(Math.log2(u / m)) < 0.2)); used.push(m); parts.push(gain(tone(D, vib(m), inst()), R(-6, 3))); }
  parts.push(gain(pink(D), R(-40, -22))); if (kind === "band") { const k = R(45, 60); parts.push(gain(kicks(D, k), -4)); used.push(k); }
  put(`r${String(q).padStart(2, "0")}_${kind}`, kind, add(...parts), used, miss); }
}
writeFileSync(`${dir}/../truth.json`, JSON.stringify(truth));
console.log(Object.keys(truth).length, "signals");
