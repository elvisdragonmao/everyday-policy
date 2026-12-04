"""Turning a fetched HTML page into the plain text we store and later chunk.

Agency and news pages wrap the real content in navigation, scripts and styling. We take the
**include-only** path: a source declares the CSS selector of its content container (e.g. the EY
``中間主要內容區``), and we extract text from that element alone. This is more precise and declarative
than stripping a denylist of chrome tags — the content we keep is stated, not inferred — and it
fails loudly when a selector stops matching (a site changed), instead of silently absorbing nav text.

``selector`` is optional: with it, extraction is scoped to the first matching element (the wanted
path); without it, we fall back to the whole ``<body>`` minus script/style (a generic path for
sources with no stable container). Structured per-agency parsing (tables, specific fields) is a
separate concern that lives in each ``sources/*`` module.
"""

from __future__ import annotations

from bs4 import BeautifulSoup
from bs4.element import Tag

# Tags whose contents are never page text for our purposes (defensive: dropped inside the container).
_DROP = ("script", "style", "noscript", "template", "svg")


def select_content(html: bytes | str, selector: str) -> Tag:
    """Return the content container matched by ``selector``.

    Raises :class:`ValueError` if the selector matches nothing, so a drifted selector is caught
    rather than silently yielding an empty or wrong page.
    """

    node = BeautifulSoup(html, "lxml").select_one(selector)
    if node is None:
        raise ValueError(f"content selector {selector!r} matched nothing")
    return node


def text_of(node: Tag) -> str:
    """Return the visible text of a parsed node, script/style dropped, blank lines collapsed."""

    for tag in node(_DROP):
        tag.decompose()
    lines = (line.strip() for line in node.get_text(separator="\n").splitlines())
    return "\n".join(line for line in lines if line)


def extract_text(html: bytes | str, *, selector: str | None = None) -> str:
    """Visible text of an HTML document.

    With ``selector`` (preferred), scope to that content container. Without it, fall back to the
    document ``<body>``.
    """

    if selector is not None:
        return text_of(select_content(html, selector))
    soup = BeautifulSoup(html, "lxml")
    return text_of(soup.body or soup)
