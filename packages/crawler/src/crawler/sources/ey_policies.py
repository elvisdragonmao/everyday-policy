"""行政院重要政策 — open-data dataset 34 (爬公共政策, source A2).

The JSON API carries the full policy body inline (``內容``), so no secondary fetch is needed — this
is the plan's preferred path over the HTML listing (B2). Each record *is* a policy (the policy-row
rule), so it mints a ``policy`` row; the record's canonical page (``來源網址``) is stored as the
policy's first ``source`` and linked by ``policy_source``. The body text is the raw_document so it
is chunked later; ``相關連結`` is kept in ``source.meta``.
"""

from __future__ import annotations

import psycopg

from crawler import clean, entities
from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base, ey_opendata

DATASET = "34"
SOURCE_NAME = "行政院重要政策"

# Open these to see the data source:
WEBSITE_URL = "https://www.ey.gov.tw/Page/2124AB8A95F79A75"  # 重要政策 page on ey.gov.tw (human view)
LIST_URL = "https://www.ey.gov.tw/NewOpenData/json/34"  # the open-data API for it (~344 records)
EXAMPLE_URL = "https://www.ey.gov.tw/Page/5A8A0CB5B41DA11E/be12aa24-b1b9-40dc-8432-1f549a23bf02"  # one policy


def load(conn: psycopg.Connection, record: dict) -> dict[str, int]:
    """Create the policy, its source and the policy_source link from one dataset-34 record."""

    title = ey_opendata.clean(record.get("標題"))
    if not title:
        return {"policies": 0, "sources": 0, "links": 0}
    body = clean.enumerated_markdown(ey_opendata.clean(record.get("內容")))
    page_url = (record.get("來源網址") or "").strip()
    related = ey_opendata.comma_list(record.get("相關連結"))

    raw_document_id = save_raw_document(
        conn,
        url=page_url or ey_opendata.data_url(DATASET),
        source_name=SOURCE_NAME,
        raw_text=body,
        mime="text/markdown",
    )
    with conn.cursor() as cur:
        policy_id, policy_created = entities.upsert_policy(
            cur, name=title, region=ey_opendata.REGION, agency=ey_opendata.AGENCY, url=page_url or None
        )
        source_id, source_created = entities.upsert_source(
            cur,
            raw_document_id=raw_document_id,
            source_name=SOURCE_NAME,
            external_id=page_url or None,
            link=page_url or None,
            publisher=ey_opendata.AGENCY,
            summary=title,
            meta={"related_links": related} if related else None,
        )
        linked = entities.link_policy_source(cur, policy_id, source_id)
    return {"policies": int(policy_created), "sources": int(source_created), "links": int(linked)}


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    _url, records = ey_opendata.fetch_records(client, DATASET)
    totals = {"policies": 0, "sources": 0, "links": 0}
    for record in records:
        counts = load(conn, record)
        for key in totals:
            totals[key] += counts[key]
    return {"records": len(records), **totals}


base.register("ey-policies", run)
