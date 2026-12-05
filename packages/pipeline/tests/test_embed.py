"""Stage 2 — embedders (mocked HTTP), store-only embed, on-demand index, search and the semantic eval.

No real network: AI Studio and the sidecar are ``httpx.MockTransport``s returning deterministic
hash vectors. DB tests use the rolled-back ``conn`` fixture, and nothing here commits.
"""

from __future__ import annotations

import hashlib
import json
import math

import httpx
import pytest

from pipeline import embed, embedders, evaluate, search
from pipeline.embedders import MODELS
from test_chunk import insert_source_markdown

DIM = 1024


def fake_vector(text: str) -> list[float]:
    seed = hashlib.sha256(text.encode()).digest()
    values = [((seed[i % 32] + i * 7) % 255) / 255 - 0.5 for i in range(DIM)]
    norm = math.sqrt(sum(v * v for v in values))
    return [v / norm for v in values]


def mock_client(calls: list | None = None, *, fail_first: int = 0) -> httpx.Client:
    """AI Studio + sidecar stand-in: embeds by text hash, Gemma answers with a fixed question."""

    state = {"fails": fail_first}

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if calls is not None:
            calls.append((request.url.path, body))
        if state["fails"]:
            state["fails"] -= 1
            return httpx.Response(429, text='{"error": {"details": [{"retryDelay": "0s"}]}}')
        if request.url.path.endswith(":batchEmbedContents"):
            texts = [r["content"]["parts"][0]["text"] for r in body["requests"]]
            return httpx.Response(200, json={"embeddings": [{"values": fake_vector(t)} for t in texts]})
        if request.url.path.endswith(":generateContent"):
            prompt = body["contents"][0]["parts"][0]["text"]
            paragraph = prompt.split("段落：\n", 1)[1]
            # "question" = the paragraph itself, so self-retrieval must rank the chunk first
            return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": paragraph}]}}]})
        if request.url.path == "/embed":
            return httpx.Response(200, json={"vectors": [fake_vector(t) for t in body["texts"]]})
        return httpx.Response(404)

    return httpx.Client(transport=httpx.MockTransport(handler))


@pytest.fixture(autouse=True)
def _env(monkeypatch, tmp_path):
    monkeypatch.setenv("GOOGLE_AI_STUDIO_KEY", "test-key")
    monkeypatch.setenv("EMBED_ENDPOINT", "http://sidecar.test")
    monkeypatch.setattr(embedders.time, "sleep", lambda _s: None)
    monkeypatch.setattr(evaluate, "QUESTION_CACHE", tmp_path / "questions.json")


# ---- embedders ----


def test_ai_studio_request_shape_and_parse():
    calls: list = []
    vectors = embedders.embedder(MODELS["gemini2"], mock_client(calls))(["甲", "乙"])
    assert vectors == [fake_vector("甲"), fake_vector("乙")]
    path, body = calls[0]
    assert path.endswith("gemini-embedding-2:batchEmbedContents")
    assert all(r["outputDimensionality"] == 1024 for r in body["requests"])


def test_ai_studio_retries_429():
    calls: list = []
    assert embedders.embedder(MODELS["gemini2"], mock_client(calls, fail_first=2))(["甲"]) == [fake_vector("甲")]
    assert len(calls) == 3


def test_sidecar_backend():
    assert embedders.embedder(MODELS["qwen3"], mock_client())(["甲"]) == [fake_vector("甲")]


def test_unknown_model_is_rejected():
    with pytest.raises(SystemExit):
        embedders.get_model("nope")


def test_retry_delay_reads_server_hint():
    response = httpx.Response(429, text='{"retryDelay": "12.5s"}')
    assert embedders._retry_delay(response, 0) == 13.5


# ---- embed + index + search (DB) ----


def _corpus(conn):
    insert_source_markdown(conn, "## 育兒\n\n推動育兒津貼，減輕家庭養育負擔。", url="https://a.gov.tw/1")
    insert_source_markdown(conn, "## 托育\n\n擴大公共托育服務，增加托嬰中心名額。", url="https://a.gov.tw/2")
    insert_source_markdown(conn, "## 國防\n\n國防預算逐年增加，強化防衛能力。", url="https://a.gov.tw/3")
    from pipeline import chunk

    chunk.chunk(conn)


def test_embed_is_store_only_per_model_and_resumable(conn):
    _corpus(conn)
    model = MODELS["gemini2"]
    with conn.cursor() as cur:
        cur.execute(f"DROP INDEX IF EXISTS {model.index}")  # the live DB may have one; rolled back
    assert embed.embed_chunks(conn, model, client=mock_client(), commit_each_batch=False) == {"pending": 3, "embedded": 3}
    assert embed.embed_chunks(conn, model, client=mock_client(), commit_each_batch=False) == {"pending": 0, "embedded": 0}
    with conn.cursor() as cur:
        cur.execute("SELECT count(embedding_gemini2), count(embedding_qwen3) FROM chunk")
        assert cur.fetchone() == (3, 0)  # only the chosen model's column is filled
        cur.execute("SELECT count(*) FROM pg_indexes WHERE indexname = %s", (model.index,))
        assert cur.fetchone()[0] == 0  # embedding never builds the index


