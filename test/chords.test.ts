import { describe, it, expect, beforeAll } from 'vitest';
import { EssentiaChordDetector, HOP } from '../src/chords/essentia-detector';
import { parseChord, refineChord } from '../src/chords/labels';
import { ChordTimeline } from '../src/chords/timeline';

const SR = 44100;
const midi = (m: number) => 440 * 2 ** ((m - 69) / 12);
/** A distorted guitar-like chord: sawtooth notes through tanh. */
function strum(notes: number[], sec: number, drive = 4): Float32Array {
  const n = Math.round(sec * SR), x = new Float32Array(n);
  notes.forEach((m, j) => {
    const f = midi(m) * (1 + 0.002 * (j - 1));
    for (let k = 1; k <= 20 && f * k < 10000; k++) {
      const w = (2 * Math.PI * f * k) / SR, a = 0.1 / k;
      for (let i = 0; i < n; i++) x[i] += a * Math.sin(w * i);
    }
  });
  for (let i = 0; i < n; i++) x[i] = Math.tanh(drive * x[i]) * 0.3;
  return x;
}

describe('chord labels', () => {
  it('parses Essentia chord names', () => {
    expect(parseChord('C')).toEqual({ root: 0, minor: false });
    expect(parseChord('F#m')).toEqual({ root: 6, minor: true });
    expect(parseChord('Bb')).toEqual({ root: 10, minor: false });
    expect(parseChord('N')).toBeNull();
  });
  it('calls a root and fifth with no third a power chord', () => {
    const c = new Float32Array(12); c[4] = 1; c[11] = 0.6; c[8] = 0.05;
    expect(refineChord('E', c, 0.8)?.name).toBe('E5');
    c[8] = 0.5;
    expect(refineChord('E', c, 0.8)?.name).toBe('E');
  });
});

describe('Essentia chord detector', () => {
  const det = new EssentiaChordDetector();
  beforeAll(() => det.init(), 30_000);

  /** Feed a sequence of chords in 0.5 s pieces (like the live stream) and return the label heard at mid-chord. */
  function run(chords: number[][], sec = 2): (string | null)[] {
    det.reset();
    const audio = chords.map((c) => strum(c, sec));
    const all = new Float32Array(audio.reduce((n, a) => n + a.length, 0));
    let o = 0; for (const a of audio) { all.set(a, o); o += a.length; }
    const tl = new ChordTimeline();
    const piece = SR / 2;
    for (let s = 0; s < all.length; s += piece) tl.add(0, det.push(all.slice(s, s + piece), s, SR));
    return chords.map((_, i) => tl.at(0, Math.round((i + 0.5) * sec * SR))?.name ?? null);
  }

  it('finds power chords in distorted guitar', () => {
    expect(run([[40, 47, 52], [45, 52, 57], [43, 50, 55], [47, 54, 59]])).toEqual(['E5', 'A5', 'G5', 'B5']);
  }, 30_000);

  it('finds major and minor chords', () => {
    expect(run([[48, 52, 55, 60, 64], [45, 52, 57, 60, 64], [43, 47, 50, 55, 59, 67], [40, 47, 52, 55, 59, 64]], 2))
      .toEqual(['C', 'Am', 'G', 'Em']);
  }, 30_000);

  it('shows no chord in silence and labels on the frame grid', () => {
    det.reset();
    const segs = det.push(new Float32Array(SR * 2), 0, SR);
    expect(segs.length).toBeGreaterThan(0);
    expect(segs.every((s) => s.chord === null)).toBe(true);
    expect(segs[1].start - segs[0].start).toBe(HOP);
  }, 30_000);
});

describe('chord timeline', () => {
  it('returns the newest label for a position and forgets other streams', () => {
    const tl = new ChordTimeline();
    const E = { name: 'E5', root: 4, quality: 'power' as const, confidence: 1 };
    const A = { name: 'A5', root: 9, quality: 'power' as const, confidence: 1 };
    tl.add(1, [{ start: 0, end: 100, chord: E }]);
    expect(tl.at(1, 50)?.name).toBe('E5');
    tl.add(1, [{ start: 0, end: 100, chord: A }]);
    expect(tl.at(1, 50)?.name).toBe('A5');
    expect(tl.at(1, 150)).toBeUndefined();
    tl.add(2, [{ start: 0, end: 100, chord: E }]);
    expect(tl.at(1, 50)).toBeUndefined();
  });
});
