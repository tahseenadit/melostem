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
  it('maps output time to music time across cuts', () => {
    const c = fakeClip();
    const { plan } = validate(c, { offset: 0.5, trim_start: 1, trim_end: 0, music_cuts: [[4, 6]] });
    expect(musicAt(plan, 0)).toBeCloseTo(1.5);
    expect(musicAt(plan, 2)).toBeCloseTo(3.5);
    expect(musicAt(plan, 3)).toBeCloseTo(6.5);     // 4..6 skipped
    expect(outputTimeOf(c, plan, 5)).toBeNull();   // inside the cut
    expect(outputTimeOf(c, plan, 7)).toBeCloseTo(3.5);
  });
  it('mixes the music after a cut and warns when it runs out', () => {
    const c = fakeClip();
    const { plan, notes } = validate(c, { offset: 0, trim_start: 0, trim_end: 0, music_cuts: [[2, 7]] });
    expect(notes.join(' ')).toMatch(/runs out/);
    const [L] = mix(c, plan);
    expect(L[1000]).toBeCloseTo(1, 2);   // t=1 -> music 1
    expect(L[3000]).toBeCloseTo(8, 2);   // t=3 -> music 3+5 = 8 (after the 30 ms crossfade)
    expect(L[9500]).toBe(0);             // past the captured tail: silence
  });
  it('clamps effects and offsets', () => {
    const c = fakeClip();
    const { plan } = validate(c, { offset: 9, effects: { reverb: 2, lofi: -1, fade_in: 0.3, fade_out: 99 } } as never);
    expect(plan.offset).toBe(3);
    expect(plan.effects).toEqual({ reverb: 1, lofi: 0, fade_in: 0.3, fade_out: 5 });
  });
});
