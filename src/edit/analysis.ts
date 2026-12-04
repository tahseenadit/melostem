/**
 * Turns a clip's separated music into numbers an AI can reason about: loudness per instrument, note onsets,
 * beats, tempo and where the voice sings. Times are on the clip timeline (seconds; may be negative in the lead-in).
 */
import { STEMS, type StemName } from './capture';

export const HOP = 0.01; // analysis step, seconds

export interface MusicAnalysis {
  t0: number;                       // time of frame 0
  rms: Record<StemName, Float32Array>; // per instrument, per 10 ms
  onset: Float32Array;              // onset strength per 10 ms (rhythm section + everything)
  beats: { t: number; s: number }[]; // strong onsets (s = 0..1 strength)
  bpm: number | null;
  vocals: [number, number][];       // stretches where the voice sings
  dropouts: [number, number][];     // short silent gaps in the middle of the music (glitches, buffering)
  changes: { t: number; score: number }[]; // sudden changes in sound (e.g. an advert starting or ending)
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function analyse(ch: Float32Array[], sr: number, t0: number): MusicAnalysis {
  const hop = Math.round(HOP * sr), n = Math.floor(ch[0].length / hop);
  const rms = {} as Record<StemName, Float32Array>;
  STEMS.forEach((name, s) => {
    const a = new Float32Array(n), L = ch[s * 2], R = ch[s * 2 + 1];
    for (let k = 0; k < n; k++) {
      let e = 0;
      for (let i = k * hop, end = i + hop; i < end; i++) { const m = (L[i] + R[i]) * 0.5; e += m * m; }
      a[k] = Math.sqrt(e / hop);
    }
    rms[name] = a;
  });

  // Onset strength: rises in log energy, weighted toward drums and bass (the beat), plus the whole mix.
  const onset = new Float32Array(n);
  const db = (x: number) => 20 * Math.log10(x + 1e-5);
  for (let k = 1; k < n; k++) {
    let o = 0;
    for (const [name, w] of [['drums', 1], ['bass', 0.5], ['other', 0.35], ['vocals', 0.2]] as [StemName, number][]) {
      const prev = Math.max(rms[name][k - 1], k > 1 ? rms[name][k - 2] : 0);
      if (rms[name][k] > 0.002) o += w * Math.max(0, db(rms[name][k]) - db(prev));
    }
    onset[k] = o;
  }

  // Beats: local peaks of onset strength above an adaptive threshold, at least 120 ms apart.
  const beats: { t: number; s: number }[] = [];
  const W = 100; // 1 s window for the threshold
  let max = 1e-9;
  for (let k = 0; k < n; k++) max = Math.max(max, onset[k]);
  for (let k = 2; k < n - 2; k++) {
    const v = onset[k];
    if (v < onset[k - 1] || v < onset[k + 1] || v < onset[k - 2] || v < onset[k + 2]) continue;
    let sum = 0, sq = 0, c = 0;
    for (let j = Math.max(0, k - W); j < Math.min(n, k + W); j++) { sum += onset[j]; sq += onset[j] * onset[j]; c++; }
    const mean = sum / c, sd = Math.sqrt(Math.max(0, sq / c - mean * mean));
    if (v < mean + 1.5 * sd || v < 0.08 * max) continue;
    const t = t0 + k * HOP;
    const prev = beats[beats.length - 1];
    if (prev && t - prev.t < 0.12) { if (v / max > prev.s) { prev.t = r3(t); prev.s = v / max; } continue; }
    beats.push({ t: r3(t), s: v / max });
  }
  beats.forEach((b) => (b.s = Math.round(b.s * 100) / 100));

  // Tempo from the autocorrelation of onset strength, 60–200 BPM.
  let bpm: number | null = null, best = 0;
  for (let lag = Math.round(60 / 200 / HOP); lag <= Math.round(60 / 60 / HOP); lag++) {
    let c = 0;
    for (let k = lag; k < n; k++) c += onset[k] * onset[k - lag];
    if (c > best) { best = c; bpm = 60 / (lag * HOP); }
  }
  if (beats.length < 4) bpm = null;
  else if (bpm) bpm = Math.round(bpm * 10) / 10;

  // Vocals: louder than a share of their own loud level, merged across short gaps, at least 0.3 s long.
  const v = rms.vocals, sorted = Float32Array.from(v).sort();
  const loud = sorted[Math.floor(sorted.length * 0.95)] || 0;
  const thr = Math.max(0.004, loud * 0.15);
  const vocals: [number, number][] = [];
  let start = -1, lastOn = -1;
  for (let k = 0; k <= n; k++) {
    const on = k < n && v[k] > thr;
    if (on) { if (start < 0) start = k; lastOn = k; }
    else if (start >= 0 && (k === n || k - lastOn > 25)) {
      if ((lastOn - start) * HOP >= 0.3) vocals.push([r3(t0 + start * HOP), r3(t0 + (lastOn + 1) * HOP)]);
      start = -1;
    }
  }
  // Dropouts: the whole mix falls silent for 80 ms or more while there is music on both sides.
  const mixAt = (k: number) => rms.drums[k] + rms.bass[k] + rms.other[k] + rms.vocals[k];
  const dropouts: [number, number][] = [];
  let ds = -1;
  for (let k = 0; k < n; k++) {
    const quiet = mixAt(k) < 0.0015;
    if (quiet && ds < 0) ds = k;
    if (!quiet && ds >= 0) {
      if (k - ds >= 8 && ds > 0) dropouts.push([r3(t0 + ds * HOP), r3(t0 + k * HOP)]);
      ds = -1;
    }
  }

  // Sudden changes: the balance of instruments over the second before vs the second after differs a lot.
  const W2 = 100, prof = (a: number, b: number) => STEMS.map((name) => {
    let e = 0; for (let k = a; k < b; k++) e += rms[name][k]; return Math.log10(e / Math.max(1, b - a) + 1e-4);
  });
  const raw: { t: number; score: number }[] = [];
  for (let k = W2; k + W2 <= n; k += 10) {
    const x = prof(k - W2, k), y = prof(k, k + W2);
    raw.push({ t: r3(t0 + k * HOP), score: Math.sqrt(x.reduce((acc, v, i) => acc + (v - y[i]) ** 2, 0)) });
  }
  const changes = raw.filter((c, i) => c.score > 0.6 && (raw[i - 1]?.score ?? 0) <= c.score && (raw[i + 1]?.score ?? 0) < c.score)
    .sort((a, b) => b.score - a.score).filter((c, i, arr) => arr.findIndex((d) => Math.abs(d.t - c.t) < 2) === i).slice(0, 6)
    .map((c) => ({ t: c.t, score: Math.round(c.score * 100) / 100 })).sort((a, b) => a.t - b.t);

  return { t0, rms, onset, beats, bpm, vocals, dropouts, changes };
}

/** Loudness of each instrument and of the whole mix (0..1-ish) averaged over [a, b). */
export function levelsAt(m: MusicAnalysis, a: number, b: number) {
  const k0 = Math.max(0, Math.floor((a - m.t0) / HOP)), k1 = Math.min(m.onset.length, Math.ceil((b - m.t0) / HOP));
  const out: Record<string, number> = {};
  let all = 0;
  for (const name of STEMS) {
    let e = 0;
    for (let k = k0; k < k1; k++) e += m.rms[name][k];
    const avg = k1 > k0 ? e / (k1 - k0) : 0;
    out[name] = Math.round(Math.min(1, avg * 4) * 100) / 100;
    all += avg;
  }
  out.mix = Math.round(Math.min(1, all * 2.5) * 100) / 100;
  return out;
}

/** A compact overview: tempo, beats, vocal stretches and loudness every `step` seconds over [a, b). */
export function overview(m: MusicAnalysis, a: number, b: number, step: number) {
  const energy: { t: number; [k: string]: number }[] = [];
  for (let t = a; t < b - 1e-6; t += step) energy.push({ t: r3(t), ...levelsAt(m, t, Math.min(b, t + step)) });
  return {
    bpm: m.bpm,
    beats: m.beats.filter((x) => x.t >= a && x.t < b),
    vocals: m.vocals.filter(([s, e]) => e > a && s < b),
    dropouts: m.dropouts.filter(([s, e]) => e > a && s < b),
    sudden_changes: m.changes.filter((c) => c.t >= a && c.t < b),
    energy,
  };
}
