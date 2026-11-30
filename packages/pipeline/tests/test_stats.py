import psycopg
import pytest

from crawler.db import connect
from pipeline import stats

REPORT_TEXT = (
    "一、前言\n"
    "本部114年度編列預算新臺幣1,234億元，較113年成長5.6%。\n"
    "二、辦理情形\n"
    "全民健康保險納保率達99.9%，就醫人次約3.6億人次。\n"
    "這是一段沒有數字的說明文字。\n"
)


class FakeGemma:
    """Stands in for GemmaClient: returns a canned item list for every segment (no network)."""

    def __init__(self, items):
        self._items = items
        self.calls = 0

    def generate_json(self, prompt, *, max_output_tokens=1024):
        self.calls += 1
        return self._items


class RaisingGemma:
    """A client whose every call raises — to exercise the per-report failure handling."""

    def __init__(self, exc):
        self._exc = exc

    def generate_json(self, prompt, *, max_output_tokens=1024):
        raise self._exc


# --- pure helpers (no database) ----------------------------------------------


def test_number_segments_keeps_only_digit_paragraphs():
    segments = stats.number_segments(REPORT_TEXT)
    joined = "\n".join(segments)
    assert "1,234億元" in joined and "99.9%" in joined
    assert "前言" not in joined and "沒有數字" not in joined


def test_verified_rows_rejects_non_verbatim_quote_and_bad_number():
    items = [
        {"name": "預算", "number": "1234", "unit": "億元", "period": "114年", "quote": "本部114年度編列預算新臺幣1,234億元，較113年成長5.6%。"},
        {"name": "捏造", "number": "500", "unit": "億元", "period": "114年", "quote": "本部編列預算900億元"},  # not in text
        {"name": "壞數字", "number": "大約很多", "unit": "", "period": "", "quote": "全民健康保險納保率達99.9%，就醫人次約3.6億人次。"},
    ]
    kept, rejects = stats.verified_rows(items, REPORT_TEXT)
    assert [r["name"] for r in kept] == ["預算"]
    assert kept[0]["number"] == 1234.0
    assert rejects == {"no_quote": 1, "bad_number": 1}


# --- integration: real tables ------------------------------------------------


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


# A source_name of our own, so the test never sees real 施政績效報告 rows already in the DB.
TEST_SOURCE = "施政績效報告-test"


def _report_source(cur, text: str) -> int:
    cur.execute(
        "INSERT INTO raw_document (url, source_name, content_hash, raw_text) VALUES (%s, %s, %s, %s) RETURNING id",
        ("test://perf", TEST_SOURCE, "hash-perf", text),
    )
    raw_id = cur.fetchone()[0]
    cur.execute(
        "INSERT INTO source (raw_document_id, external_id) VALUES (%s, %s) RETURNING id",
        (raw_id, "test-perf-1"),
    )
    return cur.fetchone()[0]


def test_run_stats_inserts_verified_statistics_only(conn):
    with conn.cursor() as cur:
        source_id = _report_source(cur, REPORT_TEXT)

    fake = FakeGemma(
        [
            {"name": "年度預算", "number": "1234", "unit": "億元", "period": "114年", "quote": "本部114年度編列預算新臺幣1,234億元，較113年成長5.6%。"},
            {"name": "幻覺數字", "number": "42", "unit": "", "period": "", "quote": "這句話不在報告裡"},
        ]
    )
    result = stats.run_stats(conn, fake, source_name=TEST_SOURCE, commit=False)
    assert result["accepted"] == 1 and result["rejected_no_quote"] == 1

    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT st.name, st.number, st.unit, ss.found_by
            FROM statistic st JOIN source_statistic ss ON ss.statistic_id = st.id
            WHERE st.source_id = %s
            """,
            (source_id,),
        )
        rows = cur.fetchall()
    assert len(rows) == 1
    assert rows[0][0] == "年度預算" and float(rows[0][1]) == 1234.0 and rows[0][3] == "llm"


def test_run_stats_dry_run_reports_backlog_without_calling_gemma(conn):
    with conn.cursor() as cur:
        _report_source(cur, REPORT_TEXT)
    fake = FakeGemma([])
    result = stats.run_stats(conn, fake, source_name=TEST_SOURCE, dry_run=True)
    assert result["reports_pending"] >= 1 and result["est_input_tokens"] > 0
    assert fake.calls == 0  # dry run must not touch the model


def test_run_stats_skips_already_processed_reports(conn):
    with conn.cursor() as cur:
        source_id = _report_source(cur, REPORT_TEXT)
        # pretend this report was processed already
        cur.execute("INSERT INTO statistic (name, number, source_id) VALUES ('x', 1, %s) RETURNING id", (source_id,))
        stat_id = cur.fetchone()[0]
        cur.execute(
            "INSERT INTO source_statistic (source_id, statistic_id, found_by) VALUES (%s, %s, 'llm')",
            (source_id, stat_id),
        )
    assert all(sid != source_id for sid, _ in stats.candidate_sources(conn, source_name=TEST_SOURCE))


def test_run_stats_counts_a_transient_failure_and_keeps_going(conn):
    from pipeline import llm

    with conn.cursor() as cur:
        _report_source(cur, REPORT_TEXT)
    result = stats.run_stats(conn, RaisingGemma(llm.LlmError("503")), source_name=TEST_SOURCE, commit=False)
    assert result["failed"] >= 1 and result["accepted"] == 0  # one 503 does not abort the batch


def test_run_stats_propagates_missing_key(conn):
    from pipeline import llm

    with conn.cursor() as cur:
        _report_source(cur, REPORT_TEXT)
    with pytest.raises(llm.MissingApiKey):
        stats.run_stats(conn, RaisingGemma(llm.MissingApiKey("no key")), source_name=TEST_SOURCE, commit=False)
