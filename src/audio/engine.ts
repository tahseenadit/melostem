/**
 * Audio engine: one input (a shared tab / whole-system audio, or a local file) goes to the AI
 * worker; the separated stems come back to the stem player, which mixes them with live
 * per-instrument switches and feeds the speakers and the visualiser.
 *
 *   input ─ tap → AI worker → stem player ─ out ─ analyser ─ speakers
 */
import tapUrl from './tap-processor.ts?worker&url';
import playerUrl from './stem-player-processor.ts?worker&url';
import { canShareAudio } from '../device';
import { ChordTimeline } from '../chords/timeline';
import type { ChordLabel } from '../chords/types';

/**
 * Phones and tablets have far less memory per tab, and the browser closes a tab that uses too much ("Can't open
 * this page"). There, skip the warm-up separation at load time and don't hold a whole decoded song in memory.
 */
const LIGHT = !canShareAudio();

/** UI stem order. */
export const STEM_NAMES = ['Vocals', 'Drums', 'Bass', 'Other'] as const;
/** File element events that change what should play. ('ended' is left out: the last moments still play from the queue.) */
const FILE_EVENTS = ['play', 'pause', 'seeking', 'seeked'] as const;
/** UI index -> HT-Demucs index (drums, bass, other, vocals). */
const UI_TO_AI = [3, 0, 1, 2];
/**
 * Separation step in seconds. Every step the whole ~7.8 s window is separated again, so a step of 0.5 s
 * costs four times the work of a 2 s step, but the delay is shorter (about step + 0.5 s + compute time).
 * The app starts at the shortest step and moves up only when the graphics card can't keep up,
 * and back down when it can again.
 */
const STEPS = [0.5, 1, 2, 4, 6];
/** Move to a longer step after this many slow blocks in a row (speed under SLOW). */
const SLOW = 1.1, SLOW_BLOCKS = 2;
/** Move back to a shorter step when it would still run this many times faster than the music, for FAST_BLOCKS in a row. */
const FAST = 1.4, FAST_BLOCKS = 12;

export interface AiStatus {
  state: 'loading' | 'ready' | 'running' | 'error';
  text: string;
  progress?: number;
  /** how many times faster than the music the AI separates */
  speed?: number;
  /** seconds between the original sound and what you hear */
  delay?: number;
  /** a whole file is being separated ahead of where it plays, so there is no delay */
  file?: boolean;
  buffering?: boolean;
  slowedDown?: boolean;
}

