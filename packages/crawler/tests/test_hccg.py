"""新竹市 HCCG shared helpers: file-list parse (saved fixtures) and PDF/ZIP extraction (pure)."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path

from crawler.sources import hccg

FX = Path(__file__).parent / "fixtures" / "hccg"


def test_parse_file_list_d3_uses_serno_and_title_attribute():
    items = hccg.parse_file_list((FX / "d3_list.html").read_bytes())
    assert len(items) >= 5
    assert any("115年度施政計畫" in i.title for i in items)
    assert all("data/doc" in i.doc_url for i in items)
    assert all("(zip)" not in i.title and "(pdf)" not in i.title for i in items)  # hint stripped
    sernos = [i.serno for i in items]
    assert sernos == list(dict.fromkeys(sernos))  # deduped by serno


def test_parse_file_list_d5():
    items = hccg.parse_file_list((FX / "d5_list.html").read_bytes())
    assert any("績效報告" in i.title for i in items)


def test_extract_pdfs_direct_pdf():
    data = b"%PDF-1.4 body"
    assert hccg.extract_pdfs(data, "u") == [("u", data)]


def test_extract_pdfs_from_zip_keeps_only_pdfs(report_pdf):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("report.pdf", report_pdf)
        archive.writestr("notes.txt", b"ignore me")
    out = hccg.extract_pdfs(buffer.getvalue(), "u")
    assert len(out) == 1
    assert out[0][0] == "report.pdf" and out[0][1][:5] == b"%PDF-"


def test_extract_pdfs_other_type_returns_empty():
    assert hccg.extract_pdfs(b"<html>not a file</html>", "u") == []
