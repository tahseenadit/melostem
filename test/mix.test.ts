import { describe, expect, it } from 'vitest';
import { encodeWav, joinChunks, mixTracks, prepareVoice } from '../src/mix/mix';

const tr = (v: number[]) => ({ l: Float32Array.from(v), r: Float32Array.from(v.map((x) => -x)) });

describe('mix', () => {
  it('joins chunks in order', () => {
    const t = joinChunks([tr([1, 2]), tr([3])]);
    expect([...t.l]).toEqual([1, 2, 3]); expect([...t.r]).toEqual([-1, -2, -3]);
  });

  it('adds the input at its shift, with gains, as long as whatever plays last', () => {
    const m = mixTracks(tr([0.1, 0.1, 0.1]), tr([0.2, 0.2]), { musicGain: 1, inputGain: 0.5, inputShift: 2 }, 1);
    expect([...m.l].map((x) => +x.toFixed(3))).toEqual([0.1, 0.1, 0.2, 0.1]);
  });

  it('starts sooner when the input is moved before the music', () => {
    const m = mixTracks(tr([0.1, 0.1]), tr([0.2]), { musicGain: 1, inputGain: 1, inputShift: -1 }, 1);
    expect([...m.l].map((x) => +x.toFixed(3))).toEqual([0.2, 0.1, 0.1]);
  });

  it('works with only one track, and scales down a mix that would clip', () => {
    expect([...mixTracks(null, tr([0.3]), { musicGain: 1, inputGain: 1, inputShift: 0 }, 1).l].map((x) => +x.toFixed(3))).toEqual([0.3]);
    const m = mixTracks(tr([0.8, 0.4]), tr([0.8, 0]), { musicGain: 1, inputGain: 1, inputShift: 0 }, 1);
    expect(Math.max(...m.l)).toBeCloseTo(0.99); expect(m.l[1] / m.l[0]).toBeCloseTo(0.25);
  });

  it('writes a valid 16-bit stereo WAV', async () => {
    const b = encodeWav(tr([0, 0.5, -1]), 44100), v = new DataView(await b.arrayBuffer());
    expect(b.size).toBe(44 + 3 * 4);
    expect(v.getUint32(24, true)).toBe(44100); expect(v.getUint16(22, true)).toBe(2);
    expect(v.getInt16(44 + 4, true)).toBe(Math.round(0.5 * 32767)); expect(v.getInt16(44 + 10, true)).toBe(32767); // right of -1 is +1
  });
});

describe('prepareVoice', () => {
  it('keeps one channel (the louder) on both sides and raises it to a good level, within a limit', () => {
    const v = prepareVoice({ l: Float32Array.from([0.01, -0.02]), r: Float32Array.from([0.1, -0.2]) });
    expect([...v.l].map((x) => +x.toFixed(3))).toEqual([0.445, -0.89]); expect([...v.r]).toEqual([...v.l]);
    const quiet = prepareVoice({ l: Float32Array.from([0.001]), r: Float32Array.from([0]) });
    expect(quiet.l[0]).toBeCloseTo(0.008); // capped at 8x
  });
});
