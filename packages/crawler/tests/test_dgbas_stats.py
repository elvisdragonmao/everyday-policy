from pathlib import Path

import psycopg
import pytest

from crawler.db import connect
from crawler.raw import save_raw_document
from crawler.sources import dgbas_stats

FIXTURE = Path(__file__).parent / "fixtures" / "dgbas" / "na_sample.xml"
DATASET = dgbas_stats.Dataset(external_id="99999", label="測試資料集", url="test://dgbas/na_sample")


def _xml() -> bytes:
    return FIXTURE.read_bytes()


# --- pure parsing (no network, no database) ----------------------------------


def test_parse_skips_empty_values_and_splits_units():
    obs = list(dgbas_stats.parse_dataset(_xml()))
    assert len(obs) == 3  # the empty 年增率 value is skipped

    by_key = {(o.name, o.period): o for o in obs}
    # a raw value: unit comes out of the Item parentheses
    pop = by_key[("期中人口", "1951")]
    assert pop.number == 7758202.0 and pop.unit == "人"
    gdp = by_key[("經濟成長率", "2024")]
    assert gdp.number == 4.59 and gdp.unit == "%"
    # a derived series: TYPE folded into the name, its unit taken
    growth = by_key[("平均每人GDP 年增率", "2024")]
    assert growth.number == 12.3 and growth.unit == "%"
    assert growth.quote == "平均每人GDP(美元)｜年增率(%)｜2024"


# --- integration: fixture -> database -----------------------------------------


@pytest.fixture
def conn():
    try:
        connection = connect()
    except psycopg.OperationalError as error:
        pytest.skip(f"no database available: {error}")
    try:
        yield connection
    finally:
        connection.rollback()  # never persist test rows
        connection.close()


def _save(conn) -> int:
    return save_raw_document(
        conn,
        url=DATASET.url,
        source_name=dgbas_stats.SOURCE_NAME,
        raw_text=_xml().decode("utf-8"),
        mime="text/xml",
    )


def test_load_creates_one_source_and_statistic_rows(conn):
    counts = dgbas_stats.load(conn, _save(conn), DATASET)
    assert counts == {"observations": 3, "statistics": 3}

    with conn.cursor() as cur:
        # the dataset is one source, keyed by its data.gov.tw id, numbers anchored to it
        cur.execute("SELECT id, publisher FROM source WHERE external_id = %s", (DATASET.external_id,))
        source_id, publisher = cur.fetchone()
        assert publisher == "行政院主計總處"

        cur.execute(
            "SELECT number, unit, region FROM statistic WHERE source_id = %s AND name = %s AND period = %s",
            (source_id, "經濟成長率", "2024"),
        )
        number, unit, region = cur.fetchone()  # number is SQL numeric -> Decimal
        assert (float(number), unit, region) == (4.59, "%", "全國")


def test_load_is_idempotent(conn):
    raw_document_id = _save(conn)
    assert dgbas_stats.load(conn, raw_document_id, DATASET)["statistics"] == 3
    again = dgbas_stats.load(conn, raw_document_id, DATASET)
    assert again == {"observations": 3, "statistics": 0}
