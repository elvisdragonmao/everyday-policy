"""Law-name linking (Stage 4): connect sources and policies to the laws, and articles, they cite.

The ``law`` table (filled by the laws stack) is the dictionary. Every **official** source's title and
cleaned Markdown body is scanned for **full law names**, and each match becomes a ``source_law``
row with ``found_by='keyword'``; social posts (``is_official = false``) are not scanned. The
articles cited right after the name (民法第184條) are recorded in its ``articles`` column. A policy gets a ``policy_law`` row (relation ``reference``) for every
law named in its own name or in its official sources, with the union of their articles. These links are
authoritative: the document itself names the law.

The citation grammar — article numbers, 之-suffixes, 項/款/目 and 前段/後段/但書 qualifiers, ranges
and lists, plus excluded terms ranked together with law names — follows g0v's 法規亦毒氣
(laweasyread-front, ``LER.back.js``, by kong0107), reimplemented here, not copied.

Matching rules, each mechanical:

- **Full names only.** Official names from the dictionary; abbreviations (勞基法, 個資法) are not
  matched this round.
- **Leftmost-longest, with excluded terms in the same ranking.** Scanning left to right, the
  longest entry starting at a position wins, and scanning resumes after it. 全民健康保險法 does not
  also link the nested 保險法. ``EXCLUDED`` holds words that contain a law name but are not a
  citation of it (憲法法庭 is a court, not 憲法); a match on one consumes the span and links nothing.
- **PDF line wraps are closed before matching.** Whitespace or backticks between two CJK characters
  are removed in the matcher's working copy (「個 人資料保護法」 → 個人資料保護法), and full-width
  forms are normalized. Stored text is never changed.
- **Short names need a citation marker.** A name shorter than ``SHORT_NAME`` characters (民法,
  刑法, 銀行法) also occurs inside ordinary words and other names (國民法治, 移民法), so it matches
  only when
  - an opening quote comes right before it (《民法》, 「民法繼承編」), or
  - an article reference follows it (民法第184條) **and** the character before it cannot be the
    end of a longer word: not a CJK character, or one of ``CITE_LEAD`` (依民法…, 及刑法…, 修正民法…).
    移民法第3條 therefore does not link 民法.

  A missed link is preferred over a wrong one.
- **Official text only.** AI summaries (``policy.short_summary`` / ``full_summary``) are never
  scanned, so a model's wording cannot create a link.

Article codes: ``184`` (第184條), ``10-2`` (第10條之2 / 第10-2條), ``3~5`` (第3條至第5條); Chinese
numerals are converted (第一千零八十五條 → ``1085``).

The PoC scanned titles only, because full HTML pages carried .gov.tw footer links (遊說法,
公益揭弊者保護法). The crawler now stores cleaned Markdown, and those names occur in it only as real
content (checked Dec 2026), so bodies are scanned.

The run is a refresh: ``keyword`` links (and their articles) are recomputed from the current text;
links whose name is no longer found are removed. Links from other methods (``manual``,
``similarity``, ``llm``) are never touched.
"""

from __future__ import annotations

import re
import unicodedata

import psycopg

SHORT_NAME = 4  # names shorter than this (民法, 刑法, 憲法, 公司法) need a citation marker
_OPEN = "《「〈『"
_CLOSE = "》」〉』"
# A character that may directly precede an unquoted short name: a citation verb or conjunction,
# or the end of 修正 / 修訂. Any other CJK character could be the start of a longer word (移民法).
CITE_LEAD = set("依據照按及與和或暨並於、正訂")
# Words that contain a law name but do not cite it. Ranked with the names, longest first.
EXCLUDED = (
    "憲法法庭",  # the Constitutional Court (憲法訴訟法 is a law and, being longer, still matches)
    "憲法訴訟",  # the procedure, unless the full 憲法訴訟法 is named
    "國民法官",  # lay judges (國民法官法, longer, still matches)
    "國民法治",  # civic legal education
)

