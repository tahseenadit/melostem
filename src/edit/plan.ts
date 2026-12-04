/**
 * An edit of a recorded clip: shift the music against the picture, trim the start/end, switch instruments at
 * chosen moments, cut bad stretches out of the music (adverts, dropouts), and add effects (reverb, lo-fi, fades).
 * Video times are on the recording's timeline (seconds, 0 = first recorded frame); music times are on the same
 * clock as recorded, extended into the captured lead-in (< 0) and tail (> R).
 */
import { STEMS, type StemName, type ClipMusic, type Segment } from './capture';
import type { MusicAnalysis } from './analysis';

export interface Switch { at: number; vocals?: boolean; drums?: boolean; bass?: boolean; other?: boolean }
export interface Effects {
  /** 0 = dry, 1 = big hall. */
  reverb: number;
  /** 0 = clean, 1 = strong lo-fi (muffled, crunchy, vinyl crackle). */
  lofi: number;
  /** Seconds of fade-in at the start and fade-out at the end. */
  fade_in: number;
  fade_out: number;
}
export interface Plan {
  /** Seconds the music is moved: +0.4 means you hear the music 0.4 s earlier than when it was recorded. */
  offset: number;
  trim_start: number;
  trim_end: number;
  /** Instrument changes over video time; anything not mentioned keeps its previous state. */
  switches: Switch[];
  /** Stretches of music time to skip (adverts, dropouts, glitches). The music after a cut follows on smoothly. */
  music_cuts: [number, number][];
  effects: Effects;
}

