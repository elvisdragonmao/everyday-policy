"""公視新聞網 source: parsing (pure) and storing through the shared news crawl (DB-backed via ``conn``).

The page is synthetic but keeps the shapes 公視 serves: a ``NewsArticle`` in a JSON-LD list with the
「｜ 公視新聞 PNN」 headline suffix and ``articleSection`` as a list, and ``.post-article`` holding a
standfirst div, paragraphs and a photo ``figure``.
"""

from __future__ import annotations

import json
from datetime import date

import httpx

from crawler.http import HttpClient
from crawler.sources import news, pts

LD = {
    "@context": "https://schema.org",
    "@type": "NewsArticle",
    "headline": "房東拒還押金 租屋族求助無門 ｜ 公視新聞 PNN",
    "articleSection": ["生活"],
    "datePublished": "2026-12-14T12:41:55+08:00",
    "description": "租約到期後房東以各種理由扣押金。",
    "author": [{"@type": "Person", "name": "測試記者"}, {"@type": "Person", "name": "另一位"}],
    "inLanguage": "zh-Hant",
}


def page(ld: dict = LD) -> str:
    return (
        '<html><head><script type="application/ld+json">'
        + json.dumps([{"@type": "WebPage"}, ld], ensure_ascii=False)
        + "</script></head><body><div class='post-article text-align-left'>"
        "<div class='articleimg'>租約到期後，房東以清潔費為由扣下兩個月押金。</div>"
        "<p><a href='https://example.gov.tw'>內政部表示</a>，押金不得超過二個月租金。</p>"
        "<figure data-paragraph=''><img src='x.webp'><figcaption>租屋示意圖。（圖／公視）</figcaption></figure>"
        "<p></p><p>專家建議，退租時要拍照存證。</p>"
        "</div></body></html>"
    )


def test_parse_article_reads_the_standfirst_and_cleans_the_headline():
    article = pts.parse_article(page(), "839711")
    assert article is not None
    assert article.title == "房東拒還押金 租屋族求助無門"
    assert article.section == "生活"
    assert article.published == date(2026, 12, 14)
    assert article.author == "測試記者、另一位"
    assert article.language == "zh-Hant"
    assert article.url == "https://news.pts.org.tw/article/839711"
    assert article.body == (
        "租約到期後，房東以清潔費為由扣下兩個月押金。\n\n內政部表示，押金不得超過二個月租金。\n\n專家建議，退租時要拍照存證。"
    )
    assert "articleimg" in article.content_html  # the raw copy keeps the standfirst


def test_sitemap_ids():
    xml = "<urlset><url><loc>https://news.pts.org.tw/article/839595</loc></url><url><loc>https://news.pts.org.tw/article/839920</loc></url></urlset>"
    assert pts.sitemap_ids(xml) == [839920, 839595]


def _client(pages: dict[str, str]) -> HttpClient:
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url == pts.LIST_URL:
            ids = "".join(f"<url><loc>https://news.pts.org.tw/article/{news_id}</loc></url>" for news_id in pages)
            return httpx.Response(200, text=f"<urlset>{ids}</urlset>")
        news_id = url.rsplit("/", 1)[-1]
        return httpx.Response(200, text=pages[news_id]) if news_id in pages else httpx.Response(404)

    return HttpClient(min_interval=0, transport=httpx.MockTransport(handler))


def test_run_keeps_chosen_sections_in_chinese_only(conn, monkeypatch):
    monkeypatch.setattr(news.time, "sleep", lambda _seconds: None)
    pages = {
        "3": page(),
        "2": page({**LD, "inLanguage": "id", "headline": "Bayi di Kaohsiung"}),
        "1": page({**LD, "articleSection": ["政治"]}),
    }
    with _client(pages) as client:
        counts = pts.run(conn, client)
    assert (counts["stored"], counts["other_language"], counts["other_section"]) == (1, 1, 1)
    with conn.cursor() as cursor:
        cursor.execute(
            "SELECT s.external_id, s.summary, s.publisher, s.is_official FROM source s JOIN raw_document r ON r.id = s.raw_document_id WHERE r.source_name = 'pts'"
        )
        assert cursor.fetchall() == [("3", "房東拒還押金 租屋族求助無門", "公視新聞網", False)]
