"""Law-name linking (Stage 4): connect sources and policies to the laws they name.

The ``law`` table (filled by the laws stack) is the dictionary. Every source's official title and
cleaned Markdown body is scanned for **full law names**, and each match becomes a ``source_law``
row with ``found_by='keyword'``. A policy gets a ``policy_law`` row (relation ``reference``) for
every law named in its own name or in its sources. These links are authoritative: the document
itself names the law.

Matching rules, each mechanical:

- **Full names only.** A name is matched only as a whole dictionary entry; abbreviations such as
  勞基法 are not guessed.
- **Longest name at each position.** Scanning left to right, the longest name starting at a
  position wins, and scanning resumes after it. 全民健康保險法 does not also link the nested
  保險法, but a separate, standalone 保險法 elsewhere in the text still links.
- **PDF line wraps are closed before matching.** Whitespace or backticks between two CJK characters
  are removed in the matcher's working copy (「個 人資料保護法」 → 個人資料保護法). Stored text
  is never changed.
- **Short names need an opening quote.** A name shorter than ``SHORT_NAME`` characters (民法,
  刑法, 憲法) sits inside ordinary words and longer names (國民法治, 「移民法」), so it matches only
  right after an opening quote, which marks where a name starts: 《民法》, 「民法第1085條修正草案」,
  「民法繼承編」. An unquoted 依民法第184條 is not linked: a missed link is preferred over a wrong one.
- **Official text only.** AI summaries (``policy.short_summary`` / ``full_summary``) are never
  scanned, so a model's wording cannot create a link.

The PoC scanned titles only, because full HTML pages carried .gov.tw footer links (遊說法,
公益揭弊者保護法). The crawler now stores cleaned Markdown, and those names occur in it only as real
content (checked Dec 2026), so bodies are scanned.

The run is a refresh: ``keyword`` links are recomputed from the current text. Links whose name is
no longer found are removed, and new ones are added. Links from other methods (``manual``,
``similarity``, ``llm``) are never touched.
"""

from __future__ import annotations

import re
import unicodedata

import psycopg

SHORT_NAME = 4  # names shorter than this (民法, 刑法, 憲法, 公司法) must follow an opening quote
_OPEN = "《「〈『"
_GAP = re.compile(r"(?<=[㐀-鿿])[\s`]+(?=[㐀-鿿])")


def normalize(text: str) -> str:
    """The matcher's working copy: NFKC (full-width forms) and CJK line-wrap gaps closed."""

    return _GAP.sub("", unicodedata.normalize("NFKC", text))


class LawMatcher:
    """Leftmost-longest scan for dictionary law names."""

    def __init__(self, names: dict[str, list[int]]):
        self.index = {normalize(n.strip()): ids for n, ids in names.items() if len(n.strip()) >= 2}
        self._by_first: dict[str, list[str]] = {}
        for name in sorted(self.index, key=lambda n: (-len(n), n)):
            self._by_first.setdefault(name[0], []).append(name)

    def _marked(self, text: str, start: int, name: str) -> bool:
        return len(name) >= SHORT_NAME or (start > 0 and text[start - 1] in _OPEN)

    def matches(self, text: str) -> list[tuple[int, str]]:
        """(position in the normalized text, name) of every match, left to right."""

        text = normalize(text or "")
        found: list[tuple[int, str]] = []
        i = 0
        while i < len(text):
            for name in self._by_first.get(text[i], ()):
                if text.startswith(name, i) and self._marked(text, i, name):
                    found.append((i, name))
                    i += len(name)
                    break
            else:
                i += 1
        return found

    def names_in(self, text: str) -> set[str]:
        return {name for _, name in self.matches(text)}

    def law_ids_in(self, text: str) -> set[int]:
        return {law_id for name in self.names_in(text) for law_id in self.index[name]}


def load_matcher(conn: psycopg.Connection) -> LawMatcher:
    names: dict[str, list[int]] = {}
    with conn.cursor() as cursor:
        cursor.execute("SELECT id, name FROM law WHERE name IS NOT NULL ORDER BY id")
        for law_id, name in cursor.fetchall():
            names.setdefault(name, []).append(law_id)
    return LawMatcher(names)


_SOURCES = """
    SELECT s.id, coalesce(s.summary, '') || E'\\n' ||
           CASE WHEN r.mime = 'text/markdown' THEN coalesce(r.raw_text, '') ELSE '' END
    FROM source s LEFT JOIN raw_document r ON r.id = s.raw_document_id
    ORDER BY s.id
"""


def _refresh(conn: psycopg.Connection, table: str, owner: str, wanted: set[tuple[int, int]],
             *, reference: bool = False) -> dict[str, int]:
    """Make the table's keyword links equal ``wanted`` (owner_id, law_id); other found_by untouched.

    A pair already linked by another method (unique key taken) keeps that link and is not
    duplicated; ``added`` counts rows actually inserted.
    """

    relation = " AND relation = 'reference'" if reference else ""
    with conn.cursor() as cursor:
        cursor.execute(f"SELECT {owner}, law_id FROM {table} WHERE found_by = 'keyword'{relation}")
        current = set(cursor.fetchall())
        stale = sorted(current - wanted)
        new = sorted(wanted - current)
        if stale:
            cursor.executemany(
                f"DELETE FROM {table} WHERE {owner} = %s AND law_id = %s AND found_by = 'keyword'{relation}", stale)
        columns = f"{owner}, law_id, found_by" + (", relation" if reference else "")
        values = "%s, %s, 'keyword'" + (", 'reference'" if reference else "")
        added = 0
        for pair in new:
            cursor.execute(f"INSERT INTO {table} ({columns}) VALUES ({values}) ON CONFLICT DO NOTHING", pair)
            added += cursor.rowcount
    return {"added": added, "removed": len(stale), "total": len(wanted)}


def link(conn: psycopg.Connection) -> dict[str, object]:
    """Refresh every keyword law link. Does not commit (the CLI does)."""

    matcher = load_matcher(conn)
    if not matcher.index:
        return {"laws": 0, "note": "law table is empty: no names to match (the laws stack fills it)",
                "source_law": {"added": 0, "removed": 0, "total": 0},
                "policy_law": {"added": 0, "removed": 0, "total": 0}}

    source_laws: dict[int, set[int]] = {}
    with conn.cursor() as cursor:
        cursor.execute(_SOURCES)
        for source_id, text in cursor.fetchall():
            source_laws[source_id] = matcher.law_ids_in(text)
        cursor.execute("""
            SELECT p.id, p.name, coalesce(array_agg(ps.source_id) FILTER (WHERE ps.source_id IS NOT NULL), '{}')
            FROM policy p LEFT JOIN policy_source ps ON ps.policy_id = p.id
            GROUP BY p.id ORDER BY p.id
        """)
        policies = cursor.fetchall()

    policy_laws: set[tuple[int, int]] = set()
    for policy_id, name, source_ids in policies:
        laws = matcher.law_ids_in(name or "")
        for source_id in source_ids:
            laws |= source_laws.get(source_id, set())
        policy_laws |= {(policy_id, law_id) for law_id in laws}

    return {
        "laws": len(matcher.index),
        "source_law": _refresh(conn, "source_law", "source_id",
                               {(s, law) for s, laws in source_laws.items() for law in laws}),
        "policy_law": _refresh(conn, "policy_law", "policy_id", policy_laws, reference=True),
    }
