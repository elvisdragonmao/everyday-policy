"""Gemma 4 via Google AI Studio (``generateContent``), key from ``GOOGLE_AI_STUDIO_KEY``.

Minimal on purpose: one prompt in, the text out. Two realities of the hosted free tier shape it:

- **Quota is per model:** 16,000 input tokens/min and ~30 requests/min (measured Dec 2026, from a
  429's quota details). A client-side budget tracks both per model, and each call goes to the model
  whose budget frees soonest — so a long run paces itself instead of piling into 429s, and the two
  models together double throughput. A single request must stay under the per-minute token cap.
- **Overload:** both models intermittently return ``503 high demand`` or hang, so a call alternates
  models with backoff and a request timeout instead of failing.

Used by the chunk eval (synthetic questions) and summarize (生總結).
"""

from __future__ import annotations

import math
import os
import sys
import threading
import time
from collections import deque

import httpx

from pipeline.embedders import _AI_STUDIO, _post

MODELS = ("gemma-4-31b-it", "gemma-4-26b-a4b-it")
INPUT_TOKENS_PER_MINUTE = 16_000
REQUESTS_PER_MINUTE = 30
CHARS_PER_TOKEN = 1.3  # measured 1.38 on a ministry plan PDF; a little low = a safe overestimate
MAX_REQUEST_TOKENS = 14_000  # leave headroom under the per-minute cap for the prompt's own tokens
ROUNDS = 6  # each round tries every model (with a few quick retries) before backing off
REQUEST_TIMEOUT = 120.0  # a healthy call takes 8-35 s; an overloaded one can hang, so give up and switch

_usage: dict[str, deque[tuple[float, int]]] = {}
_lock = threading.Lock()  # the budget is shared by concurrent callers (e.g. parallel judging)


def estimate_tokens(text: str) -> int:
    return math.ceil(len(text) / CHARS_PER_TOKEN)


def _wait_needed(model: str, tokens: int, now: float) -> float:
    """Seconds until ``model`` has budget for one more request of ``tokens`` input tokens."""

    window = _usage.setdefault(model, deque())
    while window and now - window[0][0] >= 60:
        window.popleft()
    used = sum(t for _, t in window)
    if used + tokens <= INPUT_TOKENS_PER_MINUTE and len(window) < REQUESTS_PER_MINUTE:
        return 0.0
    # wait until enough of the oldest calls age out of the 60 s window
    remaining_tokens, wait = used, 0.0
    for aged_out, (stamp, spent) in enumerate(window, 1):
        remaining_tokens -= spent
        wait = 60 - (now - stamp)
        if (remaining_tokens + tokens <= INPUT_TOKENS_PER_MINUTE
                and len(window) - aged_out < REQUESTS_PER_MINUTE):
            break
    return max(wait, 0.0)


def _reserve(model: str, tokens: int) -> None:
    """Block until ``model`` has budget, then record this request against it (thread-safe)."""

    while True:
        with _lock:
            wait = _wait_needed(model, tokens, time.monotonic())
            if not wait:
                _usage[model].append((time.monotonic(), tokens))
                return
        time.sleep(wait)


def generate_with_model(
    prompt: str,
    client: httpx.Client,
    *,
    models: tuple[str, ...] = MODELS,
    temperature: float = 0.2,
) -> tuple[str, str]:
    """Run ``prompt`` on whichever Gemma model has budget; return ``(text, model_used)``."""

    key = os.environ.get("GOOGLE_AI_STUDIO_KEY")
    if not key:
        raise SystemExit("GOOGLE_AI_STUDIO_KEY is not set (put it in .env)")
    tokens = estimate_tokens(prompt)
    if tokens > MAX_REQUEST_TOKENS:
        raise ValueError(f"prompt ~{tokens} tokens exceeds the per-request budget {MAX_REQUEST_TOKENS}")
    body = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": temperature},
    }
    last: Exception | None = None
    for round_ in range(ROUNDS):
        with _lock:
            now = time.monotonic()
            order = sorted(models, key=lambda m: _wait_needed(m, tokens, now))
        for model in order:
            _reserve(model, tokens)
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
            text = "".join(part.get("text", "") for part in parts if not part.get("thought")).strip()
            return text, model
        wait = min(15 * 2**round_, 240)
        print(f"  gemma: all models busy, retrying in {wait}s", file=sys.stderr, flush=True)
        time.sleep(wait)
    raise RuntimeError(f"Gemma unavailable after {ROUNDS} rounds") from last


def generate(prompt: str, client: httpx.Client, **kwargs) -> str:
    return generate_with_model(prompt, client, **kwargs)[0]
