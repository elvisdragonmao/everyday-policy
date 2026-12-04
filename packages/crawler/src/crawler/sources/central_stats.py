"""中央統計 — 主計總處 macro indicators via data.gov.tw (爬資料, source E1).

The clean nstatdb SDMX-JSON API is frozen (2020–2021), but each dataset's *current* file is published
on the agency server and indexed by data.gov.tw, whose dataset metadata is keyless. So for a curated
set of dataset ids we GET the metadata (no key), take the resource URL, fetch the provider file, and
turn each numeric cell into a `statistic` (linked `source_statistic`). See crawl-data-plan Group E.

The provider files come in three real shapes, auto-detected:
- ``<DataSet><Obs>`` SDMX-style time series (CPI, GDP) — one Obs = one statistic;
- ``<DataCollection>`` flat per-record XML (失業率, 薪資) — period column + measure columns;
- CSV (家庭收支) — same flat tabular shape.

Volume is bounded to recent years (``SINCE``) so we don't store decades of every subcategory.
"""

from __future__ import annotations

import csv
import io
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass

import psycopg

from crawler import entities
from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

META = "https://data.gov.tw/api/v2/rest/dataset"
SOURCE_NAME = "中央統計"
PUBLISHER = "行政院主計總處"
REGION = "全國"
SINCE = 2020  # keep only periods in this Gregorian year or later (bounds volume; adjust as needed)

# Open these to see the data source:
WEBSITE_URL = "https://data.gov.tw/dataset/6019"  # 消費者物價基本分類指數 (one dataset's human page)
LIST_URL = "https://data.gov.tw/api/v2/rest/dataset/{id}"  # keyless metadata per curated id
EXAMPLE_URL = "https://data.gov.tw/api/v2/rest/dataset/6019"  # one dataset's metadata JSON


@dataclass(frozen=True)
class Dataset:
    dataset_id: str
    name: str


# Curated allowlist: CPI, 失業率, 薪資, GDP(國民所得), 家庭收支. Add (id, name) to include more.
DATASETS: list[Dataset] = [
    Dataset("6019", "消費者物價基本分類指數"),  # CPI — <Obs> XML
    Dataset("44218", "國民所得統計-常用資料-年"),  # GDP — <Obs> XML
    Dataset("6637", "人力資源調查失業率"),  # unemployment — flat XML
    Dataset("9634", "歷年受僱員工每人每月總薪資"),  # wages — flat XML
    Dataset("6565", "家庭收支調查-戶數五等分位組之平均每戶可支配所得、消費支出及儲蓄"),  # household — CSV
]


@dataclass
class Observation:
    name: str
    number: float
    unit: str | None
    period: str
    quote: str


_UNIT_SUFFIX = re.compile(r"[-_]?(百分比|金額|新臺幣元|億元|指數|千人|人數|元)+$")


def _number(value: str | None) -> float | None:
    text = (value or "").strip().replace(",", "")
    if not text or text in {"-", "—", "…", "...", "x", "X"}:
        return None
    try:
        return float(text)
    except ValueError:
        return None


def _unit(name: str) -> str | None:
    if "百分比" in name or "%" in name or name.endswith("率") or "_率" in name:
        return "%"
    if "億元" in name:
        return "億元"
    if "新臺幣元" in name or "金額" in name or name.endswith("元") or "-元" in name:
        return "元"
    if "指數" in name:
        return "指數"
    if "千人" in name:
        return "千人"
    if "人數" in name or name.endswith("人"):
        return "人"
    return None


def _clean(label: str) -> str:
    """Drop a trailing unit token and tidy separators: '總計_Total_百分比' → '總計 Total'."""

    return " ".join(_UNIT_SUFFIX.sub("", label).replace("_", " ").replace("-", " ").split())


def _year(period: str) -> int | None:
    match = re.match(r"\s*(\d{4})", period or "")
    return int(match.group(1)) if match else None


def _norm_period(period: str) -> str:
    return re.sub(r"M(\d{1,2})$", lambda m: f"-{int(m.group(1)):02d}", (period or "").strip())


def _is_period_key(key: str) -> bool:
    return "年" in key or "月" in key or "Year" in key or "year" in key


def _parse_obs(text: str) -> list[Observation]:
    """<DataSet><Obs>…: Item / TIME_PERIOD / TYPE / Item_VALUE (one Obs with a value = one stat)."""

    out: list[Observation] = []
    root = ET.fromstring(text)
    for obs in root.iter("Obs"):
        fields = {child.tag: (child.text or "").strip() for child in obs}
        number = _number(fields.get("Item_VALUE"))
        period = fields.get("TIME_PERIOD", "")
        if number is None or not period:
            continue
        item = fields.get("Item", "")
        type_ = fields.get("TYPE", "").strip()
        name = item if (not type_ or type_ == "原始值") else f"{item} ({type_})"
        out.append(
            Observation(
                name=name,
                number=number,
                unit="%" if "年增率" in type_ else _unit(item),
                period=period,
                quote=f"{item}|{type_ or '原始值'}|{period}",
            )
        )
    return out


