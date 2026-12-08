import { describe, expect, it } from 'vitest';
import { BINS, FRAMES, SEGMENT, SpecCache, istftRegion, spectrogram, stemRegionPair } from '../src/ai/demucs-dsp';

describe('demucs STFT round trip', () => {
  it('reconstructs the input through spectrogram -> iSTFT in the segment interior', () => {
    const l = new Float32Array(SEGMENT), r = new Float32Array(SEGMENT);
    for (let i = 0; i < SEGMENT; i++) {
      const t = i / 44100;
      l[i] = 0.5 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 3150 * t);
      r[i] = 0.4 * Math.sin(2 * Math.PI * 330 * t + 1);
    }
    const mag = spectrogram(l, r);
    expect(mag.length).toBe(4 * BINS * FRAMES);
    // treat the spectrogram as a single "stem" with model layout [stems=4, 4, BINS, FRAMES]
    const x = new Float32Array(4 * 4 * BINS * FRAMES);
    x.set(mag, 3 * 4 * BINS * FRAMES); // put it in stem 3 (vocals)
    const a = 200000, b = 220000;
    const outL = istftRegion(x, 3, 0, a, b), outR = istftRegion(x, 3, 1, a, b);
    let err = 0;
    for (let i = 0; i < b - a; i++) err = Math.max(err, Math.abs(outL[i] - l[a + i]), Math.abs(outR[i] - r[a + i]));
    expect(err).toBeLessThan(1e-4);
  });
});

describe('faster DSP', () => {
  const rand = (n: number, seed: number) => { let s = seed; return new Float32Array(n).map(() => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5); };

  it('reuses spectrogram frames across overlapping windows without changing the result', () => {
    const hop = 22 * 1024, sig = rand(SEGMENT + 3 * hop, 7), sigR = rand(SEGMENT + 3 * hop, 11);
    const cache = new SpecCache();
    for (let k = 0; k < 4; k++) {
      const s0 = k * hop, l = sig.slice(s0, s0 + SEGMENT), r = sigR.slice(s0, s0 + SEGMENT);
      const fresh = spectrogram(l, r), cached = spectrogram(l, r, cache, s0);
      let err = 0; for (let i = 0; i < fresh.length; i++) err = Math.max(err, Math.abs(fresh[i] - cached[i]));
      expect(err).toBe(0);
    }
    expect(cache.hits).toBeGreaterThan(3 * 300); // nearly every frame after the first window comes from the cache
  });

  it('pairs both channels into one inverse FFT with the same result as one channel at a time', () => {
    const x = rand(4 * 4 * BINS * FRAMES, 3), xt = rand(4 * 2 * SEGMENT, 5);
    const a = 150000, b = 150000 + 22050 + 2048;
    for (const s of [0, 3]) {
      const [L, R] = stemRegionPair(x, xt, s, a, b);
      const l = istftRegion(x, s, 0, a, b), r = istftRegion(x, s, 1, a, b);
      let err = 0;
      for (let i = 0; i < b - a; i++) {
        err = Math.max(err, Math.abs(L[i] - (l[i] + xt[(s * 2) * SEGMENT + a + i])), Math.abs(R[i] - (r[i] + xt[(s * 2 + 1) * SEGMENT + a + i])));
      }
      expect(err).toBeLessThan(1e-5);
    }
  });
});
