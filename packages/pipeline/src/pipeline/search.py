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
    """BM25 matches retrieved as a top-``limit`` **per owner type**, so no type is crowded out.

    A single global top-k is dominated by law articles (~99% of chunks), so a policy or source that
    matches the query but ranks below many laws never appears. Retrieving per type gives each its own
    top-k; results are returned sorted by BM25 score across types (the caller groups them by type).
    """

    hits: list[Hit] = []
    with conn.cursor() as cursor:
        for owner_type in CANDIDATE_TYPES:
            cursor.execute(
                """
                SELECT owner_type, owner_id, seq, text, paradedb.score(id) AS score
                FROM chunk
                WHERE id @@@ paradedb.match('text', %s) AND owner_type = %s
                ORDER BY score DESC
                LIMIT %s
                """,
                (query, owner_type, limit),
            )
            for row_type, owner_id, seq, text, score in cursor.fetchall():
                hits.append(
                    Hit(
                        owner_type=row_type,
                        owner_id=owner_id,
                        seq=seq,
                        score=float(score),
                        label=_label(cursor, row_type, owner_id),
                        text=text,
                    )
                )
    hits.sort(key=lambda hit: hit.score, reverse=True)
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


def drop_rrf_floor(fused: list[tuple[int, float]], k: int = 60) -> list[tuple[int, float]]:
    """Drop fused results stuck at the floor score ``1/(k+1)`` — but never return an empty page.

    A chunk scores the floor exactly when it appears in **one** ranked list (no BM25⊕vector
    agreement). For an off-topic query every candidate is a single-list rank-0 hit, so the whole page
    sits at ≈0.016 and unrelated chunks (先導公車 for '便當油有毒嗎') read as ranked results. Keeping only
    above-floor — i.e. **corroborated** — results collapses that noise to what both signals agree on.

    The guard: a natural-language query can legitimately leave its *entire* result set at the floor
    (BM25 tokenizes the sentence and matches different chunks than the vector, so nothing is
    corroborated — e.g. '我爸退休還要繳健保' has 0 above-floor hits). Dropping the floor there would return
    nothing, so when nothing clears the floor we keep everything rather than gut a real query. This
    only reorders which rows survive; the flat-score and arbitrary-ordering of an all-floor page is the
    separate "no relevance floor" known problem (PLAN.md), whose real fix is a higher-contrast model.
    """

    floor = 1.0 / (k + 1)
    above = [item for item in fused if item[1] > floor + 1e-9]
    return above if above else fused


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


# The chunk owner types retrieved per-type, so law_article (≈99% of chunks) cannot crowd policy and
# source candidates out of a single global top-k window (see _per_type_candidate_lists).
CANDIDATE_TYPES = ("policy", "source", "law_article")


def _bm25_candidate_ids(
    cursor: psycopg.Cursor, query: str, limit: int, owner_type: str | None = None
) -> list[int]:
    if owner_type is None:
        cursor.execute(
            """
            SELECT id FROM chunk WHERE id @@@ paradedb.match('text', %s)
            ORDER BY paradedb.score(id) DESC LIMIT %s
            """,
            (query, limit),
        )
    else:
        cursor.execute(
            """
            SELECT id FROM chunk WHERE id @@@ paradedb.match('text', %s) AND owner_type = %s
            ORDER BY paradedb.score(id) DESC LIMIT %s
            """,
            (query, owner_type, limit),
        )
    return [row[0] for row in cursor.fetchall()]


def _vector_candidate_ids(
    cursor: psycopg.Cursor, query_vector: list[float], limit: int, owner_type: str | None = None
) -> list[int]:
    literal = "[" + ",".join(f"{x:.8f}" for x in query_vector) + "]"
    if owner_type is None:
        cursor.execute(
            "SELECT id FROM chunk WHERE embedding IS NOT NULL "
            "ORDER BY embedding <=> %s::vector LIMIT %s",
            (literal, limit),
        )
    else:
        cursor.execute(
            "SELECT id FROM chunk WHERE embedding IS NOT NULL AND owner_type = %s "
            "ORDER BY embedding <=> %s::vector LIMIT %s",
            (owner_type, literal, limit),
        )
    return [row[0] for row in cursor.fetchall()]


