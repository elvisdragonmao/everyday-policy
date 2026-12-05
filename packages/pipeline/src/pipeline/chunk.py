"""Chunking: slice each source and law article into **heading-aware, target-sized** chunks.

`chunk` is the only table search runs on. The crawler stores bodies as Markdown, so we chunk on the
document's own structure rather than a blind size window:

- **Markdown headings** (`#`/`##`/…) start a new section (內文切成 paragraph → by section), and the
  current heading path is prepended to each chunk as context, so a stray paragraph still carries its
  section (contextual chunking).
- Within a section, paragraphs (blank-line blocks) are **packed up to ``TARGET``** chars and flushed,
  never exceeding ``HARD_MAX`` — so we avoid both one-sentence chunks (too noisy to match) and
  whole-document chunks (too coarse). Tables and list blocks are kept **atomic** (never split
  mid-row); only an over-long prose paragraph is hard-split on sentence boundaries.
- ``source_paragraph`` records the first source paragraph in each chunk (從 paragraph 對回文件).

``TARGET`` / ``HARD_MAX`` are parameters (tune per experiment). Owners: ``source`` (raw_document
Markdown) and ``law_article``; a policy is represented by the chunks of its linked sources. Idempotent:
an owner that already has chunks is skipped.
"""

from __future__ import annotations

import re

import psycopg

TARGET = 450  # pack paragraphs up to ~this many characters (CJK ≈ tokens)
HARD_MAX = 1200  # a chunk never exceeds this; an over-long prose paragraph is hard-split

_BLANK_LINE = re.compile(r"\n\s*\n")
_SEGMENT = re.compile(r"[^。！？；\n]*[。！？；\n]|[^。！？；\n]+")


def _heading_level(block: str) -> int:
    match = re.match(r"^(#{1,6})\s", block)
    return len(match.group(1)) if match else 0


def _is_atomic(block: str) -> bool:
    """A table or list block is kept whole (never sentence-split)."""

    stripped = block.lstrip()
    if "|" in block and re.search(r"\|\s*-{2,}", block):  # GFM table (has a --- separator row)
        return True
    return bool(re.match(r"(-|\*|\+|\d+[.、])\s", stripped))  # bullet / ordered list


def _hard_split(paragraph: str, hard_max: int) -> list[str]:
    """Split an over-long prose paragraph on sentence boundaries, packing up to ``hard_max``."""

    pieces: list[str] = []
    current = ""
    for segment in _SEGMENT.findall(paragraph):
        segment = segment.strip()
        while len(segment) > hard_max:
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


def split_markdown(text: str, *, target: int = TARGET, hard_max: int = HARD_MAX) -> list[tuple[int, str]]:
    """Split Markdown into ``(source_paragraph, chunk_text)`` — heading-aware, packed to ``target``.

    Each chunk is prefixed with the current heading path. ``source_paragraph`` is the index (among
    non-empty blocks) of the first content paragraph in the chunk.
    """

    text = (text or "").strip()
    if not text:
        return []

    blocks = [b.strip() for b in _BLANK_LINE.split(text) if b.strip()]
    headings: dict[int, str] = {}  # level -> heading text (the path above the current block)
    out: list[tuple[int, str]] = []
    buf: list[str] = []
    buf_start: int | None = None

    def heading_prefix() -> str:
        return " > ".join(headings[level] for level in sorted(headings))

    def flush() -> None:
        nonlocal buf, buf_start
        if not buf:
            return
        prefix = heading_prefix()
        body = "\n\n".join(buf)
        out.append((buf_start if buf_start is not None else 0, f"{prefix}\n\n{body}" if prefix else body))
        buf = []
        buf_start = None

    for index, block in enumerate(blocks):
        level = _heading_level(block)
        if level:
            flush()
            headings[level] = re.sub(r"^#{1,6}\s+", "", block).strip()
            for deeper in [lvl for lvl in headings if lvl > level]:
                del headings[deeper]
            continue

        over_long = len(block) > hard_max
        if over_long and not _is_atomic(block):
            flush()
            for piece in _hard_split(block, hard_max):
                buf = [piece]
                buf_start = index
                flush()
            continue

        if buf and sum(len(b) for b in buf) + len(block) > hard_max:
            flush()
        if buf_start is None:
            buf_start = index
        buf.append(block)
        if sum(len(b) for b in buf) >= target:
            flush()
    flush()
    return out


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
    """Chunk every not-yet-chunked owner. Returns owners processed and chunk rows written."""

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
                pieces = split_markdown(text)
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
