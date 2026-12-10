/**
 * Chords from the BTC model on the melostem server (server/app.py). Each piece of the guitar part is halved to
 * 22050 Hz (what BTC was trained on), sent as 16-bit PCM, and the server answers with labelled segments. The server
 * keeps ~12 s of context per stream and smooths the labels, so the chord holds steady instead of flickering.
 */
import type { ChordDetector, ChordSegment } from './types';

/** BTC's sample rate. */
export const SERVER_RATE = 22050;
/** Where the chord server is: same origin by default (the server also serves the site), or VITE_CHORDS_URL. */
export const CHORDS_URL: string = (import.meta.env?.VITE_CHORDS_URL as string | undefined) ?? '';

interface ServerSegment { start: number; end: number; chord: ChordSegment['chord'] }

export class BtcServerDetector implements ChordDetector {
  readonly name = 'btc';
  /** Identifies this stream on the server; a new one for every reset. */
  private sid = '';
  private gen = 0;
  /** Next expected stream position (input samples) and its position at 22050 Hz. */
  private expect = -1;
  private pos22 = 0;
  /** An odd sample left over from the last piece when halving the rate. */
  private carry: number | null = null;

  constructor(private readonly base = CHORDS_URL, private readonly fetchFn: typeof fetch = (...a) => fetch(...a)) {
    this.reset();
  }

  async init() {
    const r = await this.fetchFn(`${this.base}/api/health`);
    if (!r.ok) throw new Error(`Chord server not reachable (${r.status})`);
  }

  reset() {
    this.sid = Math.random().toString(36).slice(2, 12);
    this.gen++;
    this.expect = -1; this.carry = null;
  }

  /** Input samples at `sampleRate` -> 22050 Hz. 44.1 kHz (the app's rate) averages pairs; other rates interpolate. */
  private resample(x: Float32Array, sampleRate: number): Float32Array {
    if (sampleRate === SERVER_RATE) return x;
    if (sampleRate === 2 * SERVER_RATE) {
      const src = this.carry === null ? x : Float32Array.of(this.carry, ...x);
      const n = src.length >> 1, out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = (src[2 * i] + src[2 * i + 1]) * 0.5;
      this.carry = src.length & 1 ? src[src.length - 1] : null;
      return out;
    }
    const ratio = sampleRate / SERVER_RATE, n = Math.floor(x.length / ratio), out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i * ratio, j = Math.floor(t), f = t - j;
      out[i] = x[j] * (1 - f) + (x[Math.min(j + 1, x.length - 1)] ?? 0) * f;
    }
    return out;
  }

  async push(samples: Float32Array, start: number, sampleRate: number): Promise<ChordSegment[]> {
    if (start !== this.expect) { // first piece of a stream, or a gap
      this.carry = null;
      this.pos22 = Math.round((start * SERVER_RATE) / sampleRate);
    }
    this.expect = start + samples.length;
    const startOfPiece = this.pos22;
    const y = this.resample(samples, sampleRate);
    this.pos22 += y.length;
    if (!y.length) return [];
    const pcm = new Int16Array(y.length);
    for (let i = 0; i < y.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(y[i] * 32767)));
    const r = await this.fetchFn(`${this.base}/api/chords?sid=${this.sid}&gen=${this.gen}&start=${startOfPiece}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: pcm.buffer,
    });
    if (!r.ok) throw new Error(`Chord server error ${r.status}`);
    const { segments } = (await r.json()) as { segments: ServerSegment[] };
    const k = sampleRate / SERVER_RATE;
    return segments.map((s) => ({ start: Math.round(s.start * k), end: Math.round(s.end * k), chord: s.chord }));
  }
}
