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
    url = URL.createObjectURL(f); vid.src = url; vid.currentTime = 0;
    $('reelbox').classList.add('has');
    rec.disabled = false;
    say(engine.hasSource ? 'Ready. Press Record music when the part of the song you want is playing.' : 'Video loaded. Now share audio and start your song, then press Record music.');
  };

  rec.onclick = async () => {
    const type = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    const cap = (vid as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream;
    if (!type || !cap) { say('This browser cannot record video. Use Chrome or Edge.'); return; }
    await ac.resume();
    if (!origSrc) { origSrc = ac.createMediaElementSource(vid); origSrc.connect(orig); }
    if (vid.ended || vid.currentTime >= vid.duration - 0.05) vid.currentTime = 0;
    await vid.play();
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
    recorder.start(1000);
    started = performance.now();
    rec.disabled = true; stop.disabled = false; $('reelbox').classList.add('rec');
    timer = window.setInterval(() => say(`● Recording ${clock((performance.now() - started) / 1000)}. Switch instruments any time, it's all recorded.`), 250);
  };

  function finish() {
    if (!recorder) return;
    clearInterval(timer);
    if (recorder.state !== 'inactive') recorder.stop();
    recorder.stream.getVideoTracks().forEach((t) => t.stop());
    recorder = null; vid.pause();
    rec.disabled = !vid.src; stop.disabled = true; $('reelbox').classList.remove('rec');
  }
  stop.onclick = finish;
  vid.onended = finish;
}
