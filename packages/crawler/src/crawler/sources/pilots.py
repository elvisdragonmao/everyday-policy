"""Pilot policy loaders (二代健保補充保險費, 新竹先導公車).

The two pilots are the project's vertical slice: a hand-curated anchor for each, so the rest of
the pipeline (linking, chunking, search, page generation) has a real end-to-end subject to run
against before the broader crawlers exist.

Unlike the open-data loaders (全國法規, 公報), an agency's policy page has no machine-readable feed
and most official sites block automated fetches, so the *policy* facts here are curated by hand —
this is the "hand-written parser" the plan calls for. Each pilot declares its policy row plus the
official/secondary documents that describe it. ``fetch`` downloads those documents with the shared
browser-identity client and stores each as a raw_document; ``load`` creates the policy, a source
per stored document, and a ``policy_source`` link (``found_by='manual'`` — a human chose these).

This is also the only place a ``policy`` row is born from a curated list (the plan's policy-row
rule: 公報 notices, bills and reports become sources, not policies). Law links
(全民健康保險法 → the NHI pilot) are added later by the keyword linker, not here.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import psycopg

from crawler.html import extract_text
from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base


@dataclass(frozen=True)
class PilotSource:
    title: str
    link: str
    publisher: str
    is_official: bool


@dataclass(frozen=True)
class PilotPolicy:
    slug: str
    name: str
    agency: str
    region: str
    measure_type: str
    url: str
    plain_keywords: list[str] = field(default_factory=list)
    sources: list[PilotSource] = field(default_factory=list)


# Curated seed. A maintainer confirms each pilot's linked sources (Task 5 "done-when"); dead or
# moved links fail softly (http.py logs the non-200, fetch skips it) and are fixed here by hand.
PILOTS: dict[str, PilotPolicy] = {
    "nhi": PilotPolicy(
        slug="nhi",
        name="二代健保補充保險費",
        agency="衛生福利部中央健康保險署",
        region="全國",
        measure_type="社會保險",
        url="https://www.mohw.gov.tw/cp-2704-40240-1.html",
        plain_keywords=[
            "二代健保",
            "補充保險費",
            "補充保費",
            "健保",
            "獎金",
            "股利",
            "利息",
            "租金",
            "兼職所得",
        ],
        sources=[
            PilotSource(
                title="二代健保補充保險費（衛生福利部）",
                link="https://www.mohw.gov.tw/cp-2704-40240-1.html",
                publisher="衛生福利部",
                is_official=True,
            ),
        ],
    ),
    "hccg": PilotPolicy(
        slug="hccg",
        name="新竹先導公車",
        agency="新竹市政府",
        region="新竹市",
        measure_type="大眾運輸",
        url="https://n.yam.com/Article/20241212502448",
        plain_keywords=[
            "先導公車",
            "電動公車",
            "新竹",
            "大眾運輸",
            "通勤",
            "182路",
            "輕軌",
        ],
        sources=[
            PilotSource(
                title="新竹市全電動先導公車12/13正式營運（新竹市政府新聞稿）",
                link="https://n.yam.com/Article/20241212502448",
                publisher="蕃新聞（轉載新竹市政府新聞稿）",
                is_official=False,
            ),
            PilotSource(
                title="竹市「縣市先導公車計畫」過關 首條全電動公車路線明年開駛",
                link="https://www.storm.mg/article/4886260",
                publisher="風傳媒",
                is_official=False,
            ),
        ],
    ),
}


def fetch(client: HttpClient, conn: psycopg.Connection, pilot: PilotPolicy) -> dict[str, int]:
    """Download each curated source page and store it as a raw_document.

    Returns ``{link: raw_document_id}`` for the pages that came back 200; a page that does not
    (http.py has already logged it) is left out, and ``load`` simply skips its source.
    """

    stored: dict[str, int] = {}
    for source in pilot.sources:
        response = client.get(source.link)
        if response.status_code != 200:
            continue
        stored[source.link] = save_raw_document(
            conn,
            url=source.link,
            source_name=pilot.name,
            raw_text=extract_text(response.content),
            mime="text/html",
        )
    return stored


def _upsert_policy(cursor: psycopg.Cursor, pilot: PilotPolicy) -> tuple[int, bool]:
    """Find this pilot's policy row (by name + region) or create it; (id, created)."""

    cursor.execute(
        "SELECT id FROM policy WHERE name = %s AND region = %s",
        (pilot.name, pilot.region),
    )
    row = cursor.fetchone()
    if row is not None:
        return (row[0], False)

    cursor.execute(
        """
        INSERT INTO policy (name, agency, region, measure_type, plain_keywords, url)
        VALUES (%s, %s, %s, %s, %s, %s)
        RETURNING id
        """,
        (
            pilot.name,
            pilot.agency,
            pilot.region,
            pilot.measure_type,
            pilot.plain_keywords,
            pilot.url,
        ),
    )
    return (cursor.fetchone()[0], True)


def _upsert_source(
    cursor: psycopg.Cursor, raw_document_id: int, source: PilotSource
) -> tuple[int, bool]:
    """One source per stored document; (id, created)."""

    cursor.execute("SELECT id FROM source WHERE raw_document_id = %s", (raw_document_id,))
    row = cursor.fetchone()
    if row is not None:
        return (row[0], False)

    cursor.execute(
        """
        INSERT INTO source (raw_document_id, is_official, link, publisher, summary)
        VALUES (%s, %s, %s, %s, %s)
        RETURNING id
        """,
        (raw_document_id, source.is_official, source.link, source.publisher, source.title),
    )
    return (cursor.fetchone()[0], True)


def load(conn: psycopg.Connection, pilot: PilotPolicy, stored: dict[str, int]) -> dict[str, int]:
    """Create the policy, a source per stored document, and the policy_source links.

    Idempotent: re-running with the same documents adds nothing. ``stored`` maps a source's link
    to the raw_document id ``fetch`` saved; a source whose link is absent is skipped.
    """

    policies = 0
    sources = 0
    links = 0
    with conn.cursor() as cursor:
        policy_id, policy_created = _upsert_policy(cursor, pilot)
        if policy_created:
            policies = 1

        for source in pilot.sources:
            raw_document_id = stored.get(source.link)
            if raw_document_id is None:
                continue
            source_id, source_created = _upsert_source(cursor, raw_document_id, source)
            if source_created:
                sources += 1
            cursor.execute(
                """
                INSERT INTO policy_source (policy_id, source_id, found_by)
                VALUES (%s, %s, 'manual')
                ON CONFLICT (policy_id, source_id) DO NOTHING
                RETURNING id
                """,
                (policy_id, source_id),
            )
            if cursor.fetchone() is not None:
                links += 1

    return {"policies": policies, "sources": sources, "links": links}


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    totals = {"policies": 0, "sources": 0, "links": 0}
    for pilot in PILOTS.values():
        counts = load(conn, pilot, fetch(client, conn, pilot))
        for key in totals:
            totals[key] += counts[key]
    return totals


base.register("pilots", run)