export interface Clip {
  R: number;                 // recorded length, seconds
  music: ClipMusic;
  analysis: MusicAnalysis;
  segments: Segment[];
  userSwitches: Switch[];    // the switches as the user flipped them while recording
  motion: { t: number; m: number }[];
  cuts: number[];
  origAudio: AudioBuffer | null; // the video's own sound, when "keep the video's own sound" was on
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
export const NO_EFFECTS: Effects = { reverb: 0, lofi: 0, fade_in: 0, fade_out: 0 };
const XF = 0.03; // crossfade at music cuts, seconds

/** Range the shift may take so the music still covers the whole (trimmed) video, ignoring cuts. */
export function offsetRange(c: Clip, p: Pick<Plan, 'trim_start' | 'trim_end'>): [number, number] {
  return [r3(-c.music.pre - p.trim_start), r3(c.music.post + p.trim_end)];
}

/** Music time heard at output time t (0 = first frame of the edited video). */
export function musicAt(p: Plan, t: number): number {
  const m0 = p.trim_start + p.offset;
  let m = m0 + t;
  for (const [a, b] of p.music_cuts) {
    if (b <= m0) continue; // cut entirely before the music we use
    if (m >= a) m += b - Math.max(a, m0); else break;
  }
  return m;
}

/** Output time at which music time m is heard, or null if it's cut out or outside the edit. */
export function outputTimeOf(c: Clip, p: Plan, m: number): number | null {
  const m0 = p.trim_start + p.offset;
  if (m < m0) return null;
  let skipped = 0;
  for (const [a, b] of p.music_cuts) {
    if (b <= m0) continue;
    if (m >= Math.max(a, m0) && m < b) return null;
    if (m >= b) skipped += b - Math.max(a, m0);
  }
  const t = m - m0 - skipped, D = c.R - p.trim_start - p.trim_end;
  return t <= D ? t : null;
}

/** Clamps a plan to what the clip allows and lists what had to change. */
export function validate(c: Clip, raw: Partial<Plan>): { plan: Plan; notes: string[] } {
  const notes: string[] = [];
  const num = (x: unknown, d: number) => (typeof x === 'number' && isFinite(x) ? x : d);
  let ts = Math.max(0, num(raw.trim_start, 0)), te = Math.max(0, num(raw.trim_end, 0));
  if (c.R - ts - te < 1) { notes.push('Trims left less than 1 s of video; trims were reset to 0.'); ts = 0; te = 0; }
  const [lo, hi] = offsetRange(c, { trim_start: ts, trim_end: te });
  let off = num(raw.offset, 0);
  if (off < lo || off > hi) { notes.push(`offset ${off} is outside the music that was captured; allowed ${lo}..${hi}. Clamped.`); off = clamp(off, lo, hi); }
  const switches = (Array.isArray(raw.switches) ? raw.switches : [])
    .filter((s): s is Switch => !!s && typeof s.at === 'number' && isFinite(s.at))
    .map((s) => {
      const o: Switch = { at: r3(clamp(s.at, 0, c.R)) };
      for (const k of STEMS) if (typeof s[k] === 'boolean') o[k] = s[k];
      return o;
    })
    .sort((a, b) => a.at - b.at);
  if (!switches.length || switches[0].at > 0) switches.unshift({ at: 0, ...stateAt(c.userSwitches, 0) });

  // Cuts: inside the captured music, sorted, merged.
  const lo2 = -c.music.pre, hi2 = c.R + c.music.post;
  const cuts = (Array.isArray(raw.music_cuts) ? raw.music_cuts : [])
    .filter((x): x is [number, number] => Array.isArray(x) && typeof x[0] === 'number' && typeof x[1] === 'number')
    .map(([a, b]) => [r3(clamp(Math.min(a, b), lo2, hi2)), r3(clamp(Math.max(a, b), lo2, hi2))] as [number, number])
    .filter(([a, b]) => b - a >= 0.02)
    .sort((x, y) => x[0] - y[0])
    .reduce<[number, number][]>((acc, x) => { const l = acc[acc.length - 1]; if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else acc.push(x); return acc; }, []);

  const e = (raw.effects ?? {}) as Partial<Effects>;
  const D = c.R - ts - te;
  const effects: Effects = {
    reverb: r3(clamp(num(e.reverb, 0), 0, 1)),
    lofi: r3(clamp(num(e.lofi, 0), 0, 1)),
    fade_in: r3(clamp(num(e.fade_in, 0), 0, D / 2)),
    fade_out: r3(clamp(num(e.fade_out, 0), 0, D / 2)),
  };
  const plan: Plan = { offset: r3(off), trim_start: r3(ts), trim_end: r3(te), switches, music_cuts: cuts, effects };
  const end = musicAt(plan, D);
  if (end > hi2 + 0.01) notes.push(`With these cuts the music runs out ${r3(end - hi2)} s before the video ends (silence there). Trim the end by that much, cut less, or fade out.`);
  return { plan, notes };
}

/** Which instruments are on at time t. */
export function stateAt(switches: Switch[], t: number): Record<StemName, boolean> {
  const st: Record<StemName, boolean> = { drums: true, bass: true, other: true, vocals: true };
  for (const s of switches) { if (s.at > t + 1e-9) break; for (const k of STEMS) if (typeof s[k] === 'boolean') st[k] = s[k]!; }
  return st;
}

/** The plan that reproduces exactly what was recorded. */
export function userPlan(c: Clip): Plan {
  return { offset: 0, trim_start: 0, trim_end: 0, switches: c.userSwitches.length ? c.userSwitches : [{ at: 0 }], music_cuts: [], effects: { ...NO_EFFECTS } };
}

/** Mixes the edited soundtrack (stereo, before effects) for the trimmed video. */
export function mix(c: Clip, p: Plan): [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] {
  const m = c.music, sr = m.sr, D = c.R - p.trim_start - p.trim_end, n = Math.round(D * sr);
  const L = new Float32Array(n), R = new Float32Array(n);
  const ramp = Math.round(0.02 * sr); // 20 ms fades on every switch
  const g = STEMS.map(() => 0), target = STEMS.map(() => 0);
  const first = stateAt(p.switches, p.trim_start);
  STEMS.forEach((k, s) => (g[s] = target[s] = first[k] ? 1 : 0));
  let next = p.switches.findIndex((s) => s.at > p.trim_start);
  if (next < 0) next = p.switches.length;

  // Music position per output sample: a straight run that jumps over each cut, with a short crossfade.
  const m0 = p.trim_start + p.offset, xf = Math.round(XF * sr), base = m.idx(m0);
  const jumps: { out: number; len: number }[] = [];
  for (const [a, b] of p.music_cuts) {
    if (b <= m0) continue;
    const at = outputTimeOf(c, { ...p, music_cuts: p.music_cuts.filter((x) => x[1] <= a) }, Math.max(a, m0));
    if (at !== null) jumps.push({ out: Math.round(at * sr), len: m.idx(b) - m.idx(Math.max(a, m0)) });
  }
  let shift = 0, ji = 0;
  const sample = (j: number, s: number, ch: number) => (j >= 0 && j < m.length ? m.ch[s * 2 + ch][j] : 0);

  for (let i = 0; i < n; i++) {
    const t = p.trim_start + i / sr;
    while (next < p.switches.length && p.switches[next].at <= t) {
      const st = stateAt(p.switches, p.switches[next].at);
      STEMS.forEach((k, s) => (target[s] = st[k] ? 1 : 0));
      next++;
    }
    while (ji < jumps.length && i >= jumps[ji].out) { shift += jumps[ji].len; ji++; }
    const j = base + i + shift;
    // Just after a jump, blend from the music that would have continued into the music after the cut.
    const prev = ji > 0 && i - jumps[ji - 1].out < xf ? jumps[ji - 1] : null;
    const w = prev ? (i - prev.out) / xf : 1;
    let l = 0, r = 0;
    for (let s = 0; s < 4; s++) {
      if (g[s] !== target[s]) g[s] += Math.sign(target[s] - g[s]) * Math.min(1 / ramp, Math.abs(target[s] - g[s]));
      if (!g[s]) continue;
      let sl = sample(j, s, 0), sr2 = sample(j, s, 1);
      if (prev) { const jo = j - prev.len; sl = sl * w + sample(jo, s, 0) * (1 - w); sr2 = sr2 * w + sample(jo, s, 1) * (1 - w); }
      l += sl * g[s]; r += sr2 * g[s];
    }
    L[i] = l; R[i] = r;
  }
  if (c.origAudio) addOriginal(c, p, L, R);
  return [L, R];
}

/** Adds the video's own sound under the music, following which part of the video each moment shows. */
function addOriginal(c: Clip, p: Plan, L: Float32Array, R: Float32Array) {
  const a = c.origAudio!, sr = c.music.sr, oL = a.getChannelData(0), oR = a.numberOfChannels > 1 ? a.getChannelData(1) : oL;
  const k = a.sampleRate / sr;
  for (let i = 0; i < L.length; i++) {
    const t = p.trim_start + i / sr;
    const seg = c.segments.find((s) => t >= s.r0 && t < s.r1) ?? c.segments[c.segments.length - 1];
    const j = Math.round((seg.v0 + t - seg.r0) * sr * k);
    if (j >= 0 && j < oL.length) { L[i] += oL[j]; R[i] += oR[j]; }
  }
}

/** What an edit does, in numbers: how video moments line up with beats, what plays when, cuts and effects. */
export function report(c: Clip, p: Plan) {
  const D = c.R - p.trim_start - p.trim_end;
  const toVideo = (m: number) => { const t = outputTimeOf(c, p, m); return t === null ? null : r3(p.trim_start + t); };
  const beatsOut = c.analysis.beats.map((b) => ({ t: toVideo(b.t), s: b.s })).filter((b): b is { t: number; s: number } => b.t !== null);
  const events = [...c.cuts.map((t) => ({ t, kind: 'cut' })), ...topMotion(c, 6).map((t) => ({ t, kind: 'motion peak' }))]
    .filter((e) => e.t >= p.trim_start && e.t <= c.R - p.trim_end)
    .sort((a, b) => a.t - b.t)
    .map((e) => {
      let best: { t: number; s: number } | null = null;
      for (const b of beatsOut) if (!best || Math.abs(b.t - e.t) < Math.abs(best.t - e.t)) best = b;
      return { video_time: r3(e.t), kind: e.kind, nearest_beat: best ? best.t : null, beat_strength: best?.s ?? null, off_by_ms: best ? Math.round((best.t - e.t) * 1000) : null };
    });
  const vocalsHeard = c.analysis.vocals
    .map(([s, e]) => [toVideo(Math.max(s, p.trim_start + p.offset)), toVideo(e)])
    .filter(([s, e]) => s !== null || e !== null);
  const musicEnd = musicAt(p, D);
  return {
    final_length: r3(D),
    video_used: [p.trim_start, r3(c.R - p.trim_end)],
    music_used: [r3(p.trim_start + p.offset), r3(musicEnd)],
    music_runs_out: musicEnd > c.R + c.music.post + 0.01,
    video_moments_vs_beats: events,
    singing_in_video_time: vocalsHeard,
    music_cuts: p.music_cuts.map(([a, b]) => ({ music: [a, b], join_heard_at_video_time: toVideo(b) })),
    dropouts_still_heard: c.analysis.dropouts.filter(([a]) => toVideo(a) !== null).map(([a, b]) => ({ music: [a, b], video_time: toVideo(a) })),
    instruments: p.switches.map((s) => ({ at: s.at, ...stateAt(p.switches, s.at) })),
    effects: p.effects,
  };
}

/** Times of the strongest movement in the video (not counting cuts), at least 1 s apart. */
export function topMotion(c: Clip, k: number): number[] {
  const sorted = [...c.motion].sort((a, b) => b.m - a.m), out: number[] = [];
  for (const x of sorted) {
    if (out.length >= k) break;
    if (c.cuts.some((t) => Math.abs(t - x.t) < 0.2) || out.some((t) => Math.abs(t - x.t) < 1)) continue;
    out.push(r3(x.t));
  }
  return out.sort((a, b) => a - b);
}
