/**
 * Reels maker: the user uploads a video, presses Record, and melostem's live mix (the song with
 * the instrument switches applied) is recorded onto the video until they press Stop or it ends.
 */
import type { Engine } from './audio/engine';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const TYPES = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function setupReel(engine: Engine) {
  const vid = $<HTMLVideoElement>('reelvid'), out = $<HTMLVideoElement>('reelout');
  const rec = $<HTMLButtonElement>('reelrec'), stop = $<HTMLButtonElement>('reelstop');
  const keep = $<HTMLInputElement>('reelorig'), dl = $<HTMLAnchorElement>('reeldl');
  const say = (s: string) => { $('reelstatus').textContent = s; };
  const ac = engine.ac;
  const dest = ac.createMediaStreamDestination();
  engine.out.connect(dest); // what you hear, after the instrument switches
  const orig = ac.createGain(); orig.gain.value = 0; orig.connect(dest); orig.connect(ac.destination);
  let origSrc: MediaElementAudioSourceNode | null = null;
  let recorder: MediaRecorder | null = null, started = 0, timer = 0, url = '', outUrl = '';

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

  rec.onclick = async () => {
    const type = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    const cap = (vid as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream;
    if (!type || !cap) { say('This browser cannot record video. Use Chrome or Edge.'); return; }
    rec.disabled = true; say('Starting…');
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
      say(`Done: ${clock((performance.now() - started) / 1000)} recorded. Preview it below or download it.`);
    };
    // Start recording on the first frame the video actually shows, so picture and music begin together.
    const r = recorder;
    await vid.play(); await nextFrame();
    if (recorder !== r) return; // stopped meanwhile
    r.start(1000);
    started = performance.now();
    stop.disabled = false; $('reelbox').classList.add('rec');
    timer = window.setInterval(() => say(`● Recording ${clock((performance.now() - started) / 1000)}. Switch instruments any time, it's all recorded.`), 250);
  };

  function finish() {
    if (!recorder) return;
    clearInterval(timer);
    if (recorder.state !== 'inactive') recorder.stop(); else say('Stopped before anything was recorded.');
    recorder.stream.getVideoTracks().forEach((t) => t.stop());
    recorder = null; vid.pause();
    rec.disabled = !vid.src; stop.disabled = true; $('reelbox').classList.remove('rec');
  }
  /** Resolves when the video presents its next frame (i.e. it is really moving on screen). */
  function nextFrame() {
    return new Promise<void>((res) => {
      if ('requestVideoFrameCallback' in vid) vid.requestVideoFrameCallback(() => res());
      else (vid as HTMLVideoElement).addEventListener('timeupdate', () => res(), { once: true });
    });
  }
  stop.onclick = finish;
  vid.onended = finish;
}
