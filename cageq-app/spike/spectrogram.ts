// SPIKE — see spectrogram.html's header. Same picture through phosphor.ts (Roll's pipeline) and
// through inferno; read both back and measure ΔE between level steps.
import { createPhosphor, heldDoseMult, spotSigma, ACCENT_RGB, type Phosphor } from "../src/phosphor";

const SR = 48000;
const SPAN = 8; // seconds across the panel
const W = 1248; // device px: the inline TimeScope tube's size at 150 %
const H = 516;
const TAU_REF = 0.1; // timeScopeRender.ts
const ROLL_TAU = 0.001; // timeScopeRender.ts
const F_LO = 20;
const F_HI = 20000;

// ---------- controls ----------
type Kind = "map" | "fft" | "tone";
const spec: [string, string, number, number, number, number, Kind][] = [
  ["floor", "Floor dB", -140, -40, 1, -96, "map"],
  ["range", "Range dB", 30, 140, 1, 90, "map"],
  ["drive", "Drive γ (phos)", 0.5, 3, 0.05, 1, "map"],
  ["glow", "Glow", 0.01, 1, 0.005, 0.1, "tone"],
  ["saturation", "Saturation", 0, 12, 0.1, 6, "tone"],
  ["contrast", "Contrast", 0.6, 3, 0.05, 1.4, "tone"],
  ["headroom", "Headroom", 1, 16, 0.1, 8, "tone"],
  ["bloom", "Bloom", 0, 1, 0.01, 0.35, "tone"],
  ["haze", "Haze", 0, 0.5, 0.01, 0.1, "tone"],
  ["bloomWhite", "Bloom white", 0, 1, 0.01, 0.25, "tone"],
  ["fft", "FFT log2", 10, 14, 1, 12, "fft"],
];
const P: Record<string, number> = {};
const controls = document.getElementById("controls")!;
for (const [key, label, min, max, step, def, kind] of spec) {
  P[key] = def;
  const l = document.createElement("label");
  l.textContent = label;
  const r = Object.assign(document.createElement("input"), { type: "range", min, max, step, value: String(def) });
  const o = document.createElement("output");
  o.textContent = String(def);
  r.oninput = () => {
    P[key] = +r.value;
    o.textContent = r.value;
    if (kind === "fft") void rebuild();
    else if (kind === "map") remap();
    else measureSoon();
  };
  controls.append(l, r, o);
}
const status = (t: string) => (document.getElementById("status")!.textContent = t);

// ---------- canvases ----------
const dpr = window.devicePixelRatio || 1;
function sizeCanvas(c: HTMLCanvasElement, w: number, h: number) {
  c.width = w;
  c.height = h;
  c.style.width = `${w / dpr}px`;
  c.style.height = `${h / dpr}px`;
}
const phosCv = document.getElementById("phos") as HTMLCanvasElement;
const fcCv = document.getElementById("fc") as HTMLCanvasElement;
sizeCanvas(phosCv, W, H);
sizeCanvas(fcCv, W, H);
const phos: Phosphor | null = createPhosphor(phosCv, { linearLight: true });
if (!phos?.addColumns) status("no GL phosphor / addColumns here — the comparison needs it");
const fcCtx = fcCv.getContext("2d")!;
const rb = Object.assign(document.createElement("canvas"), { width: W, height: H }).getContext("2d", { willReadFrequently: true })!;

// ---------- FFT ----------
function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len;
    const wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/** dBFS per pixel, column-major (c·H + y, row 0 = 20 kHz). A sine of peak amplitude A reads 20·log10(A)
 *  where its row holds no more than a bin; a row spanning many bins holds their mean power (density). */
