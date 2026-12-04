"""Shared helpers for the 行政院 open-data JSON datasets (ey.gov.tw).

Datasets 34/40/98 share one host pattern — a flat JSON array at
``https://www.ey.gov.tw/NewOpenData/json/{id}`` (also ``/xml/{id}``, ``/csv/{id}``) with no auth,
nesting or pagination. Fields are Chinese keys; several carry HTML entities and, in dataset 40,
stray markup, so values are decoded/sanitised here. Dates arrive as ROC ``115-11-27``.

This module is a helper only — it registers no source. ``ey_policies`` (34) and ``ey_resolutions``
(40) build on it.
"""

from __future__ import annotations

import html as _html
import re
from datetime import date

from crawler.dates import roc_to_date
from crawler.http import HttpClient

BASE = "https://www.ey.gov.tw"
AGENCY = "行政院"
REGION = "全國"

# A stray CSS rule seen at the start of some dataset-40 內容 values.
_CSS_JUNK = re.compile(r"^\s*#\w+\s*\{[^}]*\}\s*")


def data_url(dataset_id: str) -> str:
    return f"{BASE}/NewOpenData/json/{dataset_id}"


def clean(text: str | None) -> str:
    """Decode HTML entities, drop stray leading CSS, and trim."""

    return _CSS_JUNK.sub("", _html.unescape(text or "")).strip()


def parse_roc(value: str | None) -> date | None:
    """ROC date (上版日期, e.g. 115-11-27) → date, or None when absent/unparseable."""

    if not value:
        return None
    try:
        return roc_to_date(value)
    except ValueError:
        return None


def comma_list(value: str | None) -> list[str]:
    """Split a comma-joined multi-URL/relative-path field (相關連結 / 相關檔案) into absolute URLs."""

    out: list[str] = []
    for part in (value or "").split(","):
        part = part.strip()
        if not part:
            continue
        out.append(part if part.startswith("http") else BASE + part)
    return out


def fetch_records(client: HttpClient, dataset_id: str) -> tuple[str, list[dict]]:
    """Download a dataset and return (url, records). Raises on a non-200."""

    url = data_url(dataset_id)
    response = client.get(url)
    response.raise_for_status()
    records = response.json()
    return url, records if isinstance(records, list) else []
