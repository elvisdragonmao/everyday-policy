"""中央統計 (E1) parsers for the three provider shapes + the DB load with the SINCE filter."""

from __future__ import annotations

from pathlib import Path

from crawler.sources import central_stats as cs

FX = Path(__file__).parent / "fixtures" / "central"
OBS = (FX / "obs.xml").read_bytes()
FLAT = (FX / "flat.xml").read_bytes()
CSV = (FX / "household.csv").read_bytes()


def test_parse_obs_xml():
    obs = cs.parse(OBS)
    # the empty Item_VALUE row is skipped; the other three parse
    assert len(obs) == 3
    total = next(o for o in obs if o.name == "總指數(指數基期：民國110年=100)")
    assert total.number == 99.0 and total.unit == "指數" and total.period == "2020M01"
    yoy = next(o for o in obs if o.name.endswith("(年增率(%))"))
    assert yoy.unit == "%" and yoy.number == 1.86


def test_parse_flat_xml():
    obs = cs.parse(FLAT)
    names = {o.name for o in obs}
    assert "總計 Total" in names and "男 Male" in names
    total = next(o for o in obs if o.name == "總計 Total" and o.period == "2020")
    assert total.unit == "%" and total.number == 3.85


def test_parse_csv():
    obs = cs.parse(CSV)
    disposable = next(o for o in obs if o.name == "可支配所得" and o.period == "2020")
    assert disposable.unit == "億元" and disposable.number == 95327.0


def test_load_applies_since_filter_and_links(conn):
    dataset = cs.Dataset("TEST-CPI", "消費者物價基本分類指數")
    counts = cs.load(conn, dataset, OBS)
    assert counts["sources"] == 1
    # 2020 rows kept, the 1981 食物類 row dropped by SINCE
    assert counts["statistics"] == 2
    assert counts["links"] == counts["statistics"]
    with conn.cursor() as cur:
        cur.execute("SELECT min(period), max(period) FROM statistic")
        lo, hi = cur.fetchone()
        assert lo == "2020-01" and hi == "2020-01"  # periods normalized, 1981 excluded
        cur.execute("SELECT number, unit FROM statistic WHERE name LIKE %s", ("%年增率%",))
        number, unit = cur.fetchone()
        assert float(number) == 1.86 and unit == "%"
        cur.execute("SELECT count(*) FROM source_statistic")
        assert cur.fetchone()[0] == 2


def test_load_is_idempotent(conn):
    dataset = cs.Dataset("TEST-CPI", "消費者物價基本分類指數")
    cs.load(conn, dataset, OBS)
    again = cs.load(conn, dataset, OBS)
    assert again == {"sources": 0, "statistics": 0, "links": 0}
