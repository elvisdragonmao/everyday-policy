"""公視新聞網 PNN — news stories for 人生慘局卡, alongside 三立 (``setn``). See ``news.py`` for how they are stored.

Only the sections where everyday troubles appear are kept (``SECTIONS``: 社會, 生活, 社福人權, 環境).
公視 has merged 地方, 產經 and 文教科技 into these (per its own sitemap comments); politics and
international news are not kept. Stories in other languages (公視 also publishes Indonesian, Vietnamese
and more, filed under the same sections) are skipped by their JSON-LD ``inLanguage``.

Listing. robots.txt allows everything but ``/admin``, ``/api``, ``/member``, ``/search`` and ``/v2``.
The Google News sitemap (``/xml/sitemap.xml``) lists the newest 100 stories, about the last three days,
which is the daily run. ``--since`` walks article IDs instead: about 110 a day, of which only about a
third are stories (the rest answer 404). 公視 rate-limits: one request a second drew 429s after about
280 requests, so article requests wait ``REQUEST_DELAY`` more (one every three seconds, about six
minutes per day of backfill), and a 429 stops the run.

Each article is server-rendered with a ``NewsArticle`` JSON-LD block (headline with a 「｜ 公視新聞 PNN」
suffix, articleSection as a list, datePublished with a correct +08:00 offset, authors). The text is in
``.post-article``: a standfirst in ``.articleimg`` (a div, not a paragraph), then paragraphs, with photos
in ``figure``. There are no keywords.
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
WEBSITE_URL = "https://news.pts.org.tw/"
LIST_URL = "https://news.pts.org.tw/xml/sitemap.xml"
EXAMPLE_URL = "https://news.pts.org.tw/article/839711"

SOURCE_NAME = "pts"
PUBLISHER = "公視新聞網"
ARTICLE_URL = "https://news.pts.org.tw/article/{id}"
SECTIONS = frozenset({"社會", "生活", "社福人權", "環境"})
CONTENT_SELECTOR = ".post-article"
# 公視 answered 429 after about 280 requests at one a second (2026-12-14), so go three times slower.
REQUEST_DELAY = 2.0
LEAD_SELECTOR = ".articleimg"
TITLE_SUFFIX = re.compile(r"\s*[｜|]\s*公視新聞.*$")

_ARTICLE_ID = re.compile(r"/article/(\d+)")


def sitemap_ids(xml: bytes | str) -> list[int]:
    """The article IDs the sitemap lists, newest first, without duplicates."""

    return news.sitemap_ids(xml, _ARTICLE_ID)


def parse_article(html: bytes | str, news_id: str) -> Article | None:
    """An article page, or None when it is not a news article."""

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
    lead = ""
    standfirst = content.select_one(LEAD_SELECTOR)
    if standfirst is not None:
        lead = re.sub(r"\s+", " ", standfirst.get_text("")).strip()
        standfirst.decompose()
    sections = ld.get("articleSection")
    section = sections[0] if isinstance(sections, list) and sections else sections
    return Article(
        news_id=news_id,
        url=ARTICLE_URL.format(id=news_id),
        title=TITLE_SUFFIX.sub("", news.ld_text(ld.get("headline"))),
        section=news.ld_text(section),
        published=published,
        published_text=published_text,
        body=news.paragraphs_markdown(content, lead=lead),
        description=news.ld_text(ld.get("description")),
        author=news.ld_text(ld.get("author")),
        keywords=news.ld_keywords(ld.get("keywords")),
        content_html=content_html,
        ld=ld,
        language=news.ld_text(ld.get("inLanguage")),
    )


def _list_ids(client: HttpClient) -> list[int]:
    response = news.get(client, SOURCE_NAME, LIST_URL)
    return sitemap_ids(response.content) if response.status_code == 200 else []


SITE = news.Site(
    source_name=SOURCE_NAME,
    publisher=PUBLISHER,
    website=WEBSITE_URL,
    article_url=ARTICLE_URL,
    sections=SECTIONS,
    list_ids=_list_ids,
    parse=parse_article,
    delay=REQUEST_DELAY,
)


@base.source("pts")
def run(
    conn: psycopg.Connection,
    client: HttpClient,
    *,
    since: date | None = None,
    limit: int | None = None,
    **_opts: object,
) -> dict[str, int]:
    """Store new stories from the news sitemap, or with ``since`` walk IDs back to that date."""

    return news.crawl(conn, client, SITE, since=since, limit=limit)
