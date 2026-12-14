"""救濟管道清單: the curated catalog file (pure) and loading it (DB-backed via the rollback ``conn``)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from crawler.sources import remedies


def test_the_shipped_catalog_is_valid():
    checked_on, catalog = remedies.load_catalog()
    assert checked_on.year >= 2026
    assert len(catalog) >= 20
    assert all(remedy.url is None or remedy.url.startswith("https://") for remedy in catalog)


def _catalog(tmp_path: Path, **change) -> Path:
    entry = {
        "name": "消費爭議申訴與調解",
        "agency": "行政院消費者保護處",
        "summary": "消費爭議可以申訴，再申請調解。",
        "channel": "向業者申訴；未獲處理再申請調解。",
        "url": "https://appeal.cpc.ey.gov.tw/",
        "domains": ["消費購物"],
        "laws": [{"name": "消費者保護法", "articles": ["43", "44"]}],
        **change,
    }
    path = tmp_path / "remedies.json"
    path.write_text(json.dumps({"checked_on": "2026-12-14", "remedies": [entry]}, ensure_ascii=False), encoding="utf-8")
    return path


@pytest.mark.parametrize(
    "change, message",
    [
        ({"domains": ["購物"]}, "domains"),
        ({"url": "http://example.gov.tw/"}, "url"),
        ({"laws": []}, "law"),
        ({"channel": ""}, "no channel"),
        ({"laws": [{"name": "勞動基準法", "articles": ["11", "14", "16", "17"]}]}, "at most 3 articles"),
    ],
)
def test_a_bad_entry_names_itself(tmp_path, change, message):
    with pytest.raises(ValueError, match=message):
        remedies.load_catalog(_catalog(tmp_path, **change))


def _law(conn, name: str, articles: list[str]) -> int:
    with conn.cursor() as cursor:
        cursor.execute("INSERT INTO law (moj_pcode, name) VALUES (%s, %s) RETURNING id", ("J0170001", name))
        law_id = cursor.fetchone()[0]
        for article in articles:
            cursor.execute("INSERT INTO law_article (law_id, article_no, text) VALUES (%s, %s, %s)", (law_id, article, "條文"))
    return law_id


def test_run_loads_policies_with_their_articles_and_is_safe_to_rerun(conn, tmp_path):
    law_id = _law(conn, "消費者保護法", ["43", "44"])
    path = _catalog(tmp_path)
    assert remedies.run(conn, None, file=str(path)) == {"remedies": 1, "created": 1, "law_links": 1}
    assert remedies.run(conn, None, file=str(path))["created"] == 0
    # An edited summary replaces the catalog's previous one.
    edited = tmp_path / "edited"
    edited.mkdir()
    remedies.run(conn, None, file=str(_catalog(edited, summary="消費爭議可以申訴。")))
    with conn.cursor() as cursor:
        cursor.execute("SELECT short_summary FROM policy")
        assert cursor.fetchone()[0] == "消費爭議可以申訴。"
    remedies.run(conn, None, file=str(path))
    with conn.cursor() as cursor:
        cursor.execute(
            "SELECT p.measure_type, p.url, p.short_summary, pr.channel, pr.domains, pl.law_id, pl.articles, pl.found_by::text "
            "FROM policy p JOIN policy_remedy pr ON pr.policy_id = p.id JOIN policy_law pl ON pl.policy_id = p.id"
        )
        rows = cursor.fetchall()
    assert rows == [
        ("救濟管道", "https://appeal.cpc.ey.gov.tw/", "消費爭議可以申訴，再申請調解。", "向業者申訴；未獲處理再申請調解。", ["消費購物"], law_id, ["43", "44"], "manual")
    ]


def test_run_refuses_articles_the_database_does_not_hold(conn, tmp_path):
    _law(conn, "消費者保護法", ["43"])
    with pytest.raises(RuntimeError, match="消費者保護法 第 44 條"):
        remedies.run(conn, None, file=str(_catalog(tmp_path)))
    with conn.cursor() as cursor:
        cursor.execute("SELECT count(*) FROM policy")
        assert cursor.fetchone()[0] == 0
