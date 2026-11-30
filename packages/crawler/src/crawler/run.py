"""Crawler CLI entry point.

    crawler --dry-run              print an empty dry-run result (no request, no writes)
    crawler moj-law                load central 法律 from 全國法規資料庫 into law / law_article
    crawler moj-order              load central 命令 from 全國法規資料庫 into law / law_article
    crawler gazette --file F.zip   load a daily 行政院公報 ZIP into raw_document / source
    crawler pilots                 load the curated pilot policies (nhi, hccg) + their sources
    crawler ly-bills               load 立法院 term-11 議案提案 into source / policy_event
    crawler ey-policies            load 行政院重要政策 listing into policy / source
    crawler dgbas-stats            load 主計總處 key-indicator tables into statistic
    crawler perf-reports           load 施政績效報告 PDFs (text-extracted) into source

The dry-run is what the homepage "試跑爬蟲" button and ``pnpm crawl:dry-run`` exercise; it returns
the same shape as the contracts ``crawlerDryRunSchema``. Real sources need a database.
"""

from __future__ import annotations

import argparse
import json
import sys


def dry_run() -> dict[str, object]:
    """A fixed empty result; sends no request and writes nothing."""

    return {"mode": "dry-run", "fetched": 0}


def run_source(name: str, *, file: str | None = None) -> dict[str, object] | None:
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
    # sources (gazette) read ``file`` from the keyword options.
    with connect() as conn:
        with HttpClient() as client:
            counts = run(conn, client, file=file)
        conn.commit()
    return {"source": name, **counts}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="crawler", description="日常政策所 crawler")
    parser.add_argument(
        "source",
        nargs="?",
        help=(
            "source loader (moj-law, moj-order, gazette, pilots, ly-bills, "
            "ey-policies, dgbas-stats, perf-reports)"
        ),
    )
    parser.add_argument("--file", help="local ZIP for file-based sources (gazette)")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="print an empty dry-run result and exit",
    )
    args = parser.parse_args(argv)

    if args.dry_run or args.source is None:
        print(json.dumps(dry_run(), ensure_ascii=False))
        return 0

    if args.source == "gazette" and not args.file:
        parser.error("source 'gazette' needs --file <daily ZIP>")

    result = run_source(args.source, file=args.file)
    if result is None:
        from crawler.sources import base
        from crawler.sources import registered  # noqa: F401 — populate the registry for the listing

        parser.error(f"unknown source {args.source!r}; known: {', '.join(base.names())}")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
