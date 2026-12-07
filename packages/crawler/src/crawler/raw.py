"""Storing the exact bytes we fetched.

Every source saves a raw_document before parsing; parsers read raw_document, never the network,
so a parser fix never needs a second download. An unchanged content_hash is skipped, which leaves
room for a future scheduled re-crawl.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

import psycopg
from psycopg.types.json import Jsonb


def content_hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def save_raw_document(
    conn: psycopg.Connection,
    *,
    url: str,
    source_name: str,
    raw_json: Any | None = None,
    raw_text: str | None = None,
    mime: str | None = None,
) -> int:
    """Insert one raw_document row and return its id.

    Pass either ``raw_json`` (stored as jsonb) or ``raw_text``. If a row with the same
    ``(url, content_hash)`` already exists, its id is returned and nothing is inserted.
    """

    if raw_json is not None:
        digest = content_hash(json.dumps(raw_json, sort_keys=True, ensure_ascii=False).encode("utf-8"))
    elif raw_text is not None:
        digest = content_hash(raw_text.encode("utf-8"))
    else:
        raise ValueError("save_raw_document needs raw_json or raw_text")

    with conn.cursor() as cur:
        cur.execute(
            "SELECT id FROM raw_document WHERE url = %s AND content_hash = %s",
            (url, digest),
        )
        existing = cur.fetchone()
        if existing is not None:
            return existing[0]

        cur.execute(
            """
            INSERT INTO raw_document (url, source_name, content_hash, mime, raw_json, raw_text)
            VALUES (%s, %s, %s, %s, %s, %s)
            RETURNING id
            """,
            (
                url,
                source_name,
                digest,
                mime,
                Jsonb(raw_json) if raw_json is not None else None,
                raw_text,
            ),
        )
        return cur.fetchone()[0]
