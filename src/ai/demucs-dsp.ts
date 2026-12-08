/**
 * Pre- and post-processing for HT-Demucs, reproducing demucs' HTDemucs._spec / _magnitude
 * and _mask / _ispec (complex-as-channels) so the ONNX graph sees exactly what PyTorch would.
 */
import { FFT, hann } from '../dsp/fft';

export const SAMPLE_RATE = 44100;
export const SEGMENT = 343980; // samples per model call (~7.8 s)
export const NFFT = 4096;
export const HOP = 1024;
export const BINS = 2048; // Nyquist bin dropped
export const FRAMES = Math.ceil(SEGMENT / HOP); // 336
export const STEMS = ['drums', 'bass', 'other', 'vocals'] as const;
const PAD = (HOP / 2) * 3; // 1536
const PADDED = FRAMES * HOP + 2 * PAD; // length after demucs' own reflect padding
const NORM = 1 / Math.sqrt(NFFT); // torch.stft(normalized=True)

const fft = new FFT(NFFT);
const win = hann(NFFT);

function reflect(i: number, len: number): number {
  // torch 'reflect' padding: the edge sample is not repeated
  while (i < 0 || i >= len) {
    if (i < 0) i = -i;
    if (i >= len) i = 2 * (len - 1) - i;
  }
  return i;
}

/** Sample j of the signal torch.stft actually windows (demucs pad, then centre pad). */
function sampleAt(x: Float32Array, j: number): number {
  const p = reflect(j - NFFT / 2, PADDED); // undo torch.stft centre padding
  const q = p - PAD; // undo demucs' own padding
  if (q < x.length) return x[reflect(q, x.length)];
  // right-hand demucs pad reaches past the signal: reflect about the last sample
  return x[reflect(q, x.length)];
}

/**
 * Spectrogram frames are reused between overlapping windows: a frame that lies fully inside its window (no edge
 * padding involved) depends only on the audio it covers, so it is keyed by the absolute sample where it starts.
 * Successive live windows overlap by all but one step, so most frames come from here.
 */
export class SpecCache {
  private m = new Map<number, Float32Array>();
  hits = 0;
  get(k: number) { const v = this.m.get(k); if (v) this.hits++; return v; }
  set(k: number, v: Float32Array) { this.m.set(k, v); }
  /** Forget frames that start before `from` (they can't appear in later windows). */
  prune(from: number) { for (const k of this.m.keys()) if (k < from) this.m.delete(k); }
  clear() { this.m.clear(); }
  get size() { return this.m.size; }
}

/** First signal sample that frame f reads, if it reads only real samples (no padding), else null. */
function plainFrameStart(f: number): number | null {
  const start = (f + 2) * HOP;
  const first = start - NFFT / 2 - PAD, last = first + NFFT - 1;
  return first >= 0 && last < SEGMENT ? first : null;
}

/**
 * Stereo segment -> model input `mag` [1, 4, BINS, FRAMES], channel order L.re, L.im, R.re, R.im.
 * Both channels go through one complex FFT (left as the real part, right as the imaginary part) and are pulled
 * apart afterwards using the symmetry of real signals' spectra: half the FFTs. With a cache and the absolute
 * sample index where this segment starts, frames already computed for an earlier window are reused.
 */
export function spectrogram(left: Float32Array, right: Float32Array, cache?: SpecCache, segStart = 0): Float32Array {
  const out = new Float32Array(4 * BINS * FRAMES);
  const re = new Float32Array(NFFT), im = new Float32Array(NFFT);
  const plane = BINS * FRAMES, h = NORM / 2;
  for (let f = 0; f < FRAMES; f++) {
    const plain = plainFrameStart(f), key = plain == null ? null : segStart + plain;
    let col = key != null && cache ? cache.get(key) : undefined;
    if (!col) {
      col = new Float32Array(4 * BINS);
      const start = (f + 2) * HOP; // demucs keeps frames 2 .. 2+FRAMES
      for (let i = 0; i < NFFT; i++) { const w = win[i]; re[i] = sampleAt(left, start + i) * w; im[i] = sampleAt(right, start + i) * w; }
      fft.transform(re, im);
      for (let k = 0; k < BINS; k++) {
        const n = k === 0 ? 0 : NFFT - k;
        col[k] = (re[k] + re[n]) * h; // L.re
        col[BINS + k] = (im[k] - im[n]) * h; // L.im
        col[2 * BINS + k] = (im[k] + im[n]) * h; // R.re
        col[3 * BINS + k] = (re[n] - re[k]) * h; // R.im
      }
      if (key != null && cache) cache.set(key, col);
    }
    for (let c = 0; c < 4; c++) { const b = c * plane + f, cb = c * BINS; for (let k = 0; k < BINS; k++) out[b + k * FRAMES] = col[cb + k]; }
  }
  cache?.prune(segStart);
  return out;
}

