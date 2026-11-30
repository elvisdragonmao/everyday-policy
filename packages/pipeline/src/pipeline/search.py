"""Keyword (BM25) search over chunks — the keyword half of hybrid search.

Runs ParadeDB's BM25 with the Jieba tokenizer over ``chunk.text`` and returns ranked hits, each
resolved to a human label (the law article, source or policy it came from). Vector similarity and
reciprocal-rank fusion are a later stage; this is what works today, with no model and no API key,
and it is how the deferred Jieba-vs-chinese_compatible choice gets judged on real documents.
"""

from __future__ import annotations

from dataclasses import dataclass

import psycopg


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
