"""Pipeline CLI entry point.

    pipeline link    keyword-link sources and policies to the laws they name

Processing stages read the records the crawler stored and never touch the network. More stages
(statistics, summaries, chunking, embeddings, search) land here as later tasks.
"""

from __future__ import annotations

import argparse
import json
import sys


def run_stage(name: str) -> dict[str, object] | None:
    """Run a named processing stage, or return None if the name is unknown."""

    from crawler.db import connect  # shared connection helper (crawler/db.py)
    from pipeline import link

    if name == "link":
        with connect() as conn:
            counts = link.run(conn)
            conn.commit()
        return counts

    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="pipeline", description="日常政策所 processing pipeline")
    parser.add_argument("stage", help="processing stage (link)")
    args = parser.parse_args(argv)

    result = run_stage(args.stage)
    if result is None:
        parser.error(f"unknown stage {args.stage!r}")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
