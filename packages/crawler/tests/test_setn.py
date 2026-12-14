"""三立新聞網 source: sitemap and article parsing (pure) and storing (DB-backed via the rollback ``conn``).

The page is synthetic (no real story is copied into the repo) but keeps the shapes SETN serves: a
``NewsArticle`` JSON-LD block whose time has a wrong ``+00:00`` offset, and the text in ``#newsContent``
with a photo ``figure`` and closing boilerplate.
"""

from __future__ import annotations

import json
from datetime import date

import httpx
import pytest

from crawler.http import HttpClient
from crawler.sources import news, pts, setn

LD = {
    "@context": "https://schema.org",
    "@type": "NewsArticle",
    "url": "https://www.setn.com/news/1000001",
    "articleSection": "生活",
    "headline": "健身房突停業　會員預繳課程費拿不回",
    "description": "連鎖健身房突然停業，會員預繳的課程費用拿不回來。",
    "datePublished": "2026-12-14 13:22 +00:00",
    "author": {"@type": "Person", "name": "記者 測試 報導", "url": ""},
    "keywords": ["健身房", "停業", "消保"],
}


def page(ld: dict | None = LD, body: str | None = None) -> str:
    scripts = [
        '<script type="application/ld+json">{"@type": "BreadcrumbList", "name": "生活"}</script>',
    ]
    if ld is not None:
        scripts.append(f'<script type="application/ld+json">{json.dumps(ld, ensure_ascii=False)}</script>')
    content = body if body is not None else (
        "<p></p>"
        "<figure><picture><img src='x.jpg'></picture><figcaption>健身房大門深鎖。（圖／讀者提供）</figcaption></figure>"
        "<p>一間連鎖健身房上週突然停業，<strong>會員</strong>預繳的課程費用拿不回來。</p>"
        "<p>▲健身房門口貼出公告。</p>"
        "<p>消保官表示，會員可以先向業者申訴。</p>"
        "<p>三立新聞網提醒您：</p>"
        "<p>這段是網站的宣導文字。</p>"
    )
    return (
        "<html><head>" + "".join(scripts) + "</head><body>"
        "<div class='article_content_wrap'><div id='article_content'>"
        f"<div id='newsContent'>{content}</div></div>"
        "<div class='more_news_list_wrap'>更多新聞：別的報導</div></div></body></html>"
    )


def test_sitemap_ids_are_unique_and_newest_first():
    xml = (
        "<urlset><url><loc>https://www.setn.com/news/1000002</loc></url>"
        "<url><loc>https://www.setn.com/news/1000005</loc></url>"
        "<url><loc>https://www.setn.com/news/1000002</loc></url>"
        "<url><loc>https://www.setn.com/viewall</loc></url></urlset>"
    )
    assert setn.sitemap_ids(xml.encode()) == [1000005, 1000002]


def test_parse_article_reads_metadata_and_keeps_only_the_story():
    article = setn.parse_article(page(), "1000001")
    assert article is not None
    assert article.title == "健身房突停業　會員預繳課程費拿不回"
    assert article.section == "生活"
    assert article.published == date(2026, 12, 14)  # the date part only: the offset is wrong
    assert article.keywords == ["健身房", "停業", "消保"]
    assert article.author == "記者 測試 報導"
    assert article.url == "https://www.setn.com/news/1000001"
    assert article.body == "一間連鎖健身房上週突然停業，會員預繳的課程費用拿不回來。\n\n消保官表示，會員可以先向業者申訴。"
    assert "圖／" not in article.body and "宣導" not in article.body and "更多新聞" not in article.body


def test_parse_article_skips_pages_that_are_not_news():
    assert setn.parse_article(page(ld=None), "1") is None
    assert setn.parse_article(page(ld={**LD, "datePublished": ""}), "1") is None
    assert setn.parse_article("<html><body>gone</body></html>", "1") is None


