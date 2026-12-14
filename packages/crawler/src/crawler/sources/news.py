"""Shared plumbing for news sites (三立 ``setn``, 公視 ``pts``): the stories behind 人生慘局卡.

A news site module declares a ``Site`` (how to list its newest article IDs, how to parse one article
page, which sections to keep) and registers ``crawl`` for it. Registers nothing itself.

Listing. A daily run reads the site's sitemaps, which reach back only a few days. ``since`` walks
article IDs down from the newest instead: both sites number articles in publishing order, so the walk
stops once ``BACKFILL_PAST_SINCE`` stories in a row are older than ``since``. IDs already stored are
skipped without a request, and the run commits every ``COMMIT_EVERY`` stories, so a long backfill can be
stopped and resumed.

Storing. Each story is a ``source`` row with ``is_official = false`` and ``external_id`` = the site's
article ID, the headline in ``summary`` (how the tools title a source) and section, keywords and author
in ``meta``. The raw copy is the JSON-LD plus the content HTML (not the whole page), so a parser fix
never re-downloads; the body Markdown is ``raw_text``. News text is copyrighted: the app shows only the
headline, date and a link back to the story.
"""

from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import dataclass, field
from datetime import date
from typing import Any, Callable, Iterator

import httpx
import psycopg
from bs4 import BeautifulSoup
from bs4.element import Tag

from crawler.entities import upsert_source
from crawler.http import HttpClient
from crawler.raw import save_raw_document

logger = logging.getLogger("crawler.news")

# A backfill stops after this many stories in a row older than ``since``. IDs follow publishing order
# closely, so a few dozen is enough; 200 cost 公視 about 600 extra requests (most IDs there are 404s).
BACKFILL_PAST_SINCE = 30
COMMIT_EVERY = 20


@dataclass(frozen=True)
class Article:
    news_id: str
    url: str
    title: str
    section: str
    published: date
    published_text: str
    body: str
    description: str = ""
    author: str = ""
    keywords: list[str] = field(default_factory=list)
    content_html: str = ""
    ld: dict[str, Any] = field(default_factory=dict)
    language: str = ""  # JSON-LD inLanguage; empty when the page does not say


@dataclass(frozen=True)
class Site:
    source_name: str
    publisher: str
    website: str
    article_url: str  # with an ``{id}`` placeholder
    sections: frozenset[str]
    # The newest article IDs the site lists (its sitemaps), newest first.
    list_ids: Callable[[HttpClient], list[int]]
    # An article page, or None when it is not a news article.
    parse: Callable[[bytes | str, str], Article | None]
    # Seconds to wait after each article request, for sites that rate-limit harder than one a second.
    delay: float = 0.0


def sitemap_ids(xml: bytes | str, pattern: re.Pattern[str]) -> list[int]:
    """The article IDs a sitemap lists (``pattern`` captures the ID), newest first, without duplicates."""

    text = xml.decode("utf-8", "replace") if isinstance(xml, bytes) else xml
    return sorted({int(match) for match in pattern.findall(text)}, reverse=True)


def news_article_ld(soup: BeautifulSoup) -> dict[str, Any] | None:
    """The page's ``NewsArticle`` JSON-LD, whether it stands alone, in a list or in an ``@graph``."""

    for script in soup.select('script[type="application/ld+json"]'):
        try:
            data = json.loads(script.string or "")
        except json.JSONDecodeError:
            continue
        items = data if isinstance(data, list) else data.get("@graph", [data]) if isinstance(data, dict) else []
        for item in items:
            kind = item.get("@type") if isinstance(item, dict) else None
            if kind == "NewsArticle" or (isinstance(kind, list) and "NewsArticle" in kind):
                return item
    return None


def paragraphs_markdown(content: Tag, *, end_markers: tuple[str, ...] = (), lead: str = "") -> str:
    """A story's paragraphs as Markdown: photos and captions dropped, cut at the closing boilerplate.

    ``lead`` (a site's standfirst, kept outside the paragraphs) goes first when given.
    """

    for tag in content(["figure", "script", "style", "noscript", "iframe"]):
        tag.decompose()
    paragraphs = [lead] if lead else []
    for node in content.find_all(["p", "h2", "h3", "li"]):
        # No separator: inline tags (<strong>, <a>) sit inside Chinese sentences, where a space is wrong.
        text = re.sub(r"\s+", " ", node.get_text("")).strip()
        if not text:
            continue
        if end_markers and text.startswith(end_markers):
            break
        if text.startswith(("▲", "▼")):  # a photo caption written as a paragraph
            continue
        if node.name in ("h2", "h3"):
            text = "## " + text
        elif node.name == "li":
            text = "- " + text
        paragraphs.append(text)
    return "\n\n".join(paragraphs)


