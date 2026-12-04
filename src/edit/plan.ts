/**
 * An edit of a recorded clip: shift the music against the picture, trim the start/end, switch instruments at
 * chosen moments, cover bad stretches of the music (adverts, dropouts) with music copied from just before or after
 * them, and add effects (reverb, lo-fi, fades).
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
/** Replace music time start..end with the music just before it (or just after it), joined with crossfades. */
export interface Fill { start: number; end: number; fill_from: 'before' | 'after' }
export interface Plan {
  /** Seconds the music is moved: +0.4 means you hear the music 0.4 s earlier than when it was recorded. */
  offset: number;
  trim_start: number;
  trim_end: number;
  /** Instrument changes over video time; anything not mentioned keeps its previous state. */
  switches: Switch[];
  /** Stretches of music to cover (adverts, dropouts, glitches) with the same length of music copied from before or after. */
  music_fills: Fill[];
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
const XF = 0.06; // crossfade at every join of a fill, seconds

/** Range the shift may take so the music still covers the whole (trimmed) video. */
export function offsetRange(c: Clip, p: Pick<Plan, 'trim_start' | 'trim_end'>): [number, number] {
  return [r3(-c.music.pre - p.trim_start), r3(c.music.post + p.trim_end)];
}

/** Music time heard at output time t (0 = first frame of the edited video), before fills. */
export function musicAt(p: Plan, t: number): number {
  return p.trim_start + p.offset + t;
}

/** Output time at which music time m is heard, or null if it's outside the edit. */
export function outputTimeOf(c: Clip, p: Plan, m: number): number | null {
  const t = m - p.trim_start - p.offset, D = c.R - p.trim_start - p.trim_end;
  return t >= 0 && t <= D ? t : null;
}

/** A stretch of music time a..b that plays the music from a + d instead. */
export interface Run { a: number; b: number; d: number }

/**
 * The fills as runs. A fill longer than the music available on its side is filled by repeating that music, in
 * pieces as long as what's available.
 */
export function fillRuns(c: Clip, p: Plan): Run[] {
  const lo = -c.music.pre, hi = c.R + c.music.post, out: Run[] = [];
  for (const f of p.music_fills) {
    const L = f.end - f.start, A = f.fill_from === 'before' ? Math.min(L, f.start - lo) : Math.min(L, hi - f.end);
    if (A < 0.05) continue;
    for (let k = 0, t = f.start; t < f.end - 1e-9; k++, t += A) {
      const d = f.fill_from === 'before' ? -(k + 1) * A : f.end - f.start - k * A;
      out.push({ a: t, b: Math.min(f.end, t + A), d });
    }
  }
  return out;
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

  // Fills: inside the captured music, sorted, merged; the side to copy from must have music.
  const lo2 = -c.music.pre, hi2 = c.R + c.music.post;
  const fills: Fill[] = [];
  const rawFills = (Array.isArray(raw.music_fills) ? raw.music_fills : [])
    .filter((f): f is Fill => !!f && typeof f.start === 'number' && typeof f.end === 'number' && isFinite(f.start) && isFinite(f.end))
    .map((f) => ({ start: r3(clamp(Math.min(f.start, f.end), lo2, hi2)), end: r3(clamp(Math.max(f.start, f.end), lo2, hi2)), fill_from: f.fill_from === 'after' ? 'after' : 'before' } as Fill))
    .filter((f) => f.end - f.start >= 0.05)
    .sort((x, y) => x.start - y.start);
  for (const f of rawFills) {
    const l = fills[fills.length - 1];
    if (l && f.start <= l.end + XF) { l.end = Math.max(l.end, f.end); continue; }
    fills.push(f);
  }
  for (const f of fills) {
    const L = f.end - f.start, before = f.start - lo2, after = hi2 - f.end;
    const have = f.fill_from === 'before' ? before : after, other = f.fill_from === 'before' ? after : before;
    if (have >= L) continue;
    if (other >= L) {
      notes.push(`Only ${r3(have)} s of music ${f.fill_from} ${f.start}..${f.end}; filling from ${f.fill_from === 'before' ? 'after' : 'before'} instead.`);
      f.fill_from = f.fill_from === 'before' ? 'after' : 'before';
    } else if (Math.max(have, other) >= 0.5) {
      if (other > have) f.fill_from = f.fill_from === 'before' ? 'after' : 'before';
      notes.push(`Only ${r3(Math.max(have, other))} s of music next to ${f.start}..${f.end} (${r3(L)} s long); it is repeated to fill the gap, which may sound loopy.`);
    } else notes.push(`No music next to ${f.start}..${f.end} to fill it with; this fill is ignored. Trim that part of the video away instead.`);
  }
  for (const f of fills) {
    const src = f.fill_from === 'before' ? [f.start - (f.end - f.start), f.start] : [f.end, 2 * f.end - f.start];
    if (fills.some((g) => g !== f && g.start < src[1] && g.end > src[0])) notes.push(`The music copied into ${f.start}..${f.end} overlaps another fill, so part of what you're removing may be heard. Fill from the other side.`);
  }

  const e = (raw.effects ?? {}) as Partial<Effects>;
  const D = c.R - ts - te;
  const effects: Effects = {
    reverb: r3(clamp(num(e.reverb, 0), 0, 1)),
    lofi: r3(clamp(num(e.lofi, 0), 0, 1)),
    fade_in: r3(clamp(num(e.fade_in, 0), 0, D / 2)),
    fade_out: r3(clamp(num(e.fade_out, 0), 0, D / 2)),
  };
  const plan: Plan = { offset: r3(off), trim_start: r3(ts), trim_end: r3(te), switches, music_fills: fills, effects };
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
  return { offset: 0, trim_start: 0, trim_end: 0, switches: c.userSwitches.length ? c.userSwitches : [{ at: 0 }], music_fills: [], effects: { ...NO_EFFECTS } };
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

  // Which music each output sample plays: straight through, except inside fills. Every change of source fades over
  // XF from the source before it (continuing) to the new one; a fill's first fade ends where the bad part starts.
  const m0 = p.trim_start + p.offset, xf = Math.round(XF * sr), base = m.idx(m0);
  const changes: { j: number; d: number }[] = [{ j: -Infinity, d: 0 }];
  for (const r of fillRuns(c, p)) {
    const last = changes[changes.length - 1], d = Math.round(r.d * sr), at = m.idx(r.a);
    changes.push({ j: last.d === 0 && last.j < at ? at - xf : at, d });
    changes.push({ j: m.idx(r.b), d: 0 });
  }
  const segs = changes.filter((x, i) => i === changes.length - 1 || changes[i + 1].j > x.j);
  let si = 0;
  const sample = (j: number, s: number, ch: number) => (j >= 0 && j < m.length ? m.ch[s * 2 + ch][j] : 0);

  for (let i = 0; i < n; i++) {
    const t = p.trim_start + i / sr;
    while (next < p.switches.length && p.switches[next].at <= t) {
      const st = stateAt(p.switches, p.switches[next].at);
      STEMS.forEach((k, s) => (target[s] = st[k] ? 1 : 0));
      next++;
    }
    const j = base + i;
    while (si + 1 < segs.length && j >= segs[si + 1].j) si++;
    const cur = segs[si].d, prev = si > 0 && j - segs[si].j < xf ? segs[si - 1].d : null;
    const w = prev === null ? 1 : (j - segs[si].j) / xf;
    let l = 0, r = 0;
    for (let s = 0; s < 4; s++) {
      if (g[s] !== target[s]) g[s] += Math.sign(target[s] - g[s]) * Math.min(1 / ramp, Math.abs(target[s] - g[s]));
      if (!g[s]) continue;
      let sl = sample(j + cur, s, 0), sr2 = sample(j + cur, s, 1);
      if (prev !== null) { sl = sl * w + sample(j + prev, s, 0) * (1 - w); sr2 = sr2 * w + sample(j + prev, s, 1) * (1 - w); }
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

/** What an edit does, in numbers: how video moments line up with beats, what plays when, fills and effects. */
export function report(c: Clip, p: Plan) {
  const D = c.R - p.trim_start - p.trim_end;
  const toVideo = (m: number) => { const t = outputTimeOf(c, p, m); return t === null ? null : r3(p.trim_start + t); };
  const runs = fillRuns(c, p), inRun = (m: number) => runs.some((r) => m >= r.a && m < r.b);
  // Beats heard: the song's own beats outside fills, plus the copied beats inside them.
  const heard = [...c.analysis.beats.filter((b) => !inRun(b.t)),
    ...runs.flatMap((r) => c.analysis.beats.filter((b) => b.t >= r.a + r.d && b.t < r.b + r.d).map((b) => ({ t: b.t - r.d, s: b.s })))];
  const beatsOut = heard.map((b) => ({ t: toVideo(b.t), s: b.s })).filter((b): b is { t: number; s: number } => b.t !== null);
  const events = [...c.cuts.map((t) => ({ t, kind: 'cut' })), ...topMotion(c, 6).map((t) => ({ t, kind: 'motion peak' }))]
    .filter((e) => e.t >= p.trim_start && e.t <= c.R - p.trim_end)
    .sort((a, b) => a.t - b.t)
    .map((e) => {
      let best: { t: number; s: number } | null = null;
      for (const b of beatsOut) if (!best || Math.abs(b.t - e.t) < Math.abs(best.t - e.t)) best = b;
      return { video_time: r3(e.t), kind: e.kind, nearest_beat: best ? best.t : null, beat_strength: best?.s ?? null, off_by_ms: best ? Math.round((best.t - e.t) * 1000) : null };
    });
  const vocalsHeard = c.analysis.vocals // (singing copied into fills is not listed)
    .map(([s, e]) => [toVideo(Math.max(s, p.trim_start + p.offset)), toVideo(e)])
    .filter(([s, e]) => s !== null || e !== null);
  const musicEnd = musicAt(p, D);
  return {
    final_length: r3(D),
    video_used: [p.trim_start, r3(c.R - p.trim_end)],
    music_used: [r3(p.trim_start + p.offset), r3(musicEnd)],
    video_moments_vs_beats: events,
    singing_in_video_time: vocalsHeard,
    music_fills: p.music_fills.map((f) => ({ replaced: [f.start, f.end], copied_from: f.fill_from === 'before' ? [r3(2 * f.start - f.end), f.start] : [f.end, r3(2 * f.end - f.start)], joins_at_video_time: [toVideo(f.start), toVideo(f.end)] })),
    dropouts_still_heard: c.analysis.dropouts.filter(([a]) => toVideo(a) !== null && !inRun(a)).map(([a, b]) => ({ music: [a, b], video_time: toVideo(a) })),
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
