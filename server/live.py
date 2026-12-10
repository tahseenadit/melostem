"""
Live chords for a stream: the browser sends the guitar part ("other" stem) piece by piece, ahead of when it plays.
Each piece is added to a rolling ~12 s buffer; BTC labels the last 108 frames (~10 s) at once, so every frame sees
the music before and after it. Labels are smoothed, so the chord doesn't flicker, and a major or minor chord whose
third is missing is shown as a power chord (E5).

The frames near the newest audio have little future to look at, so the last few seconds are sent again with each
piece; the browser keeps the newest label for each frame.
"""
from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass, field

import numpy as np

from btc import BTC, HOP, NO_CHORD, SAMPLE_RATE, TIMESTEP, cqt_features

NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']

#: Seconds of audio kept: a full BTC window plus room for the CQT's longest (lowest) filters.
CONTEXT = 12.0
#: Seconds before the newest audio that are labelled again with each piece.
RELABEL = 4.0
#: Frames averaged (centred) before picking a chord, and the shortest chord kept, in frames (~0.093 s each).
PROB_SMOOTH = 5
MIN_RUN = 5
#: A chord whose stronger third is under this share of its root or fifth is shown as a power chord (no third).
#: (Median over the chord's frames.) Distorted synthetic power chords measure 0.08-0.10 and synthetic triads 0.36+,
#: but most real triads in a full mix measure 0.12-0.35, so this is kept tight: an unclear chord stays E rather than
#: E5. Set CHORDS_POWER_THIRD_MAX=0 to never show power chords; raise it if power chords show as major/minor.
POWER_THIRD_MAX = float(os.environ.get('CHORDS_POWER_THIRD_MAX', '0.12'))
#: Below this RMS (about -50 dBFS) a frame counts as silent.
QUIET = 0.003
#: Sessions idle for this long are dropped.
IDLE = 120.0


def third_ratio(log_cqt: np.ndarray, root: int) -> float:
    """Median over frames of (stronger third) / (stronger of root and fifth). Near 0: no third, a power chord."""
    mag = np.exp(log_cqt).reshape(len(log_cqt), -1, 12, 2).sum(axis=(1, 3))  # (T, 12) chroma, bin 0 = C
    top = np.maximum(mag[:, root], mag[:, (root + 7) % 12])
    third = np.maximum(mag[:, (root + 3) % 12], mag[:, (root + 4) % 12])
    return float(np.median(third / np.maximum(top, 1e-9)))


def chord_label(cls: int, log_cqt: np.ndarray, confidence: float) -> dict | None:
    """BTC class -> label; `log_cqt` holds the frames of the whole chord, for the power-chord check."""
    if cls == NO_CHORD:
        return None
    root, minor = cls // 2, cls % 2 == 1
    name = NOTE_NAMES[root]
    if third_ratio(log_cqt, root) <= POWER_THIRD_MAX:
        return {'name': name + '5', 'root': root, 'quality': 'power', 'confidence': confidence}
    return {'name': name + ('m' if minor else ''), 'root': root, 'quality': 'minor' if minor else 'major', 'confidence': confidence}


def smooth(probs: np.ndarray, quiet: np.ndarray) -> np.ndarray:
    """Average probabilities over a few frames, pick the best chord, then fold chords shorter than MIN_RUN frames into
    their neighbours, so a chord only changes when the new one lasts."""
    k = np.ones(PROB_SMOOTH) / PROB_SMOOTH
    pad = PROB_SMOOTH // 2
    p = np.pad(probs, ((pad, pad), (0, 0)), mode='edge')
    avg = np.stack([np.convolve(p[:, c], k, mode='valid') for c in range(probs.shape[1])], axis=1)
    cls = avg.argmax(1)
    cls[quiet] = NO_CHORD
    # Run-length filter: repeatedly merge the shortest run under MIN_RUN into its longer neighbour.
    while True:
        starts = np.flatnonzero(np.r_[True, cls[1:] != cls[:-1]])
        lens = np.diff(np.r_[starts, len(cls)])
        short = [i for i in range(len(starts)) if lens[i] < MIN_RUN]
        if not short or len(starts) == 1:
            return cls
        i = min(short, key=lambda j: lens[j])
        left = lens[i - 1] if i > 0 else -1
        right = lens[i + 1] if i + 1 < len(starts) else -1
        nb = i - 1 if left >= right else i + 1
        cls[starts[i]:starts[i] + lens[i]] = cls[starts[nb]]


