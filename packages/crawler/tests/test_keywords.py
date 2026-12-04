from crawler.keywords import from_html


def test_extracts_bold_and_underline_runs():
    html = "<p>一般文字 <strong>先導公車</strong> 與 <b>二代健保</b> 和 <u>補充費</u></p>"
    assert from_html(html) == ["先導公車", "二代健保", "補充費"]


def test_collapses_inner_whitespace_and_drops_empty():
    html = "<p><strong>  先導   公車 </strong><b></b><b>   </b></p>"
    assert from_html(html) == ["先導 公車"]


def test_dedupes_preserving_first_seen_order():
    html = "<p><b>甲</b><b>乙</b><b>甲</b></p>"
    assert from_html(html) == ["甲", "乙"]


def test_no_emphasis_returns_empty():
    assert from_html("<p>完全沒有粗體</p>") == []


def test_accepts_bytes():
    assert from_html("<b>先導公車</b>".encode("utf-8")) == ["先導公車"]
