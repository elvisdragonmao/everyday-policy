"""社群 Threads — what people post about each policy (爬社群 Threads).

For each ``policy``, its title is searched on Threads; the top ``TOP_POSTS`` posts (Threads' own
熱門 ranking) are stored, and for each post the ``TOP_COMMENTS`` most-liked comments (留言) on it.
Every post and comment is linked to the policy through ``policy_source`` with
``found_by = 'keyword'``, since the title search is what found it.

Threads renders client-side, so pages are loaded in the headless browser (``crawler.browser``) and
the posts are read from the JSON they carry: the first screen is embedded in ``<script data-sjs>``
blocks, later ones arrive from GraphQL responses while scrolling. Posts sit in two shapes,
wherever they are in that JSON: ``thread_items[].post`` (search results, the logged-out post page)
and ``direct_replies.edges[].node.posts.edges[].node`` (a logged-in post page's comments, each
followed by the replies to it, which ``top_comments`` drops).

Comments need a login: logged out, a search still returns its top ~20 posts, but post pages show no
replies, so those runs store posts only. A person logs in once by hand with ``threads-login`` (a
visible browser; the code never sees the password), which saves the session to ``AUTH_PATH``;
every later run uses it while it exists. Use a secondary account: automated use can get it
restricted, and the saved file logs in as it.

Each post or comment is its own ``source`` (``is_official = false``), one row each (一條一條存),
with its body as the raw_document Markdown so ``pipeline chunk`` picks it up. The plan's 板 / 網站 /
author fields have no column on ``source``, so they go in ``source.meta``; a comment also records
``root_post_id``, the post it was collected from.

A run covers every policy that has no Threads source yet (or ``--policy`` ids), ``--limit`` at most,
and commits after each policy, so a long run can be stopped and resumed. One policy takes a search
plus up to ``TOP_POSTS`` post pages, ``POST_PAGE_INTERVAL_S`` apart: minutes, not seconds.

This scrapes a site whose terms forbid automated collection, and its internal JSON changes without
notice: keep runs small and infrequent, and a post that no longer parses is skipped, not fatal.
"""

from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Iterator
from urllib.parse import quote
from zoneinfo import ZoneInfo

import psycopg

from crawler import browser
from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

# Open these to see the data source:
WEBSITE_URL = "https://www.threads.com/"
LIST_URL = "https://www.threads.com/search?q=%E6%8E%A8%E5%8B%95%E7%A4%BE%E6%9C%83%E4%BD%8F%E5%AE%85&serp_type=default"  # 推動社會住宅
EXAMPLE_URL = "https://www.threads.com/@zuck/post/DgfgliqGxvH"  # one public post

SOURCE_NAME = "Threads"
# Search results come from /graphql/query; a logged-in post page loads its comments from /api/graphql.
GRAPHQL_PATHS = ("/graphql/query", "/api/graphql")
LOGIN_URL = "https://www.threads.com/login"
SESSION_COOKIE = "sessionid"  # set only once logged in (logged out: csrftoken, ig_did)
# The saved login session. Relative to the working directory: run from the repo root.
AUTH_PATH = Path(os.environ.get("THREADS_AUTH", ".auth/threads.json"))

TOP_POSTS = 20
TOP_COMMENTS = 20
SEARCH_SCROLLS = 1  # logged in, one scroll tops a search up past TOP_POSTS; logged out it has no more
COMMENT_SCROLLS = 6  # each scroll loads ~4 comments (Threads' own ranking); the most-liked are picked from these
SCROLL_DELAY_MS = 3000
POST_PAGE_INTERVAL_S = 5.0  # between post pages: one account, keep it slow
_TAIPEI = ZoneInfo("Asia/Taipei")


@dataclass(frozen=True)
class Post:
    id: str
    code: str
    username: str
    author_id: str
    full_name: str | None
    is_verified: bool
    text: str
    created_at: datetime
    language: str | None
    is_reply: bool
    reply_to_post_id: str | None
    board: str | None  # the post's topic tag, Threads' nearest thing to a 板
    likes: int | None
    replies: int | None
    reposts: int | None
    quotes: int | None
    raw: dict[str, Any]

    @property
    def url(self) -> str:
        return f"https://www.threads.com/@{self.username}/post/{self.code}"


def search_url(query: str) -> str:
    """Threads' keyword search; ``serp_type=default`` is its 熱門 (top) ranking."""

    return f"https://www.threads.com/search?q={quote(query)}&serp_type=default"


def parse_payloads(payloads: Iterable[str]) -> list[Post]:
    """Every post in the captured JSON strings, deduped by id, in first-seen order."""

    posts: dict[str, Post] = {}
    for payload in payloads:
        for document in _json_documents(payload):
            for raw in _raw_posts(document):
                post = parse_post(raw)
                if post is not None and post.id not in posts:
                    posts[post.id] = post
    return list(posts.values())


