"""Search over chunks: BM25 keyword (always available) and BM25+vector hybrid.

``keyword_search`` runs ParadeDB's BM25 with the Jieba tokenizer over ``chunk.text`` — no model, no
API key, just Postgres — so it is the dependency-light default and the demo path.
``hybrid_search`` adds vector similarity (pgvector cosine over ``chunk.embedding``, with the query
embedded by the sidecar) and merges the two ranked lists by **reciprocal rank fusion**, so a query
can reach a chunk that shares no words with it. Both resolve each hit to a human label (the law
article, source or policy it came from).
"""

from __future__ import annotations

import os
from dataclasses import dataclass

import httpx
import psycopg

DEFAULT_ENDPOINT = "http://127.0.0.1:8000"


@dataclass
class Hit:
    owner_type: str
    owner_id: int
    seq: int
    score: float
    label: str
    text: str


def _label(cursor: psycopg.Cursor, owner_type: str, owner_id: int) -> str:
    if owner_type == "law_article":
        cursor.execute(
            """
            SELECT l.name, a.article_no
            FROM law_article a JOIN law l ON l.id = a.law_id
            WHERE a.id = %s
            """,
            (owner_id,),
        )
        row = cursor.fetchone()
        return f"{row[0]} {row[1]}" if row else f"law_article#{owner_id}"
    if owner_type == "source":
        cursor.execute("SELECT summary, publisher FROM source WHERE id = %s", (owner_id,))
        row = cursor.fetchone()
        if row:
            return (row[0] or row[1] or f"source#{owner_id}").strip()
        return f"source#{owner_id}"
    if owner_type == "policy":
        cursor.execute("SELECT name FROM policy WHERE id = %s", (owner_id,))
        row = cursor.fetchone()
        return row[0] if row else f"policy#{owner_id}"
    return f"{owner_type}#{owner_id}"


def keyword_search(conn: psycopg.Connection, query: str, limit: int = 10) -> list[Hit]:
    """Return the top chunks matching ``query`` by BM25 score, each with a resolved owner label."""

    with conn.cursor() as cursor:
        cursor.execute(
            """
            SELECT owner_type, owner_id, seq, text, paradedb.score(id) AS score
            FROM chunk
            WHERE id @@@ paradedb.match('text', %s)
            ORDER BY score DESC
            LIMIT %s
            """,
            (query, limit),
        )
        results = cursor.fetchall()

        hits: list[Hit] = []
        for owner_type, owner_id, seq, text, score in results:
            hits.append(
                Hit(
                    owner_type=owner_type,
                    owner_id=owner_id,
                    seq=seq,
                    score=float(score),
                    label=_label(cursor, owner_type, owner_id),
                    text=text,
                )
            )
    return hits


def reciprocal_rank_fusion(
    ranked_lists: list[list[int]], k: int = 60
) -> list[tuple[int, float]]:
    """Merge ranked id lists: each contributes 1/(k + rank) to an id's score. Highest first."""

    scores: dict[int, float] = {}
    for ranked in ranked_lists:
        for rank, key in enumerate(ranked):
            scores[key] = scores.get(key, 0.0) + 1.0 / (k + rank + 1)
    return sorted(scores.items(), key=lambda item: item[1], reverse=True)


def embed_query(query: str, *, endpoint: str | None = None, client: httpx.Client | None = None) -> list[float]:
    """Embed a single query string via the embed sidecar."""

    endpoint = (endpoint or os.environ.get("EMBED_ENDPOINT", DEFAULT_ENDPOINT)).rstrip("/")
    owns_client = client is None
    client = client or httpx.Client(timeout=30.0)
    try:
        response = client.post(f"{endpoint}/embed", json={"texts": [query]})
        response.raise_for_status()
        return response.json()["vectors"][0]
    finally:
        if owns_client:
            client.close()


def _bm25_candidate_ids(cursor: psycopg.Cursor, query: str, limit: int) -> list[int]:
    cursor.execute(
        "SELECT id FROM chunk WHERE text @@@ %s ORDER BY paradedb.score(id) DESC LIMIT %s",
        (query, limit),
    )
    return [row[0] for row in cursor.fetchall()]


def _vector_candidate_ids(cursor: psycopg.Cursor, query_vector: list[float], limit: int) -> list[int]:
    literal = "[" + ",".join(f"{x:.8f}" for x in query_vector) + "]"
    cursor.execute(
        "SELECT id FROM chunk WHERE embedding IS NOT NULL ORDER BY embedding <=> %s::vector LIMIT %s",
        (literal, limit),
    )
    return [row[0] for row in cursor.fetchall()]


def _hit(cursor: psycopg.Cursor, chunk_id: int, score: float) -> Hit:
    cursor.execute("SELECT owner_type, owner_id, seq, text FROM chunk WHERE id = %s", (chunk_id,))
    owner_type, owner_id, seq, text = cursor.fetchone()
    return Hit(
        owner_type=owner_type,
        owner_id=owner_id,
        seq=seq,
        score=score,
        label=_label(cursor, owner_type, owner_id),
        text=text,
    )


def hybrid_search(
    conn: psycopg.Connection,
    query: str,
    *,
    endpoint: str | None = None,
    client: httpx.Client | None = None,
    limit: int = 10,
    candidates: int = 50,
    k: int = 60,
) -> list[Hit]:
    """BM25 and vector similarity as two ranked lists, merged by reciprocal rank fusion."""

    query_vector = embed_query(query, endpoint=endpoint, client=client)
    with conn.cursor() as cursor:
        keyword_ids = _bm25_candidate_ids(cursor, query, candidates)
        vector_ids = _vector_candidate_ids(cursor, query_vector, candidates)
        fused = reciprocal_rank_fusion([keyword_ids, vector_ids], k=k)[:limit]
        return [_hit(cursor, chunk_id, score) for chunk_id, score in fused]
