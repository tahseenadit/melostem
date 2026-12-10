import { describe, it, expect } from 'vitest';
import { chordShape, chordSvg, shapeNotes } from '../src/chords/diagram';
import type { ChordLabel } from '../src/chords/types';

const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const chord = (root: number, quality: ChordLabel['quality']): ChordLabel => ({
  root, quality, confidence: 1, name: NAMES[root] + (quality === 'minor' ? 'm' : quality === 'power' ? '5' : ''),
});
const pcs = (s: ReturnType<typeof chordShape>) => new Set(shapeNotes(s).map((n) => n % 12));

describe('guitar chord diagrams', () => {
  for (let root = 0; root < 12; root++) {
    it(`plays exactly the right notes for ${NAMES[root]}, ${NAMES[root]}m and ${NAMES[root]}5`, () => {
      const maj = chordShape(chord(root, 'major')), min = chordShape(chord(root, 'minor')), pow = chordShape(chord(root, 'power'));
      expect(pcs(maj)).toEqual(new Set([root, (root + 4) % 12, (root + 7) % 12]));
      expect(pcs(min)).toEqual(new Set([root, (root + 3) % 12, (root + 7) % 12]));
      expect(pcs(pow)).toEqual(new Set([root, (root + 7) % 12]));
      // The lowest note is the root, and every shape fits in one hand (4 frets) below the 13th fret.
      for (const s of [maj, min, pow]) {
        const notes = shapeNotes(s);
        expect(Math.min(...notes) % 12).toBe(root);
        const fretted = s.frets.filter((f): f is number => !!f);
        expect(Math.max(...fretted, 0) - Math.min(...fretted, 99)).toBeLessThanOrEqual(3);
        expect(Math.max(...fretted, 0)).toBeLessThanOrEqual(14);
      }
    });
  }

  it('uses the open shapes players know', () => {
    expect(chordShape(chord(4, 'power')).frets).toEqual([0, 2, 2, null, null, null]);
    expect(chordShape(chord(0, 'major')).frets).toEqual([null, 3, 2, 0, 1, 0]);
    expect(chordShape(chord(9, 'minor')).frets).toEqual([null, 0, 2, 2, 1, 0]);
    expect(chordShape(chord(5, 'major'))).toMatchObject({ frets: [1, 3, 3, 2, 1, 1], barre: { fret: 1 } });
  });

  it('draws high shapes from their first fret', () => {
    const svg = chordSvg(chordShape(chord(2, 'power'))); // D5 on the A string, 5th fret
    expect(svg).toContain('5fr');
    expect(chordSvg(chordShape(chord(4, 'major')))).toContain('class="nut"');
  });
});
