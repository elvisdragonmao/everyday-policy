"""Stage 4 — law-name linking (found_by='keyword')."""

from __future__ import annotations

from pipeline import link
from test_chunk import insert_source_markdown


def matcher(*names: str) -> link.LawMatcher:
    return link.LawMatcher({name: [i] for i, name in enumerate(names)})


# ---- matching ----


def test_longest_name_wins_but_a_standalone_short_name_still_matches():
    m = matcher("全民健康保險法", "保險法")
    assert m.names_in("依全民健康保險法第31條辦理。") == {"全民健康保險法"}  # nested 保險法 not linked
    assert m.names_in("依全民健康保險法辦理，另依「保險法」第1條。") == {"全民健康保險法", "保險法"}


def test_pdf_line_wraps_inside_a_name_are_closed():
    m = matcher("個人資料保護法", "遊說法")
    assert m.names_in("推廣個 人資料保護法之法律常識") == {"個人資料保護法"}
    assert m.names_in("擬具「遊說\n法」部分條文") == {"遊說法"}
    assert m.names_in("依`個人資料`保護法") == {"個人資料保護法"}  # pymupdf4llm inline-code backticks


def test_short_names_need_an_opening_quote():
    m = matcher("民法", "刑法")
    assert m.names_in("推動國民法治教育") == set()  # 民法 inside 國民法治
    assert m.names_in("規劃研擬新「移民法」") == set()  # 民法 at the end of a longer quoted name
    assert m.names_in("依《民法》規定") == {"民法"}
    assert m.names_in("依「刑法」處罰") == {"刑法"}
    assert m.names_in("擬具「民法第一千零八十五條修正草案」") == {"民法"}
    assert m.names_in("推動修正「民法繼承編」") == {"民法"}
    assert m.names_in("依民法第184條") == set()  # unquoted short name: not guessed


def test_full_width_forms_are_normalized():
    m = matcher("產業創新條例")
    assert m.names_in("《產業創新條例》第１０條之２") == {"產業創新條例"}


def test_no_names_no_matches():
    assert matcher("遠洋漁業條例").names_in("與漁業無關") == set()
    assert matcher("遠洋漁業條例").names_in("") == set()


# ---- database ----


def _law(conn, name: str) -> int:
    with conn.cursor() as cur:
        cur.execute("INSERT INTO law (name) VALUES (%s) RETURNING id", (name,))
        return cur.fetchone()[0]


def _policy(conn, name: str, source_ids: list[int], *, summary: str = "") -> int:
    with conn.cursor() as cur:
        cur.execute("INSERT INTO policy (name, region, full_summary) VALUES (%s, '全國', %s) RETURNING id",
                    (name, summary))
        policy_id = cur.fetchone()[0]
        for sid in source_ids:
            cur.execute("INSERT INTO policy_source (policy_id, source_id, found_by) VALUES (%s, %s, 'manual')",
                        (policy_id, sid))
    return policy_id


def _rows(conn, sql: str, *args) -> set[tuple]:
    with conn.cursor() as cur:
        cur.execute(sql, args)
        return set(cur.fetchall())


def test_empty_law_table_links_nothing(conn):
    insert_source_markdown(conn, "依《勞動基準法》辦理。")
    report = link.link(conn)
    assert report["laws"] == 0 and report["source_law"]["total"] == 0


def test_links_sources_by_body_and_policies_through_their_sources(conn):
    labor = _law(conn, "勞動基準法")
    nhi = _law(conn, "全民健康保險法")
    insurance = _law(conn, "保險法")
    src = insert_source_markdown(conn, "## 修法重點\n\n修正《勞動基準法》第30條，並依全民健康保險法辦理。")
    other = insert_source_markdown(conn, "與法律無關的段落。", url="https://x.gov.tw/2")
    policy = _policy(conn, "勞動基準法修正", [src])

    report = link.link(conn)
    assert _rows(conn, "SELECT source_id, law_id, found_by::text FROM source_law") == {
        (src, labor, "keyword"), (src, nhi, "keyword")}  # nested 保險法 not linked; `other` has none
    assert _rows(conn, "SELECT policy_id, law_id, relation::text, found_by::text FROM policy_law") == {
        (policy, labor, "reference", "keyword"), (policy, nhi, "reference", "keyword")}
    assert report["source_law"]["added"] == 2 and insurance not in {r[1] for r in _rows(conn, "SELECT * FROM source_law")}
    assert other not in {r[0] for r in _rows(conn, "SELECT source_id, law_id FROM source_law")}


def test_ai_summary_is_not_scanned(conn):
    _law(conn, "勞動基準法")
    src = insert_source_markdown(conn, "推動長期照顧服務。")
    _policy(conn, "長照", [src], summary="依勞動基準法推動")  # AI text names a law the source does not
    link.link(conn)
    assert _rows(conn, "SELECT * FROM policy_law") == set()


def test_refresh_is_idempotent_removes_stale_keyword_links_and_keeps_other_methods(conn):
    labor = _law(conn, "勞動基準法")
    union = _law(conn, "工會法")
    src = insert_source_markdown(conn, "依勞動基準法辦理。")
    with conn.cursor() as cur:
        cur.execute("INSERT INTO source_law (source_id, law_id, found_by) VALUES (%s, %s, 'keyword')", (src, union))
        cur.execute("INSERT INTO policy (name, region) VALUES ('x', '全國') RETURNING id")
        policy = cur.fetchone()[0]
        cur.execute("INSERT INTO policy_law (policy_id, law_id, relation, found_by) VALUES (%s, %s, 'related', 'similarity')",
                    (policy, union))

    first = link.link(conn)
    assert first["source_law"] == {"added": 1, "removed": 1, "total": 1}  # stale 工會法 keyword link gone
    assert _rows(conn, "SELECT source_id, law_id FROM source_law") == {(src, labor)}
    assert _rows(conn, "SELECT law_id, found_by::text FROM policy_law") == {(union, "similarity")}  # untouched

    again = link.link(conn)
    assert again["source_law"] == {"added": 0, "removed": 0, "total": 1}
