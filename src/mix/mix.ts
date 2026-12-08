/** Mixing two stereo recordings into one, and writing it as a WAV file. */

export interface Track { l: Float32Array; r: Float32Array }
export interface MixOptions {
  /** gain of each track (1 = as recorded) */
  musicGain: number;
  inputGain: number;
  /** seconds the input track is moved later (negative: earlier) against the music */
  inputShift: number;
}

/** Joins recorded chunks into one track. */
export function joinChunks(chunks: { l: Float32Array; r: Float32Array }[]): Track {
  const n = chunks.reduce((a, c) => a + c.l.length, 0), l = new Float32Array(n), r = new Float32Array(n);
  let o = 0; for (const c of chunks) { l.set(c.l, o); r.set(c.r, o); o += c.l.length; }
  return { l, r };
}

/**
 * Music + input, with the input shifted in time. The result is as long as whatever plays last; if the sum would
 * clip, the whole mix is scaled down just enough (no distortion, same balance).
 */
export function mixTracks(music: Track | null, input: Track | null, o: MixOptions, sr: number): Track {
  const shift = Math.round(o.inputShift * sr);
  const mLen = music?.l.length ?? 0, iLen = input?.l.length ?? 0;
  const start = Math.min(0, input ? shift : 0); // an input moved earlier than the music starts the mix sooner
  const end = Math.max(mLen, input ? shift + iLen : 0);
  const n = Math.max(0, end - start), l = new Float32Array(n), r = new Float32Array(n);
  if (music) for (let i = 0; i < mLen; i++) { l[i - start] += music.l[i] * o.musicGain; r[i - start] += music.r[i] * o.musicGain; }
  if (input) for (let i = 0; i < iLen; i++) { const j = shift + i - start; l[j] += input.l[i] * o.inputGain; r[j] += input.r[i] * o.inputGain; }
  let peak = 0; for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
  if (peak > 0.99) { const g = 0.99 / peak; for (let i = 0; i < n; i++) { l[i] *= g; r[i] *= g; } }
  return { l, r };
}

/** 16-bit stereo PCM WAV. */
export function encodeWav(t: Track, sr: number): Blob {
  const n = t.l.length, buf = new ArrayBuffer(44 + n * 4), v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 4, true);
  const q = (x: number) => Math.max(-32768, Math.min(32767, Math.round(x * 32767)));
  for (let i = 0, o = 44; i < n; i++, o += 4) { v.setInt16(o, q(t.l[i]), true); v.setInt16(o + 2, q(t.r[i]), true); }
  return new Blob([buf], { type: 'audio/wav' });
}

/**
 * A voice track ready to mix: one clean channel on both sides (the louder of the two, so a stereo or
 * multi-microphone input can't comb-filter itself into a hollow "underwater" sound), raised to a good level:
 * peak at `target`, but never by more than `maxGain` (so a silent take isn't turned into loud noise).
 */
export function prepareVoice(t: Track, target = 0.89, maxGain = 8): Track {
  let el = 0, er = 0; for (let i = 0; i < t.l.length; i++) { el += t.l[i] * t.l[i]; er += t.r[i] * t.r[i]; }
  const src = er > el ? t.r : t.l;
  let peak = 0; for (let i = 0; i < src.length; i++) peak = Math.max(peak, Math.abs(src[i]));
  const g = peak > 0 ? Math.min(maxGain, target / peak) : 1;
  const m = new Float32Array(src.length); for (let i = 0; i < src.length; i++) m[i] = src[i] * g;
  return { l: m, r: m.slice() };
}
