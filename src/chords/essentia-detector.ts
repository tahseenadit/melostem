/**
 * Live chord detection with Essentia.js (WebAssembly): HPCP chroma per frame, then Essentia's ChordsDetection
 * (major/minor templates over a sliding window), then a power-chord check on the same window (see labels.ts).
 *
 * Frames are laid on a fixed grid of the stream: frame k covers [k*HOP, k*HOP + FRAME). Its chord is reported for
 * [center - HOP/2, center + HOP/2). Because the separated audio reaches us before it plays, the window can look
 * both back and ahead of each frame; frames near the newest audio are labelled with what is known so far and
 * labelled again once the next piece arrives.
 */
import type { ChordDetector, ChordSegment } from './types';
import { chromaFromA, refineChord } from './labels';

/** Analysis frame and hop at 44.1 kHz (~186 ms and ~93 ms). Long frames resolve low guitar notes (E2 = 82 Hz). */
export const FRAME = 8192;
export const HOP = 4096;
/** Seconds of chroma averaged for each chord. Shorter follows fast riffs, longer is steadier. */
export const WINDOW = 1;
/** Below this RMS (about -45 dBFS) the guitar part counts as silent: no chord. */
const QUIET = 0.0056;
/** ChordsDetection's strength (template correlation) under this means no clear chord. */
const MIN_STRENGTH = 0.45;
/** Frames of history kept to look back over. */
const KEEP = 64;

/** The slice of the Essentia.js API used here. */
/* eslint-disable @typescript-eslint/no-explicit-any */
interface Vec { delete(): void; size(): number; get(i: number): any; push_back(v: any): void }
export interface EssentiaLike {
  arrayToVector(a: Float32Array): Vec;
  vectorToArray(v: Vec): Float32Array;
  Windowing(frame: Vec, normalized?: boolean, size?: number, type?: string): { frame: Vec };
  Spectrum(frame: Vec, size?: number): { spectrum: Vec };
  SpectralPeaks(spectrum: Vec, magnitudeThreshold?: number, maxFrequency?: number, maxPeaks?: number, minFrequency?: number, orderBy?: string, sampleRate?: number): { frequencies: Vec; magnitudes: Vec };
  HPCP(frequencies: Vec, magnitudes: Vec, bandPreset?: boolean, bandSplitFrequency?: number, harmonics?: number, maxFrequency?: number, maxShifted?: boolean, minFrequency?: number, nonLinear?: boolean, normalized?: string, referenceFrequency?: number, sampleRate?: number, size?: number, weightType?: string, windowSize?: number): { hpcp: Vec };
  ChordsDetection(pcp: Vec, hopSize?: number, sampleRate?: number, windowSize?: number): { chords: Vec; strength: Vec };
}
export interface EssentiaModule { VectorVectorFloat: new () => Vec }

/** Load Essentia.js (about 2.5 MB of JavaScript with the wasm inside); only the chord worker pays for it. */
export async function loadEssentia(): Promise<{ essentia: EssentiaLike; wasm: EssentiaModule }> {
  const [{ EssentiaWASM }, core] = await Promise.all([
    import('essentia.js/dist/essentia-wasm.es.js') as Promise<{ EssentiaWASM: EssentiaModule }>,
    import('essentia.js/dist/essentia.js-core.es.js') as Promise<{ default: new (w: EssentiaModule) => EssentiaLike }>,
  ]);
  return { essentia: new core.default(EssentiaWASM), wasm: EssentiaWASM };
}

interface Frame { k: number; hpcp: Float32Array; rms: number }

export class EssentiaChordDetector implements ChordDetector {
  readonly name = 'essentia';
  private e?: EssentiaLike;
  private wasm?: EssentiaModule;
  private buf = new Float32Array(0);
  /** Stream position of buf[0]. */
  private bufStart = 0;
  /** Next frame index to compute. */
  private nextK = 0;
  private frames: Frame[] = [];

  constructor(private readonly loader = loadEssentia) {}

  async init() { const { essentia, wasm } = await this.loader(); this.e = essentia; this.wasm = wasm; }

  reset() { this.buf = new Float32Array(0); this.bufStart = 0; this.nextK = 0; this.frames = []; }

