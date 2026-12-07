import datetime

import pytest

from crawler.dates import roc_to_date, roc_to_iso


def test_full_cjk_form():
    assert roc_to_date("中華民國115年11月27日") == datetime.date(2026, 11, 27)


def test_without_zhonghua_prefix():
    assert roc_to_date("民國115年1月5日") == datetime.date(2026, 1, 5)


def test_bare_year_month_day():
    assert roc_to_date("114年12月31日") == datetime.date(2025, 12, 31)


def test_slash_form():
    assert roc_to_date("115/11/27") == datetime.date(2026, 11, 27)


def test_dash_and_dot_separators():
    assert roc_to_date("115-11-27") == datetime.date(2026, 11, 27)
    assert roc_to_date("115.11.27") == datetime.date(2026, 11, 27)


def test_iso_helper():
    assert roc_to_iso("115/11/27") == "2026-11-27"


def test_embedded_in_longer_text():
    assert roc_to_date("公布日期：中華民國114年12月31日 公告") == datetime.date(2025, 12, 31)


def test_rejects_four_digit_gregorian_slash():
    with pytest.raises(ValueError):
        roc_to_date("2026/11/27")


def test_rejects_garbage():
    with pytest.raises(ValueError):
        roc_to_date("not a date")
