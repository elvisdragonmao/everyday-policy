import pymupdf

from crawler.keywords import from_html, from_pdf


def test_html_extracts_bold_and_underline_runs():
    html = "<p>一般文字 <strong>先導公車</strong> 與 <b>二代健保</b> 和 <u>補充費</u></p>"
    assert from_html(html) == ["先導公車", "二代健保", "補充費"]


def test_html_collapses_inner_whitespace_and_drops_empty():
    html = "<p><strong>  先導   公車 </strong><b></b><b>   </b></p>"
    assert from_html(html) == ["先導 公車"]


def test_html_dedupes_preserving_first_seen_order():
    assert from_html("<p><b>甲</b><b>乙</b><b>甲</b></p>") == ["甲", "乙"]


def test_html_selector_scopes_emphasis_to_the_container():
    html = """
      <nav><b>側欄粗體</b></nav>
      <main id="content"><b>內文關鍵</b></main>
    """
    # include-only: emphasis in the nav is not harvested
    assert from_html(html, selector="#content") == ["內文關鍵"]
    assert "側欄粗體" in from_html(html)  # whole-doc fallback does see it


def test_html_no_emphasis_returns_empty():
    assert from_html("<p>完全沒有粗體</p>") == []


def _pdf_with_bold(normal: str, bold: str) -> bytes:
    """A one-page PDF with one normal span and one bold span (ASCII — builtin fonts have no CJK)."""

    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), normal, fontname="helv", fontsize=12)  # Helvetica
    page.insert_text((72, 100), bold, fontname="hebo", fontsize=12)  # Helvetica-Bold
    data = doc.tobytes()
    doc.close()
    return data


def test_pdf_returns_bold_runs_only():
    data = _pdf_with_bold("plain sentence", "KEY METRIC")
    bold = from_pdf(data)
    assert "KEY METRIC" in bold
    assert "plain sentence" not in bold


def test_pdf_no_bold_returns_empty():
    doc = pymupdf.open()
    doc.new_page().insert_text((72, 72), "all normal", fontname="helv", fontsize=12)
    data = doc.tobytes()
    doc.close()
    assert from_pdf(data) == []
