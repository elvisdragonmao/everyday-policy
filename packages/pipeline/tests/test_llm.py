import json

import httpx
import pytest

from pipeline import llm


def _client(handler, **kwargs) -> llm.GemmaClient:
    # no-wait limiter + no back-off sleep so tests never actually sleep
    limiter = llm.RateLimiter(rpm=10_000, tpm=10_000_000, sleep=lambda _s: None)
    return llm.GemmaClient(
        api_key="test-key",
        client=httpx.Client(transport=httpx.MockTransport(handler)),
        limiter=limiter,
        sleep=lambda _s: None,
        **kwargs,
    )


def _ok(text: str) -> httpx.Response:
    return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": text}]}}]})


def test_generate_returns_model_text():
    client = _client(lambda request: _ok("hello"))
    assert client.generate("hi") == "hello"


def test_generate_json_strips_code_fence():
    client = _client(lambda request: _ok('```json\n{"ok": true, "n": 3}\n```'))
    assert client.generate_json("give json") == {"ok": True, "n": 3}


def test_generate_json_ignores_thinking_preamble():
    # Gemma 4 reasons out loud, then emits the JSON at the very end (after a stray backtick here).
    noisy = '*   Task: list cities.\n    *   Draft: {"wrong": 1}\n\n    *   `[{"name": "台北"}, {"name": "高雄"}]'
    client = _client(lambda request: _ok(noisy))
    assert client.generate_json("give json") == [{"name": "台北"}, {"name": "高雄"}]


def test_extract_json_takes_the_trailing_value_not_an_interior_draft():
    text = 'reasoning with a draft {"draft": true} and the answer:\n{"short_summary": "s", "full_summary": "f"}'
    assert llm.extract_json(text) == {"short_summary": "s", "full_summary": "f"}


def test_extract_json_raises_on_truncated_trailing_json():
    # budget ran out mid-array: no complete trailing value → raise (caller counts it as a failure)
    with pytest.raises(json.JSONDecodeError):
        llm.extract_json('思考...\n[{"name": "a", "number": 1}, {"name": "b"')


def test_retries_on_503_then_succeeds():
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] < 3:
            return httpx.Response(503, json={"error": {"code": 503, "message": "high demand"}})
        return _ok("recovered")

    client = _client(handler)
    assert client.generate("hi") == "recovered"
    assert calls["n"] == 3  # two 503s, then the success


def test_gives_up_after_max_retries():
    client = _client(
        lambda request: httpx.Response(503, json={"error": {"message": "busy"}}),
        max_retries=3,
    )
    with pytest.raises(llm.LlmError):
        client.generate("hi")


def test_4xx_is_not_retried():
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(400, json={"error": {"message": "bad request"}})

    client = _client(handler)
    with pytest.raises(llm.LlmError):
        client.generate("hi")
    assert calls["n"] == 1  # a 400 fails immediately, no retry


def test_missing_key_raises_before_any_request():
    client = llm.GemmaClient(api_key="", client=httpx.Client(transport=httpx.MockTransport(_ok)))
    with pytest.raises(llm.MissingApiKey):
        client.generate("hi")


def test_rate_limiter_waits_when_token_window_is_full():
    slept: list[float] = []
    clock = {"t": 0.0}
    limiter = llm.RateLimiter(
        rpm=100,
        tpm=100,
        sleep=lambda s: (slept.append(s), clock.__setitem__("t", clock["t"] + s)),
        now=lambda: clock["t"],
    )
    limiter.acquire(100)  # fills the token window
    limiter.acquire(100)  # must wait ~60s for the first to age out
    assert slept and abs(sum(slept) - 60) < 1


def test_count_tokens_reads_total():
    client = _client(lambda request: httpx.Response(200, json={"totalTokens": 42}))
    assert client.count_tokens("some text") == 42


def test_estimate_tokens_is_nonzero():
    assert llm.estimate_tokens("") == 1
    assert llm.estimate_tokens("abcd") == 4
