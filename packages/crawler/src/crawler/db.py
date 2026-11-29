"""PostgreSQL access for the crawler.

Shared by the crawler and (later) the pipeline. Reuses the app's env convention
(PGHOST / PGPORT / POSTGRES_PASSWORD) with the fixed everyday_policy role and database.
"""

from __future__ import annotations

import os

import psycopg


def connection_params() -> dict[str, object]:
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
