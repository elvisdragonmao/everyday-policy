"""行政院公報 (Executive Yuan Gazette) daily loader.

Source: the daily open-data ZIP at gazette.nat.gov.tw. A ZIP for publish date 民國115年11月27日 is
named ``115-11-27.zip`` and unzips to a ``115-11-27/`` folder holding one ``115-11-27.xml`` plus
one PDF per notice (named by MetaId). The XML is UTF-8, rooted at ``<Gazette>``, with one
``<Record>`` per notice. Record tags (verbatim from the site's field description)::

    MetaId Doc_Style_LName Doc_Style_SName Chapter PubGov PubGovName UndertakeGov Officer_name
    Date_Created GazetteId Date_Published Comment_Deadline Comment_Days Title TitleEnglish
    ThemeSubject Keyword Eng_Keyword Explain Category Cake Service GazetteHTML HTMLContent

Dates are ROC (中華民國…年…月…日). Date_Published / Comment_Deadline / Comment_Days appear only on
法規命令草案預告 (draft pre-announcements); final orders carry only Date_Created.

Each Record becomes one raw_document (the full record is kept as raw_json so nothing is lost),
one source (with GazetteId as external_id), and its policy_event rows (發布, or 預告 + 預告截止)
anchored to that source. Law-linking later attaches a law_id/policy_id to those events.
"""

from __future__ import annotations

import io
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass, field
from datetime import date
from typing import Iterator

import psycopg

from crawler.dates import roc_to_date
from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

SOURCE_NAME = "行政院公報"


@dataclass
class GazetteRecord:
    meta_id: str
    title: str
    publisher: str | None
    published_at: date | None
    comment_deadline: date | None
    comment_days: int | None
    gazette_id: str | None
    gazette_html: str | None
    html_content: str | None
    is_draft_notice: bool
    raw: dict[str, str] = field(default_factory=dict)


def _parse_date(value: str | None) -> date | None:
    text = (value or "").strip()
    if not text:
        return None
    try:
        return roc_to_date(text)
    except ValueError:
        return None


def _parse_int(value: str | None) -> int | None:
    text = (value or "").strip()
    return int(text) if text.isdigit() else None


def read_zip(raw: bytes) -> bytes:
    """Return the XML index bytes from a daily 公報 ZIP (one .xml member)."""

    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        xml_names = [name for name in archive.namelist() if name.lower().endswith(".xml")]
        if not xml_names:
            raise ValueError("no XML member in the 公報 zip")
        return archive.read(xml_names[0])


def parse_records(xml_bytes: bytes) -> Iterator[GazetteRecord]:
    """Yield one GazetteRecord per <Record> in a daily 公報 XML document."""

    root = ET.fromstring(xml_bytes)
    for record in root.iter("Record"):
        fields = {child.tag: (child.text or "").strip() for child in record}
        published_at = _parse_date(fields.get("Date_Published")) or _parse_date(
            fields.get("Date_Created")
        )
        comment_deadline = _parse_date(fields.get("Comment_Deadline"))
        yield GazetteRecord(
            meta_id=fields.get("MetaId", ""),
            title=fields.get("Title", ""),
            publisher=fields.get("PubGovName") or fields.get("PubGov") or None,
            published_at=published_at,
            comment_deadline=comment_deadline,
            comment_days=_parse_int(fields.get("Comment_Days")),
            gazette_id=fields.get("GazetteId") or None,
            gazette_html=fields.get("GazetteHTML") or None,
            html_content=fields.get("HTMLContent") or None,
            is_draft_notice=comment_deadline is not None,
            raw=fields,
        )


def fetch(client: HttpClient, zip_url: str) -> bytes:
    """Download a daily 公報 ZIP and return the XML index bytes.

    Note: resolving the daily download URL from gazette.nat.gov.tw needs the site's file-token
    flow and is a follow-up; pass a known ZIP URL (or use a local file via the CLI) for now.
    """

    response = client.get(zip_url)
    response.raise_for_status()
    return read_zip(response.content)


def _event_rows(record: GazetteRecord) -> list[tuple[str, date | None]]:
    """The policy_event (stage, date) rows a notice implies.

    A draft pre-announcement yields 預告 (on the publish date) and 預告截止 (the comment
    deadline); a final order yields a single 發布 on the publish date.
    """

    if record.is_draft_notice:
        rows = [("預告", record.published_at)]
        if record.comment_deadline is not None:
            rows.append(("預告截止", record.comment_deadline))
        return rows
    return [("發布", record.published_at)]


def _insert_source_with_events(
    cursor: psycopg.Cursor, raw_document_id: int, record: GazetteRecord
) -> tuple[bool, int]:
    """Insert one source and its policy_event rows; (False, 0) if the source already exists."""

    cursor.execute("SELECT 1 FROM source WHERE raw_document_id = %s", (raw_document_id,))
    if cursor.fetchone() is not None:
        return (False, 0)

    cursor.execute(
        """
        INSERT INTO source
            (raw_document_id, is_official, link, publisher, published_at, summary, external_id)
        VALUES (%s, true, %s, %s, %s, %s, %s)
        RETURNING id
        """,
        (
            raw_document_id,
            record.gazette_html,
            record.publisher,
            record.published_at,
            record.title,
            record.gazette_id,
        ),
    )
    source_id = cursor.fetchone()[0]

    # Anchor the events on the source; law-linking fills in law_id/policy_id later.
    events = _event_rows(record)
    for stage, when in events:
        cursor.execute(
            "INSERT INTO policy_event (source_id, stage, date) VALUES (%s, %s, %s)",
            (source_id, stage, when),
        )
    return (True, len(events))


def load(conn: psycopg.Connection, xml_bytes: bytes) -> dict[str, int]:
    """Save each record as a raw_document, a source, and its policy_event rows. Returns counts."""

    records = 0
    sources = 0
    events = 0
    with conn.cursor() as cursor:
        for record in parse_records(xml_bytes):
            url = record.gazette_html or f"gazette://{record.meta_id}"
            raw_document_id = save_raw_document(
                conn,
                url=url,
                source_name=SOURCE_NAME,
                raw_json=record.raw,
                raw_text=record.html_content,
                mime="application/xml",
            )
            records += 1
            inserted, event_count = _insert_source_with_events(cursor, raw_document_id, record)
            if inserted:
                sources += 1
                events += event_count
    return {"records": records, "sources": sources, "events": events}


def run(conn: psycopg.Connection, client: HttpClient, *, file: str | None = None, **_opts: object) -> dict[str, int]:
    """File-based: load a daily 公報 ZIP given as ``file`` (the shared HTTP client is unused)."""

    from pathlib import Path

    if not file:
        raise ValueError("source 'gazette' needs file=<daily ZIP>")
    return load(conn, read_zip(Path(file).read_bytes()))


base.register("gazette", run)
