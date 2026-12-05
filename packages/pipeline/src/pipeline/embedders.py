"""Pluggable embedding models: a registry of ``key -> column + backend``.

Each model writes its own ``chunk.embedding_<key>`` column (migration 0009), so models are compared
without re-embedding. Two HTTP backends, so the pipeline never imports torch:

- ``sidecar`` — the local ``embed-service`` (Qwen3-Embedding-0.6B), ``POST {EMBED_ENDPOINT}/embed``.
- ``ai_studio`` — Google AI Studio ``batchEmbedContents`` (Gemini Embedding 2), key from
  ``GOOGLE_AI_STUDIO_KEY``; 1024-d via ``outputDimensionality`` (auto-normalized), 429s retried with
  the server's suggested delay.

Texts are embedded **as-is, with no task instruction**: linking is symmetric (a policy's chunks are
matched against other documents' chunks), so query and corpus are the same kind of text.
Adding a model = one ``MODELS`` entry + one ``ADD COLUMN embedding_<key> vector(<dim>)`` migration.
"""

from __future__ import annotations

import os
import re
import time
from dataclasses import dataclass
from typing import Callable

import httpx

Vector = list[float]
EmbedFn = Callable[[list[str]], list[Vector]]


@dataclass(frozen=True)
class Model:
    key: str  # CLI name and column suffix
    name: str  # the provider's model id
    dim: int
    backend: str  # "sidecar" | "ai_studio"
    batch_size: int

    @property
    def column(self) -> str:
        return f"embedding_{self.key}"

    @property
    def index(self) -> str:
        return f"chunk_embedding_{self.key}_hnsw"


MODELS: dict[str, Model] = {
    "gemini2": Model("gemini2", "gemini-embedding-2", 1024, "ai_studio", batch_size=100),
    # 128 per request: the sidecar sorts each request by length, so bigger requests waste less padding
    # (~35% faster on an M4 than 32; fp16 measured no faster on MPS, so the model stays fp32)
    "qwen3": Model("qwen3", "Qwen/Qwen3-Embedding-0.6B", 1024, "sidecar", batch_size=128),
}
DEFAULT_MODEL = "gemini2"
_AI_STUDIO = "https://generativelanguage.googleapis.com/v1beta/models"


def get_model(key: str | None = None) -> Model:
    key = key or os.environ.get("EMBED_MODEL", DEFAULT_MODEL)
    if key not in MODELS:
        raise SystemExit(f"unknown embedding model {key!r}; known: {', '.join(MODELS)}")
    return MODELS[key]


def _retry_delay(response: httpx.Response, attempt: int) -> float:
    """Seconds to wait before retrying: the API's RetryInfo delay if given, else exponential backoff."""

    match = re.search(r'"retryDelay":\s*"(\d+(?:\.\d+)?)s"', response.text)
    return float(match.group(1)) + 1 if match else min(2**attempt, 60)


def _post(client: httpx.Client, url: str, *, retries: int = 8, **kwargs) -> httpx.Response:
    """POST, retrying 429/5xx (server's delay hint, else backoff) and network errors (timeouts, resets)."""

    for attempt in range(retries):
        try:
            response = client.post(url, **kwargs)
        except httpx.TransportError:
            if attempt == retries - 1:
                raise
            time.sleep(min(2**attempt, 60))
            continue
        if response.status_code not in (429, 500, 502, 503, 504):
            response.raise_for_status()
            return response
        time.sleep(_retry_delay(response, attempt))
    response.raise_for_status()
    return response


def embedder(model: Model, client: httpx.Client) -> EmbedFn:
    """Return a function embedding a batch of texts with ``model`` (one HTTP call per batch)."""

    if model.backend == "ai_studio":
        key = os.environ.get("GOOGLE_AI_STUDIO_KEY")
        if not key:
            raise SystemExit("GOOGLE_AI_STUDIO_KEY is not set (put it in .env)")

        def embed_ai_studio(texts: list[str]) -> list[Vector]:
            body = {
                "requests": [
                    {
                        "model": f"models/{model.name}",
                        "content": {"parts": [{"text": text}]},
                        "outputDimensionality": model.dim,
                    }
                    for text in texts
                ]
            }
            response = _post(
                client, f"{_AI_STUDIO}/{model.name}:batchEmbedContents", json=body, headers={"x-goog-api-key": key}
            )
            return [item["values"] for item in response.json()["embeddings"]]

        return embed_ai_studio

    if model.backend == "sidecar":
        endpoint = os.environ.get("EMBED_ENDPOINT", "http://127.0.0.1:8000").rstrip("/")

        def embed_sidecar(texts: list[str]) -> list[Vector]:
            return _post(client, f"{endpoint}/embed", json={"texts": texts}).json()["vectors"]

        return embed_sidecar

    raise ValueError(f"unknown backend {model.backend!r}")


def vector_literal(vector: Vector) -> str:
    """pgvector input form ``[0.1,0.2,...]`` (cast with ``::vector``)."""

    return "[" + ",".join(f"{x:.7f}" for x in vector) + "]"
