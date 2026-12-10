/**
 * Chord worker: the stem player sends it the "other" stem (guitar, keys, synths) as each separated block is
 * queued, well before it plays. It hands each piece to the chord detector and sends labelled segments back to the
 * page. The detector is chosen here; anything that implements ChordDetector can replace it.
 */
import type { ChordDetector } from './types';
import { BtcServerDetector } from './btc-server-detector';

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);
const detector: ChordDetector = new BtcServerDetector();
/** After this many failed pieces in a row the page is told the chord server is offline (and online again later). */
const FAILS = 3;

let up = false, fails = 0;
const setUp = (on: boolean, message = '') => {
  if (on === up) return;
  up = on; post(on ? { type: 'ready', detector: detector.name } : { type: 'error', message });
};
const ready = detector.init().then(() => setUp(true), (e) => { up = true; setUp(false, String((e as Error)?.message ?? e)); });

let gen = -1;
/** Work through pieces one at a time and in order. */
let chain: Promise<unknown> = ready;

self.onmessage = (e: MessageEvent) => {
  if (!e.data.port) return;
  const port = e.data.port as MessagePort;
  port.onmessage = (m: MessageEvent<{ type: string; gen: number; start: number; sr: number; x: Float32Array }>) => {
    const d = m.data;
    if (d.type !== 'other') return;
    chain = chain.then(async () => {
      if (d.gen !== gen) { gen = d.gen; detector.reset(); }
      try {
        const segs = await detector.push(d.x, d.start, d.sr);
        fails = 0; setUp(true);
        if (segs.length) post({ type: 'segments', gen: d.gen, segs });
      } catch (err) {
        if (++fails >= FAILS) setUp(false, String((err as Error)?.message ?? err));
      }
    });
  };
};
