"""Chord server tests: python -m pytest server (needs pytest and httpx besides requirements.txt)."""
import numpy as np
from fastapi.testclient import TestClient

from app import app
from btc import HOP, NO_CHORD, SAMPLE_RATE
from live import LiveChords, smooth

SR = SAMPLE_RATE


def strum(notes, sec, drive=4.0):
    """A distorted guitar-like chord: sawtooth notes through tanh."""
    t = np.arange(int(sec * SR)) / SR
    x = np.zeros_like(t)
    for j, m in enumerate(notes):
        f = 440 * 2 ** ((m - 69) / 12) * (1 + 0.002 * (j - 1))
        for k in range(1, 21):
            if f * k > SR / 2 - 500:
                break
            x += 0.1 / k * np.sin(2 * np.pi * f * k * t)
    return (np.tanh(drive * x) * 0.3).astype(np.float32)


def live_labels(chords, sec=3.0, piece=0.5):
    """Stream the chords in pieces like the browser does; return the label at the middle of each chord."""
    y = np.concatenate([strum(c, sec) for c in chords])
    lc, tl, n = LiveChords(), {}, int(piece * SR)
    for s in range(0, len(y), n):
        for g in lc.push('t', 1, s, y[s:s + n]):
            tl[g['start']] = g['chord']['name'] if g['chord'] else None
    keys = sorted(tl)
    return [tl[max(k for k in keys if k <= (i + 0.5) * sec * SR)] for i in range(len(chords))]


def test_power_chords():
    assert live_labels([[40, 47, 52], [45, 52, 57], [43, 50, 55], [47, 54, 59]]) == ['E5', 'A5', 'G5', 'B5']


def test_triads():
    assert live_labels([[48, 52, 55, 60, 64], [45, 52, 57, 60, 64], [40, 47, 52, 56, 59, 64]]) == ['C', 'Am', 'E']


def test_silence_is_no_chord():
    segs = LiveChords().push('s', 1, 0, np.zeros(SR * 2, np.float32))
    assert segs and all(g['chord'] is None for g in segs)
    assert segs[1]['start'] - segs[0]['start'] == HOP


def test_smoothing_drops_blips():
    probs = np.full((40, 25), 0.01)
    probs[:, 0] = 1  # C throughout ...
    probs[20:22, 0], probs[20:22, 14] = 0, 1  # ... with a 2-frame G blip
    assert set(smooth(probs, np.zeros(40, bool))) == {0}
    quiet = np.zeros(40, bool)
    quiet[:10] = True
    assert smooth(probs, quiet)[0] == NO_CHORD


def test_api_round_trip():
    c = TestClient(app)
    assert c.get('/api/health').json()['ok']
    pcm = (strum([40, 47, 52], 2) * 32767).astype('<i2').tobytes()
    r = c.post('/api/chords', params={'sid': 'x', 'gen': 1, 'start': 0}, content=pcm)
    assert r.status_code == 200
    names = {g['chord']['name'] for g in r.json()['segments'] if g['chord']}
    assert names == {'E5'}
    assert c.post('/api/chords', params={'sid': 'x', 'gen': 1, 'start': 0}, content=b'abc').status_code == 400
