"""Stage 3 — summarize (生總結): layering, caching, fidelity checks. Gemma is a MockTransport."""

from __future__ import annotations

import json

import httpx
import pytest

from pipeline import gemma, summarize
from test_chunk import add_social_post, insert_source_markdown


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_STUDIO_KEY", "test-key")
    monkeypatch.setattr(gemma.time, "sleep", lambda _s: None)
    gemma._usage.clear()


class FakeGemma:
    """Answers by prompt kind; records every prompt it was sent."""

    def __init__(self, policy_answers: list[str] | None = None):
        self.prompts: list[str] = []
        self.policy_answers = list(policy_answers or [])

    def __call__(self, request: httpx.Request) -> httpx.Response:
        prompt = json.loads(request.content)["contents"][0]["parts"][0]["text"]
        self.prompts.append(prompt)
        if "<short>" in prompt:
            text = self.policy_answers.pop(0) if self.policy_answers else "<short>一句話</short><full>完整摘要 120</full>"
        elif "段落區塊" in prompt:
            text = "區塊摘要 120"
        else:
            text = "文件摘要 120"
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": text}]}}]})

    @property
    def client(self) -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(self))

    def count(self, marker: str) -> int:
        return sum(marker in p for p in self.prompts)


def add_policy(conn, name: str, bodies: list[str], *, title: str = "官方標題") -> int:
    with conn.cursor() as cur:
        cur.execute("INSERT INTO policy (name, region) VALUES (%s, '全國') RETURNING id", (name,))
        policy_id = cur.fetchone()[0]
        for i, body in enumerate(bodies):
            source_id = insert_source_markdown(conn, body, url=f"https://x.gov.tw/{name}/{i}/{len(body)}")
            cur.execute("UPDATE source SET summary = %s WHERE id = %s", (title, source_id))
            cur.execute("INSERT INTO policy_source (policy_id, source_id, found_by) VALUES (%s, %s, 'manual')",
                        (policy_id, source_id))
    return policy_id


# ---- pure helpers ----


def test_unverified_numbers_normalizes_separators_and_fullwidth():
    evidence = "投入經費 1,400 億元，１１５年完成，比例 4.05％。"
    assert summarize.unverified_numbers("1400 億元、115 年、4.05%", evidence) == []
    assert summarize.unverified_numbers("約 1500 億元，115 年", evidence) == ["1500"]


def test_split_text_keeps_paragraphs_and_bounds():
    text = "\n\n".join(f"第{i}段。" + "字" * 40 for i in range(20))
    pieces = summarize.split_text(text, max_chars=150)
    assert all(len(p) <= 150 for p in pieces)
    assert "".join(pieces).replace("\n", "") == text.replace("\n", "")  # nothing lost, order kept


# ---- direct path ----


def test_small_policy_is_summarized_directly_and_skipped_when_unchanged(conn):
    pid = add_policy(conn, "育兒津貼", ["推動育兒津貼，每月補助 120 元。"])
    fake = FakeGemma()
    report = summarize.summarize(conn, client=fake.client, commit=False)
    assert report["direct"] == 1 and report["gemma_calls"] == 1
    assert "【來源 1：官方標題】" in fake.prompts[0]  # official title labels the evidence
    with conn.cursor() as cur:
        cur.execute("SELECT short_summary, full_summary, summary_model, summary_input_hash, summary_unverified "
                    "FROM policy WHERE id = %s", (pid,))
        short, full, model, input_hash, unverified = cur.fetchone()
    assert (short, full, unverified) == ("一句話", "完整摘要 120", [])
    assert model == "gemma-4-31b-it" and input_hash
    assert summarize.summarize(conn, client=fake.client, commit=False)["policies"] == 0  # unchanged → skipped


def test_changed_evidence_is_resummarized(conn):
    pid = add_policy(conn, "育兒津貼", ["推動育兒津貼，每月補助 120 元。"])
    fake = FakeGemma()
    summarize.summarize(conn, client=fake.client, commit=False)
    with conn.cursor() as cur:
        cur.execute("UPDATE raw_document SET raw_text = raw_text || '新增 120 元。' WHERE id = "
                    "(SELECT s.raw_document_id FROM policy_source ps JOIN source s ON s.id = ps.source_id "
                    "WHERE ps.policy_id = %s)", (pid,))
    assert summarize.summarize(conn, client=fake.client, commit=False)["policies"] == 1


# ---- fidelity ----


def test_invented_number_gets_one_retry_then_passes(conn):
    add_policy(conn, "托育", ["擴大公共托育，名額 120 名。"])
    fake = FakeGemma(["<short>托育</short><full>名額 999 名</full>", "<short>托育</short><full>名額 120 名</full>"])
    report = summarize.summarize(conn, client=fake.client, commit=False)
    assert report["flagged_unverified"] == []
    assert "原文沒有的數字：999" in fake.prompts[1]  # the retry names the bad number