def ld_text(value: Any) -> str:
    """A JSON-LD field that may be a string, a list of strings or a ``{"name": ...}`` object (or a list of them)."""

    if isinstance(value, list):
        return "、".join(part for part in (ld_text(item) for item in value) if part)
    if isinstance(value, dict):
        return str(value.get("name") or "").strip()
    return str(value or "").strip()


def ld_keywords(value: Any) -> list[str]:
    if isinstance(value, str):
        value = value.split(",")
    return [term.strip() for term in value or [] if isinstance(term, str) and term.strip()]


def store(conn: psycopg.Connection, site: Site, article: Article) -> tuple[int, bool]:
    """Save the raw copy and the source row for one story. Returns (source id, created)."""

    raw_id = save_raw_document(
        conn,
        url=article.url,
        source_name=site.source_name,
        raw_json={"ld": article.ld, "content_html": article.content_html},
        raw_text=article.body,
        mime="text/markdown",
    )
    with conn.cursor() as cursor:
        return upsert_source(
            cursor,
            raw_document_id=raw_id,
            source_name=site.source_name,
            external_id=article.news_id,
            is_official=False,
            link=article.url,
            publisher=site.publisher,
            published_at=article.published,
            summary=article.title,
            meta={
                "section": article.section,
                "keywords": article.keywords,
                "author": article.author,
                "description": article.description,
                "published": article.published_text,
                "website": site.website,
            },
        )


def _stored_ids(conn: psycopg.Connection, site: Site) -> set[str]:
    with conn.cursor() as cursor:
        cursor.execute(
            "SELECT s.external_id FROM source s JOIN raw_document r ON r.id = s.raw_document_id WHERE r.source_name = %s",
            (site.source_name,),
        )
        return {row[0] for row in cursor.fetchall()}


class Refused(Exception):
    """The site is refusing requests (429 Too Many Requests, 403): stop the run instead of pressing on."""


def get(client: HttpClient, source_name: str, url: str) -> httpx.Response:
    """Fetch a sitemap or article, stopping the site run on a refusal."""
    response = client.get(url)
    if response.status_code in (403, 429):
        raise Refused(f"{source_name}: {response.status_code} for {url}")
    return response


def _fetch(client: HttpClient, site: Site, news_id: str) -> Article | None:
    url = site.article_url.format(id=news_id)
    response = get(client, site.source_name, url)
    # A removed story redirects to a listing; only the article's own URL is a story.
    if response.status_code != 200 or str(response.url).rstrip("/") != url.rstrip("/"):
        return None
    return site.parse(response.content, news_id)


def crawl(
    conn: psycopg.Connection, client: HttpClient, site: Site, *, since: date | None = None, limit: int | None = None
) -> dict[str, int]:
    """Store new stories from the site's sitemaps, or with ``since`` walk IDs back to that date.

    ``limit`` caps how many stories are stored. When the site answers 429 or 403 the run stops at once
    (``refused`` = 1 in the counts) and keeps what it stored; run it again later to continue.
    ``site.delay`` adds a pause after each article request, on top of the client's one per second.
    """

    counts = {"refused": 0, "stored": 0, "skipped_existing": 0, "other_section": 0, "other_language": 0, "missing": 0, "fetched": 0}
    stored = _stored_ids(conn, site)
    try:
        newest = site.list_ids(client)
    except Refused as error:
        logger.warning("%s; stopping, run again later", error)
        counts["refused"] = 1
        return counts
    if not newest:
        raise RuntimeError(f"no article IDs in the {site.source_name} sitemaps")

    def candidates() -> Iterator[int]:
        if since is None:
            yield from newest
        else:
            yield from range(newest[0], 0, -1)

    past_since = 0
    for news_id in candidates():
        if limit is not None and counts["stored"] >= limit:
            break
        key = str(news_id)
        if key in stored:
            counts["skipped_existing"] += 1
            continue
        try:
            article = _fetch(client, site, key)
        except Refused as error:
            logger.warning("%s; stopping, run again later", error)
            counts["refused"] = 1
            break
        counts["fetched"] += 1
        if site.delay:
            time.sleep(site.delay)
        if article is None:
            counts["missing"] += 1
            continue
        if since is not None:
            if article.published < since:
                past_since += 1
                if past_since >= BACKFILL_PAST_SINCE:
                    break
                continue
            past_since = 0
        if article.section not in site.sections:
            counts["other_section"] += 1
            continue
        # Cards are written in Chinese from Chinese stories; 公視 also publishes in other languages.
        if article.language and not article.language.lower().startswith("zh"):
            counts["other_language"] += 1
            continue
        if not article.body:
            counts["missing"] += 1
            logger.warning("no body text in %s", article.url)
            continue
        _, created = store(conn, site, article)
        stored.add(key)
        if created:
            counts["stored"] += 1
            if counts["stored"] % COMMIT_EVERY == 0:
                conn.commit()
    return counts
