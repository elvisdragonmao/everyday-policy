"""新竹市公開資料 API (D4): numeric-cell → statistic parse (pure) + load against the real schema."""

from __future__ import annotations

from crawler.sources import hccg_opendata

ROWS = [
    {"科目": "稅課收入", "民國115年度原預算金額": "38,541,087,000", "民國115年度原預算百分比": "60.14"},
    {"科目": "合計", "民國115年度原預算金額": "64080000000", "民國115年度原預算百分比": "100.00"},
]


def test_parse_rows_makes_one_statistic_per_numeric_cell():
    obs = hccg_opendata.parse_rows(ROWS)
    by_name = {o.name: o for o in obs}
    assert "稅課收入｜原預算金額" in by_name
    amount = by_name["稅課收入｜原預算金額"]
    assert amount.number == 38541087000.0  # commas stripped
    assert amount.unit == "元"
    assert amount.period == "民國115年度"
    percent = by_name["稅課收入｜原預算百分比"]
    assert percent.unit == "%" and percent.number == 60.14


def test_parse_rows_ignores_the_label_column():
    assert all(o.name for o in hccg_opendata.parse_rows(ROWS))
    assert not any("科目" in o.name for o in hccg_opendata.parse_rows(ROWS))


def test_load_stores_source_and_linked_statistics(conn):
    dataset = hccg_opendata.Dataset("TEST123", "測試歲入預算結構表")
    counts = hccg_opendata.load(conn, dataset, ROWS)
    assert counts["sources"] == 1
    assert counts["statistics"] == 4  # 2 rows × 2 numeric columns
    assert counts["links"] == counts["statistics"]
    with conn.cursor() as cur:
        cur.execute("SELECT number, unit, period FROM statistic WHERE name = %s", ("稅課收入｜原預算金額",))
        number, unit, period = cur.fetchone()
        assert float(number) == 38541087000.0 and unit == "元" and period == "民國115年度"
        cur.execute("SELECT count(*) FROM source_statistic")
        assert cur.fetchone()[0] == 4


def test_load_is_idempotent(conn):
    dataset = hccg_opendata.Dataset("TEST123", "測試歲入預算結構表")
    hccg_opendata.load(conn, dataset, ROWS)
    again = hccg_opendata.load(conn, dataset, ROWS)
    assert again == {"sources": 0, "statistics": 0, "links": 0}
