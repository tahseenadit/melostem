import { describe, expect, it } from 'vitest';
import { BINS, FRAMES, SEGMENT, spectrogram } from '../src/ai/demucs-dsp';
import { FileStreamer, Streamer } from '../src/ai/streamer';

/** A fake "model" that puts the whole mix into the vocals stem: the stream must come out intact. */
const identity = async (l: Float32Array, r: Float32Array) => {
  const x = new Float32Array(4 * 4 * BINS * FRAMES);
  x.set(spectrogram(l, r), 3 * 4 * BINS * FRAMES);
  return { x, xt: new Float32Array(4 * 2 * SEGMENT) };
};

describe('Streamer', () => {
  it('emits contiguous blocks that reproduce the input stream (slices + crossfades are seamless)', async () => {
    const hop = 44100, blocks: Float32Array[][] = [], lags: number[] = [];
    const s = new Streamer(identity, (d, _ms, lag) => { blocks.push(d); lags.push(lag); }, () => {}, hop, 22050);
    s.running = true;
    const sig = (n: number) => 0.4 * Math.sin(2 * Math.PI * 233 * n / 44100) + 0.2 * Math.sin(2 * Math.PI * 1777 * n / 44100);
    const total = 44100 * 5;
    for (let n = 0; n < total; n += 4096) {
      const len = Math.min(4096, total - n), l = new Float32Array(len), r = new Float32Array(len);
      for (let i = 0; i < len; i++) { l[i] = sig(n + i); r[i] = -sig(n + i); }
      await s.push(l, r);
    }
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    let err = 0;
    blocks.forEach((b, k) => {
      for (let i = 0; i < hop; i++) {
        const n = k * hop + i;
        err = Math.max(err, Math.abs(b[6][i] - sig(n)), Math.abs(b[7][i] + sig(n))); // vocals L/R
        err = Math.max(err, Math.abs(b[0][i])); // drums stay silent
      }
    });
    expect(err).toBeLessThan(1e-3);
    // each block is handed out once step + margin of audio after its first sample has been heard (within one 4096-sample chunk)
    for (const lag of lags) { expect(lag).toBeGreaterThanOrEqual(hop + 22050); expect(lag).toBeLessThan(hop + 22050 + 4096); }
  }, 60000);
});

describe('FileStreamer', () => {
  const sig = (n: number) => 0.4 * Math.sin(2 * Math.PI * 233 * n / 44100) + 0.2 * Math.sin(2 * Math.PI * 1777 * n / 44100);
  const total = 44100 * 9 + 1234; // not a whole number of blocks: the last one is cut short
  const L = new Float32Array(total).map((_, n) => sig(n)), R = L.map((v) => -v);

  it('separates a whole file block by block from any position, seamlessly, up to its exact end', async () => {
    const f = new FileStreamer(identity, L, R, 44100 * 2);
    const start = 44100 * 3 + 500; // as after a seek
    let err = 0, n = start;
    while (n < total) {
      const b = await f.block(n);
      expect(b).toHaveLength(8);
      for (let i = 0; i < b[0].length; i++) {
        err = Math.max(err, Math.abs(b[6][i] - sig(n + i)), Math.abs(b[7][i] + sig(n + i)), Math.abs(b[0][i]));
      }
      n += b[0].length;
    }
    expect(n).toBe(total);
    expect(err).toBeLessThan(1e-3);
  }, 60000);
});

describe('Streamer restart', () => {
  it('drops a block whose separation was still running when the stream was reset', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async (l: Float32Array, r: Float32Array) => { await gate; return identity(l, r); };
    const blocks: Float32Array[][] = [];
    const s = new Streamer(slow, (d) => blocks.push(d), () => {}, 22050, 22050);
    s.running = true;
    const pending = s.push(new Float32Array(44100), new Float32Array(44100)); // enough for one block: separation starts
    s.reset();
    release(); await pending;
    expect(blocks).toHaveLength(0);
  }, 60000);
});

describe('Streamer step change', () => {
  it('switches to a longer step mid-stream without skipping or repeating any audio', async () => {
    const sig = (n: number) => 0.4 * Math.sin(2 * Math.PI * 233 * n / 44100) + 0.2 * Math.sin(2 * Math.PI * 1777 * n / 44100);
    const blocks: Float32Array[][] = [];
    const s = new Streamer(identity, (d) => blocks.push(d), () => {}, 22528, 22050);
    s.running = true;
    const total = 44100 * 6;
    for (let n = 0; n < total; n += 4096) {
      if (n >= 44100 * 2 && s.hop === 22528) s.setHop(44032);
      const len = Math.min(4096, total - n), l = new Float32Array(len), r = new Float32Array(len);
      for (let i = 0; i < len; i++) { l[i] = sig(n + i); r[i] = -sig(n + i); }
      await s.push(l, r);
    }
    expect(new Set(blocks.map((b) => b[0].length))).toEqual(new Set([22528, 44032]));
    let err = 0, n = 0;
    for (const b of blocks) {
      for (let i = 0; i < b[0].length; i++) err = Math.max(err, Math.abs(b[6][i] - sig(n + i)), Math.abs(b[7][i] + sig(n + i)));
      n += b[0].length;
    }
    expect(err).toBeLessThan(1e-3);
  }, 60000);
});
