"""立法院 議案提案 (Legislative Yuan bill proposals) loader — open-data dataset 20.

Source: the term-filtered JSON feed at data.ly.gov.tw. One request returns every bill of a term::

    https://data.ly.gov.tw/odw/ID20Action.action?term=11&fileType=json
    {"dataList": [ { ...bill... }, ... ]}

Record fields used here (verbatim from the feed, English camelCase — there are no Chinese keys and
no date field):

    billNo       議案編號   (a 15-digit id, e.g. "202110002450000")
    billName     提案名稱   (the draft's title, e.g. "…條例第十四條之一…修正草案")
    billOrg      提案單位／委員  (e.g. "行政院" or "本院委員羅智強等20人")
    billStatus   議案狀態   (審查完畢 / 交付審查 / 撤案 / 排入院會 / 退回程序委員會 …)
    pdfUrl docUrl 關係文書   (the bill document; pdfUrl preferred, docUrl is the fallback)

Per the plan's policy-row rule, a bill is **not** a policy: each bill becomes one ``source``
(``external_id`` = billNo, for citing and cross-source dedup) and its current status becomes one
source-anchored ``policy_event`` (stage = billStatus, no date — the feed carries no history). The
link from a bill to the ``law`` it amends is added later by the keyword linker, not here.

The feed gives only the *current* status, so re-running updates that one status event in place
rather than appending a second — a bill has one progress row, kept current.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Iterator

import psycopg

from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

BILLS_JSON_URL = "https://data.ly.gov.tw/odw/ID20Action.action"
SOURCE_NAME = "立法院議案提案"
DEFAULT_TERM = "11"


@dataclass
class BillRecord:
    bill_no: str
    name: str
    org: str | None
    status: str | None
    link: str | None
    term: str
    session_period: str | None


def parse_bills(data: dict[str, Any]) -> Iterator[BillRecord]:
    """Yield one BillRecord per entry in a parsed dataset-20 document (billNo required)."""

    for bill in data.get("dataList", []):
        bill_no = (bill.get("billNo") or "").strip()
        if not bill_no:
            continue
        yield BillRecord(
            bill_no=bill_no,
            name=(bill.get("billName") or "").strip(),
            org=(bill.get("billOrg") or "").strip() or None,
            status=(bill.get("billStatus") or "").strip() or None,
            link=(bill.get("pdfUrl") or "").strip() or (bill.get("docUrl") or "").strip() or None,
            term=(bill.get("term") or "").strip(),
            session_period=(bill.get("sessionPeriod") or "").strip() or None,
        )


def fetch(
    client: HttpClient,
    conn: psycopg.Connection,
    *,
    term: str = DEFAULT_TERM,
    source_name: str = SOURCE_NAME,
) -> int:
    """Download one term's bills as JSON and save it as a raw_document. Returns its id."""

    url = f"{BILLS_JSON_URL}?term={term}&fileType=json"
    response = client.get(url)
    response.raise_for_status()
    data = json.loads(response.content.decode("utf-8-sig"))  # tolerate a BOM
    return save_raw_document(
        conn, url=url, source_name=source_name, raw_json=data, mime="application/json"
    )


def _upsert_source(cursor: psycopg.Cursor, raw_document_id: int, bill: BillRecord) -> tuple[int, bool]:
    """Find this bill's source by billNo (scoped to bill sources) or create it; (id, created)."""

    # Scope by source_name so a billNo can never collide with another source's external_id.
    cursor.execute(
        """
        SELECT s.id
        FROM source s
        JOIN raw_document r ON r.id = s.raw_document_id
        WHERE s.external_id = %s AND r.source_name = %s
        """,
        (bill.bill_no, SOURCE_NAME),
    )
    row = cursor.fetchone()
    if row is not None:
        cursor.execute(
            "UPDATE source SET raw_document_id = %s, link = %s, publisher = %s, summary = %s WHERE id = %s",
            (raw_document_id, bill.link, bill.org, bill.name, row[0]),
        )
        return (row[0], False)

    cursor.execute(
        """
        INSERT INTO source (raw_document_id, is_official, link, publisher, summary, external_id)
        VALUES (%s, true, %s, %s, %s, %s)
        RETURNING id
        """,
        (raw_document_id, bill.link, bill.org, bill.name, bill.bill_no),
    )
    return (cursor.fetchone()[0], True)


def _set_status_event(cursor: psycopg.Cursor, source_id: int, status: str | None) -> bool:
    """Keep exactly one status policy_event for this bill source. Returns True if one was inserted."""

    if not status:
        return False
    cursor.execute(
        "SELECT id, stage FROM policy_event WHERE source_id = %s AND date IS NULL",
        (source_id,),
    )
    row = cursor.fetchone()
    if row is None:
        cursor.execute(
            "INSERT INTO policy_event (source_id, stage) VALUES (%s, %s)",
            (source_id, status),
        )
        return True
    if row[1] != status:
        cursor.execute("UPDATE policy_event SET stage = %s WHERE id = %s", (status, row[0]))
    return False


def load(conn: psycopg.Connection, raw_document_id: int) -> dict[str, int]:
    """Read a saved dataset-20 raw_document and upsert its bills as sources + status events."""

    with conn.cursor() as cursor:
        cursor.execute("SELECT raw_json FROM raw_document WHERE id = %s", (raw_document_id,))
        row = cursor.fetchone()
    if row is None or row[0] is None:
        raise ValueError(f"raw_document {raw_document_id} has no raw_json")
    data = row[0]

    bills = 0
    sources = 0
    events = 0
    with conn.cursor() as cursor:
        for bill in parse_bills(data):
            bills += 1
            source_id, created = _upsert_source(cursor, raw_document_id, bill)
            if created:
                sources += 1
            if _set_status_event(cursor, source_id, bill.status):
                events += 1
    return {"bills": bills, "sources": sources, "events": events}


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    return load(conn, fetch(client, conn))


base.register("ly-bills", run)