/** Centre of frame f in segment sample coordinates. */
const frameCentre = (f: number) => f * HOP + HOP / 2;

/**
 * Inverse STFT of one stem/channel from the model's frequency-branch output `x`
 * ([1, 4 stems, 4, BINS, FRAMES]) over segment samples [a, b) only.
 */
export function istftRegion(x: Float32Array, stem: number, ch: number, a: number, b: number): Float32Array {
  const len = b - a;
  const acc = new Float64Array(len), env = new Float64Array(len);
  const re = new Float32Array(NFFT), im = new Float32Array(NFFT);
  const planeRe = ((stem * 4) + ch * 2) * BINS * FRAMES, planeIm = planeRe + BINS * FRAMES;
  const scale = Math.sqrt(NFFT) / NFFT; // istft(normalized=True) and the 1/n of the inverse FFT
  // frames -2..FRAMES+1 exist in torch (zero padding of 2 frames each side); they count in the window envelope
  for (let f = -2; f < FRAMES + 2; f++) {
    const s0 = frameCentre(f) - NFFT / 2;
    if (s0 >= b || s0 + NFFT <= a) continue;
    const real = f >= 0 && f < FRAMES;
    if (real) {
      re.fill(0); im.fill(0);
      for (let k = 0; k < BINS; k++) { re[k] = x[planeRe + k * FRAMES + f]; im[k] = x[planeIm + k * FRAMES + f]; }
      for (let k = 1; k < BINS; k++) { re[NFFT - k] = re[k]; im[NFFT - k] = -im[k]; }
      fft.transform(re, im, true);
    }
    const i0 = Math.max(0, a - s0), i1 = Math.min(NFFT, b - s0);
    for (let i = i0; i < i1; i++) {
      const o = s0 + i - a, w = win[i];
      if (real) acc[o] += re[i] * scale * w;
      env[o] += w * w;
    }
  }
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) out[i] = env[i] > 1e-8 ? acc[i] / env[i] : 0;
  return out;
}

/** Model outputs -> one stem/channel over [a, b): frequency branch (iSTFT) + time branch. */
export function stemRegion(x: Float32Array, xt: Float32Array, stem: number, ch: number, a: number, b: number): Float32Array {
  const out = istftRegion(x, stem, ch, a, b);
  const base = (stem * 2 + ch) * SEGMENT;
  for (let i = 0; i < out.length; i++) out[i] += xt[base + a + i];
  return out;
}

/**
 * Both channels of one stem over [a, b) in one go: frequency branch (iSTFT) + time branch. The two real channels
 * share one inverse FFT (left spectrum + i * right spectrum), so it costs half of two stemRegion calls.
 */
export function stemRegionPair(x: Float32Array, xt: Float32Array, stem: number, a: number, b: number): [Float32Array, Float32Array] {
  const len = b - a;
  const accL = new Float64Array(len), accR = new Float64Array(len), env = new Float64Array(len);
  const re = new Float32Array(NFFT), im = new Float32Array(NFFT);
  const P = BINS * FRAMES, pL = stem * 4 * P, pLi = pL + P, pR = pL + 2 * P, pRi = pL + 3 * P;
  const scale = Math.sqrt(NFFT) / NFFT;
  for (let f = -2; f < FRAMES + 2; f++) {
    const s0 = frameCentre(f) - NFFT / 2;
    if (s0 >= b || s0 + NFFT <= a) continue;
    const real = f >= 0 && f < FRAMES;
    if (real) {
      re.fill(0); im.fill(0);
      // DC: only the real parts count (the imaginary ones only ever reach the discarded imaginary output)
      re[0] = x[pL + f]; im[0] = x[pR + f];
      for (let k = 1; k < BINS; k++) {
        const o = k * FRAMES + f, lr = x[pL + o], li = x[pLi + o], rr = x[pR + o], ri = x[pRi + o];
        re[k] = lr - ri; im[k] = li + rr;
        re[NFFT - k] = lr + ri; im[NFFT - k] = rr - li;
      }
      fft.transform(re, im, true);
    }
    const i0 = Math.max(0, a - s0), i1 = Math.min(NFFT, b - s0);
    for (let i = i0; i < i1; i++) {
      const o = s0 + i - a, w = win[i];
      if (real) { accL[o] += re[i] * scale * w; accR[o] += im[i] * scale * w; }
      env[o] += w * w;
    }
  }
  const L = new Float32Array(len), R = new Float32Array(len);
  const bL = (stem * 2) * SEGMENT + a, bR = (stem * 2 + 1) * SEGMENT + a;
  for (let i = 0; i < len; i++) {
    const e = env[i] > 1e-8 ? 1 / env[i] : 0;
    L[i] = accL[i] * e + xt[bL + i]; R[i] = accR[i] * e + xt[bR + i];
  }
  return [L, R];
}
