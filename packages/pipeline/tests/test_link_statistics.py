"""Policy → statistic-series links (`pipeline link-statistics`, found_by='keyword')."""

from __future__ import annotations

from pipeline import chunk as chunk_stage
from pipeline import link_statistics as ls
from test_chunk import insert_source_markdown

# ---- periods and series ----


def test_periods_of_both_calendars_and_both_granularities_sort_together():
    assert ls.parse_period("2025") == ("year", 202500, False)
    assert ls.parse_period("民國115年度") == ("year", 202600, False)
    assert ls.parse_period("2026-07") == ("month", 202607, False)
    assert ls.parse_period("202608Ⓡ") == ("month", 202608, False)
    assert ls.parse_period("2026Ⓟ") == ("year", 202600, True)
    assert ls.parse_period("") is None and ls.parse_period(None) is None
    assert ls.parse_period("2026M13") is None


def test_chart_points_prefer_final_years_newest_first():
    points = [(1, "2023", 1.0), (2, "202301", 9.0), (3, "2024", 2.0), (4, "202401", 9.0),
              (5, "2025", 3.0), (6, "2026Ⓟ", 4.0), (7, "202601", 9.0)]
    assert ls.chart_points(points, keep=10) == [(5, "2025", 3.0), (3, "2024", 2.0), (1, "2023", 1.0)]


def test_chart_points_fall_back_to_the_latest_months_and_cap_them():
    points = [(i, f"2026-{i:02d}", float(i)) for i in range(1, 13)] + [(99, None, 0.0)]
    rows = ls.chart_points(points, keep=4)
    assert [r[1] for r in rows] == ["2026-12", "2026-11", "2026-10", "2026-09"]


def test_clean_item_strips_numbering_base_years_and_translations():
    assert ls.clean_item("(1)燃氣(指數基期：民國110年=100) (年增率(%))") == "燃氣"
    assert ls.clean_item("製造業 Manufacturing 金額") == "製造業"
    assert ls.clean_item("age 20 24") == "20至24歲"
    assert ls.clean_item("age 65 over") == "65歲以上"
    assert ls.clean_item("國內生產毛額GDP(名目值，百萬元)") == "國內生產毛額GDP(名目值，百萬元)"


def _series(name, unit, periods, *, region="全國", source_id=1, start=0):
    s = ls.Series(source_id, name, unit, region)
    s.points = [(start + i, p, float(i)) for i, p in enumerate(periods)]
    return s


MONTHS = ["2026-01", "2026-02", "2026-03"]
YEARS = ["2023", "2024", "2025"]


def test_targets_chart_an_index_by_its_yoy_change_and_a_level_by_itself():
    cpi = "消費者物價基本分類指數 / 1.房租(指數基期：民國110年=100)"
    wage = "歷年受僱員工每人每月總薪資 / 工業及服務業 Industry and services 金額"
    series = [_series(cpi, "指數", MONTHS, start=0), _series(cpi + ls.YOY, "%", MONTHS, start=10),
              _series(wage, "元", YEARS, start=20)]
    found = {t.concept.key: t for t in ls.targets(series, {})}
    assert [r[0] for r in found["房租"].rows] == [12, 11, 10]  # the 年增率 series, newest first
    assert [r[0] for r in found["薪資"].rows] == [22, 21, 20]


def test_multi_series_concepts_interleave_newest_period_first():
    a = [(1, "2025", 0.0), (2, "2024", 0.0)]
    b = [(3, "2025", 0.0), (4, "2024", 0.0), (5, "2023", 0.0)]
    assert [r[0] for r in ls.interleave([a, b])] == [1, 3, 2, 4, 5]


# ---- the decision ----


def _available():
    jobless = [_series(f"人力資源調查失業率 / {n}", "%", YEARS, start=10 * i)
               for i, n in enumerate(["總計 Total", "age 20 24", "age 25 29"])]
    return ls.targets(jobless + [_series("消費者物價基本分類指數 / (3)電費(指數基期：民國110年=100) (年增率(%))",
                                         "%", MONTHS, start=90)], {})


YOUTH_TEXT = "青年失業問題。" * 2 + "協助青年就業，降低失業率，青年失業者可參加訓練。" * 4


def test_a_recurring_theme_with_a_close_name_is_linked_with_its_sub_concept():
    sims = {"失業率": 0.6}
    choices = ls.choose("投資青年就業方案", "全國", YOUTH_TEXT, _available(), sims)
    assert [c.concept for c in choices] == ["失業率/青年", "失業率"]  # the specific series first


