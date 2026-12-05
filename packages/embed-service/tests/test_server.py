import os
import threading
from http.server import ThreadingHTTPServer

import httpx
import pytest

os.environ["EMBED_FAKE"] = "1"  # never load the real model in tests

from embed_service.embedder import DIM  # noqa: E402
from embed_service.server import Handler  # noqa: E402


@pytest.fixture
def base_url():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    try:
        yield f"http://{host}:{port}"
    finally:
        server.shutdown()
        server.server_close()


def test_health(base_url):
    body = httpx.get(f"{base_url}/health").json()
    assert body == {"status": "ok", "dim": DIM}


def test_embed_returns_a_vector_per_text(base_url):
    response = httpx.post(f"{base_url}/embed", json={"texts": ["新竹先導公車", "食品安全"]})
    assert response.status_code == 200
    body = response.json()
    assert body["dim"] == DIM
    assert len(body["vectors"]) == 2 and all(len(v) == DIM for v in body["vectors"])


def test_bad_body_is_rejected(base_url):
    assert httpx.post(f"{base_url}/embed", json={"nope": 1}).status_code == 400