def parse_post(raw: Any) -> Post | None:
    """One post from Threads' internal post object, or None when it lacks the fields we need."""

    if not isinstance(raw, dict):
        return None
    user = raw.get("user")
    if not isinstance(user, dict):
        return None
    pk, code, taken_at = raw.get("pk"), raw.get("code"), raw.get("taken_at")
    username, author_id = user.get("username"), user.get("pk")
    if not all(isinstance(v, str) and v for v in (pk, code, username, author_id)):
        return None
    if not isinstance(taken_at, (int, float)):
        return None

    caption = raw.get("caption") if isinstance(raw.get("caption"), dict) else {}
    info = raw.get("text_post_app_info") if isinstance(raw.get("text_post_app_info"), dict) else {}
    tag = info.get("tag_header") if isinstance(info.get("tag_header"), dict) else {}
    return Post(
        id=pk,
        code=code,
        username=username,
        author_id=author_id,
        full_name=_str(user.get("full_name")),
        is_verified=user.get("is_verified") is True,
        text=_str(caption.get("text")) or "",
        created_at=datetime.fromtimestamp(taken_at, tz=timezone.utc),
        language=_str(raw.get("detected_language")),
        is_reply=info.get("is_reply") is True,
        reply_to_post_id=_str(info.get("reply_to_post_id")),
        board=_str(tag.get("display_name")),
        likes=_count(raw.get("like_count")),
        replies=_count(info.get("direct_reply_count")),
        reposts=_count(info.get("repost_count")),
        quotes=_count(info.get("quote_count")),
        raw=raw,
    )


def load(
    conn: psycopg.Connection,
    posts: Iterable[Post],
    *,
    query: str,
    fetched_at: datetime,
    policy_id: int | None = None,
    root_post_id: str | None = None,
) -> dict[str, int]:
    """Store each post as raw_document + a non-official source, linked to ``policy_id`` when given.
    Idempotent per post id. ``root_post_id`` marks the posts as comments collected from that post."""

    from crawler import entities

    counts = {"posts": 0, "sources": 0, "links": 0}
    for post in posts:
        counts["posts"] += 1
        raw_id = save_raw_document(
            conn,
            url=post.url,
            source_name=SOURCE_NAME,
            raw_json=post.raw,
            raw_text=post.text,
            mime="text/markdown",
        )
        with conn.cursor() as cur:
            source_id, created = entities.upsert_source(
                cur,
                raw_document_id=raw_id,
                source_name=SOURCE_NAME,
                external_id=post.id,
                is_official=False,
                link=post.url,
                publisher=post.username,
                published_at=post.created_at.astimezone(_TAIPEI).date(),
                meta={
                    "site": SOURCE_NAME,
                    "board": post.board,
                    "query": query,
                    "author": {
                        "id": post.author_id,
                        "username": post.username,
                        "full_name": post.full_name,
                        "is_verified": post.is_verified,
                    },
                    "is_reply": post.is_reply,
                    "reply_to_post_id": post.reply_to_post_id,
                    "root_post_id": root_post_id,
                    "language": post.language,
                    "posted_at": post.created_at.isoformat(),
                    "fetched_at": fetched_at.isoformat(),
                    "metrics": {
                        "likes": post.likes,
                        "replies": post.replies,
                        "reposts": post.reposts,
                        "quotes": post.quotes,
                    },
                },
            )
            if policy_id is not None:
                counts["links"] += int(entities.link_policy_source(cur, policy_id, source_id, found_by="keyword"))
        counts["sources"] += int(created)
    return counts


def run(
    conn: psycopg.Connection,
    client: HttpClient,
    *,
    policy: list[int] | None = None,
    limit: int | None = None,
    **_opts: object,
) -> dict[str, int]:
    auth = AUTH_PATH if AUTH_PATH.is_file() else None
    if auth is None:
        print(f"threads: not logged in (no {AUTH_PATH}), so posts only, no comments", file=sys.stderr)
    totals = {"logged_in": int(auth is not None), "policies": 0, "posts": 0, "comments": 0, "sources": 0, "links": 0, "errors": 0}
    for policy_id, title in policies_to_search(conn, policy, limit):
        counts = search_policy(conn, policy_id, title, auth=auth)
        conn.commit()  # one policy at a time, so a stopped run keeps what it finished
        totals["policies"] += 1
        for key, value in counts.items():
            totals[key] += value
        print(f"threads: policy {policy_id} {title}: {json.dumps(counts)}", file=sys.stderr)
    return totals


def policies_to_search(conn: psycopg.Connection, ids: list[int] | None, limit: int | None) -> list[tuple[int, str]]:
    """(id, title) of the given policies, else of every policy with no Threads source linked yet."""

    with conn.cursor() as cur:
        if ids:
            cur.execute("SELECT id, name FROM policy WHERE id = ANY(%s) ORDER BY id LIMIT %s", (ids, limit))
        else:
            cur.execute(
                """
                SELECT p.id, p.name FROM policy p
                WHERE NOT EXISTS (
                    SELECT 1 FROM policy_source ps
                    JOIN source s ON s.id = ps.source_id
                    JOIN raw_document r ON r.id = s.raw_document_id
                    WHERE ps.policy_id = p.id AND r.source_name = %s
                )
                ORDER BY p.id LIMIT %s
                """,
                (SOURCE_NAME, limit),
            )
        return [(row[0], row[1]) for row in cur.fetchall()]


