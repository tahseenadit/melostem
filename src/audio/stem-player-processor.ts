/**
 * Plays the separated stems coming from the AI worker and mixes them with live per-stem gains,
 * so switching an instrument on or off is instant even though separation runs seconds ahead.
 * Stem order follows HT-Demucs: drums, bass, other, vocals.
 */
interface Block { data: Float32Array[]; pos: number; len: number; loud: Uint8Array }

const FRAME = 128;     // loudness is tracked per 128-sample frame (~3 ms)
const QUIET = 1e-3;    // -60 dB: below this the mix counts as silent
const CAP = 8192;      // samples per capture chunk (~0.19 s)
const LOOK = 0.3;      // seconds of upcoming audio checked before calling the music "stopped"

const PREBUFFER = 0.3; // seconds of audio queued before playback (re)starts

class StemPlayer extends AudioWorkletProcessor {
  private q: Block[] = [];
  private buffered = 0;
  private playing = false;
  private gains = [1, 1, 1, 1];
  private cur = [1, 1, 1, 1];
  private acc = [0, 0, 0, 0];
  private accN = 0;
  private underruns = 0;
  private flowing = false;
  // Capture: a copy of every separated sample that plays (before the mute switches), sent to the page in chunks
  // stamped with the audio clock (currentFrame), so the page can keep a short rolling memory and edit clips later.
  private capture = false;
  private cap: Float32Array[] | null = null;
  private capFrame = 0;
  private capN = 0;
  /** Generation of the current stream; blocks stamped with an older one (from before a reset) are dropped. */
  private gen = 0;
  /** Port to the AI worker: blocks come in, and the amount of audio waiting goes back (files are separated ahead). */
  private ai: MessagePort | null = null;
  /** Port to the chord worker: gets a mono copy of the "other" stem (where the guitar is) as each block arrives. */
  private chords: MessagePort | null = null;
  /** Only while the chord readout is switched on. */
  private sendChords = false;
  /** Stream position (samples since the stream started) of the next block queued, and of the next sample played. */
  private queuedPos = 0;
  private playedPos = 0;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent) => {
      const d = e.data;
      if (d.port) { this.ai = d.port as MessagePort; this.ai.onmessage = (m: MessageEvent) => this.onBlock(m.data); }
      if (d.chordPort) this.chords = d.chordPort as MessagePort;
      if (typeof d.sendChords === 'boolean') this.sendChords = d.sendChords;
      if (d.gains) this.gains = d.gains.slice();
      if (typeof d.capture === 'boolean') { this.capture = d.capture; if (!d.capture) { this.flushCap(); } }
      if (d.type === 'reset') { this.q = []; this.buffered = 0; this.playing = false; this.gen = d.gen ?? this.gen; this.queuedPos = 0; this.playedPos = 0; }
    };
  }

  private reportAhead() { this.ai?.postMessage({ type: 'ahead', gen: this.gen, seconds: this.buffered / sampleRate }); }

  private onBlock(d: { type: string; data: Float32Array[]; gen?: number }) {
    if (d.type !== 'stems' || (d.gen ?? 0) !== this.gen) return;
    const len = d.data[0].length;
    // Mark which ~3 ms frames hold sound (all instruments, before the mute switches).
    const loud = new Uint8Array(Math.ceil(len / FRAME));
    for (let f = 0; f < loud.length; f++) {
      const a = f * FRAME, b = Math.min(len, a + FRAME);
      for (let i = a; i < b && !loud[f]; i++) {
        let l = 0, r = 0;
        for (let s = 0; s < 4; s++) { l += d.data[s * 2][i]; r += d.data[s * 2 + 1][i]; }
        if (Math.abs(l) > QUIET || Math.abs(r) > QUIET) loud[f] = 1;
      }
    }
    if (this.chords && this.sendChords) { // the guitar part, ahead of when it plays: the chord is ready by the time it is heard
      const x = new Float32Array(len), l = d.data[4], r = d.data[5];
      for (let i = 0; i < len; i++) x[i] = (l[i] + r[i]) * 0.5;
      this.chords.postMessage({ type: 'other', gen: this.gen, start: this.queuedPos, sr: sampleRate, x }, [x.buffer]);
    }
    this.queuedPos += len;
    this.q.push({ data: d.data, pos: 0, len, loud });
    this.buffered += len;
    this.reportAhead();
  }

  private flushCap() {
    if (this.cap && this.capN > 0) {
      const data = this.cap.map((a) => a.slice(0, this.capN));
      this.port.postMessage({ type: 'cap', frame: this.capFrame, data }, data.map((a) => a.buffer));
    }
    this.cap = null; this.capN = 0;
  }

  private capSample(b: Block, frame: number) {
    if (this.cap && this.capFrame + this.capN !== frame) this.flushCap(); // keep each chunk contiguous in time
    if (!this.cap) { this.cap = Array.from({ length: 8 }, () => new Float32Array(CAP)); this.capFrame = frame; this.capN = 0; }
    for (let c = 0; c < 8; c++) this.cap[c][this.capN] = b.data[c][b.pos];
    if (++this.capN === CAP) this.flushCap();
  }

  /** Is there sound within the next `samples` samples of the queue? */
  private soundAhead(samples: number): boolean {
    let left = samples;
    for (const b of this.q) {
      for (let f = Math.floor(b.pos / FRAME); f < b.loud.length && left > 0; f++, left -= FRAME) if (b.loud[f]) return true;
      if (left <= 0) break;
    }
    return false;
  }

  /**
   * Music is "flowing" while the player is playing sound. Because the queue holds the audio that is about to
   * play, it can tell exactly where the sound stops (nothing loud in the next LOOK seconds) and where it starts
   * again (the very next frame is loud), with no guessing after the fact.
   */
  private updateFlow() {
    const on = this.playing && this.soundAhead(this.flowing ? LOOK * sampleRate : FRAME);
    if (on !== this.flowing) { this.flowing = on; this.port.postMessage({ type: 'flow', on }); }
  }

  process(_in: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0], L = out[0], R = out[1] ?? out[0], n = L.length;
    if (!this.playing && this.buffered >= PREBUFFER * sampleRate) this.playing = true;
    this.updateFlow();
    for (let s = 0; s < 4; s++) this.cur[s] += (this.gains[s] - this.cur[s]) * 0.08; // ~20 ms ramp
    for (let i = 0; i < n; i++) {
      if (!this.playing) { L[i] = 0; R[i] = 0; continue; }
      const b = this.q[0];
      if (!b) { this.playing = false; this.underruns++; L[i] = 0; R[i] = 0; continue; }
      if (this.capture) this.capSample(b, currentFrame + i);
      let l = 0, r = 0;
      for (let s = 0; s < 4; s++) {
        const sl = b.data[s * 2][b.pos], sr = b.data[s * 2 + 1][b.pos];
        this.acc[s] += sl * sl + sr * sr;
        l += sl * this.cur[s];
        r += sr * this.cur[s];
      }
      L[i] = l; R[i] = r;
      this.accN++;
      this.buffered--;
      this.playedPos++;
      if (++b.pos >= b.len) this.q.shift();
    }
    if (this.accN >= 2048) {
      this.port.postMessage({
        type: 'level',
        rms: this.acc.map((a) => Math.sqrt(a / (2 * this.accN))),
        buffered: this.buffered / sampleRate,
        playing: this.playing,
        underruns: this.underruns,
        // which stream sample is at the output at audio-clock frame `frame` (for showing chords as they are heard)
        gen: this.gen, pos: this.playedPos, frame: currentFrame + n,
      });
      this.reportAhead();
      this.acc = [0, 0, 0, 0];
      this.accN = 0;
    }
    return true;
  }
}

registerProcessor('melostem-stem-player', StemPlayer);
