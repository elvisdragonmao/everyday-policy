"""Embedding (store-only) and the on-demand vector index.

``embed_chunks`` fills ``chunk.embedding_<model>`` for every chunk where it is still NULL, one HTTP
batch at a time, committing per batch — so a long backfill is crash-safe and a re-run resumes where it
stopped. It never touches an index: a bulk write pays no per-row HNSW maintenance.

``ensure_index`` is the separate setup step: it builds ``chunk_embedding_<model>_hnsw`` (cosine) for
the one model about to be searched, idempotently. Search (``similar``, later ``relate``) calls it first.
"""

from __future__ import annotations

import sys
import time

import httpx
import psycopg

from pipeline.embedders import Model, embedder, vector_literal


def embed_chunks(
    conn: psycopg.Connection,
    model: Model,
    *,
    client: httpx.Client | None = None,
    limit: int | None = None,
    commit_each_batch: bool = True,
    progress: bool = False,
) -> dict[str, int]:
    """Embed chunks whose ``model.column`` is NULL. Returns pending / embedded counts."""

    with conn.cursor() as cursor:
        cursor.execute(
            f"SELECT id, text FROM chunk WHERE {model.column} IS NULL ORDER BY id"
            + (" LIMIT %s" if limit else ""),
            (limit,) if limit else None,
        )
        rows = cursor.fetchall()

    owns_client = client is None
    client = client or httpx.Client(timeout=300.0)
    embed = embedder(model, client)
    embedded = 0
    started = time.monotonic()
    try:
        with conn.cursor() as cursor:
            for start in range(0, len(rows), model.batch_size):
                batch = rows[start : start + model.batch_size]
                vectors = embed([text for _, text in batch])
                if len(vectors) != len(batch) or any(len(v) != model.dim for v in vectors):
                    raise RuntimeError(f"{model.key}: expected {len(batch)} vectors of dim {model.dim}")
                cursor.executemany(
                    f"UPDATE chunk SET {model.column} = %s::vector WHERE id = %s",
                    [(vector_literal(v), chunk_id) for (chunk_id, _), v in zip(batch, vectors)],
                )
                embedded += len(batch)
                if commit_each_batch:
                    conn.commit()
                if progress:
                    rate = embedded / max(time.monotonic() - started, 1e-6)
                    eta = (len(rows) - embedded) / rate if rate else 0
                    print(f"  {model.key}: {embedded}/{len(rows)}  {rate:.0f}/s  eta {eta / 60:.1f} min",
                          file=sys.stderr, flush=True)
    finally:
        if owns_client:
            client.close()
    return {"pending": len(rows), "embedded": embedded}


def ensure_index(conn: psycopg.Connection, model: Model) -> bool:
    """Build the model's HNSW cosine index if missing. Returns True if it was just built.

    Does **not** commit: the index is usable at once inside the caller's transaction, and the caller
    decides whether it persists (the CLI commits; tests roll back, so they never touch real data).
    """

    with conn.cursor() as cursor:
        cursor.execute("SELECT 1 FROM pg_indexes WHERE indexname = %s", (model.index,))
        if cursor.fetchone():
            return False
        cursor.execute("SET LOCAL maintenance_work_mem = '512MB'")  # build the graph in memory: much faster
        cursor.execute(f"CREATE INDEX {model.index} ON chunk USING hnsw ({model.column} vector_cosine_ops)")
    return True
