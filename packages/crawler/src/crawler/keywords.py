"""Keyword candidates from document emphasis (抓粗體).

Our plan pulls **bold** and underlined runs out of each cleaned document into the ``keyword`` table,
in addition to the free-text ``policy.plain_keywords`` (see the data-collection plan and
``docs/db-schema.md``). In HTML these are ``<strong>``/``<b>``/``<u>``; this module is the shared
HTML path. PDF emphasis (per-character font weight/flags) is detected where the PDF is parsed, so it
stays with each PDF source rather than here. JSON/law sources carry no inline emphasis — their
keyword candidates (defined terms, article numbers, quoted law names) come from the parser.
"""

from __future__ import annotations

from bs4 import BeautifulSoup

# Inline emphasis tags whose text we treat as keyword candidates.
_EMPHASIS = ("strong", "b", "u")


def from_html(html: bytes | str) -> list[str]:
    """Return bold/underlined text runs from an HTML document.

    Order-preserving and de-duplicated, inner whitespace collapsed. Empty runs are dropped.
    """

    soup = BeautifulSoup(html, "lxml")
    seen: dict[str, None] = {}
    for tag in soup.find_all(_EMPHASIS):
        term = " ".join(tag.get_text(separator=" ").split())
        if term:
            seen.setdefault(term, None)
    return list(seen)
