"""Chunking: slice every policy, law article and source into 300–500-char pieces.

``chunk`` is the only table search runs on, so this stage turns the stored text into the rows BM25
and (later) vector search match against. Text is split at sentence/line boundaries and packed to
roughly 300–500 characters — short enough to be a precise search hit and to fit many into an LLM
context, long enough to keep a thought together. One ``chunk`` row per piece carries its
``owner_type``/``owner_id`` (policy | law_article | source) and ``seq``.

Idempotent: an owner that already has chunks is skipped, so re-running does not duplicate or wipe
the embeddings a later stage fills in. Re-chunking a changed owner means deleting its chunks first
(not needed yet — the loaders upsert text in place).
"""

from __future__ import annotations

import re

import psycopg

TARGET = 450
HARD_MAX = 500

# A sentence-ish segment: up to and including a terminator (。！？； or newline), or a trailing tail.
_SEGMENT = re.compile(r"[^。！？；\n]*[。！？；\n]|[^。！？；\n]+")


def split_text(text: str, *, target: int = TARGET, hard_max: int = HARD_MAX) -> list[str]:
    """Split text into ~target-sized pieces, never exceeding hard_max, on sentence/line breaks."""

    text = (text or "").strip()
    if not text:
        return []

    pieces: list[str] = []
    for segment in _SEGMENT.findall(text):
        segment = segment.strip()
        while len(segment) > hard_max:  # a single over-long run (e.g. a dense 法條) is hard-split
            pieces.append(segment[:hard_max])
            segment = segment[hard_max:]
        if segment:
            pieces.append(segment)

    chunks: list[str] = []
    current = ""
    for piece in pieces:
        if current and len(current) + len(piece) > hard_max:
            chunks.append(current)
            current = piece
        else:
            current = f"{current}{piece}" if current else piece
        if len(current) >= target:
            chunks.append(current)
            current = ""
    if current:
        chunks.append(current)
    return chunks


# Each owner kind and the SQL that yields (owner_id, text) for it.
_OWNERS: dict[str, str] = {
    "law_article": "SELECT id, text FROM law_article",
    "source": """
        SELECT s.id, r.raw_text
        FROM source s JOIN raw_document r ON r.id = s.raw_document_id
        WHERE r.raw_text IS NOT NULL AND r.raw_text <> ''
    """,
    "policy": """
        SELECT id, trim(coalesce(short_summary, '') || ' ' || coalesce(full_summary, ''))
        FROM policy
        WHERE coalesce(short_summary, '') <> '' OR coalesce(full_summary, '') <> ''
    """,
}


_INSERT = "INSERT INTO chunk (owner_type, owner_id, seq, text) VALUES (%s, %s, %s, %s)"
_BATCH = 5000


def chunk(conn: psycopg.Connection) -> dict[str, int]:
    """Chunk every not-yet-chunked owner. Returns owners processed and chunk rows written."""

    with conn.cursor() as cursor:
        cursor.execute("SELECT DISTINCT owner_type, owner_id FROM chunk")
        done = set(cursor.fetchall())  # bulk idempotency: skip owners that already have chunks

    owners = 0
    rows = 0
    batch: list[tuple[str, int, int, str]] = []
    with conn.cursor() as read, conn.cursor() as write:
        for owner_type, query in _OWNERS.items():
            read.execute(query)
            for owner_id, text in read.fetchall():
                if (owner_type, owner_id) in done:
                    continue
                pieces = split_text(text)
                if not pieces:
                    continue
                batch.extend((owner_type, owner_id, seq, piece) for seq, piece in enumerate(pieces))
                owners += 1
                rows += len(pieces)
                if len(batch) >= _BATCH:
                    write.executemany(_INSERT, batch)
                    batch = []
        if batch:
            write.executemany(_INSERT, batch)
    return {"owners": owners, "chunks": rows}
