"""NHI (健保署) per-agency source — the reference tier-B parser (see docs/crawler-architecture.md).

An agency organizes a policy as a hub (健保署 › 重要政策 › 二代健保) whose 法案內容 child
(``全民健保法相關法規``) is a **curated, authoritative list of the governing laws** — and each law is
linked to 全國法規資料庫 by its canonical **PCode** (``?PCode=L0060001`` = 全民健康保險法). That gives
us the policy→law edges straight from the regulator, joined on ``law.moj_pcode`` rather than guessed
from prose. This is the link quality neither the keyword linker (footer noise) nor embedding
similarity (fuzzy) can match.

What this loader does, idempotently by policy name so it enriches the pilot rather than duplicating
it: stores the hub page as a ``source`` for the policy's description, and harvests the 相關法規 page
into ``policy_law`` rows (joined by PCode). Laws not in our ``law`` table (e.g. 辦法, if the 命令 ZIP
was not loaded) are skipped, not invented.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

import psycopg

from crawler.html import extract_text
from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

_PCODE = re.compile(r"PCode=([A-Za-z0-9]+)")
_LEADING_INDEX = re.compile(r"^\s*\d+\.\s*")  # "1.全民健康保險法" -> "全民健康保險法"


@dataclass(frozen=True)
class AgencyPolicy:
    name: str
    agency: str
    region: str
    measure_type: str
    hub_url: str  # the policy hub page (description -> a source)
    laws_url: str  # the 法案內容 / 相關法規 page (authoritative law list)
    publisher: str
    plain_keywords: list[str] = field(default_factory=list)


# Curated anchor for the 二代健保 pilot. One AgencyPolicy per agency policy; the shape generalizes
# to other 健保署 (and, later, other agency) policies by adding entries.
NHI_POLICY = AgencyPolicy(
    name="二代健保補充保險費",
    agency="衛生福利部中央健康保險署",
    region="全國",
    measure_type="社會保險",
    hub_url="https://www.nhi.gov.tw/ch/np-3144-1.html",
    laws_url="https://www.nhi.gov.tw/ch/cp-1376-49582-3071-1.html",
    publisher="衛生福利部中央健康保險署",
    plain_keywords=["二代健保", "補充保險費", "補充保費", "健保"],
)


def law_links(html: str) -> list[tuple[str, str]]:
    """(moj_pcode, law_name) for each 全國法規 link on a 相關法規 page, de-duplicated by PCode, in order.

    Parses the raw HTML's anchors directly: a law on this page is any link carrying a ``PCode=`` — a
    canonical id, so we never fall back to fuzzy name matching. The displayed name keeps its original
    form minus the leading list index ("1."). A link with no PCode (navigation, 回首頁) is ignored.
    """

    from bs4 import BeautifulSoup

    soup = BeautifulSoup(html, "lxml")
    found: dict[str, str] = {}
    for anchor in soup.find_all("a", href=True):
        match = _PCODE.search(anchor["href"])
        if not match:
            continue
        pcode = match.group(1).upper()
        name = _LEADING_INDEX.sub("", anchor.get_text(strip=True))
        found.setdefault(pcode, name)  # first occurrence wins; dedupe the per-section repeats
    return list(found.items())


def _upsert_policy(cursor: psycopg.Cursor, policy: AgencyPolicy) -> tuple[int, int]:
    """Find the policy by name or create it. Returns (policy_id, created) where created is 0 or 1."""

    cursor.execute("SELECT id FROM policy WHERE name = %s", (policy.name,))
    row = cursor.fetchone()
    if row is not None:
        return row[0], 0
    cursor.execute(
        """
        INSERT INTO policy (name, agency, region, measure_type, plain_keywords, url)
        VALUES (%s, %s, %s, %s, %s, %s) RETURNING id
        """,
        (
            policy.name,
            policy.agency,
            policy.region,
            policy.measure_type,
            policy.plain_keywords,
            policy.hub_url,
        ),
    )
    return cursor.fetchone()[0], 1


def _link_laws(cursor: psycopg.Cursor, policy_id: int, laws_html: str) -> int:
    """Write authoritative policy_law edges from the 相關法規 list, joined by PCode. Returns new links.

    found_by='keyword' with score=1.0 marks these as high-confidence, authoritative links (the
    agency curated the list; we only matched canonical PCodes). A dedicated found_by='official' is
    the open question in docs/crawler-architecture.md.
    """

    links = 0
    for pcode, _name in law_links(laws_html):
        cursor.execute("SELECT id FROM law WHERE moj_pcode = %s", (pcode,))
        law = cursor.fetchone()
        if law is None:
            continue  # the law is not in our corpus (e.g. a 辦法 with the 命令 ZIP unloaded) — skip
        cursor.execute(
            """
            INSERT INTO policy_law (policy_id, law_id, relation, found_by, score)
            VALUES (%s, %s, 'reference', 'keyword', 1.0)
            ON CONFLICT (policy_id, law_id, relation) DO NOTHING
            RETURNING id
            """,
            (policy_id, law[0]),
        )
        if cursor.fetchone() is not None:
            links += 1
    return links


def load(
    conn: psycopg.Connection,
    policy: AgencyPolicy,
    laws_html: str,
    *,
    hub_raw_id: int | None = None,
) -> dict[str, int]:
    """Upsert the policy, optionally attach the hub as a source, and harvest policy_law.

    ``hub_raw_id`` is the stored hub page; when None (hub fetch failed) the policy and its law links
    are still written, just without a hub source.
    """

    with conn.cursor() as cursor:
        policy_id, created = _upsert_policy(cursor, policy)
        sources = 0
        if hub_raw_id is not None:
            cursor.execute(
                """
                INSERT INTO source (raw_document_id, is_official, link, publisher, summary)
                VALUES (%s, true, %s, %s, %s) RETURNING id
                """,
                (hub_raw_id, policy.hub_url, policy.publisher, f"{policy.name}（{policy.agency}）"),
            )
            source_id = cursor.fetchone()[0]
            cursor.execute(
                """
                INSERT INTO policy_source (policy_id, source_id, found_by)
                VALUES (%s, %s, 'manual') ON CONFLICT DO NOTHING
                """,
                (policy_id, source_id),
            )
            sources = 1
        linked = _link_laws(cursor, policy_id, laws_html)
    return {"policies": created, "sources": sources, "policy_law": linked}


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    """Fetch the NHI hub + its 相關法規 page and load the policy, its source and its law links."""

    laws = client.get(NHI_POLICY.laws_url)
    if laws.status_code != 200:
        return {"policies": 0, "sources": 0, "policy_law": 0}  # no law list → nothing to harvest
    save_raw_document(
        conn, url=NHI_POLICY.laws_url, source_name="nhi", raw_text=extract_text(laws.content)
    )

    hub_raw_id: int | None = None
    hub = client.get(NHI_POLICY.hub_url)
    if hub.status_code == 200:
        hub_raw_id = save_raw_document(
            conn, url=NHI_POLICY.hub_url, source_name="nhi", raw_text=extract_text(hub.content)
        )
    return load(conn, NHI_POLICY, laws.content.decode("utf-8", "replace"), hub_raw_id=hub_raw_id)


base.register("nhi", run)
