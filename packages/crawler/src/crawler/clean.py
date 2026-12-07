"""Clean a run of body text into Markdown (洗成 Markdown).

Some sources (the 行政院 open-data ``內容`` field) deliver the whole body as one run with no line
breaks — Chinese enumerations (`一、`, `（一）`), bullet glyphs (`■`/`●`) and full-width spaces (`　`)
are the only structure. ``enumerated_markdown`` rebuilds that into Markdown: full-width spaces become
paragraph breaks, enumerations start a new paragraph, and bullet glyphs become list items. It does not
invent headings (there is no delimiter between a section label and its body), matching the plan's
"enumerations become list structure; full-width space = paragraph boundary".

HTML-page bodies, when a source stores one, should use ``markdownify`` instead (none do yet); PDF
bodies use ``pdf.to_markdown``.
"""

from __future__ import annotations

import re

_FULL_WIDTH_SPACE = "　"
_BULLET = re.compile(r"\s*[■●◆▲※‧·]\s*")
_SUBITEM = re.compile(r"(?=（[一二三四五六七八九十]+）)")  # （一）（二）…
_TOPITEM = re.compile(r"(?=(?:十[一二三四五六七八九]?|[一二三四五六七八九十])+、)")  # 一、…十、十一、


def enumerated_markdown(text: str) -> str:
    """Rebuild an unbroken enumerated run into paragraph/bullet-structured Markdown."""

    if not text:
        return ""
    broken = text.replace(_FULL_WIDTH_SPACE, "\n")
    broken = _BULLET.sub("\n- ", broken)
    broken = _SUBITEM.sub("\n", broken)
    broken = _TOPITEM.sub("\n", broken)
    blocks = [line.strip() for line in broken.split("\n")]
    return "\n\n".join(block for block in blocks if block)
