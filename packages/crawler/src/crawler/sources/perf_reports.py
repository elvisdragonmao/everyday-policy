"""施政績效報告 (agency performance reports) loader — report PDFs.

Each 機關施政績效報告 is a PDF behind a ``dl-<n>-<hash>.html`` download wrapper on the agency site;
the wrapper redirects to the file, which our client follows and gets as ``application/pdf``. The
PDF's text is extracted (pdf.extract_text) and stored as one ``source`` (``external_id`` = the
agency + download number). Per the policy-row rule a report is a source, not a policy: the numbers
inside it are pulled out and attached to policies by the Gemma statistic-extraction stage, which
also enforces the verbatim-quote check — this loader only lands the text.

``REPORTS`` is a small curated set; more are added by dropping a title + download URL in here. A
moved file fails soft (http.py logs the non-200) and is fixed by refreshing the URL.
"""

from __future__ import annotations

from dataclasses import dataclass

import psycopg

from crawler import pdf
from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

SOURCE_NAME = "施政績效報告"


@dataclass(frozen=True)
class Report:
    external_id: str
    title: str
    publisher: str
    url: str


REPORTS: list[Report] = [
    Report(
        external_id="mohw-99919",
        title="衛生福利部114年度施政績效報告",
        publisher="衛生福利部",
        url="https://www.mohw.gov.tw/dl-99919-427a0bce-e713-46dd-8feb-a457e0dc1402.html",
    ),
    Report(
        external_id="mohw-94261",
        title="衛生福利部113年度施政績效報告",
        publisher="衛生福利部",
        url="https://www.mohw.gov.tw/dl-94261-40530c66-7d51-40b1-88eb-274f1a08bcdd.html",
    ),
]


def fetch(client: HttpClient, conn: psycopg.Connection, report: Report) -> int | None:
    """Download a report PDF, extract its text, and save it as a raw_document. None if non-200."""

    response = client.get(report.url)
    if response.status_code != 200:
        return None
    return save_raw_document(
        conn,
        url=report.url,
        source_name=SOURCE_NAME,
        raw_text=pdf.extract_text(response.content),
        mime="application/pdf",
    )


def _upsert_source(cursor: psycopg.Cursor, raw_document_id: int, report: Report) -> tuple[int, bool]:
    cursor.execute("SELECT id FROM source WHERE raw_document_id = %s", (raw_document_id,))
    row = cursor.fetchone()
    if row is not None:
        return (row[0], False)
    cursor.execute(
        """
        INSERT INTO source (raw_document_id, is_official, link, publisher, summary, external_id)
        VALUES (%s, true, %s, %s, %s, %s)
        RETURNING id
        """,
        (raw_document_id, report.url, report.publisher, report.title, report.external_id),
    )
    return (cursor.fetchone()[0], True)


def load(conn: psycopg.Connection, raw_document_id: int, report: Report) -> dict[str, int]:
    """Create the report's source row. Idempotent (one source per stored PDF)."""

    with conn.cursor() as cursor:
        _source_id, created = _upsert_source(cursor, raw_document_id, report)
    return {"sources": int(created)}


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    sources = 0
    for report in REPORTS:
        raw_document_id = fetch(client, conn, report)
        if raw_document_id is None:
            continue
        sources += load(conn, raw_document_id, report)["sources"]
    return {"reports": len(REPORTS), "sources": sources}


base.register("perf-reports", run)
