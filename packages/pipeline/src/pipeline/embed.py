"""Embedding stage: fill chunk.embedding by calling the embed sidecar.

Pulls chunks whose embedding is still NULL, sends their text to the embed-service in batches, and
writes the returned vector(1024) back. Idempotent — only NULL embeddings are processed — so it can
resume after an interruption and a re-run after new chunks only embeds the new ones.

The sidecar is HTTP (default http://127.0.0.1:8000, override with EMBED_ENDPOINT), so this stage
does not import torch and works against either the real model or the fake embedder.
"""

from __future__ import annotations

import os

import httpx
import psycopg

DEFAULT_ENDPOINT = "http://127.0.0.1:8000"
VECTOR_INDEX = "chunk_embedding"  # the HNSW index from migration 0004


def _vector_literal(vector: list[float]) -> str:
    """pgvector input form: '[0.1,0.2,...]' (cast with ::vector on insert)."""

    return "[" + ",".join(f"{x:.8f}" for x in vector) + "]"


def drop_vector_index(conn: psycopg.Connection) -> None:
    """Drop the HNSW index so a bulk backfill does not pay per-row index maintenance."""

    with conn.cursor() as cursor:
        cursor.execute(f"DROP INDEX IF EXISTS {VECTOR_INDEX}")
    conn.commit()


def create_vector_index(conn: psycopg.Connection) -> None:
    """(Re)create the HNSW index in one bulk build — matches migration 0004."""

    with conn.cursor() as cursor:
        cursor.execute(
            f"CREATE INDEX IF NOT EXISTS {VECTOR_INDEX} "
            "ON chunk USING hnsw (embedding vector_cosine_ops)"
        )
    conn.commit()


def embed_chunks(
    conn: psycopg.Connection,
    *,
    endpoint: str | None = None,
    client: httpx.Client | None = None,
    batch_size: int = 64,
    commit_each_batch: bool = True,
) -> dict[str, int]:
    """Embed every chunk with a NULL embedding via the sidecar. Returns pending/embedded counts.

    ``commit_each_batch`` commits after every batch so a long backfill saves progress as it goes —
    it stays visible and crash-safe, and a re-run resumes from where it stopped (only NULL rows are
    selected). Tests pass False so the fixture's rollback cleans up.
    """

    endpoint = (endpoint or os.environ.get("EMBED_ENDPOINT", DEFAULT_ENDPOINT)).rstrip("/")

    with conn.cursor() as cursor:
        cursor.execute("SELECT id, text FROM chunk WHERE embedding IS NULL ORDER BY id")
        rows = cursor.fetchall()

    owns_client = client is None
    # generous timeout: a CPU encode of one batch can be slow (the model is already loaded)
    client = client or httpx.Client(timeout=600.0)
    embedded = 0
    try:
        with conn.cursor() as cursor:
            for start in range(0, len(rows), batch_size):
                batch = rows[start : start + batch_size]
                response = client.post(f"{endpoint}/embed", json={"texts": [text for _, text in batch]})
                response.raise_for_status()
                vectors = response.json()["vectors"]
                for (chunk_id, _text), vector in zip(batch, vectors):
                    cursor.execute(
                        "UPDATE chunk SET embedding = %s::vector WHERE id = %s",
                        (_vector_literal(vector), chunk_id),
                    )
                    embedded += 1
                if commit_each_batch:
                    conn.commit()
    finally:
        if owns_client:
            client.close()
    return {"pending": len(rows), "embedded": embedded}
