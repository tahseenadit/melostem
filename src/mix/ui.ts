/**
 * Record your own mix: track 1 records the split music as you hear it (instrument switches included), track 2
 * records an audio input (a microphone, or any input) while track 1 plays back, and the mixer lines them up,
 * sets their volumes and downloads the result as a WAV file. Everything stays in the browser.
 *
 * Both tracks are recorded as raw samples on the page's audio clock, so playback and the input recording start
 * on the same sample; the input timing slider only has to cover the sound hardware's own delay.
 */
import recorderUrl from '../audio/pcm-recorder-processor.ts?worker&url';
import type { Engine } from '../audio/engine';
import { encodeWav, joinChunks, mixTracks, prepareVoice, type Track } from './mix';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
type Chunk = { l: Float32Array; r: Float32Array };

export function setupMix(engine: Engine) {
  const ac = engine.ac, sr = ac.sampleRate;
  const ready = ac.audioWorklet.addModule(recorderUrl);
  let music: Track | null = null, input: Track | null = null;
  const along = $<HTMLInputElement>('trialong'), qsrc = $<HTMLSelectElement>('qsrc'), qrec = $<HTMLButtonElement>('qrec'), qtext = $('qrectext');

  /** A recorder node that collects chunks; `onChunk` sees each one as it arrives (for the timer). */
  async function recorder(onChunk: (frames: number) => void) {
    await ready;
    const node = new AudioWorkletNode(ac, 'melostem-pcm-recorder', { numberOfOutputs: 0, channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
    const chunks: Chunk[] = []; let frames = 0;
    let stopped: () => void = () => {};
    node.port.onmessage = (e) => {
      if (e.data.type === 'pcm') { chunks.push(e.data); frames += e.data.l.length; onChunk(frames); }
      else if (e.data.type === 'stopped') stopped();
    };
    return {
      node, chunks,
      start: (at?: number) => node.port.postMessage({ on: true, at }),
      pause: () => node.port.postMessage({ on: false }),
      /** Stops and resolves once the last samples are in. */
      stop: () => new Promise<void>((res) => { stopped = res; node.port.postMessage({ on: false, final: true }); }),
    };
  }

  /** Shows a finished track in its player and behind its download button (same WAV file). */
  const setAudio = (el: HTMLAudioElement, dl: HTMLAnchorElement, t: Track | null) => {
    if (el.src) URL.revokeObjectURL(el.src);
    if (t && t.l.length) { el.src = URL.createObjectURL(encodeWav(t, sr)); el.hidden = false; dl.href = el.src; dl.hidden = false; }
    else { el.removeAttribute('src'); el.hidden = true; dl.hidden = true; }
  };

  // ---------- track 1: the music as you hear it ----------
  const mBox = $('trm'), mRec = $<HTMLButtonElement>('trmrec'), mStop = $<HTMLButtonElement>('trmstop'), mTime = $('trmtime');
  const mSay = (s: string) => { $('trmstatus').textContent = s; };
  let mr: Awaited<ReturnType<typeof recorder>> | null = null;
  const mIdle = () => mSay(engine.hasSource
    ? (music ? 'Recorded. Record again to replace it.' : 'Ready. Press Record music when your song is playing. Instrument switches are recorded as you make them.')
    : (music ? 'Recorded. Share audio or open a file to record again.' : 'Share audio or open a file first, then record the music here.'));
  /** Records only while music is actually coming out, so pauses and buffering leave no gaps. */
  const follow = () => {
    if (!mr) return;
    if (engine.flowing) { mr.start(); mSay('Recording. Switch instruments any time.'); } else { mr.pause(); mSay('Waiting for the music. Recording carries on by itself when it plays.'); }
  };
  engine.flowListeners.add(follow);
  engine.sourceListeners.add(() => { if (!mr) mIdle(); });
  const startMusic = async () => {
    if (mr || ir) return;
    void ac.resume();
    mr = await recorder((f) => { mTime.textContent = clock(f / sr); quick(); });
    engine.out.connect(mr.node);
    mBox.classList.add('rec'); mRec.disabled = true; mStop.disabled = false; mTime.textContent = '0:00';
    follow(); quick();
  };
  const stopMusic = async () => {
    const r = mr; if (!r) return;
    mStop.disabled = true;
    await r.stop(); engine.out.disconnect(r.node); mr = null;
    const t = joinChunks(r.chunks);
    music = t.l.length ? t : music;
    mBox.classList.remove('rec'); mRec.disabled = false;
    setAudio($<HTMLAudioElement>('trmplay'), $<HTMLAnchorElement>('trmdl'), music); mIdle(); updateMixer();
    along.disabled = !music; quick();
  };
  mRec.onclick = () => void startMusic();
  mStop.onclick = () => void stopMusic();
  mIdle();

  // ---------- track 2: an audio input, recorded while track 1 plays ----------
  const iBox = $('tri'), iRec = $<HTMLButtonElement>('trirec'), iStop = $<HTMLButtonElement>('tristop'), iTime = $('tritime');
  const sel = $<HTMLSelectElement>('trisel');
  const iSay = (s: string) => { $('tristatus').textContent = s; };
  let listed = false;
  const listInputs = async () => {
    if (listed) return; listed = true;
    try {
      const ins = await engine.listInputs();
      const esc = (t: string) => t.replace(/[<&"]/g, (c) => (c === '<' ? '&lt;' : c === '&' ? '&amp;' : '&quot;'));
      const names = ins.map((d, i) => ({ id: esc(d.deviceId), name: esc(d.label || `Input ${i + 1}`) }));
      sel.innerHTML = names.map((d) => `<option value="${d.id}">${d.name}</option>`).join('');
      // the quick record menu: the song, or any of the inputs
      qsrc.innerHTML = '<option value="music">Record the song</option>' + names.map((d) => `<option value="${d.id}">Record ${d.name}</option>`).join('');
      const mic = ins.find((d) => !/blackhole|cable|loopback|soundflower|virtual/i.test(d.label));
      if (mic) sel.value = mic.deviceId;
    } catch { listed = false; iSay('melostem needs permission to use your microphone or inputs. Allow it in the address bar and try again.'); }
  };
  sel.addEventListener('pointerdown', () => void listInputs());
  sel.addEventListener('focus', () => void listInputs());
  iSay('Pick a microphone or input. Use headphones, so the music doesn\'t leak into your recording.');
  sel.addEventListener('change', () => { if (qsrc.value !== 'music') qsrc.value = sel.value; });

  let ir: Awaited<ReturnType<typeof recorder>> | null = null, stream: MediaStream | null = null;
  let playback: AudioBufferSourceNode | null = null, outGain = 1, latency = 0;
  const startInput = async () => {
    if (ir || mr) return;
    await listInputs();
    if (!sel.value) { iSay('Pick an input first.'); return; }
    void ac.resume();
    try {
      // one channel: a built-in microphone array opened in stereo can sound hollow once its channels are mixed
      stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: sel.value }, channelCount: { ideal: 1 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } catch { iSay('Could not open that input. Allow microphone access and try again.'); return; }
    const r = await recorder((f) => { iTime.textContent = clock(f / sr); quick(); });
    const src = ac.createMediaStreamSource(stream); src.connect(r.node);
    // The sound card's own delays: what you hear comes out late, and what you sing comes in late.
    const inLat = (stream.getAudioTracks()[0].getSettings() as { latency?: number }).latency ?? 0;
    latency = (ac.outputLatency || 0) + (ac.baseLatency || 0) + inLat;
    const t0 = ac.currentTime + 0.15;
    if (along.checked && music) {
      // the live music would play over the take: hold it while recording
      outGain = engine.out.gain.value; engine.out.gain.value = 0;
      const buf = ac.createBuffer(2, music.l.length, sr); buf.copyToChannel(music.l as Float32Array<ArrayBuffer>, 0); buf.copyToChannel(music.r as Float32Array<ArrayBuffer>, 1);
      playback = ac.createBufferSource(); playback.buffer = buf; playback.connect(ac.destination); playback.start(t0);
    }
    r.start(Math.round(t0 * sr)); ir = r;
    iBox.classList.add('rec'); iRec.disabled = true; iStop.disabled = false; iTime.textContent = '0:00';
    iSay(playback ? 'Recording, with the music playing. Press Stop when you are done.' : 'Recording. Press Stop when you are done.');
    quick();
  };
  const stopInput = async () => {
    const r = ir; if (!r) return;
    iStop.disabled = true;
    await r.stop(); ir = null;
    stream?.getTracks().forEach((t) => t.stop()); stream = null;
    if (playback) { playback.stop(); playback.disconnect(); playback = null; engine.out.gain.value = outGain; }
    const t = joinChunks(r.chunks);
    if (t.l.length) {
      input = prepareVoice(t);
      // start the timing slider at the measured delay (moved earlier by that much)
      const ms = -Math.round(latency * 100) * 10;
      shift.value = String(Math.max(+shift.min, Math.min(+shift.max, ms)));
    }
    iBox.classList.remove('rec'); iRec.disabled = false;
    setAudio($<HTMLAudioElement>('triplay'), $<HTMLAnchorElement>('tridl'), input);
    iSay(input ? 'Recorded. Record again to replace it.' : 'Nothing was recorded.'); updateMixer(); quick();
  };
  iRec.onclick = () => void startInput();
  iStop.onclick = () => void stopInput();

  // ---------- quick record, next to the instrument switches ----------
  function quick() {
    const on = !!(mr || ir);
    qrec.classList.toggle('on', on); qsrc.disabled = on;
    qtext.textContent = on ? `Stop ${(mr ? mTime : iTime).textContent}` : 'Record';
    qrec.setAttribute('aria-label', on ? 'Stop recording' : qsrc.value === 'music' ? 'Record the song' : 'Record the input');
  }
  qsrc.addEventListener('pointerdown', () => void listInputs());
  qsrc.addEventListener('focus', () => void listInputs());
  qsrc.addEventListener('change', () => { if (qsrc.value !== 'music') sel.value = qsrc.value; quick(); });
  qrec.onclick = () => {
    if (mr) void stopMusic(); else if (ir) void stopInput();
    else if (qsrc.value === 'music') void startMusic(); else void startInput();
  };
  quick();

  // ---------- mixer ----------
  const mixer = $('mixer'), mg = $<HTMLInputElement>('mixm'), ig = $<HTMLInputElement>('mixi'), shift = $<HTMLInputElement>('mixs');
  const play = $<HTMLButtonElement>('mixplay'), dl = $<HTMLAnchorElement>('mixdl');
  let preview: AudioBufferSourceNode | null = null, dlUrl = '', dlFor = '';
  const opts = () => ({ musicGain: +mg.value / 100, inputGain: +ig.value / 100, inputShift: +shift.value / 1000 });
  const key = () => JSON.stringify([opts(), music?.l.length, input?.l.length]);
  const render = () => mixTracks(music, input, opts(), sr);
  function updateMixer() {
    mixer.hidden = !music && !input;
    $('mixmv').textContent = `${mg.value}%`; $('mixiv').textContent = `${ig.value}%`;
    $('mixsv').textContent = `${+shift.value > 0 ? '+' : ''}${shift.value} ms`;
    if (preview) stopPreview();
  }
  for (const el of [mg, ig, shift]) el.addEventListener('input', updateMixer);
  const stopPreview = () => { preview?.stop(); preview?.disconnect(); preview = null; play.textContent = '▶ Preview mix'; };
  play.onclick = () => {
    if (preview) { stopPreview(); return; }
    void ac.resume();
    const t = render(); if (!t.l.length) return;
    const buf = ac.createBuffer(2, t.l.length, sr); buf.copyToChannel(t.l as Float32Array<ArrayBuffer>, 0); buf.copyToChannel(t.r as Float32Array<ArrayBuffer>, 1);
    preview = ac.createBufferSource(); preview.buffer = buf; preview.connect(ac.destination); preview.start();
    preview.onended = () => { if (preview) stopPreview(); };
    play.textContent = '■ Stop preview';
  };
  // Build the file when it's asked for (this runs before the copyright notice, which then lets the download through).
  dl.addEventListener('click', () => {
    if (dlFor === key() && dlUrl) return;
    if (dlUrl) URL.revokeObjectURL(dlUrl);
    dlUrl = URL.createObjectURL(encodeWav(render(), sr)); dlFor = key(); dl.href = dlUrl;
  });
  updateMixer();
}