function spectrogram(sig: Float32Array, N: number): Float32Array {
  const out = new Float32Array(W * H);
  const win = new Float64Array(N);
  let s1 = 0;
  for (let i = 0; i < N; i++) s1 += win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const norm = (2 / s1) ** 2;
  const re = new Float64Array(N), im = new Float64Array(N), pw = new Float64Array(N / 2 + 1);
  const hop = (SPAN * SR) / W;
  // Row bands, in bins.
  const edge = (y: number) => F_LO * (F_HI / F_LO) ** ((H - y) / H);
  const kLo = new Float64Array(H), kHi = new Float64Array(H);
  for (let y = 0; y < H; y++) {
    kHi[y] = (edge(y) * N) / SR;
    kLo[y] = (edge(y + 1) * N) / SR;
  }
  for (let c = 0; c < W; c++) {
    const centre = Math.round((c + 0.5) * hop);
    for (let i = 0; i < N; i++) {
      const j = centre - N / 2 + i;
      re[i] = j >= 0 && j < sig.length ? sig[j] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k <= N / 2; k++) pw[k] = (re[k] * re[k] + im[k] * im[k]) * norm;
    for (let y = 0; y < H; y++) {
      let p: number;
      const a = kLo[y], b = kHi[y];
      if (b - a < 1) {
        const k = (a + b) / 2, k0 = Math.floor(k), f = k - k0;
        p = pw[k0] * (1 - f) + pw[Math.min(N / 2, k0 + 1)] * f;
      } else {
        let s = 0, n = 0;
        for (let k = Math.round(a); k <= Math.min(N / 2, Math.round(b)); k++, n++) s += pw[k];
        p = s / Math.max(1, n);
      }
      out[c * H + y] = 10 * Math.log10(p + 1e-30);
    }
  }
  return out;
}

// ---------- scenes ----------
const STEP_OFFSETS = [0, 1, 0, 2, 0, 3, 0, 6]; // dB, one second each
const STEP_BASE = Array.from({ length: 10 }, (_, i) => -6 - 8 * i); // -6 … -78 dBFS
const STEP_FREQ = STEP_BASE.map((_, i) => 120 * (14000 / 120) ** (i / (STEP_BASE.length - 1)));
const dbAmp = (db: number) => 10 ** (db / 20);
/** The step schedule at sample t, with 20 ms raised-cosine ramps (an instant step splatters broadband). */
function stepDb(t: number): number {
  const sec = t / SR, seg = Math.min(SPAN - 1, Math.floor(sec)), into = sec - seg, R = 0.02;
  const cur = STEP_OFFSETS[seg], prev = seg > 0 ? STEP_OFFSETS[seg - 1] : cur;
  if (into >= R) return cur;
  const u = 0.5 - 0.5 * Math.cos((Math.PI * into) / R);
  return prev + (cur - prev) * u;
}
let noiseSeed = 1;
const rnd = () => ((noiseSeed = (noiseSeed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;

function sceneSteps(): Float32Array {
  const n = SPAN * SR, s = new Float32Array(n);
  STEP_FREQ.forEach((f, i) => {
    const w = (2 * Math.PI * f) / SR;
    for (let t = 0; t < n; t++) s[t] += dbAmp(STEP_BASE[i] + stepDb(t)) * Math.sin(w * t);
  });
  for (let t = 0; t < n; t++) s[t] += 1e-5 * rnd(); // a -100 dB floor rather than -inf
  return s;
}

function peaking(f0: number, q: number, gainDb: number) {
  const A = 10 ** (gainDb / 40), w0 = (2 * Math.PI * f0) / SR, al = Math.sin(w0) / (2 * q), cs = Math.cos(w0);
  const a0 = 1 + al / A;
  return [(1 + al * A) / a0, (-2 * cs) / a0, (1 - al * A) / a0, (-2 * cs) / a0, (1 - al / A) / a0];
}
function scenePink(): Float32Array {
  const n = SPAN * SR, s = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let t = 0; t < n; t++) {
    const w = rnd();
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    s[t] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.05;
    b6 = w * 0.115926;
  }
  // Two resonances, stepped with the same schedule as the tones.
  for (const f0 of [300, 3000]) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let seg = 0; seg < SPAN; seg++) {
      const [b0c, b1c, b2c, a1, a2] = peaking(f0, 2, STEP_OFFSETS[seg]);
      for (let t = seg * SR; t < (seg + 1) * SR; t++) {
        const x = s[t], y = b0c * x + b1c * x1 + b2c * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = x; y2 = y1; y1 = y; s[t] = y;
      }
    }
  }
  return s;
}

