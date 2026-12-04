import { describe, it, expect } from 'vitest';
import { musicAt, outputTimeOf, validate, mix, type Clip } from '../src/edit/plan';

// A clip whose "music" sample value equals its own music time, so the mix shows which music plays when.
function fakeClip(R = 10, pre = 3, post = 3, sr = 1000): Clip {
  const n = (pre + R + post) * sr, ch = Array.from({ length: 8 }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) ch[0][i] = i / sr - pre; // drums left only
  const music = { ch, pre, post, sr, R, length: n, idx: (t: number) => Math.round((t + pre) * sr) };
  return { R, music: music as unknown as Clip['music'], analysis: { beats: [], vocals: [], dropouts: [], changes: [] } as unknown as Clip['analysis'],
    segments: [{ r0: 0, r1: R, v0: 0, f0: 0 }], userSwitches: [{ at: 0 }], motion: [], cuts: [], origAudio: null };
}

describe('edit plan', () => {
  it('replaces an advert with the music just before it, keeping the timeline', () => {
    const c = fakeClip();
    const { plan, notes } = validate(c, { offset: 0, trim_start: 0, trim_end: 0, music_fills: [{ start: 4, end: 6, fill_from: 'before' }] });
    expect(notes).toEqual([]);
    expect(musicAt(plan, 7)).toBeCloseTo(7);
    expect(outputTimeOf(c, plan, 7)).toBeCloseTo(7);
    const [L] = mix(c, plan);
    expect(L[3000]).toBeCloseTo(3, 2);   // before: untouched
    expect(L[4500]).toBeCloseTo(2.5, 2); // inside: music from 2..4
    expect(L[5900]).toBeCloseTo(3.9, 2);
    expect(L[6500]).toBeCloseTo(6.5, 2); // after: the song resumes, nothing shifted
    expect(L[3999]).toBeCloseTo(2, 1);   // the crossfade has finished by the time the advert starts
  });
  it('fills from after when there is no music before, and repeats when neither side is long enough', () => {
    const c = fakeClip();
    const { plan, notes } = validate(c, { music_fills: [{ start: -2, end: 1, fill_from: 'before' }] } as never);
    expect(plan.music_fills[0].fill_from).toBe('after');
    expect(notes.join(' ')).toMatch(/instead/);
    const [L] = mix(c, plan);
    expect(L[500]).toBeCloseTo(3.5, 2);  // music 0.5 is copied from 1..4 -> 3.5
    const r = validate(c, { music_fills: [{ start: 1, end: 11, fill_from: 'before' }] } as never);
    expect(r.notes.join(' ')).toMatch(/repeated/);
    const [L2] = mix(c, r.plan);
    expect(L2[1500]).toBeCloseTo(-2.5, 1); // the 4 s before (−3..1), repeated: 1.5 -> -2.5
    expect(L2[5500]).toBeCloseTo(-2.5, 1);     // next repeat
  });
  it('clamps effects and offsets', () => {
    const c = fakeClip();
    const { plan } = validate(c, { offset: 9, effects: { reverb: 2, lofi: -1, fade_in: 0.3, fade_out: 99 } } as never);
    expect(plan.offset).toBe(3);
    expect(plan.effects).toEqual({ reverb: 1, lofi: 0, fade_in: 0.3, fade_out: 5 });
  });
});
