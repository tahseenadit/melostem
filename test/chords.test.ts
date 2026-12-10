import { describe, it, expect } from 'vitest';
import { BtcServerDetector, SERVER_RATE } from '../src/chords/btc-server-detector';
import { ChordTimeline } from '../src/chords/timeline';

const E5 = { name: 'E5', root: 4, quality: 'power' as const, confidence: 0.9 };

/** A fake chord server that records what it gets and labels every piece E5. */
function fakeServer() {
  const calls: { url: string; samples: Int16Array }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/health')) return new Response('{"ok":true}');
    const samples = new Int16Array(init!.body as ArrayBuffer);
    calls.push({ url, samples });
    const start = +new URL(url, 'http://x').searchParams.get('start')!;
    return new Response(JSON.stringify({ segments: [{ start, end: start + samples.length, chord: E5 }] }));
  }) as typeof fetch;
  return { calls, fetchFn };
}

describe('BTC server detector', () => {
  it('halves the rate, keeps positions continuous across odd pieces, and maps segments back', async () => {
    const { calls, fetchFn } = fakeServer();
    const det = new BtcServerDetector('', fetchFn);
    await det.init();
    const a = new Float32Array(5).fill(0.5), b = new Float32Array(7).fill(-0.5);
    const s1 = await det.push(a, 1000, 44100);
    const s2 = await det.push(b, 1005, 44100);
    const q = (i: number) => new URL(calls[i].url, 'http://x').searchParams;
    expect(+q(0).get('start')!).toBe(500);
    expect(calls[0].samples.length).toBe(2); // 5 samples -> 2, one carried over
    expect(+q(1).get('start')!).toBe(502);
    expect(calls[1].samples.length).toBe(4); // carry + 7 = 8 -> 4
    expect(calls[1].samples[0]).toBe(0); // the carried 0.5 averaged with -0.5
    expect(Math.abs(calls[0].samples[0] - 16384)).toBeLessThanOrEqual(1);
    expect(s1[0]).toMatchObject({ start: 1000, end: 1004, chord: E5 });
    expect(s2[0].start).toBe(1004);
    expect(q(0).get('sid')).toBe(q(1).get('sid'));
  });

  it('starts a new server stream on reset and after a gap', async () => {
    const { calls, fetchFn } = fakeServer();
    const det = new BtcServerDetector('', fetchFn);
    await det.push(new Float32Array(4), 0, 44100);
    det.reset();
    await det.push(new Float32Array(4), 0, 44100);
    await det.push(new Float32Array(4), 100, 44100); // gap
    const p = calls.map((c) => new URL(c.url, 'http://x').searchParams);
    expect(p[1].get('sid')).not.toBe(p[0].get('sid'));
    expect(+p[2].get('start')!).toBe(50);
    expect(SERVER_RATE).toBe(22050);
  });

  it('fails loudly when the server answers with an error', async () => {
    const det = new BtcServerDetector('', (async () => new Response('no', { status: 503 })) as typeof fetch);
    await expect(det.init()).rejects.toThrow(/503/);
    await expect(det.push(new Float32Array(4), 0, 44100)).rejects.toThrow(/503/);
  });
});

describe('chord timeline', () => {
  it('returns the newest label for a position and forgets other streams', () => {
    const tl = new ChordTimeline();
    const A = { name: 'A5', root: 9, quality: 'power' as const, confidence: 1 };
    tl.add(1, [{ start: 0, end: 100, chord: E5 }]);
    expect(tl.at(1, 50)?.name).toBe('E5');
    tl.add(1, [{ start: 0, end: 100, chord: A }]);
    expect(tl.at(1, 50)?.name).toBe('A5');
    expect(tl.at(1, 150)).toBeUndefined();
    tl.add(2, [{ start: 0, end: 100, chord: E5 }]);
    expect(tl.at(1, 50)).toBeUndefined();
  });
});