function sceneDecay(): Float32Array {
  const n = SPAN * SR, s = new Float32Array(n);
  // 0–4 s: log sweep 20 Hz → 20 kHz at -12 dBFS.
  const T = 4, k = Math.log(F_HI / F_LO);
  for (let t = 0; t < T * SR; t++) s[t] = dbAmp(-12) * Math.sin(((2 * Math.PI * F_LO * T) / k) * (Math.exp((k * t) / SR / T) - 1));
  // 4–8 s: every second, four ringing modes (T60 1000/400/150/50 ms) and a click.
  const modes: [number, number][] = [[200, 1.0], [1000, 0.4], [4000, 0.15], [10000, 0.05]];
  for (let start = 4; start < SPAN; start++) {
    const t0 = start * SR;
    s[t0] += 0.5;
    for (const [f, t60] of modes) {
      const tau = t60 / Math.log(1000);
      for (let t = 0; t0 + t < n && t < SR; t++) s[t0 + t] += dbAmp(-6) * Math.exp(-t / SR / tau) * Math.sin((2 * Math.PI * f * t) / SR);
    }
  }
  for (let t = 0; t < n; t++) s[t] += 1e-5 * rnd();
  return s;
}

let fileBuf: ArrayBuffer | null = null;
(document.getElementById("file") as HTMLInputElement).onchange = async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  fileBuf = await f.arrayBuffer();
  (document.getElementById("scene") as HTMLSelectElement).value = "music";
  void rebuild();
};
async function sceneMusic(): Promise<Float32Array> {
  const buf = fileBuf ?? (await (await fetch("./clip.wav")).arrayBuffer());
  const ac = new AudioContext({ sampleRate: SR });
  const ab = await ac.decodeAudioData(buf.slice(0));
  void ac.close();
  const n = SPAN * SR, s = new Float32Array(n), off = Math.min(Math.max(0, ab.length - n), 2 * SR);
  for (let ch = 0; ch < ab.numberOfChannels; ch++) {
    const d = ab.getChannelData(ch);
    for (let t = 0; t < n && off + t < d.length; t++) s[t] += d[off + t] / ab.numberOfChannels;
  }
  return s;
}

// ---------- picture ----------
let db: Float32Array | null = null; // dBFS per pixel, or null for the synthetic ramp
const x = new Float32Array(W * H); // mapped level 0…1
const deposit = new Float32Array((W + 2) * H);
let uploaded = false;
/** A calibrated drive (the z-axis linearizer): deposit for an evenly spaced x, so equal dB steps
 *  give equal ΔE on screen. Built by `__calibrate` from a read-back ramp at drive 1, for the tone
 *  settings in effect then. */
let lut: Float32Array | null = null;
const lutAt = (v: number) => {
  const f = v * (lut!.length - 1), i = Math.min(lut!.length - 2, Math.floor(f));
  return lut![i] + (lut![i + 1] - lut![i]) * (f - i);
};

function remap() {
  const scene = (document.getElementById("scene") as HTMLSelectElement).value;
  for (let c = 0; c < W; c++)
    for (let y = 0; y < H; y++) {
      const v = scene === "ramp" || !db ? c / (W - 1) : Math.min(1, Math.max(0, (db[c * H + y] - P.floor) / P.range));
      x[c * H + y] = v;
      deposit[c * H + y] = lut ? lutAt(v) : v ** P.drive;
    }
  // False colour: straight from x.
  const img = fcCtx.createImageData(W, H);
  for (let c = 0; c < W; c++)
    for (let y = 0; y < H; y++) {
      const [r, g, b] = inferno(x[c * H + y]), i = (y * W + c) * 4;
      img.data[i] = r; img.data[i + 1] = g; img.data[i + 2] = b; img.data[i + 3] = 255;
    }
  fcCtx.putImageData(img, 0, 0);
  uploaded = false;
  measureSoon();
}

async function rebuild() {
  const scene = (document.getElementById("scene") as HTMLSelectElement).value;
  status("computing…");
  await new Promise((r) => setTimeout(r, 0));
  const t0 = performance.now();
  noiseSeed = 1;
  const sig = scene === "steps" ? sceneSteps() : scene === "pink" ? scenePink() : scene === "decay" ? sceneDecay() : scene === "music" ? await sceneMusic() : null;
  db = sig ? spectrogram(sig, 2 ** P.fft) : null;
  status(`${scene}: ${(performance.now() - t0).toFixed(0)} ms`);
  remap();
}
document.getElementById("scene")!.onchange = () => void rebuild();