def test_a_passing_mention_or_a_far_name_is_not_linked():
    assert ls.choose("投資青年就業方案", "全國", "本方案並非處理失業。", _available(), {"失業率": 0.9}) == []
    assert ls.choose("推動智慧電表", "全國", YOUTH_TEXT, _available(), {"失業率": 0.4}) == []


def test_a_price_item_needs_a_closer_name_than_an_indicator():
    text = "搭配時間電價，節約電費。" * 5
    assert ls.choose("推動低壓智慧電表建置", "全國", text, _available(), {"電費": 0.62}) == []
    assert [c.concept for c in ls.choose("電價費率調整方案", "全國", text, _available(), {"電費": 0.8})] == ["電費"]


def test_a_term_in_the_policy_name_links_without_the_theme():
    choices = ls.choose("降低失業率方案", "全國", "", _available(), {"失業率": 0.3})
    assert [c.concept for c in choices] == ["失業率"]


def test_regions_must_match():
    assert ls.choose("降低失業率方案", "新竹市", YOUTH_TEXT, _available(), {"失業率": 0.9}) == []


def test_row_scores_order_concepts_then_newest_rows_and_stay_distinct():
    choices = [ls.Choice("a", 0.9, [(1, "2025", 0.0), (2, "2024", 0.0)], ""),
               ls.Choice("b", 0.9, [(3, "2025", 0.0)], "")]
    rows = ls.row_scores(choices)
    assert [sid for sid, _ in rows] == [1, 2, 3]
    assert len({score for _, score in rows}) == 3
    assert rows[1][1] - rows[2][1] > 0.0005  # concept b sits below every row of concept a


# ---- pipeline link-statistics (DB) ----


def _flat(texts):
    return [[1.0, 0.0] for _ in texts]  # every policy name is as close as can be to every concept


def _setup(conn):
    sid = insert_source_markdown(conn, YOUTH_TEXT, url="https://example.gov.tw/youth")
    with conn.cursor() as cur:
        cur.execute("INSERT INTO policy (name, region) VALUES ('投資青年就業方案', '全國') RETURNING id")
        pid = cur.fetchone()[0]
        cur.execute("INSERT INTO policy_source (policy_id, source_id, found_by) VALUES (%s, %s, 'manual')", (pid, sid))
        cur.execute("INSERT INTO source (link) VALUES ('https://data.gov.tw/dataset/6637') RETURNING id")
        stat_source = cur.fetchone()[0]
        ids = {}
        for name in ("總計 Total", "age 20 24", "age 30 34"):
            for period in ["2022", *YEARS, "2025-01"]:
                cur.execute("INSERT INTO statistic (name, number, unit, period, region, source_id) "
                            "VALUES (%s, 1, '%%', %s, '全國', %s) RETURNING id",
                            (f"人力資源調查失業率 / {name}", period, stat_source))
                ids[(name, period)] = cur.fetchone()[0]
    chunk_stage.chunk(conn)
    return pid, ids


def _rows(conn, pid):
    with conn.cursor() as cur:
        cur.execute("SELECT statistic_id, found_by::text FROM policy_statistic WHERE policy_id = %s "
                    "ORDER BY score DESC, statistic_id", (pid,))
        return cur.fetchall()


def test_link_statistics_writes_recent_rows_and_is_a_refresh(conn):
    pid, ids = _setup(conn)
    report = ls.link_statistics(conn, _flat, keep=3, progress=False, commit=False)
    assert report["linked_policies"] == 1 and report["added"] == 6
    rows = _rows(conn, pid)
    assert [sid for sid, _ in rows] == [ids[("age 20 24", "2025")], ids[("age 20 24", "2024")],
                                        ids[("age 20 24", "2023")],
                                        ids[("總計 Total", "2025")], ids[("總計 Total", "2024")],
                                        ids[("總計 Total", "2023")]]  # 30-34 is not a youth band; no 2022
    assert {f for _, f in rows} == {"keyword"}

    with conn.cursor() as cur:  # a person's link survives; a stale keyword link is removed
        cur.execute("INSERT INTO policy_statistic (policy_id, statistic_id, found_by) VALUES (%s, %s, 'manual')",
                    (pid, ids[("age 30 34", "2025")]))
        cur.execute("INSERT INTO policy_statistic (policy_id, statistic_id, found_by, score) "
                    "VALUES (%s, %s, 'keyword', 0.1)", (pid, ids[("age 30 34", "2024")]))
    again = ls.link_statistics(conn, _flat, keep=3, progress=False, commit=False)
    assert (again["added"], again["updated"], again["removed"]) == (0, 0, 1)
    assert (ids[("age 30 34", "2025")], "manual") in _rows(conn, pid)
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM statistic")
        assert cur.fetchone()[0] == 15  # nothing in statistic is touched
