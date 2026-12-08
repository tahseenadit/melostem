/**
 * The "Fine-tune with AI" panel under a finished recording: provider and key, an optional goal, the agent's
 * progress, its question (if any), and the rendered AI edit with a download behind the copyright notice.
 */
import type { Engine } from '../audio/engine';
import { PROVIDERS } from './providers';
import { mix, type Clip } from './plan';
import { renderVideo } from './render';
import { applyEffects } from './effects';
import { FrameGrabber } from './video';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const KEY = (p: string) => `melostem-ai-key-${p}`;

export function setupAiEdit(engine: Engine) {
  const panel = $('aiedit'), go = $<HTMLButtonElement>('aigo'), log = $('ailog');
  const prov = $<HTMLSelectElement>('aiprov'), key = $<HTMLInputElement>('aikey'), remember = $<HTMLInputElement>('airemember');
  const outBox = $('aiout'), outVid = $<HTMLVideoElement>('aivid'), dl = $<HTMLAnchorElement>('aidl');
  let clip: Clip | null = null, origUrl = '', recorded: () => { url: string; type: string } = () => ({ url: '', type: '' });
  let abort: AbortController | null = null, editUrl = '';

  prov.innerHTML = PROVIDERS.map((p) => `<option value="${p.id}"${p.ready ? '' : ' disabled'}>${p.name}</option>`).join('');
  const loadKey = () => {
    const saved = localStorage.getItem(KEY(prov.value));
    key.value = saved ?? sessionStorage.getItem(KEY(prov.value)) ?? '';
    remember.checked = saved !== null;
    key.placeholder = `API key (${PROVIDERS.find((p) => p.id === prov.value)?.keyHint ?? ''})`;
  };
  const saveKey = () => {
    localStorage.removeItem(KEY(prov.value)); sessionStorage.removeItem(KEY(prov.value));
    if (key.value.trim()) (remember.checked ? localStorage : sessionStorage).setItem(KEY(prov.value), key.value.trim());
  };
  const keyLink = $<HTMLAnchorElement>('aikeylink');
  const showKeyHelp = () => {
    const p = PROVIDERS.find((x) => x.id === prov.value);
    keyLink.href = p?.keyUrl ?? '#'; keyLink.textContent = `Open the ${p?.short ?? 'provider'} key page`;
  };
  prov.addEventListener('change', showKeyHelp); showKeyHelp();
  prov.onchange = loadKey; remember.onchange = saveKey; key.onchange = saveKey;
  loadKey();

  const step = (text: string, kind = '') => {
    const li = document.createElement('li'); li.textContent = text; if (kind) li.className = kind;
    log.append(li); li.scrollIntoView({ block: 'nearest' });
  };

  /** Shows the agent's question and resolves with the user's answer. */
  const ask = (question: string, options: string[]) => new Promise<string>((resolve) => {
    const box = $('aiask'), opts = $('aiopts'), input = $<HTMLInputElement>('aians');
    $('aiq').textContent = question; input.value = ''; box.hidden = false;
    opts.innerHTML = '';
    const answer = (a: string) => { box.hidden = true; step(`You: ${a}`, 'you'); resolve(a); };
    options.forEach((o) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = o; b.onclick = () => answer(o); opts.append(b); });
    $<HTMLButtonElement>('aisend').onclick = () => { if (input.value.trim()) answer(input.value.trim()); };
    input.focus();
  });

  go.onclick = async () => {
    if (!clip) return;
    if (abort) { abort.abort(); return; } // the button doubles as Cancel while running
    const apiKey = key.value.trim();
    if (!apiKey) { key.focus(); step('Paste your API key first.', 'err'); return; }
    saveKey();
    abort = new AbortController();
    go.textContent = 'Cancel'; log.innerHTML = ''; outBox.hidden = true; $('aiask').hidden = true;
    try {
      const frames = new FrameGrabber(origUrl, clip.segments, clip.R);
      const { runAgent } = await import('./agent'); // the AI client loads only when it's used
      const res = await runAgent(apiKey, clip, frames, $<HTMLInputElement>('aigoal').value, { step, ask, signal: abort.signal });
      step(`Plan ready after ${res.rounds} round${res.rounds > 1 ? 's' : ''}. Building the video…`, 'ok');
      const [dryL, dryR] = mix(clip, res.plan);
      const [L, R] = await applyEffects(dryL, dryR, clip.music.sr, res.plan.effects);
      const length = clip.R - res.plan.trim_start - res.plan.trim_end;
      const { url, type } = recorded();
      outBox.hidden = false; outBox.classList.add('rendering'); $('aisum').textContent = res.summary;
      const bar = $('aibar2');
      // Rendering plays and re-encodes the video in real time: give the graphics card room (the live music, if any,
      // moves to longer steps without a restart). The render uses the stored music, so it is not affected.
      engine.holdStep('ai-render', 1);
      const blob = await renderVideo(outVid, url, res.plan.trim_start, length, L, R, clip.music.sr, type, (f) => (bar.style.width = `${f * 100}%`))
        .finally(() => engine.holdStep('ai-render', null));
      if (editUrl) URL.revokeObjectURL(editUrl);
      editUrl = URL.createObjectURL(blob);
      outBox.classList.remove('rendering');
      outVid.src = editUrl; outVid.muted = false; outVid.currentTime = 0;
      dl.href = editUrl; dl.download = `melostem-ai-edit.${blob.type.includes('mp4') ? 'mp4' : 'webm'}`;
      step('Done. Compare it with your original, then download the one you like.', 'ok');
    } catch (e) {
      step(await explain(e), 'err');
      outBox.hidden = true;
    } finally {
      abort = null; go.textContent = 'Fine-tune with AI';
    }
  };

  return {
    /** A new recording or video: hide the panel and forget the old clip. */
    reset() { abort?.abort(); clip = null; panel.hidden = true; log.innerHTML = ''; outBox.hidden = true; },
    /** Recording stopped: the music after the clip is still being kept. */
    preparing() { panel.hidden = false; go.disabled = true; log.innerHTML = ''; step('Keeping 3 more seconds of music after your clip…'); },
    ready(c: Clip, original: string, rec: () => { url: string; type: string }) {
      clip = c; origUrl = original; recorded = rec;
      go.disabled = false; log.innerHTML = '';
    },
  };
}

async function explain(e: unknown): Promise<string> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  if (e instanceof Anthropic.APIUserAbortError) return 'Cancelled.';
  if (e instanceof Anthropic.AuthenticationError) return 'That API key was not accepted. Check it and try again.';
  if (e instanceof Anthropic.PermissionDeniedError) return 'This API key is not allowed to use this model.';
  if (e instanceof Anthropic.RateLimitError) return 'The AI provider says too many requests right now. Wait a minute and try again.';
  if (e instanceof Anthropic.APIConnectionError) return 'Could not reach the AI provider. Check your internet connection.';
  if (e instanceof Anthropic.APIError) return `The AI provider returned an error: ${e.message}`;
  return (e as Error)?.message || 'Something went wrong.';
}
