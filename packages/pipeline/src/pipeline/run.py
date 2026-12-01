"""Pipeline CLI entry point.

    pipeline link              keyword-link sources and policies to the laws they name
    pipeline chunk             slice policies, law articles and sources into search chunks
    pipeline embed             fill chunk.embedding via the embed sidecar (EMBED_ENDPOINT)
                               --rebuild-index drops the HNSW index, backfills, then rebuilds it
    pipeline stats             extract statistics from 績效報告 with Gemma (verbatim-quote checked)
                               --dry-run reports the token backlog without calling Gemma
    pipeline summarize         write each policy's short/full summary with Gemma (cached by hash)
                               --force rewrites every policy; --dry-run reports the backlog
    pipeline run-pending       one drain pass of every Gemma stage (summarize + stats), for a
                               scheduled runner; fast-fails a 503'd item and leaves it for next run
                               (--max-retries caps in-process retries; default 2)
    pipeline status            print pending counts + oldest-pending age per stage, as JSON, for
                               alerting; --max-age-hours N exits 2 when a backlog is older than N
    pipeline search <query>    BM25 (Jieba) keyword search; add --hybrid for BM25 + vector (RRF),
                               or --policy to roll hits up to the policy they are evidence for

Processing stages read the records the crawler stored and never touch the network. More stages
(summaries, page generation) land here as later tasks.
"""

from __future__ import annotations

import argparse
import json
import sys


def _run_link() -> dict[str, object]:
    from crawler.db import connect
    from pipeline import link

    with connect() as conn:
        counts = link.run(conn)
        conn.commit()
    return counts


def _run_chunk() -> dict[str, object]:
    from crawler.db import connect
    from pipeline import chunk

    with connect() as conn:
        counts = chunk.chunk(conn)
        conn.commit()
    return counts


def _run_embed(rebuild_index: bool) -> dict[str, object]:
    from crawler.db import connect
    from pipeline import embed

    with connect() as conn:
        if rebuild_index:
            embed.drop_vector_index(conn)
        counts = embed.embed_chunks(conn)
        if rebuild_index:
            embed.create_vector_index(conn)
        conn.commit()
    return counts


def _run_stats(limit: int | None, dry_run: bool) -> dict[str, object]:
    from crawler.db import connect
    from pipeline import stats

    with connect() as conn:
        return stats.run_stats(conn, limit=limit, dry_run=dry_run)


def _run_summarize(limit: int | None, dry_run: bool, force: bool) -> dict[str, object]:
    from crawler.db import connect
    from pipeline import summarize

    with connect() as conn:
        return summarize.run_summaries(conn, limit=limit, dry_run=dry_run, force=force)


def _run_pending(limit: int | None, max_retries: int) -> int:
    """One drain pass of every Gemma stage, for a scheduled (cron/systemd) runner.

    Each stage is re-run against its DB-derived backlog, so a transient 503 just leaves an item
    pending for the next scheduled tick — the scheduler is the retry loop. A low ``max_retries``
    (fast-fail) is deliberate: a worker should not block for minutes riding out one segment's 503
    when the next run will retry it with fresh capacity. A missing key is systemic — report and
    exit non-zero so the scheduler surfaces it rather than silently doing nothing every tick.
    """

    from crawler.db import connect
    from pipeline import llm, stats, summarize

    client = llm.GemmaClient(max_retries=max_retries)
    try:
        with connect() as conn:
            summaries = summarize.run_summaries(conn, client, limit=limit)
        with connect() as conn:
            statistics = stats.run_stats(conn, client, limit=limit)
    except llm.MissingApiKey as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps({"summaries": summaries, "stats": statistics}, ensure_ascii=False))
    return 0


def _run_status(max_age_hours: float | None) -> int:
    """Print the pending/oldest-age read-out as JSON. Exit 2 on a stale backlog (for alerting)."""

    from crawler.db import connect
    from pipeline import status

    with connect() as conn:
        report = status.collect(conn)
    print(json.dumps(report, ensure_ascii=False))
    if max_age_hours is not None:
        oldest = status.max_pending_age_seconds(report)
        if oldest is not None and oldest > max_age_hours * 3600:
            return 2  # a pending item has outlived the threshold — the backlog is not draining
    return 0


