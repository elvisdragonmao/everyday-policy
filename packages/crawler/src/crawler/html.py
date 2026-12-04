"""Turning a fetched HTML page into the plain text we store and later chunk.

Agency and news pages wrap the real content in navigation, scripts and styling. ``extract_text``
drops the non-content tags and returns the visible text, one non-empty line at a time, so a
``source`` page's raw_text is the words a reader sees — the input to chunking and embedding later,
not markup. Structured per-agency parsing (tables, specific fields) is a separate concern that
lives in each ``sources/*`` module; this is the shared, content-only fallback.
"""

from __future__ import annotations

from bs4 import BeautifulSoup

# Tags whose contents are never page text for our purposes.
_DROP = ("script", "style", "noscript", "template", "svg", "head")


def extract_text(html: bytes | str) -> str:
    """Return the visible text of an HTML document, blank lines collapsed."""

    soup = BeautifulSoup(html, "lxml")
    for tag in soup(_DROP):
        tag.decompose()
    lines = (line.strip() for line in soup.get_text(separator="\n").splitlines())
    return "\n".join(line for line in lines if line)
