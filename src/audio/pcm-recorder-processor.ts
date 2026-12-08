/**
 * Records its stereo input as raw samples, so recordings can be mixed sample-exactly later.
 * {on: true, at?: frame} starts (at that audio-clock frame, or now); {on: false} stops; chunks of REC_CHUNK frames are
 * posted as {type: 'pcm', l, r} while recording and the remainder when it stops; {on: false, final: true} also answers {type: 'stopped'}.
 */
const REC_CHUNK = 8192;

class PcmRecorder extends AudioWorkletProcessor {
  private on = false;
  private at = 0;
  private l = new Float32Array(REC_CHUNK);
  private r = new Float32Array(REC_CHUNK);
  private n = 0;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent) => {
      if (e.data.on === true) { this.on = true; this.at = e.data.at ?? 0; }
      else if (e.data.on === false) { this.on = false; this.flush(); if (e.data.final) this.port.postMessage({ type: 'stopped' }); }
    };
  }

  private flush() {
    if (!this.n) return;
    const l = this.l.slice(0, this.n), r = this.r.slice(0, this.n);
    this.port.postMessage({ type: 'pcm', l, r }, [l.buffer, r.buffer]);
    this.n = 0;
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.on) return true;
    const inp = inputs[0], L = inp?.[0], R = inp?.[1] ?? L, len = L?.length ?? 128;
    for (let i = 0; i < len; i++) {
      if (currentFrame + i < this.at) continue;
      this.l[this.n] = L ? L[i] : 0; this.r[this.n] = R ? R[i] : 0; // silence while nothing is connected
      if (++this.n === REC_CHUNK) this.flush();
    }
    return true;
  }
}

registerProcessor('melostem-pcm-recorder', PcmRecorder);
