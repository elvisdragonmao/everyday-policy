"""Keyword law-linking: connect sources and policies to the laws they name.

The 全國法規 loader fills the ``law`` table; its names are the dictionary this stage matches
against. For each source and policy we scan its **authored text** for **full law names** and write
``source_law`` / ``policy_law`` rows (``found_by='keyword'``). A bill titled
「遠洋漁業條例…修正草案」 links to 遠洋漁業條例; a bare 法 or 律 never matches, because only whole
names from the dictionary are patterns.

Authored text only — a title, a summary, a policy name — never a fetched page's full body. On a
real run the NHI landing page's body did not name its own law (全民健康保險法) at all, yet matched
遊說法 and 公益揭弊者保護法 from the standard .gov.tw footer links: full-page body text is too
noisy for precise keyword links. Body-text and semantic matches are left to the embedding linker
(``found_by='llm'``, a later stage), and a sample of these keyword links is hand-checked (the
task's done-when).

Two names can nest (保險法 ⊂ 全民健康保險法). When both match the same text we keep only the
longest at each spot, so naming 全民健康保險法 does not also link the unrelated 保險法.
"""

from __future__ import annotations

import psycopg

# Real laws can be two characters (民法, 刑法, 憲法); a single character is never a law name.
MIN_NAME_LEN = 2


def load_law_index(conn: psycopg.Connection) -> dict[str, list[int]]:
    """Map each law name to the law id(s) that bear it (names shorter than MIN_NAME_LEN dropped)."""

    index: dict[str, list[int]] = {}
    with conn.cursor() as cursor:
        cursor.execute("SELECT id, name FROM law")
        for law_id, name in cursor:
            name = (name or "").strip()
            if len(name) >= MIN_NAME_LEN:
                index.setdefault(name, []).append(law_id)
    return index


def law_ids_in(text: str, names_longest_first: list[str], index: dict[str, list[int]]) -> set[int]:
    """Return the law ids whose full name appears in ``text``, keeping only the longest at each nest.

    ``names_longest_first`` is ``index``'s keys sorted by descending length; passing it in lets the
    caller sort once and reuse it across every record.
    """

    if not text:
        return set()
    kept: list[str] = []
    for name in names_longest_first:
        if name in text and not any(name in longer for longer in kept):
            kept.append(name)
    return {law_id for name in kept for law_id in index[name]}


def link_sources(conn: psycopg.Connection) -> dict[str, int]:
    """Scan each source's authored summary (its title / bill name) and write source_law links."""

    index = load_law_index(conn)
    names = sorted(index, key=len, reverse=True)

    with conn.cursor() as cursor:
        cursor.execute("SELECT id, coalesce(summary, '') FROM source")
        rows = cursor.fetchall()

    scanned = 0
    links = 0
    with conn.cursor() as cursor:
        for source_id, text in rows:
            scanned += 1
            for law_id in law_ids_in(text, names, index):
                cursor.execute(
                    """
                    INSERT INTO source_law (source_id, law_id, found_by)
                    VALUES (%s, %s, 'keyword')
                    ON CONFLICT (source_id, law_id) DO NOTHING
                    RETURNING id
                    """,
                    (source_id, law_id),
                )
                if cursor.fetchone() is not None:
                    links += 1
    return {"sources_scanned": scanned, "source_law": links}


def link_policies(conn: psycopg.Connection) -> dict[str, int]:
    """Link each policy to laws named in its own text or in any source attached to it."""

    index = load_law_index(conn)
    names = sorted(index, key=len, reverse=True)

    with conn.cursor() as cursor:
        cursor.execute(
            """
            SELECT p.id,
                   coalesce(p.name, '') || ' ' || coalesce(p.short_summary, '') || ' '
                   || coalesce(p.full_summary, '') || ' '
                   || coalesce(string_agg(coalesce(s.summary, ''), ' '), '')
            FROM policy p
            LEFT JOIN policy_source ps ON ps.policy_id = p.id
            LEFT JOIN source s ON s.id = ps.source_id
            GROUP BY p.id
            """
        )
        rows = cursor.fetchall()

    scanned = 0
    links = 0
    with conn.cursor() as cursor:
        for policy_id, text in rows:
            scanned += 1
            for law_id in law_ids_in(text, names, index):
                cursor.execute(
                    """
                    INSERT INTO policy_law (policy_id, law_id, relation, found_by)
                    VALUES (%s, %s, 'reference', 'keyword')
                    ON CONFLICT (policy_id, law_id, relation) DO NOTHING
                    RETURNING id
                    """,
                    (policy_id, law_id),
                )
                if cursor.fetchone() is not None:
                    links += 1
    return {"policies_scanned": scanned, "policy_law": links}


def run(conn: psycopg.Connection) -> dict[str, int]:
    """Run both linkers. Idempotent: existing links are kept, only new ones are counted."""

    return {**link_sources(conn), **link_policies(conn)}