def search_policy(conn: psycopg.Connection, policy_id: int, title: str, *, auth: Path | None) -> dict[str, int]:
    """Search ``title``, store its top posts and (logged in) each post's top comments."""

    fetched_at = datetime.now(timezone.utc)
    payloads = browser.capture_json(
        search_url(title),
        response_paths=GRAPHQL_PATHS,
        scrolls=SEARCH_SCROLLS if auth else 0,
        scroll_delay_ms=SCROLL_DELAY_MS,
        storage_state=auth,
    )
    posts = parse_payloads(payloads)[:TOP_POSTS]
    stored = load(conn, posts, query=title, fetched_at=fetched_at, policy_id=policy_id)
    counts = {"posts": stored["posts"], "comments": 0, "sources": stored["sources"], "links": stored["links"], "errors": 0}
    if auth is None:
        return counts

    for post in posts:
        try:
            page = browser.capture_json(
                post.url,
                response_paths=GRAPHQL_PATHS,
                scrolls=COMMENT_SCROLLS,
                scroll_delay_ms=SCROLL_DELAY_MS,
                min_interval=POST_PAGE_INTERVAL_S,
                storage_state=auth,
            )
        except Exception as error:  # one slow or failed post page must not lose the policy's others
            print(f"threads: skipped comments of {post.url}: {error}", file=sys.stderr)
            counts["errors"] += 1
            continue
        comments = top_comments(post, page)
        stored = load(conn, comments, query=title, fetched_at=fetched_at, policy_id=policy_id, root_post_id=post.id)
        counts["comments"] += stored["posts"]
        counts["sources"] += stored["sources"]
        counts["links"] += stored["links"]
    return counts


def top_comments(root: Post, payloads: Iterable[str], n: int = TOP_COMMENTS) -> list[Post]:
    """The ``n`` most-liked comments on ``root``, from its post page.

    A comment is a reply to the root post (or a reply whose target Threads did not say). The page
    also embeds the root itself, replies to other comments, and recommended posts from other
    threads; none of those are the post's comments, so they are dropped."""

    comments = [
        post
        for post in parse_payloads(payloads)
        if post.is_reply and post.id != root.id and post.reply_to_post_id in (None, root.id)
    ]
    return sorted(comments, key=lambda post: post.likes or 0, reverse=True)[:n]


def login_main() -> int:
    """``threads-login``: log in by hand in a visible browser and save the session to AUTH_PATH."""

    print(f"A browser window will open at {LOGIN_URL}. Log in there (a secondary account is safer).")
    print("If Threads asks you to join (使用 Meta 帳號加入), finish that in the same window.")
    print(f"Close the window when done; the session is saved to {AUTH_PATH}.")
    try:
        browser.save_login(LOGIN_URL, state_path=AUTH_PATH, session_cookie=SESSION_COOKIE)
    except RuntimeError as error:
        print(f"Login not saved: {error}", file=sys.stderr)
        return 1
    print(f"Saved. Keep {AUTH_PATH} private; delete it to crawl logged out again.")
    return 0


def _json_documents(payload: str) -> Iterator[Any]:
    """GraphQL bodies may start with an anti-hijacking ``for (;;);`` and hold one JSON document per line."""

    body = payload.removeprefix("for (;;);")
    try:
        yield json.loads(body)
        return
    except ValueError:
        pass
    for line in body.splitlines():
        try:
            yield json.loads(line)
        except ValueError:
            continue


def _raw_posts(node: Any) -> Iterator[Any]:
    """Every ``thread_items[].post`` and ``direct_replies.edges[].node.posts.edges[].node`` anywhere
    in a JSON document."""

    if isinstance(node, dict):
        items = node.get("thread_items")
        if isinstance(items, list):
            for item in items:
                if isinstance(item, dict):
                    yield item.get("post")
        for reply_thread in _edge_nodes(node.get("direct_replies")):
            yield from _edge_nodes(reply_thread.get("posts"))
        for value in node.values():
            yield from _raw_posts(value)
    elif isinstance(node, list):
        for value in node:
            yield from _raw_posts(value)


def _edge_nodes(connection: Any) -> Iterator[dict]:
    """The ``node`` dicts of a GraphQL connection, ``{"edges": [{"node": ...}, ...]}``."""

    edges = connection.get("edges") if isinstance(connection, dict) else None
    for edge in edges if isinstance(edges, list) else []:
        node = edge.get("node") if isinstance(edge, dict) else None
        if isinstance(node, dict):
            yield node


def _str(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _count(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


base.register("threads", run)