  push(samples: Float32Array, start: number, sampleRate: number): ChordSegment[] {
    if (!this.e) throw new Error('Chord detector not loaded');
    const end = this.bufStart + this.buf.length;
    if (start !== end) { // first piece, or a gap: start the grid over at this piece
      this.reset(); this.bufStart = start; this.nextK = Math.ceil(start / HOP);
    }
    const nb = new Float32Array(this.buf.length + samples.length);
    nb.set(this.buf); nb.set(samples, this.buf.length); this.buf = nb;

    const firstNew = this.frames.length;
    for (;;) {
      const s = this.nextK * HOP - this.bufStart;
      if (s + FRAME > this.buf.length) break;
      this.frames.push(this.analyseFrame(this.buf.subarray(s, s + FRAME), sampleRate));
      this.nextK++;
    }
    const added = this.frames.length - firstNew;
    // Drop audio no future frame needs, and old frames no window reaches.
    const keepFrom = this.nextK * HOP - this.bufStart;
    if (keepFrom > 0) { this.buf = this.buf.slice(keepFrom); this.bufStart += keepFrom; }
    if (!added) return [];
    const half = Math.max(1, Math.round((WINDOW * sampleRate) / HOP / 2));
    // Every frame within half a window of the new ones now has a different window: label those again.
    const from = Math.max(0, this.frames.length - added - half);
    const out = this.label(from, half, sampleRate);
    if (this.frames.length > KEEP) this.frames.splice(0, this.frames.length - KEEP);
    return out;
  }

  private analyseFrame(x: Float32Array, sampleRate: number): Frame {
    const e = this.e!;
    let sq = 0; for (let i = 0; i < x.length; i++) sq += x[i] * x[i];
    const rms = Math.sqrt(sq / x.length);
    const k = this.nextK;
    if (rms < QUIET) return { k, hpcp: new Float32Array(12), rms };
    const v = e.arrayToVector(x);
    const w = e.Windowing(v, true, FRAME, 'blackmanharris62').frame;
    const sp = e.Spectrum(w, FRAME).spectrum;
    const pk = e.SpectralPeaks(sp, 1e-5, 5000, 100, 40, 'magnitude', sampleRate);
    // Fundamentals only (harmonics 0) and no band preset: on distorted guitar this keeps the harmonic "thirds"
    // of a power chord out of the chroma, so power chords and triads stay apart (see test/chords.test.ts).
    const h = e.HPCP(pk.frequencies, pk.magnitudes, false, 500, 0, 5000, false, 40, false, 'unitMax', 440, sampleRate, 12, 'cosine', 1).hpcp;
    const hpcp = e.vectorToArray(h);
    for (const o of [v, w, sp, pk.frequencies, pk.magnitudes, h]) o.delete(); // wasm memory is not garbage collected
    return { k, hpcp, rms };
  }

  /** Label frames[from..] with ChordsDetection over a centred window, then refine power chords. */
  private label(from: number, half: number, sampleRate: number): ChordSegment[] {
    const e = this.e!, fs = this.frames;
    const lo = Math.max(0, from - half);
    const vv = new this.wasm!.VectorVectorFloat();
    const tmp: Vec[] = [];
    for (let i = lo; i < fs.length; i++) { const v = e.arrayToVector(fs[i].hpcp); vv.push_back(v); tmp.push(v); }
    const r = e.ChordsDetection(vv, HOP, sampleRate, WINDOW);
    const strength = e.vectorToArray(r.strength);
    const names: string[] = []; for (let i = 0; i < r.chords.size(); i++) names.push(r.chords.get(i));
    for (const o of [...tmp, vv, r.chords, r.strength]) o.delete();

    const out: ChordSegment[] = [];
    for (let i = from; i < fs.length; i++) {
      const f = fs[i], c = f.k * HOP + FRAME / 2;
      const seg: ChordSegment = { start: c - HOP / 2, end: c + HOP / 2, chord: null };
      // The same centred window ChordsDetection averaged, for loudness and the power-chord check.
      const a = Math.max(0, i - half), b = Math.min(fs.length, i + half + 1);
      const avg = new Float32Array(12); let rms = 0;
      for (let j = a; j < b; j++) { rms += fs[j].rms; for (let p = 0; p < 12; p++) avg[p] += fs[j].hpcp[p]; }
      rms /= b - a;
      const st = strength[i - lo];
      if (rms >= QUIET && st >= MIN_STRENGTH) seg.chord = refineChord(names[i - lo], chromaFromA(avg), st);
      out.push(seg);
    }
    return out;
  }
}
