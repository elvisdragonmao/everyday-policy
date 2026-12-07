"""財政部施政績效報告 (C1) listing parse. Uses a saved real listing fixture; no network, no DB."""

from __future__ import annotations

from pathlib import Path

from crawler.sources import mof_perf

LISTING = (Path(__file__).parent / "fixtures" / "perf" / "c1_mof_listing.html").read_bytes()


def test_parse_listing_finds_annual_report_pdfs():
    reports = mof_perf.parse_listing(LISTING)
    urls = [r.url for r in reports]
    assert mof_perf.EXAMPLE_URL in urls
    assert len(reports) >= 5  # 114 → ~107 年度
    assert all("/download/" in u for u in urls)
    assert urls == list(dict.fromkeys(urls))  # deduped, order preserved


def test_titles_are_report_names_without_pdf_marker():
    reports = mof_perf.parse_listing(LISTING)
    assert any("114年度施政績效報告" in r.title for r in reports)
    assert all("pdf格式" not in r.title for r in reports)
    assert all("施政績效報告" in r.title for r in reports)
