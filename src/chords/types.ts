/**
 * Chord detection, kept behind one small interface so the detector can be swapped (Essentia.js in the browser
 * today; a server-side model such as BTC later) without touching the player, the timeline or the UI.
 *
 * Positions are counted in samples of the separated stream as the stem player queues it, starting at 0 for every
 * new stream (generation). The player reports which position is being heard, so a chord is shown exactly when its
 * audio comes out of the speakers, however far ahead it was separated and analysed.
 */
export interface ChordLabel {
  /** What to show, e.g. "E5", "C", "F#m". */
  name: string;
  /** Pitch class of the root, 0 = C … 11 = B. */
  root: number;
  quality: 'major' | 'minor' | 'power';
  /** 0..1, how sure the detector is. */
  confidence: number;
}

/** One analysis frame's chord (null: no chord, e.g. silence) covering [start, end) in stream samples. */
export interface ChordSegment { start: number; end: number; chord: ChordLabel | null }

export interface ChordDetector {
  readonly name: string;
  /** Load whatever the detector needs (wasm, a model, a server connection). */
  init(): Promise<void>;
  /**
   * Feed the next piece of mono audio of the guitar part. `start` is its stream position; pieces arrive in order
   * and without gaps within a stream. Returns the segments it can now label. Segments it returned earlier may be
   * returned again with a better label once more audio is known; the newest one wins.
   */
  push(samples: Float32Array, start: number, sampleRate: number): ChordSegment[] | Promise<ChordSegment[]>;
  /** A new stream starts (seek, new source): forget everything. */
  reset(): void;
}
