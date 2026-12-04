"""Keyword candidates from document emphasis (抓粗體).

Our plan pulls emphasized runs out of each cleaned document into the ``keyword`` table, in addition
to the free-text ``policy.plain_keywords`` (see the data-collection plan and ``docs/db-schema.md``).

- **HTML** (``from_html``): ``<strong>``/``<b>``/``<u>`` runs. Like text extraction, this takes the
  include-only path — pass the content container's ``selector`` so emphasis in nav/sidebars is not
  harvested as keywords.
- **PDF** (``from_pdf``): **bold** runs, detected from per-span font flags/name (PyMuPDF). PDF has no
  underline *text* attribute — an underline is a drawn line under the glyphs, detectable only by
  fragile bbox-vs-drawing geometry — so PDF emphasis is bold only.

JSON/law sources carry no inline emphasis; their keyword candidates (defined terms, article numbers,
quoted law names) come from the parser, not here.
"""

from __future__ import annotations

import re
from typing import Iterable

import pymupdf
from bs4 import BeautifulSoup

from crawler.html import select_content

# Inline HTML emphasis tags whose text we treat as keyword candidates.
_EMPHASIS = ("strong", "b", "u")

# PyMuPDF span "flags": bit 4 (value 16) marks bold. Some PDFs leave the flag unset but name the font
# Something-Bold/Black/Heavy/Semibold, so we check both.
_BOLD_FLAG = 1 << 4
_BOLD_FONT = re.compile(r"bold|black|heavy|semibold", re.IGNORECASE)


def _dedupe(terms: Iterable[str]) -> list[str]:
    """Order-preserving de-duplication, dropping empties."""

    seen: dict[str, None] = {}
    for term in terms:
        if term:
            seen.setdefault(term, None)
    return list(seen)


def from_html(html: bytes | str, *, selector: str | None = None) -> list[str]:
    """Bold/underlined text runs from an HTML document.

    With ``selector``, only emphasis inside that content container is returned (the wanted path);
    without it, the whole document is scanned. Order-preserving, de-duplicated, whitespace collapsed.
    """

    root = select_content(html, selector) if selector is not None else BeautifulSoup(html, "lxml")
    return _dedupe(" ".join(tag.get_text(separator=" ").split()) for tag in root.find_all(_EMPHASIS))


def from_pdf(data: bytes) -> list[str]:
    """Bold text runs from a PDF (PyMuPDF), merged within a line. Underline is not detectable in PDF."""

    runs: list[str] = []
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        for page in doc:
            for block in page.get_text("dict")["blocks"]:
                for line in block.get("lines", []):
                    current: list[str] = []
                    for span in line["spans"]:
                        bold = bool(span["flags"] & _BOLD_FLAG) or bool(_BOLD_FONT.search(span.get("font", "")))
                        if bold:
                            current.append(span["text"])
                        elif current:
                            runs.append("".join(current))
                            current = []
                    if current:
                        runs.append("".join(current))
    return _dedupe(" ".join(run.split()) for run in runs)