def test_keywords_given_as_one_string_are_split():
    article = setn.parse_article(page(ld={**LD, "keywords": "租屋, 押金"}), "1000001")
    assert article is not None and article.keywords == ["租屋", "押金"]


def _client(pages: dict[str, str]) -> HttpClient:
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "sitemap.xml" in url:
            return httpx.Response(200, text="<urlset><url><loc>https://www.setn.com/news/1000001</loc></url></urlset>")
        news_id = url.rsplit("/", 1)[-1]
        return httpx.Response(200, text=pages[news_id]) if news_id in pages else httpx.Response(404)

    return HttpClient(min_interval=0, transport=httpx.MockTransport(handler))


def test_run_stores_each_story_once(conn):
    with _client({"1000001": page()}) as client:
        first = setn.run(conn, client)
        second = setn.run(conn, client)
    assert first["stored"] == 1 and second == {**second, "stored": 0, "skipped_existing": 1, "fetched": 0}
    with conn.cursor() as cursor:
        cursor.execute(
            "SELECT s.is_official, s.external_id, s.summary, s.publisher, s.published_at, s.meta->>'section', r.mime, r.raw_text "
            "FROM source s JOIN raw_document r ON r.id = s.raw_document_id WHERE r.source_name = 'setn'"
        )
        rows = cursor.fetchall()
    assert len(rows) == 1
    official, external_id, summary, publisher, published, section, mime, raw_text = rows[0]
    assert (official, external_id, publisher, published, section, mime) == (False, "1000001", "三立新聞網", date(2026, 12, 14), "生活", "text/markdown")
    assert summary == LD["headline"] and raw_text.startswith("一間連鎖健身房")


def test_run_skips_sections_it_does_not_keep(conn):
    with _client({"1000001": page(ld={**LD, "articleSection": "娛樂"})}) as client:
        counts = setn.run(conn, client)
    assert counts["stored"] == 0 and counts["other_section"] == 1


def test_backfill_walks_ids_down_and_stops_before_since(conn, monkeypatch):
    monkeypatch.setattr(news, "BACKFILL_PAST_SINCE", 2)
    old = {**LD, "datePublished": "2026-12-01 09:00 +00:00"}
    pages = {"1000001": page(), "1000000": page(ld=old), "999999": page(ld=old), "999998": page()}
    with _client(pages) as client:
        counts = setn.run(conn, client, since=date(2026, 12, 10))
    # 1000001 is stored; 1000000 and 999999 are older than --since, which ends the walk before 999998.
    assert counts["stored"] == 1 and counts["fetched"] == 3


def test_a_429_stops_the_run_and_keeps_what_was_stored(conn):
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "sitemap.xml" in url:
            ids = "".join(f"<url><loc>https://www.setn.com/news/{n}</loc></url>" for n in (1000003, 1000002, 1000001))
            return httpx.Response(200, text=f"<urlset>{ids}</urlset>")
        if url.endswith("1000003"):
            return httpx.Response(200, text=page())
        return httpx.Response(429)

    requests = []
    with HttpClient(min_interval=0, max_retries=1, transport=httpx.MockTransport(lambda r: requests.append(r) or handler(r))) as client:
        counts = setn.run(conn, client)
    assert (counts["refused"], counts["stored"]) == (1, 1)
    # Stopped at the first 429: 1000001 was never requested.
    assert not any(str(r.url).endswith("1000001") for r in requests)


@pytest.mark.parametrize("site", [setn, pts])
@pytest.mark.parametrize("status", [403, 429])
def test_sitemap_refusal_stops_before_any_further_requests(site, status, monkeypatch):
    monkeypatch.setattr(news, "_stored_ids", lambda *_: set())
    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request.url)
        return httpx.Response(status)

    with HttpClient(min_interval=0, transport=httpx.MockTransport(handler)) as client:
        counts = site.run(None, client)

    assert requests == [httpx.URL(site.LIST_URL)]
    assert (counts["refused"], counts["fetched"], counts["stored"]) == (1, 0, 0)
