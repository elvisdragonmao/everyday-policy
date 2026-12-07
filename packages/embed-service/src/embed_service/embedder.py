"""The embedding models behind the service.

``RealEmbedder`` loads Qwen3-Embedding-0.6B through sentence-transformers (the model + torch are the
optional ``model`` extra; weights download on first use). It runs on the best device available —
CUDA, Apple-silicon MPS, else CPU — and caps the sequence length (chunks are ≤ ~2.3k chars, so 2048
tokens loses nothing and bounds memory). ``FakeEmbedder`` returns deterministic unit vectors of the
same width with only the standard library, so tests and CI never download a model.

Selection: ``EMBED_FAKE=1`` forces the fake; otherwise the real model loads (``EMBED_MODEL_NAME``
overrides the name), and a missing ``model`` extra raises a clear error rather than silently serving
fake vectors.
"""

from __future__ import annotations

import hashlib
import math
import os
from typing import Protocol

DIM = 1024  # Qwen3-Embedding-0.6B output width; matches chunk.embedding_qwen3 vector(1024)
MAX_SEQ_TOKENS = 2048


class Embedder(Protocol):
    device: str

    def embed(self, texts: list[str]) -> list[list[float]]: ...


class FakeEmbedder:
    """Deterministic pseudo-embeddings (unit-norm, DIM-wide) from a hash of the text."""

    device = "fake"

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
    """Qwen3-Embedding-0.6B via sentence-transformers, normalized, on CUDA / MPS / CPU."""

    def __init__(self, model_name: str) -> None:
        try:
            import torch
            from sentence_transformers import SentenceTransformer
        except ImportError as error:  # the optional extra is not installed
            raise RuntimeError(
                "embedding model deps missing — run `uv sync --extra model`, "
                "or set EMBED_FAKE=1 to use deterministic fake vectors"
            ) from error
        if torch.cuda.is_available():
            self.device = "cuda"
        elif torch.backends.mps.is_available():
            self.device = "mps"
        else:
            self.device = "cpu"
        self._model = SentenceTransformer(model_name, device=self.device)
        self._model.max_seq_length = MAX_SEQ_TOKENS

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors = self._model.encode(list(texts), normalize_embeddings=True, batch_size=16)
        return [[float(x) for x in vector] for vector in vectors]


def get_embedder() -> Embedder:
    """Return the configured embedder: FakeEmbedder when EMBED_FAKE=1, else RealEmbedder."""

    if os.environ.get("EMBED_FAKE") == "1":
        return FakeEmbedder()
    return RealEmbedder(os.environ.get("EMBED_MODEL_NAME", "Qwen/Qwen3-Embedding-0.6B"))
