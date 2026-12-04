"""國家施政計畫 (B4, NDC) page parsers. Fixtures captured via the browser; parsing needs no browser."""

from __future__ import annotations

from pathlib import Path

from crawler.sources import ndc_plans

FX = Path(__file__).parent / "fixtures" / "ndc"
TOP = (FX / "listing.html").read_text("utf-8")
YEAR = (FX / "year_listing.html").read_text("utf-8")


def test_parse_year_list_finds_per_year_plan_sublists():
    years = ndc_plans.parse_year_list(TOP)
    assert len(years) >= 4
    assert all("施政計畫" in y.name for y in years)
    assert any("112年度施政計畫" in y.name for y in years)
    assert all("Content_List.aspx" in y.url and y.url.startswith("https://www.ndc.gov.tw") for y in years)
    urls = [y.url for y in years]
    assert urls == list(dict.fromkeys(urls))  # deduped


def test_parse_agency_files_extracts_clean_titles_and_pdf_urls():
    files = ndc_plans.parse_agency_files(YEAR)
    assert len(files) >= 20
    urls = [f.pdf_url for f in files]
    assert all("Download.ashx" in u and u.startswith("https://ws.ndc.gov.tw") for u in urls)
    assert urls == list(dict.fromkeys(urls))  # deduped
    # titles are clean: no leftover format words, no leading "NN-"
    assert all(f.title for f in files)
    assert all(not f.title.lower().endswith((" pdf", " doc", " docx", " odt")) for f in files)
    assert any("內政部" in f.title for f in files)
    assert any("施政方針" in f.title for f in files)
