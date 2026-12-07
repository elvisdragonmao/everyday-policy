"""Nearest-chunk search over one model's vectors — the play/inspect surface for embeddings.

``neighbors`` returns the chunks closest (cosine) to a vector; ``vector_of`` reads a stored chunk's
vector. ``pipeline similar --chunk ID`` / ``--text "..."`` prints them with their source, heading and a
snippet, so embedding quality can be eyeballed before linking is built on top of it. Search always
ensures the model's HNSW index first (the index is a setup step, not part of ``embed``).
"""

from __future__ import annotations

from dataclasses import dataclass

import psycopg

from pipeline.embed import ensure_index
from pipeline.embedders import Model, Vector, vector_literal

EF_SEARCH = 200  # HNSW candidate list: must be ≥ k, larger = better recall, slightly slower


@dataclass
class Hit:
    chunk_id: int
    owner_type: str
    owner_id: int
    seq: int
    heading: str | None
    text: str
    similarity: float
    source_name: str | None
    url: str | None


def vector_of(conn: psycopg.Connection, model: Model, chunk_id: int) -> Vector | None:
    with conn.cursor() as cursor:
        cursor.execute(f"SELECT {model.column}::text FROM chunk WHERE id = %s", (chunk_id,))
        row = cursor.fetchone()
    if not row or row[0] is None:
        return None
    return [float(x) for x in row[0].strip("[]").split(",")]


def neighbors(
    conn: psycopg.Connection,
    model: Model,
    vector: Vector,
    *,
    k: int = 10,
    exclude_owner: tuple[str, int] | None = None,
    within: list[Model] | None = None,
) -> list[Hit]:
    """The ``k`` chunks nearest to ``vector`` (cosine).

    ``exclude_owner`` drops one owner's chunks (a policy must not find itself); ``within`` restricts
    candidates to chunks those models have also embedded — so models are compared on the same pool.
    """

    ensure_index(conn, model)
    literal = vector_literal(vector)
    where = " AND ".join(f"c.{m.column} IS NOT NULL" for m in [model, *(within or [])])
    params: list[object] = [literal]
    if exclude_owner:
        where += " AND NOT (c.owner_type = %s AND c.owner_id = %s)"
        params += list(exclude_owner)
    params += [literal, k]
    with conn.cursor() as cursor:
        cursor.execute(f"SET LOCAL hnsw.ef_search = {max(EF_SEARCH, k)}")
        # keep scanning the graph until k rows pass the filter (pgvector ≥ 0.8), exact distance order
        cursor.execute("SET LOCAL hnsw.iterative_scan = strict_order")
        cursor.execute(
            f"""
            SELECT c.id, c.owner_type, c.owner_id, c.seq, c.heading, c.text,
                   1 - (c.{model.column} <=> %s::vector) AS similarity, r.source_name, r.url
            FROM chunk c
            LEFT JOIN source s ON c.owner_type = 'source' AND s.id = c.owner_id
            LEFT JOIN raw_document r ON r.id = s.raw_document_id
            WHERE {where}
            ORDER BY c.{model.column} <=> %s::vector
            LIMIT %s
            """,
            params,
        )
        return [Hit(*row) for row in cursor.fetchall()]


def format_hits(hits: list[Hit], *, snippet: int = 120) -> str:
    lines = []
    for rank, hit in enumerate(hits, 1):
        text = " ".join(hit.text.split())[:snippet]
        lines.append(
            f"{rank:>2}. {hit.similarity:.3f}  chunk {hit.chunk_id}  [{hit.source_name or hit.owner_type} "
            f"#{hit.owner_id}]  {hit.heading or ''}\n      {text}\n      {hit.url or ''}"
        )
    return "\n".join(lines)
