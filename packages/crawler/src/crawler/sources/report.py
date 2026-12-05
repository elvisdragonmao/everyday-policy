"""Shared: store one fetched report PDF as a source, with bold keywords.

A4 (ey-reports) and the 績效報告 sources (C1/C2/C3, D5) all turn a PDF into a ``source`` whose
raw_text is the extracted text, harvest bold runs into ``keyword`` (抓粗體), and optionally add a
dated ``policy_event``. Numbers in the prose are extracted later by the Gemma pipeline stage, not
here. This helper is not a registered source.
"""

from __future__ import annotations

from datetime import date

import psycopg

from crawler import entities, keywords, pdf
from crawler.raw import save_raw_document


def store_pdf(
    conn: psycopg.Connection,
    *,
    url: str,
    source_name: str,
    data: bytes,
    publisher: str,
    summary: str | None = None,
    published_at: date | None = None,
    external_id: str | None = None,
    stage: str | None = None,
    policy_id: int | None = None,
) -> dict[str, int]:
    """Store a report PDF as a source + its bold keywords, optionally a dated ``stage`` event and a
    ``policy_source`` link to ``policy_id``. Idempotent."""

    markdown = pdf.to_markdown(data)
    raw_document_id = save_raw_document(conn, url=url, source_name=source_name, raw_text=markdown, mime="text/markdown")
    with conn.cursor() as cur:
        source_id, source_created = entities.upsert_source(
            cur,
            raw_document_id=raw_document_id,
            source_name=source_name,
            external_id=external_id or url,
            link=url,
            publisher=publisher,
            published_at=published_at,
            summary=summary,
        )
        events = 0
        if stage is not None:
            _event_id, event_created = entities.insert_policy_event(
                cur, stage=stage, date=published_at, source_id=source_id
            )
            events = int(event_created)
        links = int(entities.link_policy_source(cur, policy_id, source_id)) if policy_id is not None else 0
        written = entities.save_keywords(cur, "source", source_id, keywords.from_pdf(data))
    return {"sources": int(source_created), "events": events, "links": links, "keywords": written}
