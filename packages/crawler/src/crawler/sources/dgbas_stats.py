"""行政院主計總處 (DGBAS) statistics loader — open-data XML tables.

data.gov.tw is a JavaScript app, but each 主計總處 dataset points at a direct, GET-able XML file on
``ws.dgbas.gov.tw``. Every table shares one shape — a ``<DataSet>`` of ``<Obs>`` rows::

    <Obs><Item>期中人口(人)</Item><TIME_PERIOD>1951</TIME_PERIOD>
         <FREQ>Y</FREQ><TYPE>原始值</TYPE><Item_VALUE>7758202</Item_VALUE></Obs>

so one parser serves them all. ``Item`` carries the indicator and its unit in parentheses; ``TYPE``
separates the raw value (原始值) from a derived rate (年增率(%)). Each Obs with a value becomes one
``statistic`` row, anchored by ``source_id`` to the dataset's source (``external_id`` = the
data.gov.tw dataset id). These are structured numbers, so no Gemma and no verbatim-quote check —
that guard is for numbers pulled from report prose (a later stage).

``DATASETS`` is a small curated set of key economic indicators; more tables are added by dropping
their id + direct XML URL in here. A moved file fails soft (http.py logs the non-200) and is fixed
by refreshing the URL from the dataset's data.gov.tw page.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import Iterator

import psycopg

from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

SOURCE_NAME = "行政院主計總處"
REGION = "全國"


@dataclass(frozen=True)
class Dataset:
    external_id: str  # the data.gov.tw dataset id
    label: str
    url: str


DATASETS: list[Dataset] = [
    Dataset(
        external_id="44218",
        label="國民所得統計-常用資料-年",
        url="https://ws.dgbas.gov.tw/001/Upload/461/relfile/11525/230514/na8101a1a.xml",
    ),
    Dataset(
        external_id="6799",
        label="國民所得統計-常用資料-季",
        url="https://ws.dgbas.gov.tw/001/Upload/461/relfile/11525/230514/na8101a1q.xml",
    ),
]

_UNIT = re.compile(r"[（(]([^（）()]{1,10})[）)]\s*$")


def _split_unit(text: str) -> tuple[str, str | None]:
    """Split a trailing (unit) off an indicator name: '期中人口(人)' -> ('期中人口', '人')."""

    text = (text or "").strip()
    match = _UNIT.search(text)
    if match is None:
        return (text, None)
    return (text[: match.start()].strip(), match.group(1).strip() or None)


def _number(value: str) -> float | None:
    text = (value or "").strip().replace(",", "")
    if not text:
        return None
    try:
        return float(text)
    except ValueError:
        return None


@dataclass
class Observation:
    name: str
    number: float
    unit: str | None
    period: str
    quote: str


def parse_dataset(xml: bytes) -> Iterator[Observation]:
    """Yield one Observation per <Obs> that has a numeric value."""

    root = ET.fromstring(xml)
    for obs in root.iter("Obs"):
        fields = {child.tag: (child.text or "").strip() for child in obs}
        number = _number(fields.get("Item_VALUE", ""))
        if number is None:
            continue
        period = fields.get("TIME_PERIOD", "").strip()
        if not period:
            continue
        item = fields.get("Item", "")
        type_ = fields.get("TYPE", "").strip()
        base, unit = _split_unit(item)
        if type_ and type_ != "原始值":
            # a derived series, e.g. 年增率(%): fold the type into the name, take its unit
            type_base, type_unit = _split_unit(type_)
            name = f"{base} {type_base}".strip()
            unit = type_unit or unit
        else:
            name = base
        yield Observation(
            name=name,
            number=number,
            unit=unit,
            period=period,
            quote=f"{item}｜{type_ or '原始值'}｜{period}",
        )


def fetch(client: HttpClient, conn: psycopg.Connection, dataset: Dataset) -> int:
    """Download a dataset's XML and save it as a raw_document. Returns its id."""

    response = client.get(dataset.url)
    response.raise_for_status()
    xml = response.content.decode("utf-8-sig")  # files declare utf-8, tolerate a BOM
    return save_raw_document(
        conn, url=dataset.url, source_name=SOURCE_NAME, raw_text=xml, mime="text/xml"
    )


def _upsert_source(cursor: psycopg.Cursor, raw_document_id: int, dataset: Dataset) -> int:
    cursor.execute("SELECT id FROM source WHERE raw_document_id = %s", (raw_document_id,))
    row = cursor.fetchone()
    if row is not None:
        return row[0]
    cursor.execute(
        """
        INSERT INTO source (raw_document_id, is_official, link, publisher, summary, external_id)
        VALUES (%s, true, %s, %s, %s, %s)
        RETURNING id
        """,
        (raw_document_id, dataset.url, SOURCE_NAME, dataset.label, dataset.external_id),
    )
    return cursor.fetchone()[0]


def load(conn: psycopg.Connection, raw_document_id: int, dataset: Dataset) -> dict[str, int]:
    """Read a saved dataset and upsert its source and statistic rows. Idempotent."""

    with conn.cursor() as cursor:
        cursor.execute("SELECT raw_text FROM raw_document WHERE id = %s", (raw_document_id,))
        row = cursor.fetchone()
    if row is None or row[0] is None:
        raise ValueError(f"raw_document {raw_document_id} has no raw_text")
    xml = row[0].encode("utf-8")

    observations = 0
    inserted = 0
    with conn.cursor() as cursor:
        source_id = _upsert_source(cursor, raw_document_id, dataset)
        for obs in parse_dataset(xml):
            observations += 1
            # natural key: one row per (source, indicator, period)
            cursor.execute(
                "SELECT id FROM statistic WHERE source_id = %s AND name = %s AND period = %s",
                (source_id, obs.name, obs.period),
            )
            if cursor.fetchone() is not None:
                continue
            cursor.execute(
                """
                INSERT INTO statistic (name, number, unit, period, region, source_id, quote)
                VALUES (%s, %s, %s, %s, %s, %s, %s)
                """,
                (obs.name, obs.number, obs.unit, obs.period, REGION, source_id, obs.quote),
            )
            inserted += 1
    return {"observations": observations, "statistics": inserted}


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    totals = {"observations": 0, "statistics": 0}
    for dataset in DATASETS:
        counts = load(conn, fetch(client, conn, dataset), dataset)
        for key in totals:
            totals[key] += counts[key]
    return {"datasets": len(DATASETS), **totals}


base.register("dgbas-stats", run)
