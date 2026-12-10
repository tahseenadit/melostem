/**
 * Guitar chord diagrams (standard tuning) for the chords the readout can show: major, minor and power chords.
 * Open shapes where the usual ones exist, otherwise the E-shape or A-shape barre chord nearest the nut.
 */
import type { ChordLabel } from './types';

/** Open-string pitch classes, low E to high e (C = 0). */
export const TUNING = [4, 9, 2, 7, 11, 4];
/** And as MIDI notes, for checking voicings. */
export const TUNING_MIDI = [40, 45, 50, 55, 59, 64];

export interface Shape {
  /** Fret per string, low E to high e; 0 = open, null = not played. */
  frets: (number | null)[];
  /** A finger barring `fret` from string `from` to string `to` (0 = low E). */
  barre?: { fret: number; from: number; to: number };
}

const X = null;
const OPEN: Record<string, Shape> = {
  C: { frets: [X, 3, 2, 0, 1, 0] },
  D: { frets: [X, X, 0, 2, 3, 2] },
  E: { frets: [0, 2, 2, 1, 0, 0] },
  G: { frets: [3, 2, 0, 0, 0, 3] },
  A: { frets: [X, 0, 2, 2, 2, 0] },
  Dm: { frets: [X, X, 0, 2, 3, 1] },
  Em: { frets: [0, 2, 2, 0, 0, 0] },
  Am: { frets: [X, 0, 2, 2, 1, 0] },
};

/** Fret where `root` sits on the string tuned to `open` (0..11). */
const fretOf = (root: number, open: number) => (root - open + 12) % 12;

export function chordShape(c: Pick<ChordLabel, 'root' | 'quality' | 'name'>): Shape {
  const open = OPEN[c.name];
  if (open) return open;
  const e = fretOf(c.root, 4), a = fretOf(c.root, 9);
  if (c.quality === 'power') {
    // Root, fifth and octave on the two or three lowest strings; the low E string while the root is low on the neck.
    return e <= 7 ? { frets: [e, e + 2, e + 2, X, X, X] } : { frets: [X, a, a + 2, a + 2, X, X] };
  }
  const minor = c.quality === 'minor';
  // E-shape or A-shape barre, whichever is lower on the neck (frets 1..12).
  const f = e || 12, g = a || 12;
  if (f <= g) {
    return { frets: minor ? [f, f + 2, f + 2, f, f, f] : [f, f + 2, f + 2, f + 1, f, f], barre: { fret: f, from: 0, to: 5 } };
  }
  return { frets: minor ? [X, g, g + 2, g + 2, g + 1, g] : [X, g, g + 2, g + 2, g + 2, g], barre: { fret: g, from: 1, to: 5 } };
}

/** MIDI notes the shape plays (for tests and sanity checks). */
export const shapeNotes = (s: Shape) => s.frets.flatMap((f, i) => (f === null ? [] : [TUNING_MIDI[i] + f]));

/** An SVG chord box: strings left (low E) to right, frets top to bottom, dots where fingers go. */
export function chordSvg(s: Shape): string {
  const played = s.frets.filter((f): f is number => f !== null && f > 0);
  const top = Math.max(...played, 0);
  const base = top <= 4 ? 1 : Math.min(...played); // first fret drawn
  const W = 100, H = 96, x0 = 12, y0 = 20, gx = 12, gy = 14, FR = 5;
  const sx = (i: number) => x0 + i * gx, fy = (f: number) => y0 + (f - base + 0.5) * gy;
  const out: string[] = [`<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-hidden="true">`];
  // Nut (thick) when the diagram starts at fret 1, otherwise the starting fret number.
  out.push(base === 1
    ? `<rect x="${sx(0) - 1}" y="${y0 - 3}" width="${gx * 5 + 2}" height="4" rx="1" class="nut"/>`
    : `<text x="${sx(5) + 7}" y="${fy(base) + 4}" class="fr">${base}fr</text>`);
  for (let f = 0; f <= FR; f++) out.push(`<line x1="${sx(0)}" x2="${sx(5)}" y1="${y0 + f * gy}" y2="${y0 + f * gy}" class="fret"/>`);
  for (let i = 0; i < 6; i++) out.push(`<line x1="${sx(i)}" x2="${sx(i)}" y1="${y0}" y2="${y0 + FR * gy}" class="str"/>`);
  s.frets.forEach((f, i) => {
    if (f === null) out.push(`<text x="${sx(i)}" y="${y0 - 8}" class="mute">×</text>`);
    else if (f === 0) out.push(`<circle cx="${sx(i)}" cy="${y0 - 11}" r="3.6" class="open"/>`);
  });
  if (s.barre) out.push(`<rect x="${sx(s.barre.from) - 5}" y="${fy(s.barre.fret) - 4.5}" width="${(s.barre.to - s.barre.from) * gx + 10}" height="9" rx="4.5" class="dot"/>`);
  s.frets.forEach((f, i) => {
    if (f && !(s.barre && f === s.barre.fret && i >= s.barre.from && i <= s.barre.to)) out.push(`<circle cx="${sx(i)}" cy="${fy(f)}" r="4.4" class="dot"/>`);
  });
  out.push('</svg>');
  return out.join('');
}