export class Engine {
  readonly ac = new AudioContext({ sampleRate: 44100, latencyHint: 'playback' });
  readonly input = new GainNode(this.ac, { channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
  readonly out = new GainNode(this.ac);
  readonly analyser = new AnalyserNode(this.ac, { fftSize: 2048, smoothingTimeConstant: 0.25 });
  stems = [true, true, true, true];
  levels = [0, 0, 0, 0];
  /** True while music is actually coming out (any instrument, before the mute switches); false while paused or buffering. */
  flowing = false;
  /** performance.now() when `flowing` last changed. */
  flowChanged = 0;
  /** Called the moment the music stops or starts again. */
  readonly flowListeners = new Set<(on: boolean) => void>();
  /** Called with each captured chunk of separated audio (8 channels: drums, bass, other, vocals × L/R), stamped with the audio clock. */
  onCapture: ((frame: number, data: Float32Array[]) => void) | null = null;
  /** Called when a source starts (true) or stops (false). */
  readonly sourceListeners = new Set<(on: boolean) => void>();
  /** Called whenever an instrument switch changes. */
  readonly stemListeners = new Set<() => void>();
  /** Live chord detection on the "other" stem: loading, working, or unavailable (with why). */
  chordState: 'off' | 'loading' | 'ready' | 'error' = 'off';
  /** The guitar chord readout is switched on (off by default: no audio goes to the chord server while off). */
  chordsOn = false;
  ai: AiStatus = { state: 'loading', text: 'Getting the AI ready…', progress: 0 };
  onChange: () => void = () => {};

  private step = 0;
  private slowCount = 0;
  private fastCount = 0;
  /** While something is being recorded, the step never goes below this index and never restarts the stream. */
  private minStep = 0;
  private holds = new Map<string, number>();
  /** Bumped on every restart; the worker stamps blocks with it and the player drops older ones. */
  private gen = 0;
  /** Set while a file plays from memory: separated ahead of its playhead instead of live. */
  private fileEl?: HTMLMediaElement;
  private readonly onFileEvent = () => { if (!this.fileEl?.ended) this.syncFile(); };
  private tap?: AudioWorkletNode;
  private player?: AudioWorkletNode;
  private worker?: Worker;
  private source?: AudioNode;
  private stream?: MediaStream;
  private ready: Promise<void>;
  private chordWorker?: Worker;
  private readonly chords = new ChordTimeline();
  /** Last report from the player: stream sample `pos` of generation `gen` was at the output at audio frame `frame`. */
  private heard = { gen: -1, pos: 0, frame: 0, playing: false };

  constructor() {
    this.out.connect(this.analyser);
    this.out.connect(this.ac.destination);
    this.ready = this.init();
  }

  private async init() {
    await Promise.all([tapUrl, playerUrl].map((u) => this.ac.audioWorklet.addModule(u)));
    this.tap = new AudioWorkletNode(this.ac, 'melostem-tap', { numberOfOutputs: 0 });
    this.input.connect(this.tap);
    this.player = new AudioWorkletNode(this.ac, 'melostem-stem-player', { numberOfInputs: 0, outputChannelCount: [2] });
    this.player.connect(this.out);
    this.player.port.onmessage = (e) => {
      if (e.data.type === 'flow') {
        this.flowing = e.data.on; this.flowChanged = performance.now();
        this.flowListeners.forEach((f) => f(this.flowing));
        return;
      }
      if (e.data.type === 'cap') { this.onCapture?.(e.data.frame, e.data.data); return; }
      if (e.data.type !== 'level') return;
      this.levels = UI_TO_AI.map((a) => e.data.rms[a]);
      this.heard = { gen: e.data.gen, pos: e.data.pos, frame: e.data.frame, playing: e.data.playing };
      const buffering = !e.data.playing && !!this.source;
      if (buffering !== this.ai.buffering) { this.ai = { ...this.ai, buffering }; this.onChange(); }
    };
    this.sendStems();
    this.loadAi();
  }

  // ---------- sources ----------
  async shareAudio(): Promise<{ surface: string }> {
    await this.ready; await this.ac.resume();
    const stream = await navigator.mediaDevices.getDisplayMedia({
      // We only want the sound. Keep the picture tiny and slow so screen capture doesn't
      // compete with the AI for the graphics card.
      video: { frameRate: 1, width: { max: 320 }, height: { max: 240 } },
      audio: {
        suppressLocalAudioPlayback: true, // a shared tab goes quiet; only our processed sound plays
        restrictOwnAudio: true, // whole-screen sound must not include our own output (feedback loop)
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      } as MediaTrackConstraints,
      systemAudio: 'include',
      surfaceSwitching: 'include',
      selfBrowserSurface: 'exclude',
    } as DisplayMediaStreamOptions);
    const surface = (stream.getVideoTracks()[0]?.getSettings() as { displaySurface?: string }).displaySurface ?? 'browser';
    if (!stream.getAudioTracks().length) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error(surface === 'window'
        ? 'Chrome cannot capture sound from a single window. Share the tab instead, or for apps like Spotify or VLC use "Audio input" with a virtual audio cable.'
        : surface === 'monitor'
          ? 'No sound came through. Tick "Share system audio" in the picker. On a Mac this needs macOS 14.2 or newer; otherwise use "Audio input" with a virtual audio cable.'
          : 'No sound came through. Tick "Share tab audio" in the picker.');
    }
    stream.getVideoTracks().forEach((t) => (t.enabled = false));
    this.setSource(this.ac.createMediaStreamSource(stream), stream);
    stream.getAudioTracks()[0].addEventListener('ended', () => this.stopSource());
    return { surface };
  }

  /** Audio inputs (asks for microphone permission once so device names are visible). */
  async listInputs(): Promise<MediaDeviceInfo[]> {
    let devs = await navigator.mediaDevices.enumerateDevices();
    if (!devs.some((d) => d.kind === 'audioinput' && d.label)) {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
      devs = await navigator.mediaDevices.enumerateDevices();
    }
    return devs.filter((d) => d.kind === 'audioinput');
  }

  async listOutputs(): Promise<MediaDeviceInfo[]> {
    return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
  }

  /** Listen to an audio input, e.g. a virtual cable (BlackHole, VB-Cable) that a music app plays into. */
  async useInput(deviceId: string): Promise<void> {
    await this.ready; await this.ac.resume();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: deviceId }, channelCount: 2, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    this.setSource(this.ac.createMediaStreamSource(stream), stream);
  }

