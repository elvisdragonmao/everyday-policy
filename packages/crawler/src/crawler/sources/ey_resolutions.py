"""行政院院會決議／議案 — open-data dataset 40 (爬公共政策, source A3).

Cabinet-meeting resolutions and agenda items. These are not policies of their own (so no ``policy``
row); each record becomes a ``source`` (the resolution, body inline in ``內容``) plus one dated
``policy_event`` (stage 院會決議, date = 上版日期) anchored to that source. Attached official reports
(``相關檔案`` /File/{ID} PDFs) are kept in ``source.meta`` for a later pass to fetch; the inline body
is enough to store and chunk the resolution itself.
"""

from __future__ import annotations

import psycopg

from crawler import clean, entities
from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base, ey_opendata

DATASET = "40"
SOURCE_NAME = "行政院院會決議"
STAGE = "院會決議"

# Open these to see the data source:
WEBSITE_URL = "https://www.ey.gov.tw/Page/B572E2F7D8DF5CE1"  # 院會議案 page on ey.gov.tw (human view)
LIST_URL = "https://www.ey.gov.tw/NewOpenData/json/40"  # the open-data API for it (~500 records)
EXAMPLE_URL = "https://www.ey.gov.tw/Page/448DE008087A1971/4985a175-7eee-4607-a673-16ee961b592d"  # one 議案
EXAMPLE_ATTACHMENT = "https://www.ey.gov.tw/File/4B6B270F78E03701"  # a 相關檔案 report download


def load(conn: psycopg.Connection, record: dict) -> dict[str, int]:
    """Create the source and its 院會決議 event from one dataset-40 record."""

    title = ey_opendata.clean(record.get("標題"))
    if not title:
        return {"sources": 0, "events": 0}
    body = clean.enumerated_markdown(ey_opendata.clean(record.get("內容")))
    page_url = (record.get("來源網址") or "").strip()
    published_at = ey_opendata.parse_roc(record.get("上版日期"))
    attachments = ey_opendata.comma_list(record.get("相關檔案"))
    related = ey_opendata.comma_list(record.get("相關連結"))

    raw_document_id = save_raw_document(
        conn,
        url=page_url or ey_opendata.data_url(DATASET),
        source_name=SOURCE_NAME,
        raw_text=body or title,
        mime="text/markdown",
    )
    meta: dict[str, object] = {}
    if attachments:
        meta["attachments"] = attachments
    if related:
        meta["related_links"] = related
    with conn.cursor() as cur:
        source_id, source_created = entities.upsert_source(
            cur,
            raw_document_id=raw_document_id,
            source_name=SOURCE_NAME,
            external_id=page_url or None,
            link=page_url or None,
            publisher=ey_opendata.AGENCY,
            published_at=published_at,
            summary=title,
            meta=meta or None,
        )
        _event_id, event_created = entities.insert_policy_event(
            cur, stage=STAGE, date=published_at, source_id=source_id
        )
    return {"sources": int(source_created), "events": int(event_created)}


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    _url, records = ey_opendata.fetch_records(client, DATASET)
    totals = {"sources": 0, "events": 0}
    for record in records:
        counts = load(conn, record)
        for key in totals:
            totals[key] += counts[key]
    return {"records": len(records), **totals}


base.register("ey-resolutions", run)