def _parse_flat_xml(text: str) -> list[Observation]:
    """<DataCollection><record><period/><measure/>…: one record, period column + measure columns."""

    out: list[Observation] = []
    root = ET.fromstring(text)
    for record in root:
        cells = {child.tag: (child.text or "").strip() for child in record}
        period = next((v for k, v in cells.items() if _is_period_key(k)), "")
        if not period:
            continue
        quote = "; ".join(f"{k}={v}" for k, v in cells.items() if v)[:500]
        for key, value in cells.items():
            if _is_period_key(key):
                continue
            number = _number(value)
            if number is None:
                continue
            out.append(Observation(name=_clean(key), number=number, unit=_unit(key), period=period, quote=quote))
    return out


def _parse_csv(text: str) -> list[Observation]:
    """CSV with a 年 column + measure columns; one numeric cell = one statistic."""

    out: list[Observation] = []
    rows = list(csv.reader(io.StringIO(text)))
    if not rows:
        return out
    header = rows[0]
    period_idx = next((i for i, h in enumerate(header) if _is_period_key(h)), 0)
    for row in rows[1:]:
        if len(row) <= period_idx:
            continue
        period = row[period_idx].strip()
        if not period:
            continue
        quote = "; ".join(f"{header[i]}={row[i]}" for i in range(min(len(header), len(row))) if row[i])[:500]
        for i, value in enumerate(row):
            if i == period_idx or i >= len(header):
                continue
            number = _number(value)
            if number is None:
                continue
            out.append(Observation(name=_clean(header[i]), number=number, unit=_unit(header[i]), period=period, quote=quote))
    return out


def parse(data: bytes) -> list[Observation]:
    """Auto-detect the provider file shape and parse it into Observations."""

    text = data.decode("utf-8-sig", "ignore")
    head = text[:500]
    if "<DataCollection" in head:
        return _parse_flat_xml(text)
    if "<DataSet" in head or "<Obs" in text[:5000]:
        return _parse_obs(text)
    if text.lstrip().startswith("<"):
        return _parse_flat_xml(text)
    return _parse_csv(text)


def resource_url(client: HttpClient, dataset_id: str) -> str | None:
    """The current resource download URL from data.gov.tw's keyless dataset metadata (prefer XML)."""

    response = client.get(f"{META}/{dataset_id}")
    response.raise_for_status()
    distributions = (response.json().get("result") or {}).get("distribution") or []
    urls = [(d.get("resourceFormat", "").upper(), d.get("resourceDownloadUrl")) for d in distributions]
    return next((u for f, u in urls if f == "XML" and u), None) or next((u for _, u in urls if u), None)


def load(conn: psycopg.Connection, dataset: Dataset, data: bytes) -> dict[str, int]:
    """Store the dataset as a source and each recent numeric cell as a linked statistic. Idempotent."""

    text = data.decode("utf-8-sig", "ignore")
    mime = "application/xml" if text.lstrip().startswith("<") else "text/csv"
    raw_document_id = save_raw_document(
        conn, url=f"{META}/{dataset.dataset_id}", source_name=SOURCE_NAME, raw_text=text, mime=mime
    )
    totals = {"sources": 0, "statistics": 0, "links": 0}
    with conn.cursor() as cur:
        source_id, source_created = entities.upsert_source(
            cur,
            raw_document_id=raw_document_id,
            source_name=SOURCE_NAME,
            external_id=dataset.dataset_id,
            link=f"https://data.gov.tw/dataset/{dataset.dataset_id}",
            publisher=PUBLISHER,
            summary=dataset.name,
        )
        totals["sources"] = int(source_created)
        for obs in parse(data):
            year = _year(obs.period)
            if year is not None and year < SINCE:
                continue
            statistic_id, stat_created = entities.upsert_statistic(
                cur,
                name=f"{dataset.name} / {obs.name}",
                number=obs.number,
                unit=obs.unit,
                period=_norm_period(obs.period),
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
        url = resource_url(client, dataset.dataset_id)
        if url is None:
            continue
        response = client.get(url)
        if response.status_code != 200:
            continue
        counts = load(conn, dataset, response.content)
        for key in ("sources", "statistics", "links"):
            totals[key] += counts[key]
    return totals


base.register("central-stats", run)
