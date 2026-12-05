"""新竹市政府 公開資料 API — REST JSON datasets (爬資料, source D4).

The catalog (``/API/V3/docs``) lists ~985 datasets; each ``/API/v3/Rest/OpenData/{id}`` returns a flat
JSON array of rows with Chinese column names and string values. We take a **curated** set of
policy-relevant tables (add an id to ``DATASETS`` to include more — the whole catalog is mostly
finance tables, so a blind sweep would be noise). Each dataset is stored as a ``source`` (raw_json),
and every numeric cell becomes one ``statistic``: the row's label column + the measure column name,
with the period/unit read from the column header. Linked by ``source_statistic``.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass

import psycopg

from crawler import entities
from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

API = "https://opendata.hccg.gov.tw/API/v3/Rest/OpenData"
SOURCE_NAME = "新竹市公開資料"
PUBLISHER = "新竹市政府"
REGION = "新竹市"

# Open these to see the data source:
WEBSITE_URL = "https://opendata.hccg.gov.tw/"  # 新竹市開放資料平臺 (human view)
LIST_URL = "https://opendata.hccg.gov.tw/API/V3/docs"  # the dataset catalog (Swagger 2.0 JSON)
EXAMPLE_URL = "https://opendata.hccg.gov.tw/API/v3/Rest/OpenData/59CB8D383D4CB50D?take=5"  # 115年度歲入預算結構表


@dataclass(frozen=True)
class Dataset:
    dataset_id: str
    name: str


# Curated policy-relevant datasets; add (id, name) to crawl more.
DATASETS: list[Dataset] = [
    Dataset("59CB8D383D4CB50D", "新竹市政府115年度歲入預算結構表"),
    Dataset("C72148D3D39D3DF8", "新竹市政府106年度歲入預算結構表"),
]

_ROC_YEAR = re.compile(r"民國\d+年度")


def _number(value: str) -> float | None:
    text = (value or "").strip().replace(",", "")
    if not text:
        return None
    try:
        return float(text)
    except ValueError:
        return None


def _unit(header: str) -> str | None:
    if "百分比" in header or "率" in header or "%" in header:
        return "%"
    if "金額" in header or "預算" in header:
        return "元"
    return None


@dataclass
class Observation:
    name: str
    number: float
    unit: str | None
    period: str | None
    quote: str


def parse_rows(rows: list[dict]) -> list[Observation]:
    """Each numeric cell → one Observation: '<label>｜<measure>', with period/unit from the header."""

    out: list[Observation] = []
    for row in rows:
        if not isinstance(row, dict) or not row:
            continue
        # the label column is the first cell that is not itself a number (e.g. 科目 = "稅課收入")
        label = ""
        label_key = None
        for key, value in row.items():
            if _number(str(value)) is None:
                label, label_key = str(value).strip(), key
                break
        quote = json.dumps(row, ensure_ascii=False)
        for key, value in row.items():
            if key == label_key:
                continue
            number = _number(str(value))
            if number is None:
                continue
            period_match = _ROC_YEAR.search(key)
            measure = _ROC_YEAR.sub("", key).strip()
            name = f"{label}｜{measure}".strip("｜") if label else measure
            out.append(
                Observation(
                    name=name,
                    number=number,
                    unit=_unit(key),
                    period=period_match.group(0) if period_match else None,
                    quote=quote,
                )
            )
    return out


def fetch_rows(client: HttpClient, dataset_id: str, *, take: int = 500) -> list[dict]:
    """All rows of a dataset, paging ``skip`` until a short page (``take`` capped at 500 by the API)."""

    rows: list[dict] = []
    skip = 0
    while True:
        response = client.get(f"{API}/{dataset_id}?take={take}&skip={skip}")
        response.raise_for_status()
        page = response.json()
        if not isinstance(page, list) or not page:
            break
        rows.extend(page)
        if len(page) < take:
            break
        skip += take
    return rows


def load(conn: psycopg.Connection, dataset: Dataset, rows: list[dict]) -> dict[str, int]:
    """Store the dataset as a source and each numeric cell as a linked statistic. Idempotent."""

    raw_document_id = save_raw_document(
        conn, url=f"{API}/{dataset.dataset_id}", source_name=SOURCE_NAME, raw_json=rows, mime="application/json"
    )
    totals = {"sources": 0, "statistics": 0, "links": 0}
    with conn.cursor() as cur:
        source_id, source_created = entities.upsert_source(
            cur,
            raw_document_id=raw_document_id,
            source_name=SOURCE_NAME,
            external_id=dataset.dataset_id,
            link=f"{API}/{dataset.dataset_id}",
            publisher=PUBLISHER,
            summary=dataset.name,
        )
        totals["sources"] = int(source_created)
        for obs in parse_rows(rows):
            statistic_id, stat_created = entities.upsert_statistic(
                cur,
                name=obs.name,
                number=obs.number,
                unit=obs.unit,
                period=obs.period,
                region=REGION,
                source_id=source_id,
                quote=obs.quote,
            )
            totals["statistics"] += int(stat_created)
            totals["links"] += int(entities.link_source_statistic(cur, source_id, statistic_id))
    return totals


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    totals = {"datasets": len(DATASETS), "sources": 0, "statistics": 0, "links": 0}
    for dataset in DATASETS:
        rows = fetch_rows(client, dataset.dataset_id)
        counts = load(conn, dataset, rows)
        for key in ("sources", "statistics", "links"):
            totals[key] += counts[key]
    return totals


base.register("hccg-opendata", run)