// ---------- inferno (matplotlib's, as mattz's degree-6 polynomial fit) ----------
const INF = [
  [0.0002189403691192265, 0.001651004631001012, -0.01948089843709184],
  [0.1065134194856116, 0.5639564367884091, 3.932712388889277],
  [11.60249308247187, -3.972853965665698, -15.9423941062914],
  [-41.70399613139459, 17.43639888205313, 44.35414519872813],
  [77.162935699427, -33.40235894210092, -81.80730925738993],
  [-71.31942824499214, 32.62606426397723, 73.20951985803202],
  [25.13112622477341, -12.24266895238567, -23.07032500287172],
];
function inferno(t: number): [number, number, number] {
  const o: [number, number, number] = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    let v = 0;
    for (let i = 6; i >= 0; i--) v = v * t + INF[i][ch];
    o[ch] = Math.round(255 * Math.min(1, Math.max(0, v)));
  }
  return o;
}

// ---------- measurement ----------
function lab(r: number, g: number, b: number): [number, number, number] {
  const lin = (u: number) => ((u /= 255) <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4);
  const R = lin(r), G = lin(g), B = lin(b);
  const X = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047, Y = 0.2126 * R + 0.7152 * G + 0.0722 * B, Z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
}
const dE = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
function readLab(data: Uint8ClampedArray, c: number, y: number) {
  const i = (y * W + c) * 4;
  return lab(data[i], data[i + 1], data[i + 2]);
}
const mean3 = (v: number[][]) => [0, 1, 2].map((k) => v.reduce((s, e) => s + e[k], 0) / v.length);

let measureAt = -1;
function measureSoon() {
  measureAt = frame + 6;
}
function measure(phosData: Uint8ClampedArray) {
  const fcData = fcCtx.getImageData(0, 0, W, H).data;
  const scene = (document.getElementById("scene") as HTMLSelectElement).value;
  const chart = document.getElementById("chart") as HTMLCanvasElement;
  const table = document.getElementById("table")!;
  const steps = [1, 3, 6];
  // Ramp: ΔE between columns k dB apart along the middle row, both maps. Valid only on the ramp
  // scene (each column one level); elsewhere it's computed from the same mapping on a hidden ramp
  // would need another render, so just say so.
  if (scene === "ramp") {
    // Each column's colour: the mean over 41 middle rows (the present's dither is per pixel).
    const colLab = (data: Uint8ClampedArray, c: number) => {
      const v: number[][] = [];
      for (let y = (H >> 1) - 20; y <= (H >> 1) + 20; y++) v.push(readLab(data, c, y));
      return mean3(v);
    };
    const curves: { label: string; colour: string; pts: [number, number][] }[] = [];
    const summary: Record<string, string> = {};
    for (const [name, data, colour] of [["phos", phosData, "#5a8cff"], ["inferno", fcData, "#f0a030"]] as const) {
      const labs = Array.from({ length: W }, (_, c) => colLab(data, c));
      steps.forEach((k, si) => {
        const dc = Math.round((k / P.range) * (W - 1));
        const pts: [number, number][] = [];
        for (let c = 0; c + dc < W; c += 2) pts.push([(c / (W - 1)) * P.range, dE(labs[c], labs[c + dc])]);
        curves.push({ label: `${name} ${k} dB`, colour, pts, width: [1, 2, 3][si] } as never);
        const e = pts.map((p) => p[1]).sort((a, b) => a - b);
        summary[`${name} ${k}dB`] = `median ${e[e.length >> 1].toFixed(1)}, visible ${((100 * e.filter((v) => v >= 2.3).length) / e.length).toFixed(0)}% of range`;
      });
    }
    (window as unknown as { __ramp: unknown }).__ramp = summary;
    drawChart(chart, curves as never);
    table.innerHTML = `<p style="color:#888">Level (x axis) is dB above the floor. Lines: 1, 3, 6 dB steps (thin → thick).</p>`;
  } else if (scene === "steps" && db) {
    // Each tone row: ΔE between a stepped second and the mean of its 0 dB neighbours.
    const hop = W / SPAN;
    const sampleSeg = (data: Uint8ClampedArray, seg: number, row: number) => {
      const v: number[][] = [];
      for (let c = Math.round((seg + 0.3) * hop); c < Math.round((seg + 0.7) * hop); c++) v.push(readLab(data, c, row));
      return mean3(v);
    };
    let html = "<table><tr><th>tone dBFS</th><th>x</th>" + [1, 2, 3, 6].map((d) => `<th>+${d} P</th><th>F</th>`).join("") + "</tr>";
    STEP_FREQ.forEach((f, i) => {
      // The tone's row: the brightest within ±8 rows of where it should be, in the baseline second.
      const y0 = Math.round(H - (H * Math.log(f / F_LO)) / Math.log(F_HI / F_LO));
      const c0 = Math.round(0.5 * hop);
      let row = y0;
      for (let y = Math.max(0, y0 - 8); y < Math.min(H, y0 + 8); y++) if (x[c0 * H + y] > x[c0 * H + row]) row = y;
      html += `<tr><td>${STEP_BASE[i]}</td><td>${x[c0 * H + row].toFixed(2)}</td>`;
      for (const seg of [1, 3, 5, 7]) {
        for (const data of [phosData, fcData]) {
          const base = mean3([sampleSeg(data, seg - 1, row), sampleSeg(data, seg + 1 < SPAN ? seg + 1 : seg - 1, row)]);
          const e = dE(sampleSeg(data, seg, row), base);
          html += `<td class="${e < 2.3 ? "lo" : e < 5 ? "mid" : "hi"}">${e.toFixed(1)}</td>`;
        }
      }
      html += "</tr>";
    });
    table.innerHTML = html + "</table><p style='color:#888'>P = phosphor, F = false colour. ΔE &lt; 2.3 red (invisible), &lt; 5 amber.</p>";
    chart.style.display = "none";
    return;
  } else {
    table.innerHTML = `<p style="color:#888">Numbers on the Ramp and Steps scenes.</p>`;
  }
  chart.style.display = scene === "ramp" ? "" : "none";
}

