import logging
import time

import httpx

from crawler.http import BROWSER_USER_AGENT, HttpClient


def test_sends_browser_user_agent():
    seen: dict[str, str | None] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["ua"] = request.headers.get("user-agent")
        return httpx.Response(200, text="ok")

    with HttpClient(transport=httpx.MockTransport(handler), min_interval=0) as client:
        response = client.get("https://example.gov.tw/page")

    assert response.status_code == 200
    assert seen["ua"] == BROWSER_USER_AGENT
    assert "Mozilla/5.0" in (seen["ua"] or "")


def test_sends_full_browser_header_set():
    # some gov sites (nhi.gov.tw) 403 a UA-only request, so we send the headers a real navigation does
    seen: dict[str, httpx.Headers] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["headers"] = request.headers
        return httpx.Response(200, text="ok")

    with HttpClient(transport=httpx.MockTransport(handler), min_interval=0) as client:
        client.get("https://example.gov.tw/page")

    headers = seen["headers"]
    assert headers.get("accept-language", "").startswith("zh-TW")
    assert headers.get("sec-fetch-mode") == "navigate"
    assert headers.get("upgrade-insecure-requests") == "1"


def test_rate_limits_per_host():
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="ok")

    with HttpClient(transport=httpx.MockTransport(handler), min_interval=0.2) as client:
        start = time.monotonic()
        client.get("https://example.gov.tw/a")  # first request: no wait
        client.get("https://example.gov.tw/b")  # second: must wait min_interval
        elapsed = time.monotonic() - start

    assert elapsed >= 0.2


def test_retries_on_server_error_then_succeeds(caplog):
    calls = {"n": 0}

    def handler(_request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(503, text="busy")
        return httpx.Response(200, text="ok")

    with HttpClient(transport=httpx.MockTransport(handler), min_interval=0, backoff=0) as client:
        with caplog.at_level(logging.WARNING, logger="crawler.http"):
            response = client.get("https://example.gov.tw/x")

    assert response.status_code == 200
    assert calls["n"] == 2
    assert any("503" in record.getMessage() for record in caplog.records)


def test_logs_non_200_without_retrying(caplog):
    calls = {"n": 0}

    def handler(_request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(404, text="missing")

    with HttpClient(
        transport=httpx.MockTransport(handler), min_interval=0, backoff=0, max_retries=3
    ) as client:
        with caplog.at_level(logging.WARNING, logger="crawler.http"):
            response = client.get("https://example.gov.tw/missing")

    assert response.status_code == 404
    assert calls["n"] == 1  # 4xx is returned, not retried
    assert any("404" in record.getMessage() for record in caplog.records)