def _run_search(query: str, limit: int, hybrid: bool, policy: bool) -> int:
    import httpx

    from crawler.db import connect
    from pipeline import search

    with connect() as conn:
        if policy:
            # roll chunk hits up to the policy they are evidence for (whole-document, hybrid retrieval)
            try:
                hits = search.policy_search(conn, query, limit=limit)
                mode = "policy (rollup)"
            except httpx.HTTPError as error:
                print(f"[warn] embed sidecar unavailable ({error!r}); using keyword search")
                hits = search.keyword_search(conn, query, limit=limit)
                mode = "keyword (fallback)"
        elif hybrid:
            try:
                hits = search.hybrid_search(conn, query, limit=limit)
                mode = "hybrid"
            except httpx.HTTPError as error:
                print(f"[warn] embed sidecar unavailable ({error!r}); using keyword search")
                hits = search.keyword_search(conn, query, limit=limit)
                mode = "keyword (fallback)"
        else:
            hits = search.keyword_search(conn, query, limit=limit)
            mode = "keyword"

    if not hits:
        print(f"no matches for {query!r} [{mode}]")
        return 0

    # Group by owner type so each type's contribution (its own top-k before fusion) is visible,
    # rather than a flat list where you cannot tell which type retrieved what.
    type_order = ["policy", "source", "law_article"]
    type_labels = {"policy": "政策", "source": "來源", "law_article": "法條"}
    by_type: dict[str, list] = {}
    for hit in hits:
        by_type.setdefault(hit.owner_type, []).append(hit)

    print(f"{len(hits)} results for {query!r} [{mode}]:\n")
    for owner_type in type_order + [t for t in by_type if t not in type_order]:
        group = by_type.get(owner_type)
        if not group:
            continue
        print(f"— {type_labels.get(owner_type, owner_type)} ({len(group)}) —")
        for hit in group:
            snippet = hit.text[:70].replace("\n", " ")
            print(f"  [{hit.score:5.2f}] {hit.label}")
            print(f"         {snippet}…")
        print()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="pipeline", description="日常政策所 processing pipeline")
    parser.add_argument(
        "stage",
        help="processing stage (link, chunk, embed, stats, summarize, run-pending, status, search)",
    )
    parser.add_argument("query", nargs="*", help="search terms (for the 'search' stage)")
    parser.add_argument(
        "--limit", type=int, default=None, help="search result count (default 10) / stage record cap"
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Gemma stages (stats, summarize): report the token backlog without calling the model",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="summarize: rewrite every policy, ignoring the summary cache",
    )
    parser.add_argument(
        "--rebuild-index",
        action="store_true",
        help="embed: drop the HNSW index, backfill, then rebuild it (faster for a big backfill)",
    )
    parser.add_argument(
        "--hybrid", action="store_true", help="BM25 + vector (needs the embed sidecar)"
    )
    parser.add_argument(
        "--policy",
        action="store_true",
        help="search: roll hits up to the policy they are evidence for (whole-document, hybrid)",
    )
    parser.add_argument(
        "--max-retries",
        type=int,
        default=2,
        help="run-pending: in-process retries per Gemma call before leaving the item for next run",
    )
    parser.add_argument(
        "--max-age-hours",
        type=float,
        default=None,
        help="status: exit 2 when a stage's oldest pending item is older than this many hours",
    )
    args = parser.parse_args(argv)

    if args.stage == "search":
        query = " ".join(args.query).strip()
        if not query:
            parser.error("stage 'search' needs a query, e.g. pipeline search 健保")
        return _run_search(query, args.limit or 10, args.hybrid, args.policy)

    if args.stage == "embed":
        print(json.dumps(_run_embed(args.rebuild_index), ensure_ascii=False))
        return 0

    if args.stage == "stats":
        print(json.dumps(_run_stats(args.limit, args.dry_run), ensure_ascii=False))
        return 0

    if args.stage == "summarize":
        print(json.dumps(_run_summarize(args.limit, args.dry_run, args.force), ensure_ascii=False))
        return 0

    if args.stage == "run-pending":
        return _run_pending(args.limit, args.max_retries)

    if args.stage == "status":
        return _run_status(args.max_age_hours)

    stages = {"link": _run_link, "chunk": _run_chunk}
    if args.stage not in stages:
        parser.error(f"unknown stage {args.stage!r}")
    print(json.dumps(stages[args.stage](), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
