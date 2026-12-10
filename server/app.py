"""
melostem server: live chord recognition with BTC, and the built site (dist/) so one process serves everything
(e.g. on Replit).

    pip install -r server/requirements.txt
    npm run build
    uvicorn app:app --app-dir server --host 0.0.0.0 --port 8000

POST /api/chords?sid=<stream id>&gen=<generation>&start=<position>
    body: mono 16-bit little-endian PCM at 22050 Hz, the next piece of the guitar part ("other" stem).
    `start` is the piece's position in the stream, in 22050 Hz samples.
    Returns {"segments": [{"start", "end", "chord": {"name", "root", "quality", "confidence"} | null}]},
    positions in 22050 Hz samples.
"""
from __future__ import annotations

import os

import numpy as np
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from btc import SAMPLE_RATE
from live import LiveChords

#: Longest piece accepted (a file played from memory sends 5 s blocks).
MAX_SECONDS = 30

app = FastAPI(title='melostem')
# The dev server (Vite) proxies /api, so this only matters when the site is served from somewhere else.
origins = [o for o in os.environ.get('CHORDS_ALLOW_ORIGINS', '').split(',') if o]
if origins:
    app.add_middleware(CORSMiddleware, allow_origins=origins, allow_methods=['POST', 'GET'], allow_headers=['*'])

chords = LiveChords()


@app.get('/api/health')
def health() -> dict:
    return {'ok': True, 'model': 'btc_majmin', 'sample_rate': SAMPLE_RATE}


@app.post('/api/chords')
async def post_chords(request: Request, sid: str = Query(max_length=64), gen: int = Query(), start: int = Query(ge=0)) -> dict:
    body = await request.body()
    if len(body) % 2 or len(body) > MAX_SECONDS * SAMPLE_RATE * 2:
        raise HTTPException(413 if len(body) % 2 == 0 else 400, 'Send mono 16-bit PCM at 22050 Hz, at most 30 s.')
    x = np.frombuffer(body, dtype='<i2').astype(np.float32) / 32768.0
    from starlette.concurrency import run_in_threadpool  # the model runs off the event loop
    return {'segments': await run_in_threadpool(chords.push, sid, gen, start, x)}


dist = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'dist')
if os.path.isdir(dist):
    app.mount('/', StaticFiles(directory=dist, html=True), name='site')
