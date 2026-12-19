// How well harmonicSeries.ts finds the fundamentals in signals with known ones, through the real
// analyzer and the same steps as SpectrumScope. From cageq-app/spike/fundamentals, with Node 24+:
//   node gen.ts <dir> [random]
//   CAGEQ_PEAK_DUMP=<dir>/sig cargo test -p cageq-monitor --release --lib dump_peak -- --ignored
//   node score.ts <dir> [part of a signal's name, to list its false entries]
// "found": share of the sounding fundamentals listed, over all updates. "false": listed ones that
// aren't sounding, per update; one listed twice counts as one too many.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
// The sources import each other without an extension, for the bundler.
registerHooks({ resolve: (s, c, next) => next(/^\.\/\w+$/.test(s) ? `${s}.ts` : s, c) });
const root = process.argv[2], only = process.argv[3], src = process.env.FINDER_SRC ?? new URL("../../src/", import.meta.url).href;
const { PeakPersistence } = await import(src + "peakPersist.ts");
const { findSeries, markOnCurve } = await import(src + "harmonicSeries.ts");
const { EntryMemory } = await import(src + "peakReadout.ts");
type P = { hz: number; db: number };
const WINDOWS = [8192, 16384, 32768];
const truth = JSON.parse(readFileSync(root + "/truth.json", "utf8"));
const near = (a: number, b: number) => Math.abs(a - b) < Math.max(1.5, b * 0.03);
const groups: Record<string, number[][]> = {};
const times: number[] = [];
const show = (r: number[]) => `${Number.isNaN(r[0]) ? " -  " : (100 * r[0]).toFixed(0).padStart(3) + "%"} ${r[1].toFixed(1)} ${r[2].toFixed(2)}`;
console.log("".padEnd(20), WINDOWS.map((w) => `${w}: found, false, role changes/update`.padEnd(40)).join(""));
for (const [name, { segs, group }] of Object.entries<any>(truth)) {
  const cells = WINDOWS.map((w, wi) => {
    const persist = new PeakPersistence(), memory = new EntryMemory();
    let hit = 0, want = 0, bad = 0, n = 0, flips = 0, last = "";
    const odd: Record<string, number> = {};
    for (const [t, a, curve] of JSON.parse(readFileSync(`${root}/sig/${name}.${w}.json`, "utf8")) as [number, number[], number[]][]) {
      const cands: P[] = Array.from({ length: a.length / 2 }, (_, i) => ({ hz: a[2 * i], db: a[2 * i + 1] }));
      const t0 = performance.now();
      const found = markOnCurve(persist.update(cands), curve, 20, 20000);
      const entries = memory.update(findSeries(found, 48000 / w), found, 48000 / w) as any[];
      times.push(performance.now() - t0);
      const seg = segs.find((s: any) => t >= s.t0 && t < s.t1);
      if (!seg) continue;
      n++;
      const listed = entries.filter((e) => e.role !== "harmonic");
      const all = [...seg.f0, ...(seg.missing ?? [])];
      want += all.length;
      hit += all.filter((f) => listed.some((e) => near(e.hz, f))).length;
      const seen = new Set<number>();
      for (const e of listed) if (!all.some((f) => near(e.hz, f) && !seen.has(f) && seen.add(f))) { bad++; const k = e.hz.toFixed(0); odd[k] = (odd[k] ?? 0) + 1; }
      const now = listed.length + "";
      if (last && last !== now) flips++;
      last = now;
    }
    if (only && name.includes(only)) console.log("  ", name, w, "false:", Object.entries(odd).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, v]) => `${k}x${v}`).join(" "), "of", n);
    const r = [want ? hit / want : NaN, bad / n, flips / n];
    ((groups[group] ??= [[], [], []])[wi]).push(...r);
    return r;
  });
  console.log(name.padEnd(20), cells.map((r) => show(r).padEnd(40)).join(""));
}
console.log("\nby group");
for (const [g, ws] of Object.entries(groups)) console.log(g.padEnd(20), ws.map((v) => show([0, 1, 2].map((k) => v.filter((_, i) => i % 3 === k).reduce((s, x) => s + x, 0) / (v.length / 3))).padEnd(40)).join(""));
times.sort((a, b) => a - b);
console.log(`\nms per update: median ${times[times.length >> 1].toFixed(2)}, 99% ${times[Math.floor(times.length * 0.99)].toFixed(2)}, max ${times.at(-1)!.toFixed(2)}`);
