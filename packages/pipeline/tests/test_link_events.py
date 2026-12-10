"""Event linking — policy_event rows get the policy / law their title is about."""

from __future__ import annotations

from crawler import entities
from pipeline import link, link_events
from test_chunk import insert_source_markdown

POLICIES = {
    1: "性別暴力防治國家行動計畫—營造性別平權的社會",
    2: "投資青年就業方案",
    3: "投資青年就業方案第二期（112-115年）",
    4: "前瞻基礎建設計畫—軌道建設",
    5: "前瞻基礎建設計畫—數位建設",
    6: "修正《財政收支劃分法》",
    7: "修正《產業創新條例》—延長租稅優惠10年",
    8: "《產業創新條例》修正—加速台灣產業創新升級",
    9: "落實居住正義，建立永續都市",
    10: "「新世代反毒策略行動綱領」第3期—實現健康臺灣，落實無毒家園",
    11: "新世代反毒策略",
    12: "強化青（少）年照顧者支持措施",
    13: "新世代打擊詐欺策略行動綱領2.0版",
}
LAWS = {"財政收支劃分法": [100], "產業創新條例": [101], "就業保險法": [102], "性別平等工作法": [103]}


def matcher() -> link_events.EventMatcher:
    return link_events.EventMatcher(dict(POLICIES), link.LawMatcher(LAWS))


def names(title: str) -> set[str]:
    m = matcher()
    return {POLICIES[pid] for pid in m.policy_ids(title)}


# ---- matching ----


def test_policy_name_without_slogan_in_title():
    assert names("性別暴力防治國家行動計畫（114-116年）") == {POLICIES[1]}


def test_general_reports_link_nothing():
    assert names("立法院第11屆第6會期行政院施政報告") == set()
    assert names("行政院116年度施政方針") == set()
    assert matcher().targets("行政院116年度中央政府總預算案報告") == [(None, None)]


def test_versions_must_agree():
    assert names("投資青年就業方案第二期") == {POLICIES[3]}  # not the first 投資青年就業方案
    assert names("啟動新世代反毒策略行動綱領第三期") == {POLICIES[10]}  # 第三期 == 第3期, not the 1.0 策略
    assert names("新世代打擊詐欺策略行動綱領2.0執行成效專案報告") == {POLICIES[13]}  # 2.0版 == 2.0
    assert names("新世代打擊詐欺策略行動綱領3.0報告") == set()


def test_shared_core_is_ambiguous():
    assert names("國發會提出前瞻基礎建設計畫推動亮點與成果") == set()  # nine 前瞻 policies share the core


def test_commas_do_not_split_a_name():
    assert names("健全房地產市場 落實居住正義") == set()  # 落實居住正義 alone is too generic


def test_brackets_and_variant_characters_are_normalized():
    assert names("整合資源，強化青(少)年照顧者支持措施") == {POLICIES[12]}
    assert link_events.normalize("台灣") == link_events.normalize("臺灣")


def test_policy_by_law_and_law_id():
    title = "行政院通過「財政收支劃分法」部分條文修正草案，期達成「均衡城鄉、均衡臺灣」目標"
    assert matcher().targets(title) == [(6, 100)]
    # 產業創新條例 is amended by two policies: the law is set, no policy is guessed.
    assert matcher().targets("「產業創新條例」第10條之2修正草案") == [(None, 101)]
    # Two laws named: about both together, so no single law_id.
    assert matcher().targets("「性別平等工作法」及「就業保險法」三讀後新制內容") == [(None, None)]


def test_body_is_not_scanned():
    assert names("春節衛福服務專案") == set()


# ---- the DB stage ----


def _event(conn, title: str, stage: str = "院會決議", date: str = "2025-03-06") -> int:
    source = insert_source_markdown(conn, "內文提到前瞻基礎建設計畫與投資青年就業方案。", url=f"https://ey.gov.tw/{title}")
    with conn.cursor() as cur:
        cur.execute("UPDATE source SET summary = %s WHERE id = %s", (title, source))
        entities.insert_policy_event(cur, stage=stage, date=date, source_id=source)
    return source


