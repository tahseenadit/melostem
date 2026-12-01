/**
 * Add music to your video, live: the user uploads a video, presses Record, and melostem's live mix (the song
 * with the instrument switches applied) is recorded onto the video until they press Stop or it ends.
 * Recording pauses by itself while the music is gone, and whenever the user presses Pause.
 */
import type { Engine } from './audio/engine';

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
  let recorder: MediaRecorder | null = null, timer = 0, url = '', outUrl = '';

  keep.onchange = () => { orig.gain.value = keep.checked ? 1 : 0; };

  $<HTMLInputElement>('reelfile').onchange = (e) => {
    const f = (e.target as HTMLInputElement).files?.[0]; if (!f) return;
    if (recorder) finish();
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(f); vid.preload = 'auto'; vid.src = url;
    if (!origSrc) { origSrc = ac.createMediaElementSource(vid); origSrc.connect(orig); }
    rec.disabled = true;
    // Warm the decoder up (play a moment silently, then rewind) so Record starts the video instantly.
    vid.addEventListener('loadeddata', async () => {
      try { vid.muted = true; await vid.play(); await nextFrame(); } catch { /* fine */ }
      vid.pause(); vid.currentTime = 0; vid.muted = false;
      await new Promise((r) => vid.addEventListener('seeked', r, { once: true }));
      rec.disabled = false;
    }, { once: true });
    $('reelbox').classList.add('has');
    say(engine.hasSource ? 'Ready. Press Record music when the part of the song you want is playing.' : 'Video loaded. Now share audio and start your song, then press Record music.');
  };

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
      out.src = outUrl; dl.href = outUrl; dl.download = `melostem-reel.${type.startsWith('video/mp4') ? 'mp4' : 'webm'}`;
      $('reelresult').hidden = false;
      say(`Done: ${clock(recorded)} recorded. Preview it below or download it.`);
    };
    recorded = 0; state = 'waiting'; switching = false; setHeld(false);
    rec.disabled = true; stop.disabled = false; pause.disabled = false; $('reelbox').classList.add('rec');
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
    } else if ((state === 'waiting' || state === 'paused') && on) {
      if (r.state === 'paused') {
        // Resume at once: the paused video is already decoded, so it moves again within a frame, and no music is lost.
        r.resume(); void vid.play();
      } else {
        // First start: begin on the first frame the video actually shows, so picture and music start together.
        switching = true;
        try { await vid.play(); await nextFrame(); } finally { switching = false; }
        if (recorder !== r) return; // stopped meanwhile
        if (!musicOn()) { vid.pause(); return; } // the music dropped out again while the video started
        r.start(1000);
      }
      since = performance.now(); state = 'recording';
    }
    say(held ? `Paused at ${clock(total())}. Press Resume to carry on recording.`
      : state === 'recording' ? `● Recording ${clock(total())}. Switch instruments any time, it's all recorded.`
      : state === 'paused' ? `Paused at ${clock(total())}: waiting for the music. Recording carries on by itself when it's back.`
      : engine.hasSource ? 'Waiting for the music… Recording starts by itself when it comes through.'
      : 'Waiting for music. Press Share audio and play your song; recording starts by itself.');
  }

  function finish() {
    const r = recorder; if (!r) return;
    clearInterval(timer);
    if (state === 'recording') recorded += (performance.now() - since) / 1000;
    if (r.state !== 'inactive') r.stop(); else say('Stopped before anything was recorded.');
    r.stream.getVideoTracks().forEach((t) => t.stop());
    recorder = null; state = 'off'; vid.pause();
    setHeld(false);
    rec.disabled = !vid.src; stop.disabled = true; pause.disabled = true; $('reelbox').classList.remove('rec');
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
    pause.textContent = v ? '▶ Resume' : '❚❚ Pause';
  }
  pause.onclick = () => { if (recorder) { setHeld(!held); void tick(); } };
  stop.onclick = finish;
  vid.onended = finish;
}
