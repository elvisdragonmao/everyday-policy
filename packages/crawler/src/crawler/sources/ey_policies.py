"""行政院重要政策 (Executive Yuan key policies) loader — the policy-listing crawler.

Source: the server-rendered listing at ey.gov.tw. The homepage redirects, but
``/Page/2124AB8A95F79A75`` returns the full 重要政策 list as HTML. Each item is an anchor to a
detail page ``/Page/<section>/<uuid>`` carrying the clean policy name in its ``title`` attribute::

    <a href="/Page/5A8.../4354a1cb-..." title="《食品安全衛生管理法》修正—強化食安管理 守護全民健康">
      <div class="title2">《食品安全衛生管理法》…</div><p>一、 前言 …</p></a>

This is the plan's **policy-listing source**: unlike 公報 notices or bills, each item here *is* a
policy, so it mints a ``policy`` row (the policy-row rule). The item's detail page is stored as the
policy's first ``source`` (``external_id`` = the detail UUID, stable across title edits) and linked
by ``policy_source``. Several titles name a law (《食品安全衛生管理法》, 《國民運動法》, 《危老條例》),
so the keyword linker then connects the policy to that law; richer keywords, summaries and a
measure_type come from later stages.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

import psycopg

from crawler.html import extract_text
from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

BASE = "https://www.ey.gov.tw"
LISTING_URL = f"{BASE}/Page/2124AB8A95F79A75"
SOURCE_NAME = "行政院重要政策"
AGENCY = "行政院"
REGION = "全國"

# A detail page: /Page/<16 hex section>/<uuid>. The uuid is the item's stable id.
_ITEM = re.compile(r"/Page/[0-9A-Fa-f]{16}/([0-9a-fA-F-]{36})")


@dataclass(frozen=True)
class PolicyItem:
    name: str
    detail_url: str
    external_id: str  # the detail page's UUID


def _absolute(href: str) -> str:
    return href if href.startswith("http") else BASE + href


def parse_listing(html: str | bytes) -> list[PolicyItem]:
    """Extract one PolicyItem per 重要政策 entry in the listing HTML (deduped by UUID)."""

    from bs4 import BeautifulSoup

    soup = BeautifulSoup(html, "lxml")
    items: list[PolicyItem] = []
    seen: set[str] = set()
    for anchor in soup.find_all("a", href=True):
        match = _ITEM.search(anchor["href"])
        if match is None:
            continue
        uuid = match.group(1).lower()
        if uuid in seen:
            continue
        name = (anchor.get("title") or "").strip()
        if not name:
            node = anchor.select_one(".title2")
            name = (node.get_text(strip=True) if node else "").strip()
        if not name:
            continue
        seen.add(uuid)
        items.append(PolicyItem(name=name, detail_url=_absolute(anchor["href"]), external_id=uuid))
    return items


def fetch_listing(client: HttpClient) -> list[PolicyItem]:
    """Download the 重要政策 listing and return its items."""

    response = client.get(LISTING_URL)
    response.raise_for_status()
    return parse_listing(response.text)


def fetch_detail_text(client: HttpClient, item: PolicyItem) -> str | None:
    """Return a detail page's visible text, or None if it did not come back 200."""

    response = client.get(item.detail_url)
    if response.status_code != 200:
        return None
    return extract_text(response.text)


def _upsert_policy(cursor: psycopg.Cursor, item: PolicyItem) -> tuple[int, bool]:
    cursor.execute("SELECT id FROM policy WHERE name = %s AND region = %s", (item.name, REGION))
    row = cursor.fetchone()
    if row is not None:
        return (row[0], False)
    cursor.execute(
        "INSERT INTO policy (name, agency, region, url) VALUES (%s, %s, %s, %s) RETURNING id",
        (item.name, AGENCY, REGION, item.detail_url),
    )
    return (cursor.fetchone()[0], True)


def _upsert_source(cursor: psycopg.Cursor, raw_document_id: int, item: PolicyItem) -> tuple[int, bool]:
    # Scope by source_name so the UUID can never collide with another source's external_id.
    cursor.execute(
        """
        SELECT s.id FROM source s
        JOIN raw_document r ON r.id = s.raw_document_id
        WHERE s.external_id = %s AND r.source_name = %s
        """,
        (item.external_id, SOURCE_NAME),
    )
    row = cursor.fetchone()
    if row is not None:
        return (row[0], False)
    cursor.execute(
        """
        INSERT INTO source (raw_document_id, is_official, link, publisher, summary, external_id)
        VALUES (%s, true, %s, %s, %s, %s)
        RETURNING id
        """,
        (raw_document_id, item.detail_url, AGENCY, item.name, item.external_id),
    )
    return (cursor.fetchone()[0], True)


def load(conn: psycopg.Connection, item: PolicyItem, detail_text: str) -> dict[str, int]:
    """Create the policy, its detail-page source, and the policy_source link. Idempotent."""

    raw_document_id = save_raw_document(
        conn,
        url=item.detail_url,
        source_name=SOURCE_NAME,
        raw_text=detail_text,
        mime="text/html",
    )
    with conn.cursor() as cursor:
        policy_id, policy_created = _upsert_policy(cursor, item)
        source_id, source_created = _upsert_source(cursor, raw_document_id, item)
        cursor.execute(
            """
            INSERT INTO policy_source (policy_id, source_id, found_by)
            VALUES (%s, %s, 'manual')
            ON CONFLICT (policy_id, source_id) DO NOTHING
            RETURNING id
            """,
            (policy_id, source_id),
        )
        linked = cursor.fetchone() is not None
    return {
        "policies": int(policy_created),
        "sources": int(source_created),
        "links": int(linked),
    }


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    totals = {"policies": 0, "sources": 0, "links": 0}
    items = fetch_listing(client)
    for item in items:
        detail = fetch_detail_text(client, item)
        if detail is None:
            continue
        counts = load(conn, item, detail)
        for key in totals:
            totals[key] += counts[key]
    return {"items": len(items), **totals}


base.register("ey-policies", run)
