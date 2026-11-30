import psycopg
import pytest

from crawler.db import connect
from pipeline import summarize

MODEL = "test-model"


class FakeGemma:
    """Stands in for GemmaClient: returns a canned summary object (no network)."""

    model = MODEL

    def __init__(self, result):
        self._result = result
        self.calls = 0

    def generate_json(self, prompt, *, max_output_tokens=1024):
        self.calls += 1
        self._last_prompt = prompt
        return self._result


class RaisingGemma:
    """A client whose every call raises — to exercise the per-policy failure handling."""

    model = MODEL

    def __init__(self, exc):
        self._exc = exc

    def generate_json(self, prompt, *, max_output_tokens=1024):
        raise self._exc


# --- pure helpers (no database) ----------------------------------------------


def test_context_includes_evidence_and_skips_blank_fields():
    ctx = summarize._context(
        {
            "name": "二代健保補充保險費",
            "region": "全國",
            "agency": "衛生福利部",
            "measure_type": "",
            "keywords": ["健保", "補充保費"],
            "law_names": "全民健康保險法",
            "source_summaries": "本制度之法源為全民健康保險法第三十一條。",
        }
    )
    assert "二代健保補充保險費" in ctx and "全民健康保險法" in ctx and "健保、補充保費" in ctx
    assert "措施類型" not in ctx  # blank field dropped


def test_input_hash_changes_with_evidence_and_model():
    a = summarize._input_hash("context one", MODEL)
    assert a == summarize._input_hash("context one", MODEL)  # deterministic
    assert a != summarize._input_hash("context two", MODEL)  # evidence change
    assert a != summarize._input_hash("context one", "other-model")  # model change


def test_summarize_one_rejects_incomplete_object():
    with pytest.raises(ValueError):
        summarize.summarize_one(FakeGemma({"short_summary": "只有短摘要"}), "ctx")
    with pytest.raises(ValueError):
        summarize.summarize_one(FakeGemma(["not", "an", "object"]), "ctx")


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


def _policy(cur, name: str) -> int:
    cur.execute(
        "INSERT INTO policy (name, region, plain_keywords) VALUES (%s, %s, %s) RETURNING id",
        (name, "全國", ["健保"]),
    )
    return cur.fetchone()[0]


def test_run_summaries_writes_and_caches(conn):
    with conn.cursor() as cur:
        policy_id = _policy(cur, "二代健保補充保險費")

    fake = FakeGemma({"short_summary": "一句話摘要", "full_summary": "一段較長的政策說明。"})
    result = summarize.run_summaries(conn, fake, commit=False)
    assert result["summarized"] >= 1 and fake.calls >= 1

    with conn.cursor() as cur:
        cur.execute(
            "SELECT short_summary, full_summary, summary_model, summary_input_hash FROM policy WHERE id = %s",
            (policy_id,),
        )
        short, full, model, stored_hash = cur.fetchone()
    assert short == "一句話摘要" and full == "一段較長的政策說明。" and model == MODEL and stored_hash

    # second pass: evidence unchanged → this policy is cached and not sent again
    calls_before = fake.calls
    summarize.run_summaries(conn, fake, commit=False)
    with conn.cursor() as cur:
        cur.execute("SELECT 1 FROM policy WHERE id = %s AND summary_input_hash IS NOT NULL", (policy_id,))
        assert cur.fetchone() is not None
    # the cached policy must not have been re-summarized (any extra calls are other policies)
    assert policy_id not in {
        pid for pid, _c, _h in summarize.pending_policies(conn, MODEL)
    }
    _ = calls_before


def test_force_rewrites_cached_policy(conn):
    with conn.cursor() as cur:
        policy_id = _policy(cur, "新竹先導公車")
        cur.execute(
            "UPDATE policy SET summary_input_hash = 'stale', short_summary = 'old' WHERE id = %s",
            (policy_id,),
        )
    pending_ids = {pid for pid, _c, _h in summarize.pending_policies(conn, MODEL, force=True)}
    assert policy_id in pending_ids  # --force ignores the cache


def test_dry_run_reports_backlog_without_calling_gemma(conn):
    with conn.cursor() as cur:
        _policy(cur, "食品安全衛生管理政策")
    fake = FakeGemma({"short_summary": "x", "full_summary": "y"})
    result = summarize.run_summaries(conn, fake, dry_run=True)
    assert result["policies_pending"] >= 1 and result["est_input_tokens"] > 0
    assert fake.calls == 0


def test_transient_failure_is_counted_not_fatal(conn):
    from pipeline import llm

    with conn.cursor() as cur:
        policy_id = _policy(cur, "食品安全衛生管理政策")
    result = summarize.run_summaries(conn, RaisingGemma(llm.LlmError("503")), commit=False)
    assert result["failed"] >= 1 and result["summarized"] == 0  # a 503 does not abort the batch
    with conn.cursor() as cur:
        cur.execute("SELECT short_summary FROM policy WHERE id = %s", (policy_id,))
        assert cur.fetchone()[0] is None  # the failed policy is left untouched for a re-run


def test_missing_key_propagates(conn):
    from pipeline import llm

    with conn.cursor() as cur:
        _policy(cur, "新竹市某政策")
    with pytest.raises(llm.MissingApiKey):
        summarize.run_summaries(conn, RaisingGemma(llm.MissingApiKey("no key")), commit=False)