def test_persistently_invented_number_is_stored_flagged_not_dropped(conn):
    pid = add_policy(conn, "托育", ["擴大公共托育，名額 120 名。"])
    bad = "<short>托育</short><full>名額 999 名</full>"
    report = summarize.summarize(conn, client=FakeGemma([bad, bad]).client, commit=False)
    assert report["flagged_unverified"] == [{"policy": pid, "path": "direct", "unverified": ["999"]}]
    with conn.cursor() as cur:
        cur.execute("SELECT full_summary, summary_unverified FROM policy WHERE id = %s", (pid,))
        assert cur.fetchone() == ("名額 999 名", ["999"])  # kept for review, flagged


def test_malformed_output_is_retried_and_not_cached(conn):
    add_policy(conn, "托育", ["擴大公共托育，名額 120 名。"])
    fake = FakeGemma(["沒有標籤的回答", "<short>托育</short><full>名額 120 名</full>"])
    assert summarize.summarize(conn, client=fake.client, commit=False)["gemma_calls"] == 2
    with conn.cursor() as cur:
        cur.execute("SELECT output FROM summary_cache")
        assert [row[0] for row in cur.fetchall()] == ["<short>托育</short><full>名額 120 名</full>"]


# ---- layered path ----


@pytest.fixture
def tiny_budget(monkeypatch):
    """Force layering on small texts: requests ~250 tokens over the prompt overhead, 200-char sections."""

    overhead = gemma.estimate_tokens(summarize.POLICY_PROMPT.format(rules=summarize.RULES, note="", name="", text=""))
    monkeypatch.setattr(gemma, "MAX_REQUEST_TOKENS", overhead + 250)
    monkeypatch.setattr(summarize, "PIECE_CHARS", 200)


def test_long_policy_is_layered_and_official_summary_untouched(conn, tiny_budget):
    long_body = "\n\n".join(f"第{i}項措施：補助 120 元。" + "說明" * 30 for i in range(8))
    pid = add_policy(conn, "國家施政計畫", [long_body, "短文件，補助 120 元。"])
    fake = FakeGemma()
    report = summarize.summarize(conn, client=fake.client, commit=False)
    assert report["layered"] == 1
    assert fake.count("段落區塊") > 1  # the long source was summarized in sections first
    policy_prompt = next(p for p in fake.prompts if "<short>" in p)
    assert "文件摘要 120" in policy_prompt and "說明說明" not in policy_prompt  # policy reads source summaries
    with conn.cursor() as cur:
        cur.execute("SELECT count(*), array_agg(DISTINCT summary) FROM source_ai_summary")
        assert cur.fetchone() == (2, ["文件摘要 120"])
        cur.execute("SELECT DISTINCT s.summary FROM source s JOIN policy_source ps ON ps.source_id = s.id "
                    "WHERE ps.policy_id = %s", (pid,))
        assert cur.fetchall() == [("官方標題",)]  # the crawler's official text is never overwritten


def test_shared_source_is_summarized_once(conn, tiny_budget):
    body = "\n\n".join(f"第{i}項：補助 120 元。" + "說明" * 30 for i in range(10))
    add_policy(conn, "106年度施政計畫(草案版)", [body])
    add_policy(conn, "106年度施政計畫(核定版)", [body])  # same PDF text under another policy
    fake = FakeGemma()
    report = summarize.summarize(conn, client=fake.client, commit=False)
    assert report["policies"] == 2 and report["cache_hits"] > 0
    sections = fake.count("段落區塊")
    assert sections == len(summarize.split_text(body, summarize.piece_chars()))  # paid once, not twice


# ---- planning ----


def test_plan_counts_direct_and_layered_without_calls(conn, tiny_budget):
    add_policy(conn, "小", ["補助 120 元。"])
    add_policy(conn, "大", ["\n\n".join("說明" * 60 for _ in range(5))])
    estimate = summarize.plan(summarize.load_evidence(conn))
    group = estimate["by_source"]["test"]
    assert (group["policies"], group["direct"], group["layered"]) == (2, 1, 1)
    assert estimate["calls"] >= 3 and estimate["hours_free_tier"] >= 0


def test_evidence_is_official_text_only(conn):
    policy = add_policy(conn, "租金補貼", ["補助 120 元。"])
    add_social_post(conn, policy, "聽說補助 999 元？")
    [evidence] = summarize.load_evidence(conn)
    assert [text for _, _, text in evidence.sources] == ["補助 120 元。"]