_CJK = re.compile(r"[㐀-鿿]")
_GAP = re.compile(r"(?<=[㐀-鿿])[\s`]+(?=[㐀-鿿])")
_NUM = r"([0-9〇零一二三四五六七八九十百千]+)"
_ARTICLE = re.compile(rf"第\s*{_NUM}\s*(?:條(?:\s*之\s*{_NUM})?|[-之]\s*{_NUM}\s*條)"
                      rf"(?:\s*第\s*[0-9〇零一二三四五六七八九十百千]+\s*[項款目類])*(?:\s*(?:前段|後段|但書))?")
_RANGE = re.compile(r"\s*(?:至|到)\s*")
_LIST = re.compile(r"\s*(?:、|,|，|及|或|和|與|暨)\s*")
_AFTER_NAME = re.compile(rf"[{_CLOSE}]?\s*")
_DIGITS = {c: i for i, c in enumerate("零一二三四五六七八九")} | {"〇": 0}
_UNITS = {"十": 10, "百": 100, "千": 1000}


def normalize(text: str) -> str:
    """The matcher's working copy: NFKC (full-width forms) and CJK line-wrap gaps closed."""

    return _GAP.sub("", unicodedata.normalize("NFKC", text))


def chinese_number(text: str) -> int:
    """第一千零八十五條 → 1085; Arabic digits pass through."""

    if text.isdigit():
        return int(text)
    total, digit = 0, 0
    for char in text:
        if char in _DIGITS:
            digit = _DIGITS[char]
        elif char in _UNITS:
            total += (digit or 1) * _UNITS[char]
            digit = 0
    return total + digit


def _code(match: re.Match) -> str:
    number, suffix_after, suffix_inside = match.group(1), match.group(2), match.group(3)
    suffix = suffix_after or suffix_inside
    return f"{chinese_number(number)}-{chinese_number(suffix)}" if suffix else str(chinese_number(number))


def article_key(code: str) -> tuple[int, ...]:
    return tuple(int(n) for n in re.findall(r"\d+", code))


def parse_articles(text: str, start: int) -> tuple[list[str], int]:
    """Article codes cited at ``text[start:]`` (after a law name), and where the citation ends."""

    position = _AFTER_NAME.match(text, start).end()
    first = _ARTICLE.match(text, position)
    if not first:
        return [], start
    codes: list[str] = []
    match = first
    while True:
        code, end = _code(match), match.end()
        span = _RANGE.match(text, end)
        upper = _ARTICLE.match(text, span.end()) if span else None
        if upper:
            code, end = f"{code}~{_code(upper)}", upper.end()
        codes.append(code)
        separator = _LIST.match(text, end)
        following = _ARTICLE.match(text, separator.end()) if separator else None
        if not following:
            return codes, end
        match = following


class LawMatcher:
    """Leftmost-longest scan for dictionary law names (and excluded terms), with cited articles."""

    def __init__(self, names: dict[str, list[int]], *, excluded: tuple[str, ...] = EXCLUDED):
        self.index = {normalize(n.strip()): ids for n, ids in names.items() if len(n.strip()) >= 2}
        entries = set(self.index) | {normalize(term) for term in excluded}
        self._by_first: dict[str, list[str]] = {}
        for entry in sorted(entries, key=lambda e: (-len(e), e)):
            self._by_first.setdefault(entry[0], []).append(entry)

    def _accepts(self, text: str, start: int, name: str, articles: list[str]) -> bool:
        if len(name) >= SHORT_NAME:
            return True
        before = text[start - 1] if start else ""
        if before and before in _OPEN:
            return True
        return bool(articles) and (not _CJK.match(before) or before in CITE_LEAD)

    def matches(self, text: str) -> list[tuple[int, str, list[str]]]:
        """(position in the normalized text, name, article codes) of every citation, left to right."""

        text = normalize(text or "")
        found: list[tuple[int, str, list[str]]] = []
        i = 0
        while i < len(text):
            for entry in self._by_first.get(text[i], ()):
                if not text.startswith(entry, i):
                    continue
                end = i + len(entry)
                if entry not in self.index:  # an excluded term: consume it, link nothing
                    i = end
                    break
                articles, citation_end = parse_articles(text, end)
                if self._accepts(text, i, entry, articles):
                    found.append((i, entry, articles))
                    i = max(end, citation_end)
                    break
            else:
                i += 1
        return found

    def names_in(self, text: str) -> set[str]:
        return {name for _, name, _ in self.matches(text)}

    def laws_in(self, text: str) -> dict[int, set[str]]:
        """law_id → article codes cited (empty when only the name is)."""

        laws: dict[int, set[str]] = {}
        for _, name, articles in self.matches(text):
            for law_id in self.index[name]:
                laws.setdefault(law_id, set()).update(articles)
        return laws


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
    WHERE s.is_official
    ORDER BY s.id
