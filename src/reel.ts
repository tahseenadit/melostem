/**
 * Add music to your video, live: the user uploads a video, presses Record, and melostem's live mix (the song
 * with the instrument switches applied) is recorded onto the video until they press Stop or it ends.
 * Recording pauses by itself while the music is gone, and whenever the user presses Pause.
 */
import { STEM_NAMES, type Engine } from './audio/engine';
import { Capture, ClipMusic, type Segment } from './edit/capture';
import { analyse } from './edit/analysis';
import { MotionTracker, decodeVideoAudio } from './edit/video';
import type { Clip, Switch } from './edit/plan';
import { setupAiEdit } from './edit/ui';
import { canShareAudio } from './device';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const TYPES = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function setupReel(engine: Engine) {
  const vid = $<HTMLVideoElement>('reelvid'), out = $<HTMLVideoElement>('reelout');
  const rec = $<HTMLButtonElement>('reelrec'), stop = $<HTMLButtonElement>('reelstop'), pause = $<HTMLButtonElement>('reelpause');
  const keep = $<HTMLInputElement>('reelorig'), dl = $<HTMLAnchorElement>('reeldl');
  const say = (s: string) => { $('reelstatus').textContent = s; };
  const ac = engine.ac;
  const dest = ac.createMediaStreamDestination();
  engine.out.connect(dest); // what you hear, after the instrument switches
  const orig = ac.createGain(); orig.gain.value = 0; orig.connect(dest); orig.connect(ac.destination);
  let origSrc: MediaElementAudioSourceNode | null = null;
  let recorder: MediaRecorder | null = null, timer = 0, url = '', outUrl = '', outType = '';

  keep.onchange = () => { orig.gain.value = keep.checked ? 1 : 0; };

  // ---------- what the AI editor needs: the music around the clip, the timeline, switches and movement ----------
  const capture = new Capture(engine);
  const motion = new MotionTracker();
  const ai = setupAiEdit(engine);
  let file: File | null = null, segs: Segment[] = [], seg: Segment | null = null, userSwitches: Switch[] = [], keptOrig = false;
  const stemState = (): Omit<Switch, 'at'> => {
    const o: Record<string, boolean> = {};
    STEM_NAMES.forEach((n, i) => (o[n.toLowerCase()] = engine.stems[i]));
    return o;
  };
  engine.stemListeners.add(() => { if (state === 'recording' || state === 'paused') userSwitches.push({ at: Math.round(total() * 1000) / 1000, ...stemState() }); });
  const openSeg = () => { seg = { r0: recorded, r1: recorded, v0: vid.currentTime, f0: engine.nowFrame }; segs.push(seg); };
  const closeSeg = () => { if (seg) seg.r1 = recorded; seg = null; motion.break(); };
  const watchMotion = () => {
    vid.requestVideoFrameCallback((_, meta) => {
      if (state !== 'recording' && state !== 'paused') return;
      if (state === 'recording' && seg) motion.add(vid, seg.r0 + meta.mediaTime - seg.v0);
      watchMotion();
    });
  };

  const am = $('am'), drop = $('amdrop'), timerEl = $('amtimer'), label = $('amlabel');
  /** Shows the state on the section (glow, REC badge, timer colour) and next to the buttons. */
  const look = () => {
    am.classList.toggle('rec', state === 'recording' && !held);
    am.classList.toggle('paused', state !== 'off' && (held || state === 'paused'));
    timerEl.textContent = clock(total());
    label.textContent = state === 'off' ? 'Record' : held ? 'Paused' : state === 'recording' ? 'Recording' : 'Waiting for music';
  };

  $<HTMLInputElement>('reelfile').onchange = (e) => {
    const f = (e.target as HTMLInputElement).files?.[0]; if (f) load(f);
    (e.target as HTMLInputElement).value = '';
  };
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault(); drop.classList.remove('over');
    const f = [...(e.dataTransfer?.files ?? [])].find((x) => x.type.startsWith('video/'));
    if (f) load(f); else say('That file is not a video.');
  });

  function load(f: File) {
    if (recorder) finish();
    file = f; ai.reset();
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(f); vid.preload = 'auto'; vid.src = url;
    if (!origSrc) { origSrc = ac.createMediaElementSource(vid); origSrc.connect(orig); }
    rec.disabled = true;
    // Warm the decoder up (play a moment silently, then rewind) so Record starts the video instantly.
    vid.addEventListener('loadeddata', async () => {
      if (vid.videoWidth && vid.videoHeight) $('reelbox').style.setProperty('--ar', String(vid.videoWidth / vid.videoHeight));
      try { vid.muted = true; await vid.play(); await nextFrame(); } catch { /* fine */ }
      vid.pause(); vid.currentTime = 0; vid.muted = false;
      await new Promise((r) => vid.addEventListener('seeked', r, { once: true }));
      rec.disabled = false;
    }, { once: true });
    drop.hidden = true; $('amstudio').hidden = false; $('reelresult').hidden = true;
    recorded = 0; look();
    say(engine.hasSource ? 'Ready. Press record when the part of the song you want is playing.' : (canShareAudio() ? 'Now share audio and start your song, then press record.' : 'Now open a song file and play it, then press record.'));
  }

  /** Music is coming through right now (not paused, not still buffering in the AI). */
  const musicOn = () => engine.hasSource && engine.flowing;
  engine.flowListeners.add(() => { void tick(); }); // react the moment the player says the music stopped or started
  let state: 'off' | 'waiting' | 'recording' | 'paused' = 'off', switching = false, held = false; // held: the user pressed Pause
  let recorded = 0, since = 0; // seconds recorded before the current run, and when that run began
  const total = () => recorded + (state === 'recording' ? (performance.now() - since) / 1000 : 0);

  rec.onclick = () => {
    const type = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    const cap = (vid as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream;
    if (!type || !cap) { say('This browser cannot record video. Use Chrome or Edge.'); return; }
    void ac.resume();
    if (vid.ended || vid.currentTime >= vid.duration - 0.05) vid.currentTime = 0;
    const stream = new MediaStream([...cap.call(vid).getVideoTracks(), ...dest.stream.getAudioTracks()]);
    const chunks: Blob[] = [];
    recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 8e6, audioBitsPerSecond: 192e3 });
    recorder.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data); };
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: type.split(';')[0] });
      if (outUrl) URL.revokeObjectURL(outUrl);
      outUrl = URL.createObjectURL(blob);
      outType = type;
      out.src = outUrl; dl.href = outUrl; dl.download = `melostem-reel.${type.startsWith('video/mp4') ? 'mp4' : 'webm'}`;
      $('reelresult').hidden = false;
      $('amdur').textContent = `${clock(recorded)} with your music`;
      say('Done. Press record again to make another take.');
    };
    // Recording needs the graphics card too: separate in pieces of at least 1 s. This switches without a restart
    // (the music just waits a moment for the longer piece), and recording only runs while music flows, so the take stays seamless.
    engine.holdStep('record', 1);
    recorded = 0; state = 'waiting'; switching = false; setHeld(false);
    segs = []; seg = null; userSwitches = []; motion.reset(); keptOrig = keep.checked; ai.reset();
    rec.disabled = true; stop.disabled = false; pause.disabled = false; $('reelresult').hidden = true;
    clearInterval(timer); timer = window.setInterval(tick, 50);
    tick();
  };

  /** Pauses the video and the recording while the music is gone, and picks both up again when it's back. */
  async function tick() {
    const r = recorder; if (!r || switching) return;
    const on = musicOn() && !held;
    if (state === 'recording' && !on) {
      r.pause(); vid.pause();
      recorded += (performance.now() - since) / 1000; state = 'paused';
      closeSeg();
    } else if ((state === 'waiting' || state === 'paused') && on) {
      if (r.state === 'paused') {
        // Resume at once: the paused video is already decoded, so it moves again within a frame, and no music is lost.
        r.resume(); void vid.play(); openSeg();
      } else {
        // First start: begin on the first frame the video actually shows, so picture and music start together.
        switching = true;
        try { await vid.play(); await nextFrame(); } finally { switching = false; }
        if (recorder !== r) return; // stopped meanwhile
        if (!musicOn()) { vid.pause(); return; } // the music dropped out again while the video started
        r.start(1000);
        capture.startRec(); openSeg(); userSwitches = [{ at: 0, ...stemState() }]; watchMotion();
      }
      since = performance.now(); state = 'recording';
    }
    look();
    say(held ? 'Paused. Press play to carry on.'
      : state === 'recording' ? 'Switch instruments any time, every change is recorded.'
      : state === 'paused' ? 'The music stopped, so the recording is paused. It carries on by itself when the music is back.'
      : engine.hasSource ? 'Waiting for the music. Recording starts by itself when it comes through.'
      : canShareAudio() ? 'Press Share audio and play your song. Recording starts by itself.' : 'Open a song file and play it. Recording starts by itself.');
  }

  function finish() {
    const r = recorder; if (!r) return;
    clearInterval(timer);
    if (state === 'recording') { recorded += (performance.now() - since) / 1000; closeSeg(); }
    const R = recorded, clipSegs = segs, sw = userSwitches;
    if (r.state !== 'inactive') r.stop(); else say('Stopped before anything was recorded.');
    r.stream.getVideoTracks().forEach((t) => t.stop());
    recorder = null; state = 'off'; vid.pause();
    setHeld(false);
    rec.disabled = !vid.src; stop.disabled = true; pause.disabled = true; look();
    const done = R >= 1 && clipSegs.length ? keepClip(R, clipSegs, sw) : capture.stopRec().then(() => capture.release());
    void done.finally(() => { if (!recorder) engine.holdStep('record', null); }); // after the music around the clip is kept
  }

  /** After Stop: wait for the music after the clip, lay it out on the clip's timeline, then empty the memory. */
  async function keepClip(R: number, clipSegs: Segment[], sw: Switch[]) {
    ai.preparing();
    await capture.stopRec();
    const music = new ClipMusic(capture, clipSegs, R);
    capture.release();
    const clip: Clip = {
      R, music, segments: clipSegs, userSwitches: sw,
      analysis: analyse(music.ch, music.sr, -music.pre),
      motion: [...motion.samples], cuts: motion.cuts(),
      origAudio: keptOrig && file ? await decodeVideoAudio(file, music.sr) : null,
    };
    ai.ready(clip, url, () => ({ url: outUrl, type: outType }));
  }
  /** Resolves when the video presents its next frame (i.e. it is really moving on screen). */
  function nextFrame() {
    return new Promise<void>((res) => {
      if ('requestVideoFrameCallback' in vid) vid.requestVideoFrameCallback(() => res());
      else (vid as HTMLVideoElement).addEventListener('timeupdate', () => res(), { once: true });
    });
  }
  function setHeld(v: boolean) {
    held = v; pause.setAttribute('aria-pressed', String(v));
    pause.textContent = v ? '▶' : '❚❚'; pause.setAttribute('aria-label', v ? 'Resume' : 'Pause');
  }
  pause.onclick = () => { if (recorder) { setHeld(!held); void tick(); } };
  stop.onclick = finish;
  vid.onended = finish;
}
