"""Pipeline CLI entry point (關聯資訊 stages).

    pipeline chunk           slice sources and law articles into paragraph chunks
    pipeline chunk --check   audit the chunked corpus against the quality guards (exit 1 on failure)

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


def _check_chunk() -> dict[str, object]:
    from crawler.db import connect

    from pipeline import quality

    with connect() as conn:
        return quality.health(conn)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="pipeline", description="日常政策所 pipeline (關聯資訊)")
    sub = parser.add_subparsers(dest="stage")
    chunk_parser = sub.add_parser("chunk", help="slice sources and law articles into paragraph chunks")
    chunk_parser.add_argument(
        "--check", action="store_true", help="audit the chunked corpus (no writes); exit 1 if a guard fails"
    )
    args = parser.parse_args(argv)

    if args.stage == "chunk" and args.check:
        report = _check_chunk()
        print(json.dumps({"stage": "chunk-check", **report}, ensure_ascii=False, indent=2))
        return 0 if report["ok"] else 1
    if args.stage == "chunk":
        print(json.dumps({"stage": "chunk", **_run_chunk()}, ensure_ascii=False))
        return 0

    parser.print_help()
    return 1


if __name__ == "__main__":
    sys.exit(main())
