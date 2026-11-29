"""The embedding sidecar: POST /embed -> vector(1024), GET /health.

A minimal stdlib HTTP server (no web framework) so the base install stays dependency-free. The
embedder is built lazily on the first request, so starting the server — and the real model's weight
download — is deferred until something actually embeds. Two callers hit this: the pipeline's
``embed`` stage (fills chunk.embedding) and, later, the TS API (embeds the user's query).
"""

from __future__ import annotations

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from embed_service.embedder import DIM, Embedder, get_embedder

_embedder: Embedder | None = None


def _embedder_once() -> Embedder:
    global _embedder
    if _embedder is None:
        _embedder = get_embedder()
    return _embedder


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/health":
            self._json(200, {"status": "ok", "dim": DIM})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self) -> None:
        if self.path != "/embed":
            self._json(404, {"error": "not found"})
            return
        length = int(self.headers.get("Content-Length", "0"))
        try:
            payload = json.loads(self.rfile.read(length) or b"{}")
            texts = payload["texts"]
            if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
                raise ValueError
        except (ValueError, KeyError, TypeError):
            self._json(400, {"error": 'body must be {"texts": ["...", ...]}'})
            return
        vectors = _embedder_once().embed(texts)
        self._json(200, {"vectors": vectors, "dim": DIM})

    def _json(self, code: int, obj: object) -> None:
        data = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_args) -> None:  # quiet by default
        pass


def main() -> None:
    host = os.environ.get("EMBED_HOST", "127.0.0.1")
    port = int(os.environ.get("EMBED_PORT", "8000"))
    mode = "fake" if os.environ.get("EMBED_FAKE") == "1" else "model"
    server = ThreadingHTTPServer((host, port), Handler)
    print(f"embed-service on http://{host}:{port} (dim={DIM}, {mode})", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
