"""三立新聞網 SETN — news stories, the real-life situations behind 人生慘局卡 (crisis cards).

A crisis card starts from a news story about someone's everyday trouble (a gym that closed, a deposit
that was not returned, an employer who stopped paying) and turns it into a second-person situation
whose remedy comes from official sources. This loader stores the stories (see ``news.py`` for how);
screening, policy matching and card writing happen later in the API (``apps/api/src/features/cards``),
never from news text alone.

Only the sections where such stories appear are kept (``SECTIONS``: 社會, 生活, 財經, 健康, 房產).
Politics, entertainment and sports are not crawled.

Listing. robots.txt allows crawling but disallows ``/search/*``, so there is no keyword search. Each
section has a sitemap (``sitemap.xml?pagegroupid=N``) that lists about the last three days, which is
the daily run. ``--since`` walks IDs instead: about 1,100 a day across every section, so a backfill
costs about 20 minutes per day at one request per second.

Each article is server-rendered: its metadata is in a ``NewsArticle`` JSON-LD block (headline,
articleSection, datePublished, keywords, author) and its text is in ``#newsContent``. Photos with
their captions (``figure``) and the boilerplate that closes some stories (「三立新聞網提醒您」) are
dropped. The JSON-LD time carries a wrong ``+00:00`` offset (it is Taiwan time), so only its date is
used.
"""

from __future__ import annotations

import re
from datetime import date

import psycopg
from bs4 import BeautifulSoup

from crawler.http import HttpClient
from crawler.sources import base, news
from crawler.sources.news import Article

# Open these to see the data source:
WEBSITE_URL = "https://www.setn.com/"
LIST_URL = "https://www.setn.com/sitemap.xml?pagegroupid=4"  # 社會 section sitemap
EXAMPLE_URL = "https://www.setn.com/news/1955461"

SOURCE_NAME = "setn"
PUBLISHER = "三立新聞網"
ARTICLE_URL = "https://www.setn.com/news/{id}"
SITEMAP_URL = "https://www.setn.com/sitemap.xml?pagegroupid={group}"
# Section sitemaps (pagegroupid → articleSection), checked against live articles on 2026-12-14.
SECTION_SITEMAPS = {4: "社會", 5: "生活", 2: "財經", 65: "健康", 54: "房產"}
SECTIONS = frozenset(SECTION_SITEMAPS.values())
CONTENT_SELECTOR = "#newsContent"
# A paragraph starting with one of these ends the story: what follows is the site's own boilerplate.
END_MARKERS = ("三立新聞網提醒您", "延伸閱讀", "更多新聞", "★三立新聞網")

_NEWS_ID = re.compile(r"/news/(\d+)")


def sitemap_ids(xml: bytes | str) -> list[int]:
    """The article IDs a sitemap lists, newest first, without duplicates."""

    return news.sitemap_ids(xml, _NEWS_ID)


def body_markdown(content) -> str:
    """The story's paragraphs as Markdown: captions dropped, cut at the closing boilerplate."""

    return news.paragraphs_markdown(content, end_markers=END_MARKERS)


def parse_article(html: bytes | str, news_id: str) -> Article | None:
    """An article page, or None when it is not a news article (removed, a video page, a redirect)."""

    soup = BeautifulSoup(html, "lxml")
    ld = news.news_article_ld(soup)
    content = soup.select_one(CONTENT_SELECTOR)
    if ld is None or content is None:
        return None
    published_text = str(ld.get("datePublished") or "")
    try:
        published = date.fromisoformat(published_text[:10])
    except ValueError:
        return None
    content_html = str(content)
    return Article(
        news_id=news_id,
        url=ARTICLE_URL.format(id=news_id),
        title=news.ld_text(ld.get("headline")),
        section=news.ld_text(ld.get("articleSection")),
        published=published,
        published_text=published_text,
        body=body_markdown(content),
        description=news.ld_text(ld.get("description")),
        author=news.ld_text(ld.get("author")),
        keywords=news.ld_keywords(ld.get("keywords")),
        content_html=content_html,
        ld=ld,
        language=news.ld_text(ld.get("inLanguage")),
    )


def _list_ids(client: HttpClient) -> list[int]:
    ids: set[int] = set()
    for group in SECTION_SITEMAPS:
        response = news.get(client, SOURCE_NAME, SITEMAP_URL.format(group=group))
        if response.status_code == 200:
            ids.update(sitemap_ids(response.content))
    return sorted(ids, reverse=True)


SITE = news.Site(
    source_name=SOURCE_NAME,
    publisher=PUBLISHER,
    website=WEBSITE_URL,
    article_url=ARTICLE_URL,
    sections=SECTIONS,
    list_ids=_list_ids,
    parse=parse_article,
)


@base.source("setn")
def run(
    conn: psycopg.Connection,
    client: HttpClient,
    *,
    since: date | None = None,
    limit: int | None = None,
    **_opts: object,
) -> dict[str, int]:
    """Store new stories from the section sitemaps, or with ``since`` walk IDs back to that date."""

    return news.crawl(conn, client, SITE, since=since, limit=limit)
