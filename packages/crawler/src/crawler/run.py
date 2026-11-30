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
from pathlib import Path


def dry_run() -> dict[str, object]:
    """A fixed empty result; sends no request and writes nothing."""

    return {"mode": "dry-run", "fetched": 0}


def run_source(name: str, *, file: str | None = None) -> dict[str, object] | None:
    """Run a named source loader end to end, or return None if the name is unknown."""

    # Imported lazily so --dry-run works without a database driver or connection.
    from crawler.db import connect
    from crawler.http import HttpClient
    from crawler.sources import (
        base,
        dgbas_stats,
        ey_policies,
        gazette,
        ly_bills,
        moj_law,
        perf_reports,
        pilots,
    )
    from crawler.sources import registered  # noqa: F401 — imports register registry-based sources

    # Registry-based sources (the new uniform contract) take precedence; each owns its fetch/load
    # loop and we only supply an open connection + client. Legacy loaders fall through to the chain
    # below until they are ported onto this contract.
    run = base.get(name)
    if run is not None:
        with connect() as conn:
            with HttpClient() as client:
                counts = run(conn, client, file=file)
            conn.commit()
        return {"source": name, **counts}

    moj_urls = {"moj-law": moj_law.LAW_JSON_URL, "moj-order": moj_law.ORDER_JSON_URL}

    if name in moj_urls:
        with connect() as conn:
            with HttpClient() as client:
                raw_document_id = moj_law.fetch(client, conn, url=moj_urls[name])
            counts = moj_law.load(conn, raw_document_id)
            conn.commit()
        return {"source": name, **counts}

    if name == "gazette":
        xml_bytes = gazette.read_zip(Path(file).read_bytes())
        with connect() as conn:
            counts = gazette.load(conn, xml_bytes)
            conn.commit()
        return {"source": name, **counts}

    if name == "ly-bills":
        with connect() as conn:
            with HttpClient() as client:
                raw_document_id = ly_bills.fetch(client, conn)
            counts = ly_bills.load(conn, raw_document_id)
            conn.commit()
        return {"source": name, **counts}

    if name == "perf-reports":
        totals = {"sources": 0}
        with connect() as conn:
            with HttpClient() as client:
                for report in perf_reports.REPORTS:
                    raw_document_id = perf_reports.fetch(client, conn, report)
                    if raw_document_id is None:
                        continue
                    counts = perf_reports.load(conn, raw_document_id, report)
                    totals["sources"] += counts["sources"]
            conn.commit()
        return {"source": name, "reports": len(perf_reports.REPORTS), **totals}

    if name == "dgbas-stats":
        totals = {"observations": 0, "statistics": 0}
        with connect() as conn:
            with HttpClient() as client:
                for dataset in dgbas_stats.DATASETS:
                    raw_document_id = dgbas_stats.fetch(client, conn, dataset)
                    counts = dgbas_stats.load(conn, raw_document_id, dataset)
                    for key in totals:
                        totals[key] += counts[key]
            conn.commit()
        return {"source": name, "datasets": len(dgbas_stats.DATASETS), **totals}

    if name == "ey-policies":
        totals = {"policies": 0, "sources": 0, "links": 0}
        with connect() as conn:
            with HttpClient() as client:
                items = ey_policies.fetch_listing(client)
                for item in items:
                    detail = ey_policies.fetch_detail_text(client, item)
                    if detail is None:
                        continue
                    counts = ey_policies.load(conn, item, detail)
                    for key in totals:
                        totals[key] += counts[key]
            conn.commit()
        return {"source": name, "items": len(items), **totals}

    if name == "pilots":
        totals = {"policies": 0, "sources": 0, "links": 0}
        with connect() as conn:
            with HttpClient() as client:
                for pilot in pilots.PILOTS.values():
                    stored = pilots.fetch(client, conn, pilot)
                    counts = pilots.load(conn, pilot, stored)
                    for key in totals:
                        totals[key] += counts[key]
            conn.commit()
        return {"source": name, **totals}

    return None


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

        extra = f" (also: {', '.join(base.names())})" if base.names() else ""
        parser.error(f"unknown source {args.source!r}{extra}")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
