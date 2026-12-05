"""Gemma 4 via Google AI Studio (``generateContent``), key from ``GOOGLE_AI_STUDIO_KEY``.

Minimal on purpose: one prompt in, the text out. The hosted Gemma models are intermittently
overloaded (``503 high demand``, measured Dec 2026 on both sizes), so a call **alternates between
models** — 31B first, then the 26B-A4B MoE — with backoff, instead of failing when one is busy. 429s
use the server's suggested delay (shared ``_post``). Used by the chunk eval (synthetic questions) and,
in the next stage, by summarize (生總結).
"""

from __future__ import annotations

import os
import sys
import time

import httpx

from pipeline.embedders import _AI_STUDIO, _post

MODELS = ("gemma-4-31b-it", "gemma-4-26b-a4b-it")
ROUNDS = 6  # each round tries every model (with a few quick retries) before backing off
REQUEST_TIMEOUT = 120.0  # a healthy call takes 8-35 s; an overloaded one can hang, so give up and switch


def generate(
    prompt: str,
    client: httpx.Client,
    *,
    models: tuple[str, ...] = MODELS,
    temperature: float = 0.2,
) -> str:
    key = os.environ.get("GOOGLE_AI_STUDIO_KEY")
    if not key:
        raise SystemExit("GOOGLE_AI_STUDIO_KEY is not set (put it in .env)")
    body = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": temperature},
    }
    last: Exception | None = None
    for round_ in range(ROUNDS):
        for model in models:
            try:
                response = _post(client, f"{_AI_STUDIO}/{model}:generateContent",
                                 headers={"x-goog-api-key": key}, json=body, retries=2, timeout=REQUEST_TIMEOUT)
            except httpx.HTTPStatusError as error:
                if error.response.status_code not in (429, 500, 502, 503, 504):
                    raise
                last = error
                continue
            except httpx.TransportError as error:  # hung / reset: try the other model
                last = error
                continue
            parts = response.json()["candidates"][0]["content"]["parts"]
            return "".join(part.get("text", "") for part in parts if not part.get("thought")).strip()
        wait = min(15 * 2**round_, 240)
        print(f"  gemma: all models busy, retrying in {wait}s", file=sys.stderr, flush=True)
        time.sleep(wait)
    raise RuntimeError(f"Gemma unavailable after {ROUNDS} rounds") from last