def _setup(conn) -> dict[str, int]:
    ids = {}
    with conn.cursor() as cur:
        for name in POLICIES.values():
            cur.execute("INSERT INTO policy (name, region) VALUES (%s, '全國') RETURNING id", (name,))
            ids[name] = cur.fetchone()[0]
        # A local policy is never a candidate (nor makes the national one ambiguous).
        cur.execute("INSERT INTO policy (name, region) VALUES ('性別暴力防治國家行動計畫', '新竹市')")
        for name in LAWS:
            cur.execute("INSERT INTO law (name) VALUES (%s) RETURNING id", (name,))
            ids[name] = cur.fetchone()[0]
    return ids


def _rows(conn) -> set[tuple]:
    with conn.cursor() as cur:
        cur.execute("SELECT source_id, stage, date::text, policy_id, law_id FROM policy_event")
        return set(cur.fetchall())


def test_links_backfills_and_is_idempotent(conn):
    ids = _setup(conn)
    gender = _event(conn, "性別暴力防治國家行動計畫（114-116年）")
    budget = _event(conn, "行政院財政收支劃分法覆議案及投資青年就業方案第二期專案報告", stage="施政報告")
    general = _event(conn, "立法院第11屆第1會期行政院施政報告", stage="施政報告")

    report = link_events.link_events(conn)
    expected = {
        (gender, "院會決議", "2025-03-06", ids[POLICIES[1]], None),
        # an event about two policies: one row per policy, the law on each
        (budget, "施政報告", "2025-03-06", ids[POLICIES[3]], ids["財政收支劃分法"]),
        (budget, "施政報告", "2025-03-06", ids[POLICIES[6]], ids["財政收支劃分法"]),
        (general, "施政報告", "2025-03-06", None, None),  # kept, unlinked
    }
    assert _rows(conn) == expected
    assert (report["updated"], report["added"], report["removed"]) == (2, 1, 0)
    assert report["policies_with_events"] == 3

    again = link_events.link_events(conn)
    assert (again["updated"], again["added"], again["removed"]) == (0, 0, 0)
    assert _rows(conn) == expected

    # A re-crawl finds the linked rows instead of adding an unlinked copy.
    with conn.cursor() as cur:
        _id, created = entities.insert_policy_event(cur, stage="施政報告", date="2025-03-06", source_id=budget)
        assert not created
    assert _rows(conn) == expected


def test_refresh_undoes_a_link_that_no_longer_holds(conn):
    ids = _setup(conn)
    budget = _event(conn, "財政收支劃分法覆議案及投資青年就業方案第二期", stage="施政報告")
    link_events.link_events(conn)
    with conn.cursor() as cur:  # the policy is renamed: its name no longer matches the title
        cur.execute("UPDATE policy SET name = '青年就業' WHERE id = %s", (ids[POLICIES[3]],))
        cur.execute("UPDATE policy SET name = '財政' WHERE id = %s", (ids[POLICIES[6]],))
    report = link_events.link_events(conn)
    assert _rows(conn) == {(budget, "施政報告", "2025-03-06", None, ids["財政收支劃分法"])}
    assert (report["updated"], report["removed"]) == (1, 1)


def test_other_stages_are_not_touched(conn):
    _setup(conn)
    source = insert_source_markdown(conn, "公報")
    with conn.cursor() as cur:
        cur.execute("UPDATE source SET summary = '性別暴力防治國家行動計畫' WHERE id = %s", (source,))
        entities.insert_policy_event(cur, stage="公布", date="2025-01-01", source_id=source)
    link_events.link_events(conn)
    assert _rows(conn) == {(source, "公布", "2025-01-01", None, None)}
