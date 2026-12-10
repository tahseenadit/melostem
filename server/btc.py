"""
BTC chord recognition (Bi-directional Transformer for Chord recognition, Park et al., ISMIR 2019,
https://github.com/jayg996/BTC-ISMIR19, MIT licence) re-implemented for inference in NumPy.

The forward pass follows the original PyTorch model exactly (8 layers, each a forward-masked and a backward-masked
self-attention block whose outputs are joined by a linear layer), so the original weights work unchanged and the
server needs no PyTorch. Weights come from server/tools/convert_btc_weights.py.

Input: 108 frames of log-CQT (144 bins, 24 per octave from C1, hop 2048 at 22050 Hz: ~0.093 s a frame, ~10 s a
window). Output: per-frame probabilities over 25 classes (12 major, 12 minor, N = no chord).
"""
from __future__ import annotations

import math
import os

import numpy as np

SAMPLE_RATE = 22050
HOP = 2048
N_BINS = 144
BINS_PER_OCTAVE = 24
TIMESTEP = 108
HIDDEN = 128
HEADS = 4
LAYERS = 8

# Class i < 24: root i // 2 (C = 0), minor if i is odd. 24 = no chord.
NO_CHORD = 24

DEFAULT_WEIGHTS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'models', 'btc_majmin.npz')


def cqt_features(y: np.ndarray) -> np.ndarray:
    """Log-magnitude CQT as BTC was trained on it: (frames, 144); frame j is centred on sample j * HOP."""
    import warnings

    import librosa  # imported lazily: it is slow to import and only needed here
    with warnings.catch_warnings():
        warnings.simplefilter('ignore')  # short first pieces make librosa warn about its FFT size
        c = librosa.cqt(y.astype(np.float32), sr=SAMPLE_RATE, n_bins=N_BINS, bins_per_octave=BINS_PER_OCTAVE, hop_length=HOP)
    return np.log(np.abs(c) + 1e-6).T.astype(np.float32)


def _timing_signal(length: int, channels: int) -> np.ndarray:
    position = np.arange(length, dtype=np.float64)
    n = channels // 2
    inv = np.exp(np.arange(n, dtype=np.float64) * -(math.log(1.0e4) / (n - 1)))
    t = position[:, None] * inv[None, :]
    return np.concatenate([np.sin(t), np.cos(t)], axis=1).astype(np.float32)


def _layer_norm(x: np.ndarray, gamma: np.ndarray, beta: np.ndarray, eps: float = 1e-6) -> np.ndarray:
    # As in the original: unbiased standard deviation, eps added to the std (not the variance).
    mean = x.mean(-1, keepdims=True)
    std = x.std(-1, ddof=1, keepdims=True)
    return gamma * (x - mean) / (std + eps) + beta


def _softmax(x: np.ndarray) -> np.ndarray:
    x = x - x.max(-1, keepdims=True)
    e = np.exp(x)
    return e / e.sum(-1, keepdims=True)


def _conv3(x: np.ndarray, w: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Conv1d over time with kernel 3, padding 1 on both sides. x: (T, Cin), w: (Cout, Cin, 3)."""
    p = np.pad(x, ((1, 1), (0, 0)))
    return p[:-2] @ w[:, :, 0].T + p[1:-1] @ w[:, :, 1].T + p[2:] @ w[:, :, 2].T + b


class BTC:
    def __init__(self, weights_path: str = DEFAULT_WEIGHTS):
        with np.load(weights_path) as z:
            self.w = {k: z[k] for k in z.files}
        self.mean = float(self.w.pop('feature_mean'))
        self.std = float(self.w.pop('feature_std'))
        self.timing = _timing_signal(TIMESTEP, HIDDEN)
        # Forward blocks see only the past and the present frame; backward blocks only the present and the future.
        self.mask_fwd = np.triu(np.full((TIMESTEP, TIMESTEP), -np.inf, dtype=np.float32), 1)
        self.mask_bwd = self.mask_fwd.T.copy()

    def _block(self, x: np.ndarray, p: str, mask: np.ndarray) -> np.ndarray:
        w = self.w
        xn = _layer_norm(x, w[p + 'layer_norm_mha.gamma'], w[p + 'layer_norm_mha.beta'])
        m = p + 'multi_head_attention.'
        t = x.shape[0]
        d = HIDDEN // HEADS

        def heads(a: np.ndarray) -> np.ndarray:
            return a.reshape(t, HEADS, d).transpose(1, 0, 2)

        q = heads(xn @ w[m + 'query_linear.weight'].T) * d ** -0.5
        k = heads(xn @ w[m + 'key_linear.weight'].T)
        v = heads(xn @ w[m + 'value_linear.weight'].T)
        att = _softmax(q @ k.transpose(0, 2, 1) + mask[:t, :t])
        ctx = (att @ v).transpose(1, 0, 2).reshape(t, HIDDEN)
        x = x + ctx @ w[m + 'output_linear.weight'].T
        xn = _layer_norm(x, w[p + 'layer_norm_ffn.gamma'], w[p + 'layer_norm_ffn.beta'])
        f = p + 'positionwise_convolution.layers.'
        y = np.maximum(_conv3(xn, w[f + '0.conv.weight'], w[f + '0.conv.bias']), 0)
        y = np.maximum(_conv3(y, w[f + '1.conv.weight'], w[f + '1.conv.bias']), 0)  # the original applies ReLU after both
        return x + y

    def probs(self, log_cqt: np.ndarray) -> np.ndarray:
        """(T, 144) log-CQT with T <= 108 -> (T, 25) chord probabilities."""
        w = self.w
        t = log_cqt.shape[0]
        assert 0 < t <= TIMESTEP
        x = (log_cqt - self.mean) / self.std
        x = x @ w['self_attn_layers.embedding_proj.weight'].T + self.timing[:t]
        for i in range(LAYERS):
            p = f'self_attn_layers.self_attn_layers.{i}.'
            a = self._block(x, p + 'attn_block.', self.mask_fwd)
            b = self._block(x, p + 'backward_attn_block.', self.mask_bwd)
            x = np.concatenate([a, b], axis=1) @ w[p + 'linear.weight'].T + w[p + 'linear.bias']
        x = _layer_norm(x, w['self_attn_layers.layer_norm.gamma'], w['self_attn_layers.layer_norm.beta'])
        return _softmax(x @ w['output_layer.output_projection.weight'].T + w['output_layer.output_projection.bias'])
