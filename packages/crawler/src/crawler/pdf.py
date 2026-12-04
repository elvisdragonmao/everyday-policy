"""Extracting the text layer from a fetched PDF (PyMuPDF).

This is the plain-text path for report PDFs: concatenate each page's text, one non-empty line at a
time, as the input to later chunking and statistic extraction. Tables where column layout carries
meaning (some 績效報告 appendices) are better served by pdfplumber; that fallback is a later
refinement, not needed for the prose body these reports are mostly made of.
"""

from __future__ import annotations

import pymupdf  # the current name for the PyMuPDF module (the old `fitz` alias is deprecated)


def extract_text(data: bytes) -> str:
    """Return the visible text of a PDF, blank lines collapsed."""

    lines: list[str] = []
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        for page in doc:
            for line in page.get_text("text").splitlines():
                line = line.strip()
                if line:
                    lines.append(line)
    return "\n".join(lines)
