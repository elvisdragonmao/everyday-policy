"""主計總處施政績效報告 (C2) listing + detail parse. Saved real fixtures; no network, no DB."""

from __future__ import annotations

from pathlib import Path

from crawler.sources import dgbas_perf

FX = Path(__file__).parent / "fixtures" / "dgbas"


def test_parse_listing_collects_detail_and_download_entries():
    entries = dgbas_perf.parse_listing((FX / "c2_listing.html").read_bytes())
    assert entries
    assert any(e.kind == "detail" and "News_Content.aspx" in e.url for e in entries)
    urls = [e.url for e in entries]
    assert urls == list(dict.fromkeys(urls))  # deduped


def test_parse_detail_returns_download_url_and_title():
    parsed = dgbas_perf.parse_detail((FX / "c2_detail.html").read_bytes())
    assert parsed is not None
    url, title = parsed
    assert "Download.ashx" in url and url.startswith("https://ws.dgbas.gov.tw")
    assert "作業計畫評核結果" in title
