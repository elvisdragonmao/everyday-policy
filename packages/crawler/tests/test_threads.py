"""社群 Threads source: post parsing (pure) and loading (DB-backed via the rollback ``conn`` fixture).

The payloads are synthetic but keep the shapes Threads serves: posts under ``thread_items`` deep in
an embedded ``data-sjs`` document, and a GraphQL body with the ``for (;;);`` prefix and one JSON
document per line.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone

from crawler.sources import threads


def _post(pk: str, username: str = "policy.fan", text: str = "長照政策的討論", **extra) -> dict:
    return {
        "pk": pk,
        "code": f"C{pk}",
        "taken_at": 1796227200,  # 2026-12-02T16:00:00Z, 2026-12-03 in Taipei
        "user": {"pk": "u1", "username": username, "full_name": "政策迷", "is_verified": False},
        "caption": {"text": text},
        "detected_language": "zh_TW",
        "like_count": 12,
        "text_post_app_info": {
            "is_reply": False,
            "direct_reply_count": 3,
            "repost_count": 1,
            "quote_count": 0,
            "tag_header": {"display_name": "長照"},
        },
        **extra,
    }


EMBEDDED = json.dumps(
    {"require": [["ScheduledServerJS", {"__bbox": {"result": {"data": {"searchResults": {"edges": [
        {"node": {"thread": {"thread_items": [{"post": _post("1")}]}}},
        {"node": {"thread": {"thread_items": [{"post": _post("2", username="other")}]}}},
    ]}}}}}]]}
)
GRAPHQL = "for (;;);" + "\n".join(
    [
        json.dumps({"data": {"mediaData": {"edges": [{"node": {"thread_items": [{"post": _post("2", username="other")}]}}]}}}),
        json.dumps({"data": {"mediaData": {"edges": [{"node": {"thread_items": [{"post": _post("3")}]}}]}}}),
    ]
)


def test_finds_posts_in_embedded_and_graphql_payloads_deduped():
    posts = threads.parse_payloads([EMBEDDED, GRAPHQL])
    assert [post.id for post in posts] == ["1", "2", "3"]


def test_normalizes_a_post():
    (post,) = threads.parse_payloads([EMBEDDED])[:1]
    assert post.url == "https://www.threads.com/@policy.fan/post/C1"
    assert post.text == "長照政策的討論"
    assert post.board == "長照"
    assert post.created_at == datetime(2026, 12, 2, 16, tzinfo=timezone.utc)
    assert (post.likes, post.replies, post.reposts, post.quotes) == (12, 3, 1, 0)


def test_skips_posts_missing_required_fields_and_junk():
    broken = _post("4")
    del broken["code"]
    payload = json.dumps({"thread_items": [{"post": broken}, {"post": None}, "x", {"post": _post("5")}]})
    assert [post.id for post in threads.parse_payloads([payload, "not json", ""])] == ["5"]


def test_image_only_post_has_empty_text():
    payload = json.dumps({"thread_items": [{"post": _post("6", caption=None)}]})
    assert threads.parse_payloads([payload])[0].text == ""


def test_search_url():
    assert threads.search_url("推動 社會住宅") == (
        "https://www.threads.com/search?q=%E6%8E%A8%E5%8B%95%20%E7%A4%BE%E6%9C%83%E4%BD%8F%E5%AE%85&serp_type=default"
    )


def _reply(pk: str, to: str | None, likes: int = 0) -> dict:
    post = _post(pk, username="replier", text="我也有同感", like_count=likes)
    post["text_post_app_info"] = {**post["text_post_app_info"], "is_reply": True, "reply_to_post_id": to}
    return post


def test_top_comments_are_the_most_liked_direct_replies():
    root = threads.parse_post(_post("1"))
    page = json.dumps(
        {
            "data": {"edges": [
                {"node": {"thread_items": [{"post": _post("1")}, {"post": _reply("7", "1", likes=5)}]}},
                {"node": {"thread_items": [{"post": _reply("8", "7", likes=99)}]}},  # a reply to a comment
                {"node": {"thread_items": [{"post": _reply("10", "1", likes=50)}]}},
                {"node": {"thread_items": [{"post": _reply("11", None, likes=1)}]}},  # target not given
            ]},
            "relatedPosts": {"threads": [{"thread_items": [{"post": _post("9", username="someone")}]}]},
        }
    )
    assert [post.id for post in threads.top_comments(root, [page])] == ["10", "7", "11"]
    assert [post.id for post in threads.top_comments(root, [page], n=1)] == ["10"]


FETCHED_AT = datetime(2026, 12, 6, tzinfo=timezone.utc)


def _policy(conn, name: str = "推動社會住宅") -> int:
    with conn.cursor() as cur:
        cur.execute("INSERT INTO policy (name, region) VALUES (%s, '全國') RETURNING id", (name,))
        return cur.fetchone()[0]


def test_stores_each_post_as_a_non_official_source(conn):
    posts = threads.parse_payloads([EMBEDDED, GRAPHQL])
    assert threads.load(conn, posts, query="長照", fetched_at=FETCHED_AT) == {"posts": 3, "sources": 3, "links": 0}
    with conn.cursor() as cur:
        cur.execute(
            "SELECT s.is_official, s.link, s.publisher, s.published_at, s.meta->>'board', s.meta->>'site', "
            "r.mime, r.raw_text FROM source s JOIN raw_document r ON r.id = s.raw_document_id "
            "WHERE s.external_id = '1'"
        )
        is_official, link, publisher, published_at, board, site, mime, raw_text = cur.fetchone()
    assert is_official is False
    assert link == "https://www.threads.com/@policy.fan/post/C1"
    assert publisher == "policy.fan"
    assert str(published_at) == "2026-12-03"  # Taipei date
    assert (board, site) == ("長照", "Threads")
    assert (mime, raw_text) == ("text/markdown", "長照政策的討論")


def test_links_posts_to_the_policy_idempotently(conn):
    policy_id = _policy(conn)
    posts = threads.parse_payloads([EMBEDDED, GRAPHQL])
    threads.load(conn, posts, query="推動社會住宅", fetched_at=FETCHED_AT, policy_id=policy_id)
    again = threads.load(conn, posts, query="推動社會住宅", fetched_at=FETCHED_AT, policy_id=policy_id)
    assert again == {"posts": 3, "sources": 0, "links": 0}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*), min(found_by::text) FROM policy_source WHERE policy_id = %s", (policy_id,))
        assert cur.fetchone() == (3, "keyword")


def test_a_comment_records_its_root_post(conn):
    comment = threads.parse_post(_reply("7", "1"))
    threads.load(conn, [comment], query="推動社會住宅", fetched_at=FETCHED_AT, root_post_id="1")
    with conn.cursor() as cur:
        cur.execute("SELECT meta->>'is_reply', meta->>'reply_to_post_id', meta->>'root_post_id' FROM source")
        assert cur.fetchone() == ("true", "1", "1")


def test_policies_to_search_skips_ones_already_searched(conn):
    searched, fresh, other = _policy(conn, "甲"), _policy(conn, "乙"), _policy(conn, "丙")
    threads.load(conn, threads.parse_payloads([EMBEDDED]), query="甲", fetched_at=FETCHED_AT, policy_id=searched)
    assert threads.policies_to_search(conn, None, None) == [(fresh, "乙"), (other, "丙")]
    assert threads.policies_to_search(conn, None, 1) == [(fresh, "乙")]
    assert threads.policies_to_search(conn, [searched], None) == [(searched, "甲")]


def _fake_browser(monkeypatch, conn, pages: dict[str, str]) -> list[str]:
    """Serve ``pages`` instead of the network, and keep run()'s per-policy commit from committing:
    the ``conn`` fixture's TRUNCATE must stay inside its rolled-back transaction."""

    monkeypatch.setattr(conn, "commit", lambda: None)
    visited: list[str] = []

    def capture_json(url, **_kwargs):
        visited.append(url)
        return [pages.get(url, "")]

    monkeypatch.setattr(threads.browser, "capture_json", capture_json)
    return visited


