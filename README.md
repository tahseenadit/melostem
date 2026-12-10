# melostem

Split any song live: sing karaoke, keep the backing track, or just play around. Share a YouTube
tab, your whole screen's audio, or a virtual audio cable from Spotify, VLC or any other player, then
switch the **vocals, drums, bass and other instruments** on and off while the song plays. A line of
dots dances to the music around a face wearing headphones.

## How it works

[HT-Demucs](https://github.com/facebookresearch/demucs) (Meta, MIT) runs on your graphics card with
onnxruntime-web and WebGPU, in a Web Worker. The model loads automatically when the page opens
(downloaded once, then cached). Switching an instrument on or off is instant: the four parts are
already separated and are mixed live in the stem player.

The dots follow the music: each dot tracks its own slice of the spectrum (bass in the middle,
treble at the ends), and every kick drum sends a wave in from both ends.

## How live separation works

HT-Demucs works on fixed ~7.8 s segments. Every *step* the worker separates the latest 7.8 s, keeps only the
step-long slice that ends 0.5 s before the segment edge, and crossfades it onto the previous slice. Delay is roughly
step + 0.5 s + compute time. Every step separates a whole 7.8 s segment, so a shorter step means more work: the graphics
card has to run faster than real time by a factor of about 7.8 s / step. melostem starts at the shortest step (0.5 s)
to keep the delay low and the card busy, moves to 1, 2, 4 or 6 s steps if the card can't keep up, and moves back down
once it has been comfortably fast for a while. The page explains the current delay and whether the computer is keeping
up, in plain words. If the GPU falls behind, it skips ahead instead of drifting. While the model loads, one silent
separation warms it up (the first run compiles the GPU shaders), so the first song doesn't pay for that.

The work around the model is kept small: steps are whole numbers of STFT hops, so each window reuses the spectrogram
frames already computed for the previous one, and the left and right channels share one FFT in both the STFT and the
inverse STFT (about 37 ms per 0.5 s step instead of about 150 ms on one CPU core).

**Recording uses the graphics card too.** While a take is recorded under *Add music to your video, live*, or an AI edit
is rendered, separation works on steps of at least 1 s. Moving to a longer step never restarts the stream: the next
piece starts where the last one ended, the music waits a moment while it is gathered, and the recording pauses with
it, so the take has no gap and no skipped music. Shorter steps (which restart the stream to cut the delay) wait until
nothing is being recorded.

**Files are not separated live.** A song file opened with **Open a file** is decoded in full and separated ahead of
where it plays (5 s blocks, each cut from the middle of its own 7.8 s window, up to 20 s ahead), so it starts after a
single separation and plays without delay. Play, pause and seeking on the file's player are followed. If the browser
can't decode the file, it falls back to live separation. On phones and tablets, which give a tab much less memory, files are separated live and the warm-up at load time is skipped.

The model (about 126 MB, the fp16 split build from
[monteslu/htdemucs-web-onnx](https://huggingface.co/monteslu/htdemucs-web-onnx)) downloads on first
use and is cached by the browser. STFT pre-processing and iSTFT post-processing reproduce demucs'
own `_spec` / `_ispec` in `src/ai/demucs-dsp.ts`.

## Live guitar chord

Press **Guitar chords** (or <kbd>G</kbd>) to show the chord the guitar is playing, at the moment you hear it, with a
diagram of how to play it on a guitar (standard tuning: open shapes where players know them, otherwise the E- or
A-shape barre chord lowest on the neck; power chords as root, fifth and octave on the low strings). It is off by default and
the choice is remembered; while it is off, nothing is sent to the chord server. It reads the
**Other** part, which is where HT-Demucs puts the guitars (and also keys and synths, so those can sway it).

The chords come from [BTC](https://github.com/jayg996/BTC-ISMIR19) (Bi-directional Transformer for Chord
recognition, Park et al., ISMIR 2019, MIT), running on the melostem server (`server/`). The browser halves the Other
part to 22050 Hz and sends it piece by piece (16-bit PCM, about 44 KB a second). The server keeps about 12 s of each
stream, computes BTC's log-CQT features with librosa, and labels the last ~10 s at once, so every moment is judged
with the music around it. The labels are smoothed (probabilities averaged over ~0.5 s, and any chord shorter than
~0.45 s folded into its neighbours), so the chord holds steady instead of flickering. BTC knows major, minor and "no
chord". When a chord's third is missing from the guitar's spectrum it is shown as a power chord, e.g. **E5**; this
check is kept strict (an unclear chord stays E), and `CHORDS_POWER_THIRD_MAX` tunes it.

Timing: every separated block reaches the stem player before it plays, so the player passes a copy of the Other part
to the chord worker straight away and counts stream positions as it plays. The page shows the chord at the position
at the speakers now (the player's last report, the audio clock since then, minus the sound card's output latency).
The last few seconds are labelled again with every piece, as more of the music after them is known.

BTC runs in NumPy (`server/btc.py` re-implements the model's forward pass for the original weights), so the server
needs no PyTorch: about 60 ms of CPU per half second of music. The weights (`server/models/btc_majmin.npz`, 12 MB)
were converted from the original checkpoint with `server/tools/convert_btc_weights.py`. The detector sits behind a
small interface (`src/chords/types.ts`), so another model can replace it without touching the player or the UI.

### Running the server

```bash
pip install -r server/requirements.txt
npm run build
npm run server   # http://localhost:8000 serves the site and /api/chords
```

During development run `npm run server` next to `npm run dev`; Vite forwards `/api` to it. To serve the site from
somewhere else, set `VITE_CHORDS_URL` at build time and `CHORDS_ALLOW_ORIGINS` on the server.

On **Replit**, the server serves the built site too, so one process is enough. A `.replit` along these lines works:

```toml
modules = ["nodejs-20", "python-3.11"]
run = "npm install && npm run build && pip install -r server/requirements.txt && npm run server"

[[ports]]
localPort = 8000
externalPort = 80

[deployment]
build = "npm ci && npm run build && pip install -r server/requirements.txt"
run = "npm run server"
```

Each stream's context lives in the server's memory, so deploy on a single instance (a Reserved VM, or Autoscale with
at most one machine). If a piece lands on another instance, that stream simply starts over there.

## Add music to your video, live

Upload a video under **Add music to your video, live**, start your song, and press **Record music**. The video plays while melostem records the music you hear (with the instrument switches as they are, changes included) onto it, until you press **Stop recording** or the video ends. **Pause** / **Resume** holds the video and the recording whenever you like. If the music stops or is still buffering, the video and the recording pause at the exact moment the sound stops (the player can see the audio that is about to play) and carry on by themselves when it comes back. You can keep the video's own sound mixed in. The video is recorded in the browser (MediaRecorder: MP4 in Chrome, WebM elsewhere) and never uploaded.

### Fine-tune with AI (beta)

Still in an early stage: the page marks it as beta and says results can be rough.


After a recording, **Fine-tune with AI** hands the clip to an AI agent (Claude, with your own API key; OpenAI and Gemini are planned). While audio is shared, melostem keeps a rolling 3-second memory of the separated music; when you record it keeps that lead-in, the recording, and 3 seconds after Stop, so the agent can shift the music against the picture. The agent sees still frames and music measurements (beats, tempo, loudness per instrument, where the voice sings, and the video's cuts and movement peaks), never audio. It works in rounds with tools (`get_frames`, `get_music`, `try_edit`, `ask_user`, `finish`), at most 8, then melostem rebuilds the video with its plan: music offset, trims, instrument switches, music fills (for an advert, the agent asks you from which second to which second you hear it, then replaces that stretch with the same length of music copied from just before or after it, with crossfades at both joins, so nothing shifts in time; dropouts are filled the same way) and effects (lo-fi, reverb, fade in and fade out), which are rendered in the browser with an OfflineAudioContext. If you don't have a key yet, "Don't have an API key?" walks you through it and opens the provider's key page. The key is used from the browser straight to the provider and is only stored if you tick "Remember on this computer". Every download shows a copyright notice first. Code: `src/edit/`.

## Record your own mix

**Record your own mix** has two tracks. Track 1 records the music as you hear it, with your instrument switches and any
changes you make while it records. It only records while music actually plays, so pauses and buffering leave no gaps.
Track 2 records a microphone or any audio input, while track 1 plays back so you can sing along (use headphones).
Both are recorded as raw samples on the page's audio clock, so they start on the same sample. The mixer sets each
track's volume and the input's timing (it starts at the sound card's measured delay), previews the mix, and downloads
it as a 16-bit WAV file. If the mix would clip, it is scaled down. Each track can also be downloaded on its own.
A quick **Record** button next to *Karaoke: vocals off* records the song (track 1) without scrolling. *Play the music track while recording* becomes available once a song is recorded. Voice takes are
recorded in mono and kept as one clean channel raised to a good level (at most 8x). Code: `src/mix/`.

## Run it

```bash
npm install
npm run dev      # http://localhost:5173
npm test         # STFT round trip + streaming tests
npm run build
```

Use Chrome or Edge. There are three ways to feed it music:

- **Share audio, a tab:** pick the tab and tick **Share tab audio**. The tab's own sound is muted,
  so you only hear the karaoke version. This is the smoothest option for YouTube.
- **Share audio, entire screen:** tick **Share system audio** (Windows, ChromeOS, macOS 14.2+).
  melostem's own output is excluded from the capture, but other apps can't be muted from the
  browser, so you hear the original as well. Chrome can't capture sound from a single window.
- **Audio input (any app, clean):** install a virtual audio cable
  ([BlackHole](https://existential.audio/blackhole/) on macOS, [VB-Cable](https://vb-audio.com/Cable/)
  on Windows), set the music app's or the system's output to it, then in melostem choose the cable
  as input and your real speakers or headphones as output.

## Layout

```
src/
  main.ts                     UI wiring, keyboard shortcuts
  audio/engine.ts             audio graph, sources, AI start-up and pacing
  audio/tap-processor.ts      sends live audio to the AI worker
  audio/stem-player-processor.ts  plays AI stems with live per-instrument gains
  ai/separator.worker.ts      model download/cache, ONNX sessions, inference
  ai/streamer.ts              segmenting, slicing and crossfading for live input
  ai/demucs-dsp.ts            demucs-compatible STFT / iSTFT
  viz/stage.ts                dots, waves and the face
  chords/                     live chords: worker, BTC server client, timeline
server/                       chord server (BTC in NumPy, FastAPI), also serves the built site
```

Audio never leaves your computer.
