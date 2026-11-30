"""The single gateway to Gemma (Google AI Studio REST API).

Every LLM call in the pipeline goes through :class:`GemmaClient` — statistics extraction
(``stats.py``) and summaries (``summarize.py``) today, page generation later. Keeping one gateway
means one place owns the free-tier rate limit, the retry/back-off policy and the response parsing.

Why Gemma over REST and not a local model: Gemma 4 is language-agnostic over a plain HTTPS endpoint
(``generativelanguage.googleapis.com``), so the TS ``/generate`` route can call the exact same API
later. Embeddings stay local (the Qwen3 sidecar) because they run on every chunk with no quota;
generation is low-volume and quota-bound, so it uses the hosted model.

Free tier (per the plan): **30 requests/min and 10,000 tokens/min**. :class:`RateLimiter` holds the
caller below both over a sliding 60-second window, so a long batch never trips HTTP 429. On top of
that, transient ``429/500/503`` (the free tier returns 503 "high demand" under load) are retried
with exponential back-off. The key is read from ``GOOGLE_AI_STUDIO_KEY`` (loaded from ``.env`` like
the DB settings); the model defaults to ``gemma-4-31b-it`` and is overridable with ``GEMMA_MODEL``.

Tests never hit the network (plan rule): construct :class:`GemmaClient` with an injected
``httpx.Client`` backed by a ``MockTransport`` and a no-wait limiter.
"""

from __future__ import annotations

import collections
import json
import os
import threading
import time
from typing import Callable

import httpx

from crawler.db import _load_dotenv

API_ROOT = "https://generativelanguage.googleapis.com/v1beta"
DEFAULT_MODEL = "gemma-4-31b-it"
# Free-tier ceilings (plan §6). Overridable for a paid key via env.
DEFAULT_RPM = 30
DEFAULT_TPM = 10_000
# Statuses worth retrying: rate limit and the free tier's transient "high demand" 503.
_RETRY_STATUS = frozenset({429, 500, 502, 503, 504})


class LlmError(RuntimeError):
    """Any LLM-gateway failure (missing key, blocked response, giving up after retries)."""


class MissingApiKey(LlmError):
    """GOOGLE_AI_STUDIO_KEY is not set, so no generation is possible."""


def estimate_tokens(text: str) -> int:
    """Cheap, offline, slightly-high token estimate — one token per character.

    Used to charge the rate limiter before a call and to tally a dry-run backlog without spending a
    network round-trip per record. For the Traditional-Chinese corpus this is close (SentencePiece
    is ~1 token/char on CJK); it over-counts Latin text, which only makes the limiter more cautious.
    """

    return max(1, len(text or ""))


class RateLimiter:
    """Block callers so no rolling 60-second window exceeds ``rpm`` requests or ``tpm`` tokens."""

    def __init__(
        self,
        rpm: int = DEFAULT_RPM,
        tpm: int = DEFAULT_TPM,
        *,
        sleep: Callable[[float], None] = time.sleep,
        now: Callable[[], float] = time.monotonic,
    ) -> None:
        self.rpm = rpm
        self.tpm = tpm
        self._events: collections.deque[tuple[float, int]] = collections.deque()
        self._lock = threading.Lock()
        self._sleep = sleep
        self._now = now

    def acquire(self, tokens: int) -> None:
        """Wait until sending ``tokens`` now keeps both windows within limit, then record it."""

        tokens = min(tokens, self.tpm)  # one call may not exceed the window, or we would spin forever
        while True:
            with self._lock:
                now = self._now()
                while self._events and now - self._events[0][0] >= 60:
                    self._events.popleft()
                requests = len(self._events)
                spent = sum(t for _, t in self._events)
                if requests < self.rpm and spent + tokens <= self.tpm:
                    self._events.append((now, tokens))
                    return
                wait = 60 - (now - self._events[0][0]) if self._events else 0.1
            self._sleep(max(wait, 0.05))