  /** Play the result on a specific output (needed when the system output is a virtual cable). */
  async setOutput(deviceId: string): Promise<void> {
    const ac = this.ac as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    if (ac.setSinkId) await ac.setSinkId(deviceId);
  }

  /**
   * Play a local file. When the file can be decoded, the whole song is handed to the AI, which separates it
   * ahead of the playhead: the music starts after one separation (well under a second) and is not delayed.
   * The element stays the player's controls (play, pause, seek); its own sound is replaced by the separated one.
   * If the file can't be decoded here, it is separated live like shared audio.
   */
  async playFile(el: HTMLMediaElement, file?: Blob): Promise<void> {
    await this.ready; await this.ac.resume();
    const anyEl = el as HTMLMediaElement & { _melostem?: MediaElementAudioSourceNode };
    anyEl._melostem ??= this.ac.createMediaElementSource(el);
    let song: AudioBuffer | null = null;
    if (file && !LIGHT) { try { song = await this.ac.decodeAudioData(await file.arrayBuffer()); } catch { song = null; } }
    if (!song || !this.worker) { this.setSource(anyEl._melostem); return; }
    const l = song.getChannelData(0).slice(), r = (song.numberOfChannels > 1 ? song.getChannelData(1) : song.getChannelData(0)).slice();
    this.worker.postMessage({ type: 'file', l, r }, [l.buffer, r.buffer]);
    this.setSource(anyEl._melostem, undefined, el);
  }

  private setSource(node: AudioNode, stream?: MediaStream, fileEl?: HTMLMediaElement) {
    this.stopSource();
    if (this.chordsOn) this.startChords();
    this.source = node; this.stream = stream;
    if (fileEl) {
      // Not connected to the input: the element is muted (its sound goes nowhere) and the separated file plays instead.
      this.fileEl = fileEl;
      for (const ev of FILE_EVENTS) fileEl.addEventListener(ev, this.onFileEvent);
    } else node.connect(this.input);
    this.ai = { ...this.ai, file: !!fileEl, speed: undefined, delay: undefined };
    this.restartAi();
    this.sourceListeners.forEach((f) => f(true));
    this.onChange();
  }

  stopSource() {
    if (this.fileEl) for (const ev of FILE_EVENTS) this.fileEl.removeEventListener(ev, this.onFileEvent);
    this.fileEl = undefined;
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    const had = !!this.source;
    this.source = undefined; this.stream = undefined;
    this.restartAi();
    if (had) this.sourceListeners.forEach((f) => f(false));
    this.onChange();
  }

  get hasSource() { return !!this.source; }
  /** A source is connected but no music has come through for a moment (paused, or the AI is still catching up). */
  get waiting() { return !!this.source && !this.flowing && (this.flowChanged === 0 || performance.now() - this.flowChanged > 500); }

