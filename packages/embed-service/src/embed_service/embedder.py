"""The embedding models behind the service.

``RealEmbedder`` loads Qwen3-Embedding-0.6B through sentence-transformers (the model + torch are
the optional ``model`` extra; the weights download on first use). ``FakeEmbedder`` returns
deterministic unit vectors of the same dimension using only the standard library, so dev, CI, the
pipeline's plumbing and a laptop demo all work with no download — this is why keyword search and
the whole vector pipeline can be exercised before the real model is ever installed.

Selection: ``EMBED_FAKE=1`` forces the fake; otherwise the real model is loaded (``EMBED_MODEL``
overrides the name), and a missing ``model`` extra raises a clear error rather than silently
degrading, so production never serves fake vectors by accident.
"""

from __future__ import annotations

import hashlib
import math
import os
from typing import Protocol

DIM = 1024  # Qwen3-Embedding-0.6B output width; matches chunk.embedding vector(1024)


class Embedder(Protocol):
    def embed(self, texts: list[str]) -> list[list[float]]: ...


class FakeEmbedder:
    """Deterministic pseudo-embeddings (unit-norm, DIM-wide) from a hash of the text."""

    def embed(self, texts: list[str]) -> list[list[float]]:
        return [self._one(text) for text in texts]

    @staticmethod
    def _one(text: str) -> list[float]:
        seed = hashlib.sha256(text.encode("utf-8")).digest()
        values: list[float] = []
        counter = 0
        while len(values) < DIM:
            block = hashlib.sha256(seed + counter.to_bytes(4, "big")).digest()
            for i in range(0, len(block), 2):
                if len(values) >= DIM:
                    break
                values.append(int.from_bytes(block[i : i + 2], "big") / 65535.0 - 0.5)
            counter += 1
        norm = math.sqrt(sum(v * v for v in values)) or 1.0
        return [v / norm for v in values]


class RealEmbedder:
    """Qwen3-Embedding-0.6B via sentence-transformers (normalized, CPU is fine for 0.6B)."""

    def __init__(self, model_name: str) -> None:
        try:
            from sentence_transformers import SentenceTransformer
        except ImportError as error:  # the optional extra is not installed
            raise RuntimeError(
                "embedding model deps missing — run `uv sync --extra model`, "
                "or set EMBED_FAKE=1 to use deterministic fake vectors"
            ) from error
        self._model = SentenceTransformer(model_name)

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors = self._model.encode(list(texts), normalize_embeddings=True)
        return [[float(x) for x in vector] for vector in vectors]


def get_embedder() -> Embedder:
    """Return the configured embedder: FakeEmbedder when EMBED_FAKE=1, else RealEmbedder."""

    if os.environ.get("EMBED_FAKE") == "1":
        return FakeEmbedder()
    return RealEmbedder(os.environ.get("EMBED_MODEL", "Qwen/Qwen3-Embedding-0.6B"))
