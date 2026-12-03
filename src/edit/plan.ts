/**
 * An edit of a recorded clip: shift the music against the picture, trim the start/end, and switch instruments
 * at chosen moments. Times are on the recording's timeline (seconds, 0 = first recorded frame).
 */
import { STEMS, type StemName, type ClipMusic, type Segment } from './capture';
import type { MusicAnalysis } from './analysis';

export interface Switch { at: number; vocals?: boolean; drums?: boolean; bass?: boolean; other?: boolean }
export interface Plan {
  /** Seconds the music is moved: +0.4 means you hear the music 0.4 s earlier than when it was recorded. */
  offset: number;
  trim_start: number;
  trim_end: number;
  /** Instrument changes; anything not mentioned keeps its previous state. Must include at:0 for the start state. */
  switches: Switch[];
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

/** Range the shift may take so the music still covers the whole (trimmed) video. */
export function offsetRange(c: Clip, p: Pick<Plan, 'trim_start' | 'trim_end'>): [number, number] {
  return [r3(-c.music.pre - p.trim_start), r3(c.music.post + p.trim_end)];
}

/** Clamps a plan to what the clip allows and lists what had to change. */
export function validate(c: Clip, raw: Partial<Plan>): { plan: Plan; notes: string[] } {
  const notes: string[] = [];
  const num = (x: unknown, d: number) => (typeof x === 'number' && isFinite(x) ? x : d);
  let ts = Math.max(0, num(raw.trim_start, 0)), te = Math.max(0, num(raw.trim_end, 0));
  if (c.R - ts - te < 1) { notes.push('Trims left less than 1 s of video; trims were reset to 0.'); ts = 0; te = 0; }
  const [lo, hi] = offsetRange(c, { trim_start: ts, trim_end: te });
  let off = num(raw.offset, 0);
  if (off < lo || off > hi) { notes.push(`offset ${off} is outside the music that was captured; allowed ${lo}..${hi}. Clamped.`); off = Math.min(hi, Math.max(lo, off)); }
  const switches = (Array.isArray(raw.switches) ? raw.switches : [])
    .filter((s): s is Switch => !!s && typeof s.at === 'number' && isFinite(s.at))
    .map((s) => {
      const o: Switch = { at: r3(Math.min(c.R, Math.max(0, s.at))) };
      for (const k of STEMS) if (typeof s[k] === 'boolean') o[k] = s[k];
      return o;
    })
    .sort((a, b) => a.at - b.at);
  if (!switches.length || switches[0].at > 0) switches.unshift({ at: 0, ...stateAt(c.userSwitches, 0) });
  return { plan: { offset: r3(off), trim_start: r3(ts), trim_end: r3(te), switches }, notes };
}

/** Which instruments are on at time t. */
export function stateAt(switches: Switch[], t: number): Record<StemName, boolean> {
  const st: Record<StemName, boolean> = { drums: true, bass: true, other: true, vocals: true };
  for (const s of switches) { if (s.at > t + 1e-9) break; for (const k of STEMS) if (typeof s[k] === 'boolean') st[k] = s[k]!; }
  return st;
}

/** The plan that reproduces exactly what was recorded. */
export function userPlan(c: Clip): Plan {
  return { offset: 0, trim_start: 0, trim_end: 0, switches: c.userSwitches.length ? c.userSwitches : [{ at: 0 }] };
}

/** Mixes the edited soundtrack (stereo) for the trimmed video. */
export function mix(c: Clip, p: Plan): [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] {
  const m = c.music, sr = m.sr, D = c.R - p.trim_start - p.trim_end, n = Math.round(D * sr);
  const L = new Float32Array(n), R = new Float32Array(n);
  const ramp = Math.round(0.02 * sr); // 20 ms fades on every switch
  const g = STEMS.map(() => 0), target = STEMS.map(() => 0);
  const first = stateAt(p.switches, p.trim_start);
  STEMS.forEach((k, s) => (g[s] = target[s] = first[k] ? 1 : 0));
  let next = p.switches.findIndex((s) => s.at > p.trim_start);
  if (next < 0) next = p.switches.length;
  const base = m.idx(p.trim_start + p.offset);
  for (let i = 0; i < n; i++) {
    const t = p.trim_start + i / sr;
    while (next < p.switches.length && p.switches[next].at <= t) {
      const st = stateAt(p.switches, p.switches[next].at);
      STEMS.forEach((k, s) => (target[s] = st[k] ? 1 : 0));
      next++;
    }
    const j = base + i;
    if (j < 0 || j >= m.length) continue;
    let l = 0, r = 0;
    for (let s = 0; s < 4; s++) {
      if (g[s] !== target[s]) g[s] += Math.sign(target[s] - g[s]) * Math.min(1 / ramp, Math.abs(target[s] - g[s]));
      if (g[s]) { l += m.ch[s * 2][j] * g[s]; r += m.ch[s * 2 + 1][j] * g[s]; }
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

/** What an edit does, in numbers: how video moments line up with beats, and what plays when. */
export function report(c: Clip, p: Plan) {
  const D = c.R - p.trim_start - p.trim_end;
  const beatsOut = c.analysis.beats.map((b) => ({ t: r3(b.t - p.offset), s: b.s })) // music time -> video time
    .filter((b) => b.t >= p.trim_start && b.t <= c.R - p.trim_end);
  const events = [...c.cuts.map((t) => ({ t, kind: 'cut' })), ...topMotion(c, 6).map((t) => ({ t, kind: 'motion peak' }))]
    .filter((e) => e.t >= p.trim_start && e.t <= c.R - p.trim_end)
    .sort((a, b) => a.t - b.t)
    .map((e) => {
      let best: { t: number; s: number } | null = null;
      for (const b of beatsOut) if (!best || Math.abs(b.t - e.t) < Math.abs(best.t - e.t)) best = b;
      return { video_time: r3(e.t), kind: e.kind, nearest_beat: best ? r3(best.t) : null, beat_strength: best?.s ?? null, off_by_ms: best ? Math.round((best.t - e.t) * 1000) : null };
    });
  const vocalsHeard = c.analysis.vocals
    .map(([s, e]) => [r3(s - p.offset), r3(e - p.offset)])
    .filter(([s, e]) => e > p.trim_start && s < c.R - p.trim_end);
  return {
    final_length: r3(D),
    video_used: [p.trim_start, r3(c.R - p.trim_end)],
    music_used: [r3(p.trim_start + p.offset), r3(c.R - p.trim_end + p.offset)],
    video_moments_vs_beats: events,
    singing_in_video_time: vocalsHeard,
    instruments: p.switches.map((s) => ({ at: s.at, ...stateAt(p.switches, s.at) })),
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
