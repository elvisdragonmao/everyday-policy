"""Crawler CLI entry point.

    crawler --dry-run      print an empty dry-run result (no request, no writes)
    crawler <source>       run a source loader (none registered yet)

The dry-run is what the homepage "試跑爬蟲" button and ``pnpm crawl:dry-run`` exercise; it
returns the same shape as the contracts ``crawlerDryRunSchema``.
"""

from __future__ import annotations

import argparse
import json
import sys


def dry_run() -> dict[str, object]:
    """A fixed empty result; sends no request and writes nothing."""

    return {"mode": "dry-run", "fetched": 0}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="crawler", description="日常政策所 crawler")
    parser.add_argument("source", nargs="?", help="source loader to run")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="print an empty dry-run result and exit",
    )
    args = parser.parse_args(argv)

    if args.dry_run or args.source is None:
        print(json.dumps(dry_run(), ensure_ascii=False))
        return 0

    parser.error(f"unknown source {args.source!r}: no loaders are registered yet")
    return 2  # unreachable; parser.error exits


if __name__ == "__main__":
    sys.exit(main())
