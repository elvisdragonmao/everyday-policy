"""Chunking: slice each source and law article into **paragraphs** (內文切成 paragraph).

`chunk` is the only table search runs on. The crawler stores bodies as Markdown, so the natural unit
is the paragraph: we split on blank lines and keep **one chunk per paragraph**, never a fixed-size
character window, so each chunk stays a whole semantic unit (a prose paragraph, a list block, or a
GFM table block, which Markdown already separates by blank lines). Each chunk records
``source_paragraph`` — the index of the paragraph it came from (從 paragraph 對回文件 paragraph) — so a
retrieved chunk traces back to its place. A paragraph longer than ``HARD_MAX`` is split on sentence
boundaries as a safety valve; those pieces share the one ``source_paragraph``.

Owners: ``source`` (raw_document Markdown) and ``law_article`` (article text). A policy is represented
by the chunks of the sources linked to it (``policy_source``), so there is no policy-owned chunk here;
the policy summary vector, if used, is added with the summary-augmentation (a later step).

Idempotent: an owner that already has chunks is skipped, so a re-run neither duplicates rows nor wipes
the embeddings a later stage fills in. Re-chunking a changed owner means deleting its chunks first.
"""

from __future__ import annotations

import re

import psycopg

# A paragraph is a semantic unit; only split one that is pathologically long (a dense 法條, a huge
# table) so it still fits an embedding model's context. This is a safety valve, not the chunk size.
HARD_MAX = 2000

_BLANK_LINE = re.compile(r"\n\s*\n")
# A sentence-ish segment for the rare hard split: up to a terminator (。！？；) or newline.
_SEGMENT = re.compile(r"[^。！？；\n]*[。！？；\n]|[^。！？；\n]+")


def _hard_split(paragraph: str, hard_max: int) -> list[str]:
    """Split an over-long paragraph on sentence boundaries, packing up to ``hard_max``."""

    pieces: list[str] = []
    current = ""
    for segment in _SEGMENT.findall(paragraph):
        segment = segment.strip()
        while len(segment) > hard_max:  # a single run with no boundaries (rare)
            pieces.append(segment[:hard_max])
            segment = segment[hard_max:]
        if not segment:
            continue
        if current and len(current) + len(segment) > hard_max:
            pieces.append(current)
            current = segment
        else:
            current = f"{current}{segment}" if current else segment
    if current:
        pieces.append(current)
    return pieces


def split_paragraphs(text: str, *, hard_max: int = HARD_MAX) -> list[tuple[int, str]]:
    """Split Markdown into ``(source_paragraph, chunk_text)`` — one chunk per paragraph.

    Paragraphs are separated by blank lines. ``source_paragraph`` indexes the non-empty paragraphs in
    order; an over-long paragraph yields several chunks that all carry its index.
    """

    text = (text or "").strip()
    if not text:
        return []
    out: list[tuple[int, str]] = []
    paragraphs = [p.strip() for p in _BLANK_LINE.split(text) if p.strip()]
    for index, paragraph in enumerate(paragraphs):
        if len(paragraph) <= hard_max:
            out.append((index, paragraph))
        else:
            out.extend((index, piece) for piece in _hard_split(paragraph, hard_max))
    return out


# Each owner kind and the SQL that yields (owner_id, text) for it.
_OWNERS: dict[str, str] = {
    "law_article": "SELECT id, text FROM law_article WHERE text IS NOT NULL AND text <> ''",
    "source": """
        SELECT s.id, r.raw_text
        FROM source s JOIN raw_document r ON r.id = s.raw_document_id
        WHERE r.raw_text IS NOT NULL AND r.raw_text <> ''
    """,
}

_INSERT = "INSERT INTO chunk (owner_type, owner_id, seq, source_paragraph, text) VALUES (%s, %s, %s, %s, %s)"
_BATCH = 5000


def chunk(conn: psycopg.Connection) -> dict[str, int]:
    """Chunk every not-yet-chunked owner into paragraphs. Returns owners processed and rows written."""

    with conn.cursor() as cursor:
        cursor.execute("SELECT DISTINCT owner_type, owner_id FROM chunk")
        done = set(cursor.fetchall())  # bulk idempotency: skip owners that already have chunks

    owners = 0
    rows = 0
    batch: list[tuple[str, int, int, int, str]] = []
    with conn.cursor() as read, conn.cursor() as write:
        for owner_type, query in _OWNERS.items():
            read.execute(query)
            for owner_id, text in read.fetchall():
                if (owner_type, owner_id) in done:
                    continue
                pieces = split_paragraphs(text)
                if not pieces:
                    continue
                batch.extend(
                    (owner_type, owner_id, seq, source_paragraph, piece)
                    for seq, (source_paragraph, piece) in enumerate(pieces)
                )
                owners += 1
                rows += len(pieces)
                if len(batch) >= _BATCH:
                    write.executemany(_INSERT, batch)
                    batch = []
        if batch:
            write.executemany(_INSERT, batch)
    return {"owners": owners, "chunks": rows}
