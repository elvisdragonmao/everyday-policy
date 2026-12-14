"""救濟管道清單 — the curated remedies behind the back of a 人生慘局卡 (crisis card).

The policies other sources load are broad programmes (施政計畫, 重要政策). A crisis card needs the
practical remedies a person can use after something went wrong: a consumer complaint, labour
mediation, unemployment benefit, the compulsory-insurance compensation fund. These are few and
stable, so they are kept by hand in ``crawler/data/remedies.json`` instead of being crawled.

Each entry becomes a ``policy`` (``measure_type = '救濟管道'``, region 全國) with its ``policy_law``
links to the exact articles it rests on (``found_by = 'manual'``), so ``get_policy_evidence`` hands the
card writer the article text, which is what a card cites. How to use it (``channel``), the life domains
it serves and the date it was checked go in ``policy_remedy``. The entry's summary fills
``policy.short_summary`` while it is empty or still the catalog's previous text, so an edit to the file
shows up but a generated summary is never overwritten.

Every law and article must exist in the database (load ``moj-law`` first); a missing one stops the run
before anything is written, since a remedy that cites nothing must not reach a card. ``url`` holds only
official pages that were opened and checked; ``null`` when none could be.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import date
from pathlib import Path

import psycopg

from crawler.entities import upsert_policy
from crawler.http import HttpClient
from crawler.sources import base

# Open these to see the data source:
WEBSITE_URL = "https://law.moj.gov.tw/"  # the articles every remedy cites
LIST_URL = "packages/crawler/src/crawler/data/remedies.json"  # the curated catalog
EXAMPLE_URL = "https://appeal.cpc.ey.gov.tw/"  # one remedy's official channel

CATALOG = Path(__file__).resolve().parent.parent / "data" / "remedies.json"
# get_policy_evidence hands the model at most this many articles per law (limits.lawArticles in
# apps/api/src/features/policies/generate.ts); more would be cut off without notice.
MAX_ARTICLES_PER_LAW = 3
MEASURE_TYPE = "救濟管道"
REGION = "全國"
LIFE_DOMAINS = frozenset(
    {
        "職場勞動",
        "居住租屋",
        "消費購物",
        "醫療健康",
        "教育校園",
        "交通運輸",
        "家庭照顧",
        "數位網路",
        "環境生活",
        "人身與平等權益",
        "旅遊休閒",
        "公共服務",
    }
)


@dataclass(frozen=True)
class LawRef:
    name: str
    articles: tuple[str, ...]


@dataclass(frozen=True)
class Remedy:
    name: str
    agency: str
    summary: str
    channel: str
    url: str | None
    domains: tuple[str, ...]
    laws: tuple[LawRef, ...]


def load_catalog(path: Path = CATALOG) -> tuple[date, list[Remedy]]:
    """Read and check the catalog file. Raises ValueError naming the first bad entry."""

    data = json.loads(path.read_text(encoding="utf-8"))
    checked_on = date.fromisoformat(data["checked_on"])
    remedies: list[Remedy] = []
    names: set[str] = set()
    for item in data["remedies"]:
        name = item.get("name", "").strip()
        problems = []
        if not name or name in names:
            problems.append("missing or duplicate name")
        for key in ("agency", "summary", "channel"):
            if not str(item.get(key) or "").strip():
                problems.append(f"no {key}")
        url = item.get("url")
        if url is not None and not str(url).startswith("https://"):
            problems.append("url must be https or null")
        domains = tuple(item.get("domains") or ())
        if not domains or not set(domains) <= LIFE_DOMAINS:
            problems.append(f"domains must be among the life domains: {sorted(set(domains) - LIFE_DOMAINS)}")
        laws = tuple(LawRef(law["name"], tuple(law["articles"])) for law in item.get("laws") or ())
        if not laws or any(not law.articles for law in laws):
            problems.append("every remedy needs at least one law with articles")
        if any(len(law.articles) > MAX_ARTICLES_PER_LAW for law in laws):
            problems.append(f"at most {MAX_ARTICLES_PER_LAW} articles per law")
        if problems:
            raise ValueError(f"remedies.json {name or '(unnamed)'}: {'; '.join(problems)}")
        names.add(name)
        remedies.append(Remedy(name, item["agency"].strip(), item["summary"].strip(), item["channel"].strip(), url, domains, laws))
    return checked_on, remedies


def _resolve_laws(cursor: psycopg.Cursor, remedies: list[Remedy]) -> dict[str, int]:
    """law name → id for every cited law, after checking each cited article exists."""

    missing: list[str] = []
    law_ids: dict[str, int] = {}
    for law in {law for remedy in remedies for law in remedy.laws}:
        cursor.execute("SELECT id FROM law WHERE name = %s AND NOT abandoned ORDER BY id LIMIT 1", (law.name,))
        row = cursor.fetchone()
        if row is None:
            missing.append(law.name)
            continue
        law_ids[law.name] = row[0]
        cursor.execute(
            "SELECT article_no FROM law_article WHERE law_id = %s AND article_no = ANY(%s)", (row[0], list(law.articles))
        )
        found = {article for (article,) in cursor.fetchall()}
        missing.extend(f"{law.name} 第 {article} 條" for article in law.articles if article not in found)
    if missing:
        raise RuntimeError("remedies cite laws or articles that are not in the database (run moj-law first): " + "、".join(sorted(missing)))
    return law_ids


@base.source("remedies")
def run(conn: psycopg.Connection, client: HttpClient, *, file: str | None = None, **_opts: object) -> dict[str, int]:
    """Load the catalog: one policy per remedy, its article links and its channel. Safe to rerun."""

    checked_on, remedies = load_catalog(Path(file) if file else CATALOG)
    counts = {"remedies": len(remedies), "created": 0, "law_links": 0}
    with conn.cursor() as cursor:
        law_ids = _resolve_laws(cursor, remedies)
        for remedy in remedies:
            policy_id, created = upsert_policy(
                cursor, name=remedy.name, region=REGION, agency=remedy.agency, measure_type=MEASURE_TYPE, url=remedy.url
            )
            counts["created"] += int(created)
            # The catalog's summary replaces only an empty one or the catalog's own previous text.
            cursor.execute(
                """
                UPDATE policy SET agency = %s, measure_type = %s, url = %s,
                    short_summary = CASE
                        WHEN short_summary IS NULL OR short_summary = (SELECT summary FROM policy_remedy WHERE policy_id = %s)
                        THEN %s ELSE short_summary END
                WHERE id = %s
                """,
                (remedy.agency, MEASURE_TYPE, remedy.url, policy_id, remedy.summary, policy_id),
            )
            cursor.execute(
                """
                INSERT INTO policy_remedy (policy_id, summary, channel, domains, checked_on)
                VALUES (%s, %s, %s, %s, %s)
                ON CONFLICT (policy_id) DO UPDATE
                SET summary = EXCLUDED.summary, channel = EXCLUDED.channel, domains = EXCLUDED.domains, checked_on = EXCLUDED.checked_on
                """,
                (policy_id, remedy.summary, remedy.channel, list(remedy.domains), checked_on),
            )
            for law in remedy.laws:
                cursor.execute(
                    """
                    INSERT INTO policy_law (policy_id, law_id, relation, found_by, articles)
                    VALUES (%s, %s, 'reference', 'manual', %s)
                    ON CONFLICT (policy_id, law_id, relation) DO UPDATE SET articles = EXCLUDED.articles, found_by = 'manual'
                    """,
                    (policy_id, law_ids[law.name], list(law.articles)),
                )
                counts["law_links"] += 1
    return counts