"""


def _refresh(conn: psycopg.Connection, table: str, owner: str, wanted: dict[tuple[int, int], set[str]],
             *, reference: bool = False) -> dict[str, int]:
    """Make the table's keyword links (and their articles) equal ``wanted``; other found_by untouched.

    A pair already linked by another method (unique key taken) keeps that link and is not
    duplicated; ``added`` counts rows actually inserted.
    """

    relation = " AND relation = 'reference'" if reference else ""
    target = {pair: sorted(codes, key=article_key) for pair, codes in wanted.items()}
    with conn.cursor() as cursor:
        cursor.execute(f"SELECT {owner}, law_id, articles FROM {table} WHERE found_by = 'keyword'{relation}")
        current = {(o, law): list(articles) for o, law, articles in cursor.fetchall()}
        stale = sorted(set(current) - set(target))
        if stale:
            cursor.executemany(
                f"DELETE FROM {table} WHERE {owner} = %s AND law_id = %s AND found_by = 'keyword'{relation}", stale)
        changed = sorted(pair for pair in set(current) & set(target) if current[pair] != target[pair])
        for pair in changed:
            cursor.execute(
                f"UPDATE {table} SET articles = %s WHERE {owner} = %s AND law_id = %s AND found_by = 'keyword'{relation}",
                (target[pair], *pair))
        columns = f"{owner}, law_id, found_by, articles" + (", relation" if reference else "")
        values = "%s, %s, 'keyword', %s" + (", 'reference'" if reference else "")
        added = 0
        for pair in sorted(set(target) - set(current)):
            cursor.execute(f"INSERT INTO {table} ({columns}) VALUES ({values}) ON CONFLICT DO NOTHING",
                           (*pair, target[pair]))
            added += cursor.rowcount
    return {"added": added, "updated": len(changed), "removed": len(stale), "total": len(target),
            "with_articles": sum(bool(codes) for codes in target.values())}


def link(conn: psycopg.Connection) -> dict[str, object]:
    """Refresh every keyword law link. Does not commit (the CLI does)."""

    matcher = load_matcher(conn)
    empty = {"added": 0, "updated": 0, "removed": 0, "total": 0, "with_articles": 0}
    if not matcher.index:
        return {"laws": 0, "note": "law table is empty: no names to match (the laws stack fills it)",
                "source_law": empty, "policy_law": dict(empty)}

    source_laws: dict[int, dict[int, set[str]]] = {}
    with conn.cursor() as cursor:
        cursor.execute(_SOURCES)
        for source_id, text in cursor.fetchall():
            source_laws[source_id] = matcher.laws_in(text)
        cursor.execute("""
            SELECT p.id, p.name, coalesce(array_agg(ps.source_id) FILTER (WHERE ps.source_id IS NOT NULL), '{}')
            FROM policy p LEFT JOIN (policy_source ps JOIN source s ON s.id = ps.source_id AND s.is_official)
                ON ps.policy_id = p.id AND ps.found_by NOT IN ('similarity', 'llm')
            GROUP BY p.id ORDER BY p.id
        """)
        policies = cursor.fetchall()

    policy_laws: dict[tuple[int, int], set[str]] = {}
    for policy_id, name, source_ids in policies:
        cited = [matcher.laws_in(name or "")] + [source_laws.get(s, {}) for s in source_ids]
        for laws in cited:
            for law_id, articles in laws.items():
                policy_laws.setdefault((policy_id, law_id), set()).update(articles)

    source_pairs = {(s, law): articles for s, laws in source_laws.items() for law, articles in laws.items()}
    return {
        "laws": len(matcher.index),
        "source_law": _refresh(conn, "source_law", "source_id", source_pairs),
        "policy_law": _refresh(conn, "policy_law", "policy_id", policy_laws, reference=True),
    }
