"""人事行政總處施政績效報告 (C3) listing + detail parse. Saved real fixtures; no network, no DB."""

from __future__ import annotations

import datetime
from pathlib import Path

from crawler.sources import dgpa_perf

FX = Path(__file__).parent / "fixtures" / "perf"
LISTING = (FX / "c3_dgpa_listing.html").read_bytes()
DETAIL = (FX / "c3_dgpa_detail.html").read_bytes()


def test_parse_listing_takes_only_perf_rows():
    items = dgpa_perf.parse_listing(LISTING)
    assert items  # at least one 施政績效 row
    assert all("施政計畫" not in i.title or "績效" in i.title for i in items)
    pids = [i.pid for i in items]
    assert "12916" in pids  # the 114年度施政績效報告 detail
    assert pids == list(dict.fromkeys(pids))  # deduped


def test_listing_parses_roc_dates_and_titles():
    item = next(i for i in dgpa_perf.parse_listing(LISTING) if i.pid == "12916")
    assert item.date == datetime.date(2026, 3, 19)  # 115.03.19
    assert "施政績效報告" in item.title
    assert item.detail_url == "https://www.dgpa.gov.tw/information?uid=98&pid=12916"


def test_parse_detail_returns_fileconversion_pdf_url():
    pdf_url = dgpa_perf.parse_detail(DETAIL)
    assert pdf_url is not None
    assert "FileConversion" in pdf_url and pdf_url.startswith("https://www.dgpa.gov.tw")


def test_load_stores_source_with_pid_external_id(conn, report_pdf):
    item = next(i for i in dgpa_perf.parse_listing(LISTING) if i.pid == "12916")
    counts = dgpa_perf.load(conn, item, report_pdf)
    assert counts["sources"] == 1 and counts["keywords"] == 1
    with conn.cursor() as cur:
        cur.execute("SELECT publisher, published_at FROM source WHERE external_id = %s", ("dgpa:12916",))
        assert cur.fetchone() == ("行政院人事行政總處", datetime.date(2026, 3, 19))
