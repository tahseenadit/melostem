import { describe, it, expect } from 'vitest';
import { analyse } from '../src/edit/analysis';

describe('music analysis', () => {
  it('finds beats, tempo and vocal stretches', () => {
    const sr = 44100, n = sr * 6;
    const ch = Array.from({ length: 8 }, () => new Float32Array(n));
    for (let b = 0.25; b < 6; b += 0.5) { // drum hits every 0.5 s => 120 BPM
      const s = Math.round(b * sr);
      for (let i = 0; i < 2000; i++) { const v = Math.sin(i / 3) * Math.exp(-i / 400) * 0.8; ch[0][s + i] = v; ch[1][s + i] = v; }
    }
    for (let i = Math.round(1 * sr); i < 3 * sr; i++) { const v = 0.3 * Math.sin(2 * Math.PI * 220 * i / sr); ch[6][i] = v; ch[7][i] = v; }
    const m = analyse(ch, sr, -1); // timeline starts at -1 s (lead-in)
    const drumBeats = m.beats.filter((x) => x.s > 0.3).map((x) => x.t);
    expect(drumBeats.length).toBeGreaterThanOrEqual(10);
    for (const t of drumBeats) expect(Math.abs(((t + 1 - 0.25) / 0.5) - Math.round((t + 1 - 0.25) / 0.5))).toBeLessThan(0.05);
    expect(m.bpm).toBeGreaterThan(115); expect(m.bpm).toBeLessThan(125);
    expect(m.vocals.length).toBe(1);
    expect(m.vocals[0][0]).toBeCloseTo(0, 1); expect(m.vocals[0][1]).toBeCloseTo(2, 1);
  });
});
