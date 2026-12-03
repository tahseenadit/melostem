/**
 * Short-lived memory of the separated music, for AI editing.
 *
 * While audio is shared, it keeps only the last PRE seconds (a rolling memory). When recording starts, it keeps
 * everything from then on; after Stop it keeps PRE more seconds (or until the shared audio ends), then hands the
 * clip over. Stopping the shared audio empties it. Nothing is ever older than the moment sharing started, because
 * capture only runs while a source is connected.
 */
import type { Engine } from '../audio/engine';

export const PRE = 3; // seconds kept before Record and after Stop

/** Stem order in captured chunks: drums, bass, other, vocals (left/right each). */
export const STEMS = ['drums', 'bass', 'other', 'vocals'] as const;
export type StemName = (typeof STEMS)[number];

interface Chunk { frame: number; data: Float32Array[] }

export class Capture {
  private chunks: Chunk[] = [];
  private mode: 'off' | 'ring' | 'rec' | 'post' | 'held' = 'off'; // held: a finished clip waiting to be read
  private postUntil = 0;
  private postDone: (() => void) | null = null;
  readonly sr: number;

  constructor(private engine: Engine) {
    this.sr = engine.ac.sampleRate;
    engine.onCapture = (frame, data) => this.add(frame, data);
    engine.sourceListeners.add((on) => {
      if (on) { this.chunks = []; this.mode = this.mode === 'off' ? 'ring' : this.mode; engine.setCapture(true); }
      else {
        // Sharing stopped: the rolling memory is emptied, but a recording in progress keeps what it has.
        engine.setCapture(false);
        if (this.mode === 'post') this.endPost();
        if (this.mode === 'ring') this.chunks = [];
        if (this.mode !== 'rec') this.mode = 'off';
      }
    });
  }

  private add(frame: number, data: Float32Array[]) {
    if (this.mode === 'off' || this.mode === 'held') return;
    this.chunks.push({ frame, data });
    if (this.mode === 'ring') this.prune(this.engine.nowFrame - PRE * this.sr);
    if (this.mode === 'post' && frame + data[0].length >= this.postUntil) this.endPost();
  }

  private prune(before: number) {
    let i = 0;
    while (i < this.chunks.length && this.chunks[i].frame + this.chunks[i].data[0].length < before) i++;
    if (i) this.chunks.splice(0, i);
  }

  /** Recording started: keep the rolling memory as the lead-in and everything after it. */
  startRec() {
    if (this.mode === 'off') return;
    this.prune(this.engine.nowFrame - PRE * this.sr);
    this.mode = 'rec';
  }

  /** Recording stopped: keep PRE more seconds (unless the shared audio ends first), then resolve. */
  stopRec(): Promise<void> {
    if (this.mode !== 'rec') return Promise.resolve();
    if (!this.engine.hasSource) { this.mode = 'held'; return Promise.resolve(); }
    this.mode = 'post';
    this.postUntil = this.engine.nowFrame + PRE * this.sr;
    return new Promise<void>((res) => {
      this.postDone = res;
      setTimeout(() => this.endPost(), PRE * 1000 + 1500); // safety: music may have stopped flowing
    });
  }

  private endPost() {
    if (this.mode === 'post') this.mode = 'held';
    const f = this.postDone; this.postDone = null; f?.();
  }

  /** Earliest / latest frame held. */
  get range(): [number, number] {
    if (!this.chunks.length) return [0, 0];
    const last = this.chunks[this.chunks.length - 1];
    return [this.chunks[0].frame, last.frame + last.data[0].length];
  }

  /** Copies frames [f0, f0+n) of all 8 channels into dst at offset `at` (gaps stay silent). */
  copy(f0: number, n: number, dst: Float32Array[], at: number) {
    for (const c of this.chunks) {
      const len = c.data[0].length, a = Math.max(f0, c.frame), b = Math.min(f0 + n, c.frame + len);
      if (b <= a) continue;
      for (let ch = 0; ch < 8; ch++) dst[ch].set(c.data[ch].subarray(a - c.frame, b - c.frame), at + (a - f0));
    }
  }

  /** Empties the memory once the clip has been read out (back to a fresh rolling memory if still sharing). */
  release() {
    this.chunks = [];
    this.mode = this.engine.hasSource ? 'ring' : 'off';
  }
}

/** One stretch of the recording: recorded time [r0, r1) played video [v0, …) with audio frames from f0. */
export interface Segment { r0: number; r1: number; v0: number; f0: number }

/**
 * The music for one recording, laid out on the recording's own timeline ("t" in seconds, 0 = first recorded
 * frame, R = length), extended up to PRE seconds before 0 and after R with what was captured around it.
 */
export class ClipMusic {
  /** 8 channels (drums, bass, other, vocals × L/R) covering t in [-pre, R + post]. */
  readonly ch: Float32Array[];
  readonly pre: number;
  readonly post: number;
  readonly sr: number;

  constructor(cap: Capture, segs: Segment[], readonly R: number) {
    const sr = (this.sr = cap.sr);
    const [lo, hi] = cap.range;
    const first = segs[0], last = segs[segs.length - 1];
    const lastEnd = last.f0 + Math.round((last.r1 - last.r0) * sr);
    this.pre = Math.max(0, Math.min(PRE, (first.f0 - lo) / sr));
    this.post = Math.max(0, Math.min(PRE, (hi - lastEnd) / sr));
    const n = Math.round((this.pre + R + this.post) * sr);
    this.ch = Array.from({ length: 8 }, () => new Float32Array(n));
    const preN = Math.round(this.pre * sr);
    cap.copy(first.f0 - preN, preN, this.ch, 0);
    for (const s of segs) {
      const at = preN + Math.round(s.r0 * sr), len = Math.round((s.r1 - s.r0) * sr);
      cap.copy(s.f0, Math.min(len, n - at), this.ch, at);
    }
    const postAt = preN + Math.round(R * sr);
    cap.copy(lastEnd, n - postAt, this.ch, postAt);
  }

  get length() { return this.ch[0].length; }
  /** Sample index for timeline time t. */
  idx(t: number) { return Math.round((t + this.pre) * this.sr); }
}
