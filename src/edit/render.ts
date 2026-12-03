/**
 * Builds the edited video: plays the recorded clip (trimmed) and records it again with the edited soundtrack.
 * It runs in real time, starting on the clip's first shown frame so picture and sound stay together.
 */
export async function renderVideo(
  vid: HTMLVideoElement, src: string, trimStart: number, length: number,
  L: Float32Array<ArrayBuffer>, R: Float32Array<ArrayBuffer>, sr: number, mime: string, onProgress: (f: number) => void,
): Promise<Blob> {
  const ctx = new AudioContext({ sampleRate: sr });
  const buf = ctx.createBuffer(2, L.length, sr);
  buf.copyToChannel(L, 0); buf.copyToChannel(R, 1);
  const dest = ctx.createMediaStreamDestination();
  vid.muted = true; vid.src = src;
  await new Promise((r) => vid.addEventListener('loadeddata', r, { once: true }));
  // Recorded files are not always seekable; if the seek doesn't land, play from the start and wait.
  if (trimStart > 0) {
    vid.currentTime = trimStart;
    await Promise.race([new Promise((r) => vid.addEventListener('seeked', r, { once: true })), new Promise((r) => setTimeout(r, 1500))]);
    if (Math.abs(vid.currentTime - trimStart) > 0.1) vid.currentTime = 0;
  }
  const cap = (vid as HTMLVideoElement & { captureStream(): MediaStream }).captureStream();
  const stream = new MediaStream([...cap.getVideoTracks(), ...dest.stream.getAudioTracks()]);
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8e6, audioBitsPerSecond: 192e3 });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise<void>((r) => (rec.onstop = () => r()));
  await ctx.resume();
  await vid.play();
  await new Promise<void>((resolve) => {
    let started = false;
    const onFrame = (_: number, meta: { mediaTime: number }) => {
      if (!started && meta.mediaTime >= trimStart - 0.02) {
        started = true;
        const node = ctx.createBufferSource(); node.buffer = buf; node.connect(dest);
        node.start(0, Math.max(0, meta.mediaTime - trimStart));
        rec.start(1000);
      }
      if (started) onProgress(Math.min(1, (meta.mediaTime - trimStart) / length));
      if (started && (meta.mediaTime >= trimStart + length - 0.02 || vid.ended)) { resolve(); return; }
      vid.requestVideoFrameCallback(onFrame);
    };
    vid.requestVideoFrameCallback(onFrame);
    vid.addEventListener('ended', () => resolve(), { once: true });
  });
  vid.pause();
  if (rec.state !== 'inactive') rec.stop();
  await done;
  cap.getVideoTracks().forEach((t) => t.stop());
  void ctx.close();
  return new Blob(chunks, { type: mime.split(';')[0] });
}