function drawChart(cv: HTMLCanvasElement, curves: { label: string; colour: string; pts: [number, number][]; width: number }[]) {
  const cw = 460, ch = 240;
  sizeCanvas(cv, cw * dpr, ch * dpr);
  const g = cv.getContext("2d")!;
  g.scale(dpr, dpr);
  const L = 34, B = 20, ymax = 40;
  const X = (v: number) => L + (v / P.range) * (cw - L - 6), Y = (v: number) => ch - B - (Math.min(v, ymax) / ymax) * (ch - B - 6);
  g.strokeStyle = "#333"; g.fillStyle = "#888"; g.font = "10px system-ui";
  for (let v = 0; v <= ymax; v += 10) { g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(cw - 6, Y(v)); g.stroke(); g.fillText(String(v), 6, Y(v) + 3); }
  for (let v = 0; v <= P.range; v += 10) g.fillText(String(v), X(v) - 6, ch - 6);
  g.strokeStyle = "#e66"; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(L, Y(2.3)); g.lineTo(cw - 6, Y(2.3)); g.stroke(); g.setLineDash([]);
  for (const c of curves) {
    g.strokeStyle = c.colour; g.lineWidth = c.width * 0.8; g.beginPath();
    c.pts.forEach(([a, b], i) => (i ? g.lineTo(X(a), Y(b)) : g.moveTo(X(a), Y(b))));
    g.stroke();
  }
}

