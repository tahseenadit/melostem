/**
 * Video side of AI editing: how much the picture moves per frame while recording (for cuts and action peaks),
 * and grabbing still frames at recording times for the AI to look at.
 */
import type { Segment } from './capture';

/** Measures movement between consecutive frames on a tiny copy of the picture. */
export class MotionTracker {
  private c = document.createElement('canvas');
  private g = this.c.getContext('2d', { willReadFrequently: true })!;
  private prev: Uint8ClampedArray | null = null;
  readonly samples: { t: number; m: number }[] = [];

  constructor() { this.c.width = 48; this.c.height = 27; }

  reset() { this.samples.length = 0; this.prev = null; }
  /** Call at a jump in the picture you don't want counted as a cut (e.g. after a pause). */
  break() { this.prev = null; }

  add(vid: HTMLVideoElement, t: number) {
    this.g.drawImage(vid, 0, 0, this.c.width, this.c.height);
    const d = this.g.getImageData(0, 0, this.c.width, this.c.height).data;
    if (this.prev) {
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += Math.abs(d[i] - this.prev[i]) + Math.abs(d[i + 1] - this.prev[i + 1]) + Math.abs(d[i + 2] - this.prev[i + 2]);
      this.samples.push({ t, m: sum / (d.length / 4) / 3 });
    }
    this.prev = d;
  }

  /** Hard cuts: frames that change far more than usual. */
  cuts(): number[] {
    if (this.samples.length < 10) return [];
    const ms = this.samples.map((s) => s.m).sort((a, b) => a - b), med = ms[Math.floor(ms.length / 2)];
    const out: number[] = [];
    for (const s of this.samples) if (s.m > Math.max(28, med * 5) && !out.some((t) => Math.abs(t - s.t) < 0.4)) out.push(Math.round(s.t * 1000) / 1000);
    return out;
  }
}

/** Grabs frames from the original video file at recording-timeline times. */
export class FrameGrabber {
  private v = document.createElement('video');
  private c = document.createElement('canvas');
  private queue: Promise<unknown> = Promise.resolve();

  constructor(src: string, private segs: Segment[], private R: number) {
    this.v.src = src; this.v.muted = true; this.v.preload = 'auto'; this.v.playsInline = true;
  }

  private toVideoTime(t: number) {
    const tt = Math.min(this.R - 0.01, Math.max(0, t));
    const s = this.segs.find((x) => tt >= x.r0 && tt < x.r1) ?? this.segs[this.segs.length - 1];
    return s.v0 + tt - s.r0;
  }

  /** JPEG (base64, no prefix) of the picture at recording time t, about `w` pixels wide. */
  grab(t: number, w = 480): Promise<string> {
    const job = this.queue.then(() => this.grabNow(t, w)); // one seek at a time
    this.queue = job.catch(() => {});
    return job;
  }

  private async grabNow(t: number, w: number): Promise<string> {
    if (this.v.readyState < 1) await new Promise((r) => this.v.addEventListener('loadedmetadata', r, { once: true }));
    this.v.currentTime = this.toVideoTime(t);
    await new Promise((r) => this.v.addEventListener('seeked', r, { once: true }));
    const k = w / (this.v.videoWidth || w);
    this.c.width = Math.round((this.v.videoWidth || w) * k); this.c.height = Math.round((this.v.videoHeight || w) * k);
    this.c.getContext('2d')!.drawImage(this.v, 0, 0, this.c.width, this.c.height);
    return this.c.toDataURL('image/jpeg', 0.7).split(',')[1];
  }
}

/** Decodes the sound of a video file (null if it has none or the browser can't read it). */
export async function decodeVideoAudio(file: Blob, sampleRate: number): Promise<AudioBuffer | null> {
  try {
    const ctx = new OfflineAudioContext(2, 1, sampleRate);
    return await ctx.decodeAudioData(await file.arrayBuffer());
  } catch { return null; }
}