  // ---------- instruments ----------
  setStem(i: number, on: boolean) { this.stems[i] = on; this.sendStems(); this.stemListeners.forEach((f) => f()); this.onChange(); }
  /** Turn capturing of the separated audio on or off. */
  setCapture(on: boolean) { void this.ready.then(() => this.player?.port.postMessage({ capture: on })); }
  /** The audio clock right now, in samples (matches the frames stamped on captured chunks). */
  get nowFrame() { return Math.round(this.ac.currentTime * this.ac.sampleRate); }

  private sendStems() {
    const g = [0, 0, 0, 0];
    this.stems.forEach((v, ui) => (g[UI_TO_AI[ui]] = v ? 1 : 0));
    this.player?.port.postMessage({ gains: g });
  }

  // ---------- chords ----------
  /** Switch the guitar chord readout on or off. */
  setChords(on: boolean) {
    this.chordsOn = on;
    void this.ready.then(() => {
      if (on && this.source) this.startChords();
      this.player?.port.postMessage({ sendChords: on });
    });
    this.onChange();
  }

  /**
   * Start the chord worker the first time chords are switched on with music playing. The player sends it the "other" stem as each block is
   * queued, so the chord server has worked the chords out before the audio plays.
   */
  private startChords() {
    if (this.chordWorker || !this.player) return;
    const w = new Worker(new URL('../chords/chords.worker.ts', import.meta.url), { type: 'module' });
    this.chordWorker = w; this.chordState = 'loading';
    const ch = new MessageChannel();
    this.player.port.postMessage({ chordPort: ch.port1 }, [ch.port1]);
    w.postMessage({ port: ch.port2 }, [ch.port2]);
    w.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'segments') this.chords.add(d.gen, d.segs);
      else if (d.type === 'ready' || d.type === 'error') { this.chordState = d.type; this.onChange(); }
    };
    w.onerror = () => { this.chordState = 'error'; this.onChange(); };
  }

  /**
   * The chord in the guitar part at the moment you hear it: the stream position at the speakers right now is the
   * player's last report, moved on by the audio clock since then, minus the output latency of the sound card.
   * undefined: nothing known for this moment; null: no chord (silence, or nothing clear).
   */
  chordNow(): ChordLabel | null | undefined {
    const h = this.heard, sr = this.ac.sampleRate;
    if (!this.chordsOn || !this.source || h.gen < 0) return undefined;
    const since = h.playing ? Math.min(4096, Math.max(0, this.ac.currentTime * sr - h.frame)) : 0;
    const out = this.ac as AudioContext & { outputLatency?: number };
    const late = ((out.outputLatency ?? 0) + this.ac.baseLatency) * sr;
    return this.chords.at(h.gen, h.pos + since - late);
  }

  // ---------- AI ----------
  private loadAi() {
    const w = new Worker(new URL('../ai/separator.worker.ts', import.meta.url), { type: 'module' });
    this.worker = w;
    const tapCh = new MessageChannel(), playCh = new MessageChannel();
    this.tap!.port.postMessage({ port: tapCh.port1 }, [tapCh.port1]);
    this.player!.port.postMessage({ port: playCh.port1 }, [playCh.port1]);
    w.postMessage({ type: 'ports', tap: tapCh.port2, player: playCh.port2 }, [tapCh.port2, playCh.port2]);
    w.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'progress') {
        this.ai = d.phase === 'download'
          ? { state: 'loading', text: d.cached ? 'Loading the AI from your browser…' : `Downloading the AI (first time only): ${(d.done / 1e6).toFixed(0)} of about ${(d.total / 1e6).toFixed(0)} MB`, progress: Math.min(0.95, d.done / d.total) }
          : d.phase === 'warmup'
            ? { state: 'loading', text: 'Warming up the AI on your graphics card…', progress: 0.99 }
            : { state: 'loading', text: 'Preparing the AI on your graphics card…', progress: 0.95 + 0.04 * (d.done / d.total) };
      } else if (d.type === 'ready') {
        this.ai = { state: 'ready', text: 'AI ready', file: !!this.fileEl };
        this.restartAi();
      } else if (d.type === 'stats') {
        this.ai = { ...this.ai, state: 'running', speed: d.realtime, delay: d.latency, file: !!d.file };
        if (!d.file) this.adaptStep(d.realtime);
      } else if (d.type === 'skip') {
        this.adaptStep(0);
      } else if (d.type === 'error') {
        this.ai = { state: 'error', text: d.message };
      }
      this.onChange();
    };
    w.postMessage({ type: 'config', hop: STEPS[this.step], margin: 0.5 });
    w.postMessage({ type: 'load', warmup: !LIGHT });
  }

  /**
   * Keep the graphics card as busy as it can manage: the shortest step whose separations still finish
   * faster than the music plays. Too slow → a longer step (more delay, less work). Comfortably fast for a
   * while → back to a shorter one. A separation costs about the same whatever the step, so the speed at
   * a shorter step is the current speed scaled by the ratio of the steps.
   */
  private adaptStep(speed: number) {
    this.slowCount = speed < SLOW ? this.slowCount + 1 : 0;
    const shorter = this.step > this.minStep ? speed * STEPS[this.step - 1] / STEPS[this.step] : 0;
    this.fastCount = shorter >= FAST && !this.holds.size ? this.fastCount + 1 : 0;
    if (this.slowCount >= SLOW_BLOCKS && this.step < STEPS.length - 1) this.setStep(this.step + 1);
    else if (this.fastCount >= FAST_BLOCKS) this.setStep(this.step - 1);
  }

  /**
   * Longer steps are switched to seamlessly: the stream carries on where it was, the music pauses for a moment
   * while the longer piece is gathered (recordings pause with it, so they stay seamless), and nothing is skipped.
   * Shorter steps restart the stream, dropping what is queued, to actually shrink the delay; that never happens
   * while something is being recorded.
   */
  private setStep(next: number) {
    if (next === this.step) return;
    const up = next > this.step;
    this.step = next; this.slowCount = 0; this.fastCount = 0;
    this.ai = { ...this.ai, slowedDown: this.step > 0 };
    this.worker?.postMessage({ type: 'config', hop: STEPS[this.step], seamless: up });
    if (!up) this.restartAi();
  }

  /**
   * Recording a video (or rendering an AI edit) also needs the graphics card, so while any hold is on, separation
   * works on at least `seconds`-long steps (raised seamlessly) and never restarts. Holds are named so several
   * features can hold at once; with none left, the step is free to come back down.
   */
  holdStep(name: string, seconds: number | null) {
    if (seconds == null) this.holds.delete(name); else this.holds.set(name, Math.max(0, STEPS.findIndex((s) => s >= seconds)));
    this.minStep = Math.max(0, ...this.holds.values());
    if (this.step < this.minStep && !this.fileEl) this.setStep(this.minStep);
  }

  /** Start a fresh stream: the player drops whatever it still holds from the previous one. */
  private newGen(): number {
    this.player?.port.postMessage({ type: 'reset', gen: ++this.gen });
    return this.gen;
  }

  private restartAi() {
    if (!this.worker || this.ai.state === 'loading' || this.ai.state === 'error') return;
    if (this.fileEl) { this.tap?.port.postMessage({ on: false }); this.syncFile(); return; }
    if (this.step < this.minStep) { this.step = this.minStep; this.worker.postMessage({ type: 'config', hop: STEPS[this.step] }); }
    this.worker.postMessage({ type: this.source ? 'start' : 'stop', gen: this.newGen() });
    this.tap?.port.postMessage({ on: !!this.source });
  }

  /** Follow the file's own controls: separate from where it is playing, or stop while it is paused or seeking. */
  private syncFile() {
    const el = this.fileEl;
    if (!el || !this.worker || this.ai.state === 'loading' || this.ai.state === 'error') return;
    const gen = this.newGen();
    if (!el.paused && !el.seeking) this.worker.postMessage({ type: 'fileplay', gen, pos: Math.round(el.currentTime * this.ac.sampleRate) });
    else this.worker.postMessage({ type: 'stop', gen });
  }
}
