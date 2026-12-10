/**
 * Pure chord helpers (no wasm): note names, parsing a detector's label, and telling power chords from triads.
 */
import type { ChordLabel } from './types';

export const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const LETTER: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** "C", "F#m", "Bb", "Ebm" -> root pitch class (C = 0) and whether it is minor. */
export function parseChord(label: string): { root: number; minor: boolean } | null {
  const m = /^([A-G])([#b]?)(m?)$/.exec(label.trim());
  if (!m) return null;
  const root = (LETTER[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + 12) % 12;
  return { root, minor: m[3] === 'm' };
}

/** Rotate an HPCP whose bin 0 is A (Essentia's default, reference 440 Hz) so that bin 0 is C. */
export function chromaFromA(hpcp: ArrayLike<number>): Float32Array {
  const out = new Float32Array(12);
  for (let i = 0; i < 12; i++) out[(i + 9) % 12] = hpcp[i];
  return out;
}

/**
 * A power chord is a root and a fifth with no third. Distorted guitar plays them all the time, and a major/minor
 * detector then has to guess. If both thirds are this small next to the root and fifth, call it a power chord.
 * Tuned on distorted synthetic chords: power chords stay under 0.07, real triads are above 0.2.
 */
export const POWER_THIRD_MAX = 0.15;
/** The fifth must be at least this strong next to the root to call it a power chord. */
export const POWER_FIFTH_MIN = 0.3;

/**
 * Turn a major/minor label into what is played: a power chord when the chroma has a strong fifth and no third.
 * `chroma` has bin 0 = C (any scale; only ratios are used).
 */
export function refineChord(label: string, chroma: ArrayLike<number>, confidence: number): ChordLabel | null {
  const p = parseChord(label);
  if (!p) return null;
  const at = (k: number) => chroma[(p.root + k) % 12];
  const top = Math.max(at(0), at(7));
  const name = NOTE_NAMES[p.root];
  if (top > 0 && at(7) >= POWER_FIFTH_MIN * at(0) && Math.max(at(3), at(4)) <= POWER_THIRD_MAX * top) {
    return { name: `${name}5`, root: p.root, quality: 'power', confidence };
  }
  return { name: p.minor ? `${name}m` : name, root: p.root, quality: p.minor ? 'minor' : 'major', confidence };
}
