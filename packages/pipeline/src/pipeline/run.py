"""Pipeline CLI entry point.

    pipeline link              keyword-link sources and policies to the laws they name
    pipeline chunk             slice policies, law articles and sources into search chunks
    pipeline embed             fill chunk.embedding via the embed sidecar (EMBED_ENDPOINT)
                               --rebuild-index drops the HNSW index, backfills, then rebuilds it
    pipeline stats             extract statistics from 績效報告 with Gemma (verbatim-quote checked)
                               --dry-run reports the token backlog without calling Gemma
    pipeline summarize         write each policy's short/full summary with Gemma (cached by hash)
                               --force rewrites every policy; --dry-run reports the backlog
    pipeline search <query>    BM25 (Jieba) keyword search; add --hybrid for BM25 + vector (RRF)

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


def _run_search(query: str, limit: int, hybrid: bool) -> int:
    import httpx

    from crawler.db import connect
    from pipeline import search

    with connect() as conn:
        if hybrid:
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
    print(f"top {len(hits)} for {query!r} [{mode}]:\n")
    for rank, hit in enumerate(hits, 1):
        snippet = hit.text[:70].replace("\n", " ")
        print(f"{rank:>2}. [{hit.score:5.2f}] {hit.label}  ({hit.owner_type})")
        print(f"    {snippet}…")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="pipeline", description="日常政策所 processing pipeline")
    parser.add_argument(
        "stage", help="processing stage (link, chunk, embed, stats, summarize, search)"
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
    args = parser.parse_args(argv)

    if args.stage == "search":
        query = " ".join(args.query).strip()
        if not query:
            parser.error("stage 'search' needs a query, e.g. pipeline search 健保")
        return _run_search(query, args.limit or 10, args.hybrid)

    if args.stage == "embed":
        print(json.dumps(_run_embed(args.rebuild_index), ensure_ascii=False))
        return 0

    if args.stage == "stats":
        print(json.dumps(_run_stats(args.limit, args.dry_run), ensure_ascii=False))
        return 0

    if args.stage == "summarize":
        print(json.dumps(_run_summarize(args.limit, args.dry_run, args.force), ensure_ascii=False))
        return 0

    stages = {"link": _run_link, "chunk": _run_chunk}
    if args.stage not in stages:
        parser.error(f"unknown stage {args.stage!r}")
    print(json.dumps(stages[args.stage](), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