def test_dimension_mismatch_is_an_error(conn):
    _corpus(conn)
    bad = httpx.Client(transport=httpx.MockTransport(
        lambda r: httpx.Response(200, json={"embeddings": [{"values": [0.1] * 8}] * 3})))
    with pytest.raises(RuntimeError, match="dim 1024"):
        embed.embed_chunks(conn, MODELS["gemini2"], client=bad, commit_each_batch=False)


def test_index_is_built_once_on_demand(conn):
    _corpus(conn)
    model = MODELS["gemini2"]
    with conn.cursor() as cur:
        cur.execute(f"DROP INDEX IF EXISTS {model.index}")  # rolled back with the test
    assert embed.ensure_index(conn, model) is True
    assert embed.ensure_index(conn, model) is False


def test_neighbors_finds_itself_first_and_can_exclude_owner(conn):
    _corpus(conn)
    model = MODELS["gemini2"]
    embed.embed_chunks(conn, model, client=mock_client(), commit_each_batch=False)
    with conn.cursor() as cur:
        cur.execute("SELECT id, owner_type, owner_id FROM chunk ORDER BY id LIMIT 1")
        chunk_id, owner_type, owner_id = cur.fetchone()
    hits = search.neighbors(conn, model, search.vector_of(conn, model, chunk_id), k=3)
    assert hits[0].chunk_id == chunk_id and hits[0].similarity == pytest.approx(1.0, abs=1e-4)
    assert hits[0].url == "https://a.gov.tw/1"
    others = search.neighbors(conn, model, search.vector_of(conn, model, chunk_id), k=3,
                              exclude_owner=(owner_type, owner_id))
    assert chunk_id not in [h.chunk_id for h in others]
    assert "chunk" in search.format_hits(hits)


def test_within_restricts_pool_to_chunks_both_models_embedded(conn):
    _corpus(conn)
    embed.embed_chunks(conn, MODELS["gemini2"], client=mock_client(), commit_each_batch=False)
    embed.embed_chunks(conn, MODELS["qwen3"], client=mock_client(), limit=1, commit_each_batch=False)
    vector = fake_vector("anything")
    assert len(search.neighbors(conn, MODELS["gemini2"], vector, k=10)) == 3
    assert len(search.neighbors(conn, MODELS["gemini2"], vector, k=10, within=[MODELS["qwen3"]])) == 1


def test_gemma_falls_back_to_the_other_model_when_one_is_overloaded():
    from pipeline import gemma

    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        if "31b" in request.url.path:
            return httpx.Response(503, text="high demand")
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [
            {"text": "thinking...", "thought": True}, {"text": "問題？"}]}}]})

    assert gemma.generate("p", httpx.Client(transport=httpx.MockTransport(handler))) == "問題？"
    assert any("31b" in p for p in seen) and any("26b" in p for p in seen)


# ---- semantic eval ----


def test_sentences_split_and_filter():
    text = "推動育兒津貼，減輕家庭負擔。擴大公共托育服務量能。\n- 短\n6"
    assert evaluate._sentences(text) == ["推動育兒津貼，減輕家庭負擔。", "擴大公共托育服務量能。"]


def test_eval_report_shape_and_perfect_self_retrieval(conn):
    long = "。".join(f"第{i}項育兒津貼與托育補助的具體措施說明" for i in range(6)) + "。"
    insert_source_markdown(conn, long, url="https://a.gov.tw/long")
    _corpus(conn)
    model = MODELS["gemini2"]
    client = mock_client()
    embed.embed_chunks(conn, model, client=client, commit_each_batch=False)
    report = evaluate.evaluate(conn, model, sample=10, k=5, client=client)
    assert report["pool"] == 4 and report["sample"] == 1  # only the ≥80-char chunk is sampled
    assert report["self_retrieval"]["recall@1"] == 1.0  # the mock "question" is the chunk text
    assert set(report["cohesion"]) >= {"median", "cross_chunk_baseline", "lift"}
    assert "corpus_exact_dup_rate" in report["duplicates"]
    assert json.loads(evaluate.QUESTION_CACHE.read_text())  # questions cached for the next model
    json.dumps(report)  # the CLI prints it: every value must be JSON-serializable


def test_network_errors_are_retried():
    attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        if attempts["n"] < 3:
            raise httpx.ReadTimeout("hung", request=request)
        return httpx.Response(200, json={"vectors": [fake_vector("甲")]})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    assert embedders.embedder(MODELS["qwen3"], client)(["甲"]) == [fake_vector("甲")]
    assert attempts["n"] == 3
