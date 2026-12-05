import datetime

from crawler.sources import ey_opendata


def test_clean_decodes_entities_and_strips():
    assert ey_opendata.clean("修正&mdash;強化 ") == "修正—強化"
    assert ey_opendata.clean("全民健康&hellip;") == "全民健康…"


def test_clean_drops_leading_css_junk():
    assert ey_opendata.clean("#photoshow {display:none;} 行政院會通過") == "行政院會通過"


def test_clean_handles_none():
    assert ey_opendata.clean(None) == ""


def test_parse_roc():
    assert ey_opendata.parse_roc("115-11-27") == datetime.date(2026, 11, 27)
    assert ey_opendata.parse_roc("") is None
    assert ey_opendata.parse_roc("not a date") is None


def test_comma_list_absolutizes_and_drops_blanks():
    assert ey_opendata.comma_list("/Page/AAA,/Page/BBB") == [
        "https://www.ey.gov.tw/Page/AAA",
        "https://www.ey.gov.tw/Page/BBB",
    ]
    assert ey_opendata.comma_list("https://x.tw/a, ") == ["https://x.tw/a"]
    assert ey_opendata.comma_list("") == []
