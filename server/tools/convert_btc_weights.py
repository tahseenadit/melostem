"""
Convert a pretrained BTC checkpoint (Park et al., ISMIR 2019, https://github.com/jayg996/BTC-ISMIR19, MIT licence)
to a plain NumPy .npz, so the chord server runs with NumPy alone: no PyTorch on the server.

The checkpoint is read with torch.load(weights_only=True): only tensors and NumPy scalars are allowed, so no code in
the file can run. Run once, wherever PyTorch is installed:

    python server/tools/convert_btc_weights.py BTC-ISMIR19/test/btc_model.pt server/models/btc_majmin.npz
"""
import sys

import numpy as np
import torch
from numpy._core.multiarray import scalar

src, dst = sys.argv[1], sys.argv[2]
allowed = [(scalar, 'numpy.core.multiarray.scalar'), np.dtype, type(np.dtype('float64')), type(np.dtype('float32'))]
with torch.serialization.safe_globals(allowed):
    cp = torch.load(src, map_location='cpu', weights_only=True)
arrays = {k: v.float().numpy() for k, v in cp['model'].items() if not k.startswith('output_layer.lstm.')}  # the LSTM is unused
arrays['feature_mean'] = np.float32(cp['mean'])
arrays['feature_std'] = np.float32(cp['std'])
np.savez(dst, **arrays)
print('wrote', dst, len(arrays), 'arrays')