@dataclass
class Session:
    gen: int = -1
    #: Rolling audio at 22050 Hz, and the stream position (in 22050 Hz samples) of its first sample.
    audio: np.ndarray = field(default_factory=lambda: np.zeros(0, np.float32))
    start: int = 0
    #: Stream position the next piece must start at (a gap or a new stream starts over).
    expect: int = -1
    seen: float = field(default_factory=time.monotonic)
    lock: threading.Lock = field(default_factory=threading.Lock)


class LiveChords:
    def __init__(self, model: BTC | None = None):
        self.model = model or BTC()
        self.sessions: dict[str, Session] = {}
        self.lock = threading.Lock()

    def _session(self, sid: str) -> Session:
        now = time.monotonic()
        with self.lock:
            for k in [k for k, s in self.sessions.items() if now - s.seen > IDLE]:
                del self.sessions[k]
            s = self.sessions.setdefault(sid, Session())
            s.seen = now
            return s

    def push(self, sid: str, gen: int, start: int, samples: np.ndarray) -> list[dict]:
        """`samples`: mono float32 at 22050 Hz starting at stream position `start` (22050 Hz samples).
        Returns segments [{start, end, chord}] in 22050 Hz stream samples."""
        s = self._session(sid)
        with s.lock:
            if gen != s.gen or start != s.expect:
                # New stream or a gap: start over, with frame 0 of the grid on this piece's first sample.
                s.gen, s.audio, s.start = gen, np.zeros(0, np.float32), start
            s.audio = np.concatenate([s.audio, samples.astype(np.float32)])
            s.expect = start + len(samples)
            keep = int(CONTEXT * SAMPLE_RATE) // HOP * HOP
            if len(s.audio) > keep:
                cut = (len(s.audio) - keep) // HOP * HOP  # whole frames, so the grid stays put
                s.audio, s.start = s.audio[cut:], s.start + cut
            return self._label(s, new_from=start)

    def _label(self, s: Session, new_from: int) -> list[dict]:
        y = s.audio
        if len(y) < HOP:
            return []
        feats = cqt_features(y)
        n = min(len(feats), 1 + (len(y) - 1) // HOP)  # frames centred inside the audio
        feats = feats[:n]
        lo = max(0, n - TIMESTEP)
        win = feats[lo:n]
        probs = self.model.probs(win)
        # Loudness per frame (centred), to keep silence as "no chord".
        pad = np.pad(y, (HOP // 2, HOP // 2))
        rms = np.array([np.sqrt(np.mean(pad[j * HOP:(j + 1) * HOP] ** 2)) for j in range(lo, n)])
        cls = smooth(probs, rms < QUIET)

        first = max(lo, int((new_from - s.start) / HOP - RELABEL * SAMPLE_RATE / HOP))
        out: list[dict] = []
        # One label per run (power or not is decided on the whole run's chroma), split back into frames.
        j = first - lo
        while j < len(cls):
            e = j
            while e < len(cls) and cls[e] == cls[j]:
                e += 1
            a, b = j, e
            # Look at the whole run, including frames before `first`, for a steadier power-chord decision.
            while a > 0 and cls[a - 1] == cls[j]:
                a -= 1
            conf = float(probs[a:b, cls[j]].mean())
            label = chord_label(int(cls[j]), win[a:b], round(conf, 3))
            for f in range(j, e):
                c = s.start + (lo + f) * HOP
                out.append({'start': c - HOP // 2, 'end': c + HOP // 2, 'chord': label})
            j = e
        return out