// ---------- render loop ----------
let frame = 0, last = performance.now();
function step(dt: number): boolean {
  if (!phos?.addColumns) return false;
  phos.addColumns({
    data: deposit, ringCols: W + 2, height: H, dirty: uploaded ? [] : null,
    head: W, valid: W, sigma: spotSigma(0.6), gain: P.glow, rgb: ACCENT_RGB,
  });
  uploaded = true;
  phos.setTone?.(P.saturation, P.contrast, P.headroom, P.bloomWhite);
  phos.commit(dt, ROLL_TAU, 1, heldDoseMult(ROLL_TAU, TAU_REF), P.bloom, P.haze);
  return true;
}
function measureNow() {
  rb.drawImage(phosCv, 0, 0);
  measure(rb.getImageData(0, 0, W, H).data);
}
function loop(ts: number) {
  frame++;
  const dt = Math.min(0.1, Math.max(0.001, (ts - last) / 1000));
  last = ts;
  if (step(dt) && frame === measureAt) measureNow();
  requestAnimationFrame(loop);
}
// For scripted sweeps (a hidden pane throttles rAF): set params, render a few frames, measure.
Object.assign(window, {
  /** The texture: per-pixel dB spread of the current scene's spectrogram (detrended by each row's
   *  mean over the first second), at a few frequencies — raw, and after averaging `m` columns in
   *  power (a boxcar in time; `m` columns span m·SPAN/W s on top of the window's own length). */
  __texture(ms = [1, 4, 16, 64]) {
    if (!db) return "no spectrogram";
    const out: string[] = [];
    const seconds = (2 ** P.fft) / SR;
    for (const m of ms) {
      const row: string[] = [];
      for (const f of [60, 300, 1000, 3000, 10000]) {
        const y = Math.round(H - (H * Math.log(f / F_LO)) / Math.log(F_HI / F_LO));
        const cols = Math.floor(W / SPAN); // the first second (unstepped in the pink scene)
        const v: number[] = [];
        for (let c = 0; c + m <= cols; c++) {
          let pw = 0;
          for (let k = 0; k < m; k++) pw += 10 ** (db[(c + k) * H + y] / 10);
          v.push(10 * Math.log10(pw / m));
        }
        const mean = v.reduce((a, b) => a + b, 0) / v.length;
        row.push(`${f} Hz ${Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length).toFixed(1)} dB`);
      }
      out.push(`avg ${String(m).padStart(2)} cols (+${((m * SPAN * 1000) / W).toFixed(0).padStart(3)} ms on a ${(seconds * 1000).toFixed(0)} ms window): ${row.join(" | ")}`);
    }
    return out.join("\n");
  },
  /** On the ramp scene: read back the drive-1 ramp, invert its cumulative ΔE, use that as drive. */
  __calibrate(on = true) {
    lut = null;
    if (!on) { remap(); return "off"; }
    const d = P.drive; P.drive = 1; remap();
    for (let i = 0; i < 30; i++) step(1 / 240);
    rb.drawImage(phosCv, 0, 0);
    const data = rb.getImageData(0, 0, W, H).data;
    const labs = Array.from({ length: W }, (_, c) => {
      const v: number[][] = [];
      for (let y = (H >> 1) - 20; y <= (H >> 1) + 20; y++) v.push(readLab(data, c, y));
      return mean3(v);
    });
    // Over a stride of ~1 dB, not column to column: the present's dither adds a little ΔE to
    // every pair, which summed over 1248 columns swamps the real path and flattens the curve.
    const S = Math.max(1, Math.round((W - 1) / P.range));
    const cum = new Float64Array(W);
    for (let c = 1; c < W; c++) {
      const a = Math.floor((c - 1) / S) * S, b = Math.min(W - 1, a + S);
      cum[c] = (c % S === 0 || c === W - 1) ? cum[a] + dE(labs[b], labs[a]) : NaN;
    }
    // Fill between stride points linearly.
    for (let c = 1; c < W; c++) if (Number.isNaN(cum[c])) {
      const a = Math.floor(c / S) * S, b = Math.min(W - 1, a + S);
      cum[c] = cum[a] + ((cum[b] - cum[a]) * (c - a)) / (b - a);
    }
    const total = cum[W - 1], N = 256, out = new Float32Array(N);
    for (let i = 0, c = 0; i < N; i++) {
      const want = (i / (N - 1)) * total;
      while (c < W - 2 && cum[c + 1] < want) c++;
      const f = cum[c + 1] > cum[c] ? (want - cum[c]) / (cum[c + 1] - cum[c]) : 0;
      out[i] = (c + Math.min(1, Math.max(0, f))) / (W - 1);
    }
    P.drive = d; lut = out; remap();
    return `ΔE path floor→top ${total.toFixed(0)} (${(total / P.range).toFixed(2)} per dB)`;
  },
  __set(patch: Record<string, number>) {
    Object.assign(P, patch);
    if ("floor" in patch || "range" in patch || "drive" in patch) remap();
    for (let i = 0; i < 30; i++) step(1 / 240);
    measureNow();
    return (window as unknown as { __ramp: unknown }).__ramp;
  },
  __scene: (name: string) => {
    (document.getElementById("scene") as HTMLSelectElement).value = name;
    return rebuild();
  },
});
void rebuild().then(() => requestAnimationFrame(loop));