def _per_type_candidate_lists(
    cursor: psycopg.Cursor,
    query: str,
    query_vector: list[float],
    per_type: int,
    types: tuple[str, ...],
) -> list[list[int]]:
    """A BM25 and a vector ranked list of the top ``per_type`` chunks **for each** owner type.

    Retrieving per type guarantees policy and source chunks reach reciprocal rank fusion even though
    law articles dominate the corpus (~99% of chunks) and would otherwise fill a single global
    top-k. Each returned list is one input to :func:`reciprocal_rank_fusion`.
    """

    lists: list[list[int]] = []
    for owner_type in types:
        lists.append(_bm25_candidate_ids(cursor, query, per_type, owner_type))
        lists.append(_vector_candidate_ids(cursor, query_vector, per_type, owner_type))
    return lists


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
    per_type: int = 20,
    k: int = 60,
) -> list[Hit]:
    """BM25 and vector similarity, retrieved per owner type, merged by reciprocal rank fusion."""

    query_vector = embed_query(query, endpoint=endpoint, client=client)
    with conn.cursor() as cursor:
        lists = _per_type_candidate_lists(cursor, query, query_vector, per_type, CANDIDATE_TYPES)
        fused = drop_rrf_floor(reciprocal_rank_fusion(lists, k=k), k)[:limit]
        return [_hit(cursor, chunk_id, score) for chunk_id, score in fused]


def _chunk_to_policy(cursor: psycopg.Cursor, chunk_ids: list[int]) -> list[tuple[int, int]]:
    """Map evidence chunk ids to the policy they are evidence for: a policy's own summary chunks,
    and the chunks of every source attached to it (``policy_source``). A source shared by two
    policies yields a row per policy. Laws are shared reference material — referenced by many
    policies — not one policy's evidence, so law chunks are deliberately not rolled up."""

    if not chunk_ids:
        return []
    cursor.execute(
        """
        SELECT c.id, c.owner_id AS policy_id
        FROM chunk c
        WHERE c.id = ANY(%s) AND c.owner_type = 'policy'
        UNION ALL
        SELECT c.id, ps.policy_id
        FROM chunk c
        JOIN policy_source ps ON ps.source_id = c.owner_id
        WHERE c.id = ANY(%s) AND c.owner_type = 'source'
        """,
        (chunk_ids, chunk_ids),
    )
    return [(row[0], row[1]) for row in cursor.fetchall()]


def rollup_to_policies(
    fused: list[tuple[int, float]], mapping: list[tuple[int, int]]
) -> list[tuple[int, float, int]]:
    """Aggregate fused chunk scores to the policy level.

    ``fused`` is ``[(chunk_id, score)]`` from reciprocal rank fusion; ``mapping`` is
    ``[(chunk_id, policy_id)]`` from :func:`_chunk_to_policy`. A policy's score is the **best** (max)
    score among its evidence chunks — max, not sum, so a long document with many weak chunks does not
    outrank a short one with a strong hit. Returns ``[(policy_id, score, best_chunk_id)]``, best
    first; ``best_chunk_id`` is the chunk that earned the score, to show *why* the policy matched.
    """

    score_by_chunk = dict(fused)
    best: dict[int, tuple[float, int]] = {}
    for chunk_id, policy_id in mapping:
        score = score_by_chunk.get(chunk_id)
        if score is None:
            continue
        if policy_id not in best or score > best[policy_id][0]:
            best[policy_id] = (score, chunk_id)
    ranked = sorted(best.items(), key=lambda item: (item[1][0], item[0]), reverse=True)
    return [(policy_id, score, chunk_id) for policy_id, (score, chunk_id) in ranked]


def policy_search(
    conn: psycopg.Connection,
    query: str,
    *,
    endpoint: str | None = None,
    client: httpx.Client | None = None,
    limit: int = 10,
    per_type: int = 20,
    k: int = 60,
) -> list[Hit]:
    """Search the whole corpus, then roll hits up to the **policy** each one is evidence for.

    Retrieval is the same per-type BM25 ⊕ vector fusion as :func:`hybrid_search`, but over policy and
    source chunks (a policy's own summary, or any source attached to it), ranking policies by their
    best-matching chunk. Retrieving per type is what makes this work: a policy's thin summary and its
    sources would never clear a single global top-k against ~48k law chunks, but they always win their
    own type's window. This searches a policy's whole document — every chunk of its attached sources,
    already embedded — not just its two-line summary. The kept snippet is the matched chunk, which may
    be source text rather than the summary. Needs the embed sidecar (for the query vector).
    """

    query_vector = embed_query(query, endpoint=endpoint, client=client)
    with conn.cursor() as cursor:
        lists = _per_type_candidate_lists(cursor, query, query_vector, per_type, ("policy", "source"))
        fused = drop_rrf_floor(reciprocal_rank_fusion(lists, k=k), k)
        mapping = _chunk_to_policy(cursor, [chunk_id for chunk_id, _score in fused])
        ranked = rollup_to_policies(fused, mapping)[:limit]

        hits: list[Hit] = []
        for policy_id, score, chunk_id in ranked:
            cursor.execute("SELECT seq, text FROM chunk WHERE id = %s", (chunk_id,))
            seq, text = cursor.fetchone()
            hits.append(
                Hit(
                    owner_type="policy",
                    owner_id=policy_id,
                    seq=seq,
                    score=score,
                    label=_label(cursor, "policy", policy_id),  # always the policy, not the chunk
                    text=text,  # the matched chunk — may be source evidence, showing why it matched
                )
            )
        return hits
