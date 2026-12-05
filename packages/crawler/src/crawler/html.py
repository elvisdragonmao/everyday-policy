"""Turning a fetched HTML page into the text / Markdown we store and later chunk.

Agency and news pages wrap the real content in navigation, scripts and styling. We take the
**include-only** path: a source declares the CSS selector of its content container (e.g. the EY
``中間主要內容區``), and we read that element alone. This is more precise and declarative than
stripping a denylist of chrome tags — the content we keep is stated, not inferred — and it fails
loudly when a selector stops matching (a site changed), instead of silently absorbing nav text.

Two outputs: ``extract_text`` (plain text) and ``to_markdown`` (洗成 Markdown — headings, lists and
GFM tables preserved, the body form the plan stores). ``to_markdown`` is the HTML counterpart of
``pdf.to_markdown`` and ``clean.enumerated_markdown``; it is the documented contract for any source
whose body is an HTML page, even though every current source's body is JSON (EY ``內容``) or a PDF.

``selector`` is optional: with it, scope to the first matching element (the wanted path); without it,
fall back to the whole ``<body>`` minus script/style.
"""

from __future__ import annotations

from bs4 import BeautifulSoup
from bs4.element import Tag
from markdownify import markdownify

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


def to_markdown(html: bytes | str, *, selector: str | None = None) -> str:
    """Markdown of an HTML document's content (headings, lists, GFM tables), script/style dropped.

    Include-only like ``extract_text``: with ``selector`` scope to that content container (raises if
    it matches nothing); without it, fall back to the document ``<body>``. ATX headings (``#``).
    """

    if selector is not None:
        node = select_content(html, selector)
    else:
        soup = BeautifulSoup(html, "lxml")
        node = soup.body or soup
    for tag in node(_DROP):
        tag.decompose()
    return markdownify(str(node), heading_style="ATX", bullets="-").strip()