def test_run_logged_out_stores_posts_only(conn, tmp_path, monkeypatch):
    policy_id = _policy(conn)
    monkeypatch.setattr(threads, "AUTH_PATH", tmp_path / "missing.json")
    visited = _fake_browser(monkeypatch, conn, {threads.search_url("推動社會住宅"): EMBEDDED})
    totals = threads.run(conn, None, policy=[policy_id])
    assert totals == {"logged_in": 0, "policies": 1, "posts": 2, "comments": 0, "sources": 2, "links": 2, "errors": 0}
    assert visited == [threads.search_url("推動社會住宅")]  # no post pages without a login


def test_run_logged_in_adds_each_posts_top_comments(conn, tmp_path, monkeypatch):
    policy_id = _policy(conn)
    auth = tmp_path / "threads.json"
    auth.write_text("{}")
    monkeypatch.setattr(threads, "AUTH_PATH", auth)
    post_page = json.dumps({"thread_items": [{"post": _post("1")}, {"post": _reply("7", "1", likes=3)}]})
    _fake_browser(
        monkeypatch,
        conn,
        {threads.search_url("推動社會住宅"): EMBEDDED, "https://www.threads.com/@policy.fan/post/C1": post_page},
    )
    totals = threads.run(conn, None, policy=[policy_id])
    assert totals == {"logged_in": 1, "policies": 1, "posts": 2, "comments": 1, "sources": 3, "links": 3, "errors": 0}
    with conn.cursor() as cur:
        cur.execute(
            "SELECT s.meta->>'root_post_id' FROM source s JOIN policy_source ps ON ps.source_id = s.id "
            "WHERE s.external_id = '7' AND ps.policy_id = %s",
            (policy_id,),
        )
        assert cur.fetchone() == ("1",)


def test_finds_comments_in_the_logged_in_direct_replies_shape():
    root = threads.parse_post(_post("1"))
    page = json.dumps(
        {"data": {"media": {"text_post_app_info": {"direct_replies": {"edges": [
            {"node": {"posts": {"edges": [{"node": _reply("7", "1", likes=4)}, {"node": _reply("8", "7", likes=90)}]}}},
            {"node": {"posts": {"edges": [{"node": _reply("10", "1", likes=40)}]}}},
            {"node": None},
        ]}}}}}
    )
    assert [post.id for post in threads.top_comments(root, ["for (;;);" + page])] == ["10", "7"]
