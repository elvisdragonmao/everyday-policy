"""PostgreSQL access for the crawler.

Shared by the crawler and (later) the pipeline. Reuses the app's env convention
(PGHOST / PGPORT / POSTGRES_PASSWORD) with the fixed everyday_policy role and database.

Like the TS side's ``--env-file-if-exists=.env``, the connection settings are read from a repo
``.env`` when present, so ``uv run ... crawler``/``pipeline`` work from the repo root without
exporting anything. A variable already set in the real environment always wins.
"""

from __future__ import annotations

import os
from pathlib import Path

import psycopg


def _load_dotenv() -> None:
    """Populate missing env vars from the nearest .env at or above the working directory."""

    for folder in (Path.cwd(), *Path.cwd().parents):
        env_file = folder / ".env"
        if not env_file.is_file():
            continue
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            key = key.strip()
            if key and key not in os.environ:
                os.environ[key] = value.strip().strip('"').strip("'")
        return  # the first .env found wins, like dotenv


def connection_params() -> dict[str, object]:
    _load_dotenv()
    return {
        "host": os.environ.get("PGHOST", "127.0.0.1"),
        "port": int(os.environ.get("PGPORT", "5432")),
        "dbname": "everyday_policy",
        "user": "everyday_policy",
        "password": os.environ.get("POSTGRES_PASSWORD", ""),
    }


def connect() -> psycopg.Connection:
    """Open a new connection. The caller commits and closes (use as a context manager)."""

    return psycopg.connect(**connection_params())
