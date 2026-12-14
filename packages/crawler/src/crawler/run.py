"""Crawler CLI entry point.

    crawler                        print an empty dry-run result (no request, no writes)
    crawler --dry-run              the same, explicitly
    crawler --list                 list the registered source names
    crawler <source>               run a registered source end to end (needs a database)
    crawler <source> --file F      run a file-based source from a local file
    crawler threads [--policy ID ...] [--limit N]
                                   search policy titles on Threads (default: policies not searched yet)
    crawler setn|pts [--since YYYY-MM-DD] [--limit N]
                                   三立 / 公視 news stories from the sitemaps (the last ~3 days), or
                                   back to --since by walking article IDs

The dry-run is what the homepage "試跑爬蟲" button and ``pnpm crawl:dry-run`` exercise; it returns
the same shape as the contracts ``crawlerDryRunSchema``. Real sources need a migrated database.

No source is hardcoded here. A source registers itself on the ``base`` registry (see
``sources/base.py``) and is imported once by ``sources/registered.py``; this dispatcher only looks
the name up and calls it, so adding a source never edits this file.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import date


def dry_run() -> dict[str, object]:
    """A fixed empty result; sends no request and writes nothing."""

    return {"mode": "dry-run", "fetched": 0}


def run_source(
    name: str,
    *,
    file: str | None = None,
    policy: list[int] | None = None,
    limit: int | None = None,
    since: date | None = None,
) -> dict[str, object] | None:
    """Run a named source loader end to end, or return None if the name is unknown."""

    # Imported lazily so --dry-run works without a database driver or connection. Importing
    # ``registered`` registers every source on the ``base`` registry as a side effect.
    from crawler.db import connect
    from crawler.http import HttpClient
    from crawler.sources import base, registered  # noqa: F401

    run = base.get(name)
    if run is None:
        return None
    # Every source owns its own fetch/load loop behind the uniform run(conn, client, **opts); the
    # dispatcher only supplies an open connection + client and commits once on success. File-based
    # sources read ``file``, per-policy ones ``policy`` / ``limit``, and news ones ``since`` / ``limit``,
    # from the keyword options; every source accepts and ignores the others.
    with connect() as conn:
        with HttpClient() as client:
            counts = run(conn, client, file=file, policy=policy, limit=limit, since=since)
        conn.commit()
    return {"source": name, **counts}


def _registered_names() -> list[str]:
    """The registered source names (empty until the first source module is added)."""

    from crawler.sources import base, registered  # noqa: F401 — import populates the registry

    return base.names()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="crawler", description="日常政策所 crawler")
    parser.add_argument("source", nargs="?", help="a registered source name (see --list)")
    parser.add_argument("--file", help="local file for file-based sources")
    parser.add_argument("--policy", type=int, nargs="+", help="per-policy sources (threads): only these policy ids")
    parser.add_argument("--limit", type=int, help="threads: at most this many policies; setn, pts: at most this many stories")
    parser.add_argument("--since", type=date.fromisoformat, help="setn, pts: backfill stories published on or after this date")
    parser.add_argument("--list", action="store_true", help="list registered source names and exit")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="print an empty dry-run result and exit",
    )
    args = parser.parse_args(argv)

    if args.list:
        print(json.dumps({"sources": _registered_names()}, ensure_ascii=False))
        return 0

    if args.dry_run or args.source is None:
        print(json.dumps(dry_run(), ensure_ascii=False))
        return 0

    result = run_source(args.source, file=args.file, policy=args.policy, limit=args.limit, since=args.since)
    if result is None:
        known = _registered_names()
        hint = ", ".join(known) if known else "none registered yet"
        parser.error(f"unknown source {args.source!r}; known: {hint}")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
