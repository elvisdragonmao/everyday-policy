"""Chunk-quality guards — structural invariants (per chunk) and a corpus-health gate (over the DB).

Two layers, both deterministic and embedding-free (a *semantic* guard — cohesion, self-retrieval,
near-duplicate rate — needs vectors and lands with the embed stage):

- ``chunk_violations`` checks one chunk against the rules the chunker promises (bounded length,
  no noise, heading kept out of the body). Shared by the splitter's invariant tests and the gate.
- ``health`` runs ``chunk_violations`` over edge chunks in the live DB and adds corpus-level checks
  (no non-Markdown source leaked in, no owner blown up into an absurd number of chunks). It returns a
  report so ``pipeline chunk --check`` can print it and exit non-zero when a guard fails — a tripwire
  for when new sources or formats are added later.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from pipeline.chunk import HARD_MAX, _MEANINGFUL, _is_atomic

if TYPE_CHECKING:
    import psycopg

# A legitimate large document (a full 施政報告) chunks into a few hundred pieces; the CPI XML that once
# leaked in produced ~11k. Anything past this is almost certainly a wrong-format body being chunked.
MAX_CHUNKS_PER_OWNER = 2000


def chunk_violations(text: str, heading: str | None, *, hard_max: int = HARD_MAX) -> list[str]:
    """Return the ways a single chunk breaks the chunker's promises (empty = good).

    Invariants: non-empty; a non-atomic chunk never exceeds ``hard_max``; at least two meaningful
    (letter/CJK) characters unless it is an atomic table/list; the heading is metadata, never the body.
    """

    problems: list[str] = []
    body = text or ""
    atomic = _is_atomic(body)
    if not body.strip():
        problems.append("empty body")
        return problems
    if not atomic and len(body) > hard_max:
        problems.append(f"length {len(body)} > hard_max {hard_max} (not atomic)")
    if not atomic and len(_MEANINGFUL.findall(body)) < 2:
        problems.append("noise: fewer than two meaningful characters")
    if heading and body.strip() == heading.strip():
        problems.append("body is just the heading (heading should be metadata only)")
    return problems


def health(
    conn: "psycopg.Connection",
    *,
    hard_max: int = HARD_MAX,
    max_chunks_per_owner: int = MAX_CHUNKS_PER_OWNER,
) -> dict[str, object]:
    """Audit the chunked corpus. Returns ``{ok, stats, failures, warnings}``; ``ok`` is false on any failure.

    Failures (hard): a non-Markdown source leaked into ``chunk``; an owner exceeds
    ``max_chunks_per_owner``; any edge chunk breaks ``chunk_violations``.
    """

    failures: list[str] = []
    warnings: list[str] = []
    with conn.cursor() as cur:
        cur.execute("SELECT count(*), coalesce(min(length(text)), 0), coalesce(max(length(text)), 0) FROM chunk")
        total, min_len, max_len = cur.fetchone()
        stats: dict[str, object] = {"chunks": total, "min_len": min_len, "max_len": max_len}
        if total == 0:
            warnings.append("chunk table is empty")
            return {"ok": True, "stats": stats, "failures": failures, "warnings": warnings}

        # 1. No non-Markdown source may be chunked (stats-data XML/JSON/CSV must stay out).
        cur.execute(
            """
            SELECT count(*) FROM chunk c
            JOIN source s ON c.owner_type = 'source' AND s.id = c.owner_id
            JOIN raw_document r ON r.id = s.raw_document_id
            WHERE r.mime <> 'text/markdown'
            """
        )
        leaked = cur.fetchone()[0]
        stats["non_markdown_chunks"] = leaked
        if leaked:
            failures.append(f"{leaked} chunk(s) came from non-Markdown sources (only text/markdown should be chunked)")

        # 2. No owner blown up into an absurd number of chunks (the wrong-format tripwire).
        cur.execute("SELECT owner_type, owner_id, count(*) AS n FROM chunk GROUP BY 1, 2 ORDER BY n DESC LIMIT 1")
        owner_type, owner_id, top_n = cur.fetchone()
        stats["max_chunks_per_owner"] = top_n
        if top_n > max_chunks_per_owner:
            failures.append(
                f"{owner_type} {owner_id} produced {top_n} chunks (> {max_chunks_per_owner}) — likely a non-prose body"
            )

        # 3. Per-chunk structural invariants, checked precisely on the edge chunks only (cheap).
        cur.execute(
            "SELECT owner_type, owner_id, seq, heading, text FROM chunk WHERE length(text) > %s OR length(text) < 5",
            (hard_max,),
        )
        bad = 0
        for owner_type, owner_id, seq, heading, text in cur.fetchall():
            for problem in chunk_violations(text, heading, hard_max=hard_max):
                bad += 1
                if bad <= 10:  # cap the noise; the count is the signal
                    failures.append(f"{owner_type} {owner_id} seq {seq}: {problem}")
        stats["invariant_violations"] = bad

    return {"ok": not failures, "stats": stats, "failures": failures, "warnings": warnings}
