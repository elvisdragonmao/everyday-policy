"""Turning a fetched PDF into clean Markdown (洗成 Markdown), and plain text.

``to_markdown`` is the body path for report PDFs: PyMuPDF4LLM reconstructs headings, lists and GFM
tables from the PDF layout, so the stored body keeps the structure the plan wants (better chunking and
citations later). ``extract_text`` remains the plain-text primitive (no structure).
"""

from __future__ import annotations

import pymupdf  # the current name for the PyMuPDF module (the old `fitz` alias is deprecated)
import pymupdf4llm


def to_markdown(data: bytes) -> str:
    """Return the PDF as Markdown (headings, lists, GFM tables) via PyMuPDF4LLM.

    OCR is disabled (``use_ocr=False``): these reports are digital-born, so the text layer is used
    directly — fast and deterministic. Per the plan, OCR on image-only pages is a later fallback.
    """

    with pymupdf.open(stream=data, filetype="pdf") as doc:
        return pymupdf4llm.to_markdown(doc, use_ocr=False, show_progress=False).strip()


def extract_text(data: bytes) -> str:
    """Return the visible text of a PDF, blank lines collapsed (no Markdown structure)."""

    lines: list[str] = []
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        for page in doc:
            for line in page.get_text("text").splitlines():
                line = line.strip()
                if line:
                    lines.append(line)
    return "\n".join(lines)
