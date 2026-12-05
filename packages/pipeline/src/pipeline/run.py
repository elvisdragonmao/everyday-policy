"""Pipeline CLI entry point (關聯資訊 stages).

    pipeline chunk     slice sources and law articles into paragraph chunks

Stages read the records the crawler stored; more land here as they are built
(summarize, embed, index, link, relate). Each commits once on success.
"""

from __future__ import annotations

import argparse
import json
import sys


def _run_chunk() -> dict[str, object]:
    from crawler.db import connect

    from pipeline import chunk

    with connect() as conn:
        counts = chunk.chunk(conn)
        conn.commit()
    return counts


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="pipeline", description="日常政策所 pipeline (關聯資訊)")
    sub = parser.add_subparsers(dest="stage")
    sub.add_parser("chunk", help="slice sources and law articles into paragraph chunks")
    args = parser.parse_args(argv)

    if args.stage == "chunk":
        print(json.dumps({"stage": "chunk", **_run_chunk()}, ensure_ascii=False))
        return 0

    parser.print_help()
    return 1


if __name__ == "__main__":
    sys.exit(main())
