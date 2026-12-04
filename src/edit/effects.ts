/**
 * Sound effects for an edit, rendered offline (faster than real time): lo-fi (muffled, crunchy, a little vinyl
 * crackle and wobble), reverb (a generated room/hall), and fades at the start and end.
 */
import type { Effects } from './plan';

export async function applyEffects(L: Float32Array<ArrayBuffer>, R: Float32Array<ArrayBuffer>, sr: number, fx: Effects): Promise<[Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>]> {
  if (!fx.reverb && !fx.lofi && !fx.fade_in && !fx.fade_out) return [L, R];
  const n = L.length; // the video length is fixed, so a reverb tail past the end is cut
  const ctx = new OfflineAudioContext(2, n, sr);
  const buf = ctx.createBuffer(2, n, sr);
  const [l, r] = fx.lofi ? crunch(L, R, sr, fx.lofi) : [L, R];
  buf.copyToChannel(l, 0); buf.copyToChannel(r, 1);
  const src = ctx.createBufferSource(); src.buffer = buf;
  let node: AudioNode = src;

  if (fx.lofi) {
    // Muffle the top and thin the bottom, like an old speaker or tape.
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 16000 * Math.pow(3000 / 16000, fx.lofi); lp.Q.value = 0.8;
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 40 + 160 * fx.lofi;
    // Gentle wobble ("wow"): a slowly moving delay.
    const wow = ctx.createDelay(0.05); wow.delayTime.value = 0.01;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.6;
    const depth = ctx.createGain(); depth.gain.value = 0.0012 * fx.lofi;
    lfo.connect(depth).connect(wow.delayTime); lfo.start();
    node.connect(hp).connect(lp).connect(wow);
    node = wow;
  }

  const out = ctx.createGain();
  if (fx.reverb) {
    const dry = ctx.createGain(); dry.gain.value = 1 - 0.35 * fx.reverb;
    const wet = ctx.createGain(); wet.gain.value = 0.9 * fx.reverb;
    const conv = ctx.createConvolver(); conv.buffer = impulse(ctx, 0.8 + 2.7 * fx.reverb);
    const pre = ctx.createDelay(0.1); pre.delayTime.value = 0.02 + 0.03 * fx.reverb;
    node.connect(dry).connect(out);
    node.connect(pre).connect(conv).connect(wet).connect(out);
  } else node.connect(out);

  // Fades (equal-power-ish curves).
  const fade = ctx.createGain(); const D = n / sr;
  fade.gain.setValueAtTime(fx.fade_in ? 0 : 1, 0);
  if (fx.fade_in) fade.gain.setTargetAtTime(1, 0, fx.fade_in / 3);
  if (fx.fade_out) { fade.gain.setValueAtTime(1, Math.max(fx.fade_in, D - fx.fade_out)); fade.gain.linearRampToValueAtTime(0, D); }
  out.connect(fade).connect(ctx.destination);
  src.start();
  const res = await ctx.startRendering();
  return [res.getChannelData(0).slice(0, n), res.getChannelData(1).slice(0, n)];
}

/** Lower resolution and sample rate, plus a little crackle: the "crunchy" part of lo-fi. */
function crunch(L: Float32Array<ArrayBuffer>, R: Float32Array<ArrayBuffer>, sr: number, amt: number): [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] {
  const hold = 1 + Math.round(amt * 3), levels = Math.pow(2, Math.round(16 - 9 * amt));
  const outL = new Float32Array(L.length), outR = new Float32Array(R.length);
  let hl = 0, hr = 0, seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pops = (sr / 3) * (1 - amt * 0.6); // about one crackle every third of a second at full strength
  for (let i = 0; i < L.length; i++) {
    if (i % hold === 0) { hl = Math.round(L[i] * levels) / levels; hr = Math.round(R[i] * levels) / levels; }
    let noise = (rnd() - 0.5) * 0.006 * amt;
    if (rnd() * pops < 1) noise += (rnd() - 0.5) * 0.25 * amt;
    outL[i] = Math.tanh(hl * (1 + amt)) / (1 + amt * 0.5) + noise;
    outR[i] = Math.tanh(hr * (1 + amt)) / (1 + amt * 0.5) + noise;
  }
  return [outL, outR];
}

/** A stereo reverb impulse: decaying noise, darker toward the end. */
function impulse(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const n = Math.round(seconds * ctx.sampleRate), b = ctx.createBuffer(2, n, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / n, white = Math.random() * 2 - 1;
      lp += (white - lp) * (0.6 - 0.5 * t); // gets darker as it decays
      d[i] = lp * Math.pow(1 - t, 2.2);
    }
  }
  return b;
}