class GemmaClient:
    """Thin, rate-limited client for Gemma generateContent / countTokens.

    The key is resolved lazily, so a ``--dry-run`` (which only estimates tokens) works without one.
    """

    def __init__(
        self,
        *,
        api_key: str | None = None,
        model: str | None = None,
        client: httpx.Client | None = None,
        limiter: RateLimiter | None = None,
        max_retries: int = 5,
        base_backoff: float = 2.0,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        if api_key is None:
            _load_dotenv()
            api_key = os.environ.get("GOOGLE_AI_STUDIO_KEY")
        self._api_key = api_key
        self.model = model or os.environ.get("GEMMA_MODEL", DEFAULT_MODEL)
        self._owns_client = client is None
        # Generation can be slow; the limiter, not the socket, paces throughput.
        self._client = client or httpx.Client(timeout=120.0)
        self._limiter = limiter if limiter is not None else RateLimiter()
        self._max_retries = max_retries
        self._base_backoff = base_backoff
        self._sleep = sleep

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def __enter__(self) -> "GemmaClient":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _key(self) -> str:
        if not self._api_key:
            raise MissingApiKey(
                "GOOGLE_AI_STUDIO_KEY is not set — add it to .env to run Gemma stages"
            )
        return self._api_key

    def _post(self, method: str, payload: dict) -> dict:
        """POST to ``models/<model>:<method>`` with back-off on rate-limit / transient 5xx."""

        url = f"{API_ROOT}/models/{self.model}:{method}"
        headers = {"x-goog-api-key": self._key(), "content-type": "application/json"}
        last: Exception | None = None
        for attempt in range(self._max_retries):
            try:
                response = self._client.post(url, headers=headers, json=payload)
            except httpx.HTTPError as error:  # network blip — retry
                last = error
            else:
                if response.status_code == 200:
                    return response.json()
                if response.status_code not in _RETRY_STATUS:
                    raise LlmError(f"{method} failed [{response.status_code}]: {response.text[:300]}")
                last = LlmError(f"{method} [{response.status_code}]: {response.text[:200]}")
            if attempt < self._max_retries - 1:
                self._sleep(self._base_backoff * (2**attempt))
        raise LlmError(f"{method} gave up after {self._max_retries} attempts: {last}")

    def count_tokens(self, text: str) -> int:
        """Exact prompt token count from the API (its own light quota)."""

        payload = {"contents": [{"role": "user", "parts": [{"text": text}]}]}
        return int(self._post("countTokens", payload)["totalTokens"])

    def generate(
        self,
        prompt: str,
        *,
        temperature: float = 0.0,
        max_output_tokens: int = 1024,
    ) -> str:
        """Run one generation and return the model's text.

        Gemma on the Gemini API takes no separate system role, so fold any instruction into
        ``prompt``. The limiter is charged the estimated input + output budget before the call.
        """

        self._limiter.acquire(estimate_tokens(prompt) + max_output_tokens)
        payload = {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {
                "temperature": temperature,
                "maxOutputTokens": max_output_tokens,
            },
        }
        data = self._post("generateContent", payload)
        candidates = data.get("candidates") or []
        if not candidates:
            raise LlmError(f"no candidate returned (blocked?): {str(data)[:300]}")
        parts = candidates[0].get("content", {}).get("parts") or []
        text = "".join(part.get("text", "") for part in parts).strip()
        if not text:
            raise LlmError(f"empty generation (finishReason={candidates[0].get('finishReason')})")
        return text

    def generate_json(
        self,
        prompt: str,
        *,
        temperature: float = 0.0,
        max_output_tokens: int = 4096,
    ) -> object:
        """Generate and parse JSON out of Gemma's output.

        Gemma 4 is a "thinking" model: it emits a visible chain-of-thought preamble and only then
        the JSON, so the text is not clean JSON (see :func:`extract_json`). The budget must be large
        enough to hold both the reasoning and the JSON, or the trailing JSON is truncated — callers
        pass a generous ``max_output_tokens`` for that reason.
        """

        text = self.generate(prompt, temperature=temperature, max_output_tokens=max_output_tokens)
        return extract_json(text)


def strip_code_fence(text: str) -> str:
    """Return the JSON payload inside a ```...``` fence, or the text unchanged if there is none."""

    text = text.strip()
    if not text.startswith("```"):
        return text
    body = text[3:]
    if "\n" in body:  # drop the opening fence's language tag line (```json)
        first, rest = body.split("\n", 1)
        if not first.strip().lstrip("`") or first.strip().isalpha():
            body = rest
    if body.rstrip().endswith("```"):
        body = body.rstrip()[:-3]
    return body.strip()


def extract_json(text: str) -> object:
    """Parse the JSON value out of Gemma's output, ignoring any thinking preamble before it.

    Gemma 4 reasons out loud and puts the real answer — a JSON object or array — at the very end
    (sometimes after a stray backtick). We take the **last** balanced JSON value whose only trailing
    text is whitespace, which pins to that final answer rather than a half-formed draft inside the
    reasoning. A truncated final value (the budget ran out mid-JSON) matches nothing and raises, so
    the caller treats it as a failure instead of storing partial data.
    """

    text = strip_code_fence(text).strip()
    try:
        return json.loads(text)  # clean JSON (e.g. a mocked client) — no preamble to strip
    except json.JSONDecodeError:
        pass
    decoder = json.JSONDecoder()
    for start in reversed([i for i, char in enumerate(text) if char in "{["]):
        try:
            value, end = decoder.raw_decode(text, start)
        except json.JSONDecodeError:
            continue
        if text[end:].strip() == "":  # nothing but whitespace after it → the final answer
            return value
    raise json.JSONDecodeError("no complete JSON value in output", text, 0)
