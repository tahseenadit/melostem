/**
 * Chord worker: the stem player sends it the "other" stem (guitar, keys, synths) as each separated block is
 * queued, well before it plays. It runs the chord detector and sends labelled segments back to the page.
 * The detector is chosen here; anything that implements ChordDetector can replace Essentia.
 */
import type { ChordDetector } from './types';
import { EssentiaChordDetector } from './essentia-detector';

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);
const detector: ChordDetector = new EssentiaChordDetector();
const ready = detector.init().then(() => post({ type: 'ready', detector: detector.name }))
  .catch((e) => { post({ type: 'error', message: String((e as Error)?.message ?? e) }); throw e; });

let gen = -1;
/** Work through pieces one at a time and in order (a detector may be asynchronous). */
let chain: Promise<unknown> = ready;

self.onmessage = (e: MessageEvent) => {
  if (!e.data.port) return;
  const port = e.data.port as MessagePort;
  port.onmessage = (m: MessageEvent<{ type: string; gen: number; start: number; sr: number; x: Float32Array }>) => {
    const d = m.data;
    if (d.type !== 'other') return;
    chain = chain.then(async () => {
      if (d.gen !== gen) { gen = d.gen; detector.reset(); }
      const segs = await detector.push(d.x, d.start, d.sr);
      if (segs.length) post({ type: 'segments', gen: d.gen, segs });
    }).catch(() => {});
  };
};
