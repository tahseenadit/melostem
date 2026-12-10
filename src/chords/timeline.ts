/**
 * Chords laid out on the stream's sample positions, looked up at the position being heard right now.
 * Segments for the same start replace older ones (a detector may relabel once it knows more).
 */
import type { ChordLabel, ChordSegment } from './types';

export class ChordTimeline {
  private gen = -1;
  /** Sorted by start. */
  private segs: ChordSegment[] = [];

  add(gen: number, segs: ChordSegment[]) {
    if (gen !== this.gen) { this.gen = gen; this.segs = []; }
    for (const s of segs) {
      let i = this.segs.length;
      while (i > 0 && this.segs[i - 1].start > s.start) i--;
      if (i > 0 && this.segs[i - 1].start === s.start) this.segs[i - 1] = s;
      else this.segs.splice(i, 0, s);
    }
  }

  /**
   * The chord at `pos` of stream `gen`: a label, null where the detector found no chord, or undefined where it
   * has not said anything (yet). Segments more than `keep` samples behind `pos` are dropped.
   */
  at(gen: number, pos: number, keep = 441000): ChordLabel | null | undefined {
    if (gen !== this.gen) return undefined;
    let drop = 0;
    while (drop < this.segs.length && this.segs[drop].end < pos - keep) drop++;
    if (drop) this.segs.splice(0, drop);
    for (let i = this.segs.length - 1; i >= 0; i--) {
      const s = this.segs[i];
      if (s.start <= pos && pos < s.end) return s.chord;
      if (s.end <= pos) break;
    }
    return undefined;
  }

  clear() { this.segs = []; this.gen = -1; }
}
