"""Pipeline CLI entry point (關聯資訊 stages).

    pipeline chunk                       slice sources and law articles into paragraph chunks
    pipeline chunk --check               audit the chunked corpus against the quality guards (exit 1 on failure)
    pipeline summarize [--dry-run] [--policy ID ...] [--max-chars N] [--limit N]
                                         生總結: policy short/full summaries via Gemma (layered when long)
    pipeline link                        refresh law-name links (source_law / policy_law, found_by='keyword')
    pipeline relate [--policy ID ...] [--top-sources N] [--top-policies N]
                                         bm25 similarity links per policy (policy_source / policy_policy)
    pipeline relate --chapters [--policy ID ...] [--top-sources N]
                                         bm25 similarity links per 國家施政計畫 ministry chapter (source_source)
    pipeline link-events                 refresh policy_event policy_id / law_id from each event's title
                                         (院會決議 / 施政報告; law names via link's matcher)
    pipeline link-statistics [--policy ID ...] [--dry-run]
                                         refresh policy → statistic-series links (policy_statistic,
                                         found_by='keyword'; needs the qwen3 embed-service sidecar)
    pipeline embed  [--model M]          fill chunk.embedding_<M> (store-only, resumable)
    pipeline index  [--model M]          build the model's HNSW index if missing (setup step)
    pipeline similar --chunk ID | --text "..."  [--model M] [-k N]   nearest chunks, for inspection
    pipeline eval chunks [--model M] [--sample N] [--within M2 ...]  semantic chunk-quality report
    pipeline eval links  [--model M] [--judge]   rank the link-scoring methods on the judged test set
    pipeline eval cutoff                         can a score cutoff drop weak bm25 links? (no LLM calls)
    pipeline eval chapters [--judge]             per-chapter vs whole-plan links for 國家施政計畫
    pipeline eval laws [--model M] [--judge]     bm25 with law chunks present (chunked in a rolled-back txn)

``--model`` defaults to ``EMBED_MODEL`` (else gemini2); known models are in ``pipeline.embedders``.
Stages read the records the crawler stored; summarize, link and relate land here as they are built.
"""

from __future__ import annotations

import argparse
import json
import sys


def _connect():
    from crawler.db import connect

    return connect()


def main(argv: list[str] | None = None) -> int:
    from pipeline.embedders import MODELS

    parser = argparse.ArgumentParser(prog="pipeline", description="日常政策所 pipeline (關聯資訊)")
    sub = parser.add_subparsers(dest="stage")

    chunk_parser = sub.add_parser("chunk", help="slice sources and law articles into paragraph chunks")
    chunk_parser.add_argument(
        "--check", action="store_true", help="audit the chunked corpus (no writes); exit 1 if a guard fails"
    )

    summarize = sub.add_parser("summarize", help="生總結: Gemma policy summaries (cached, layered when long)")
    summarize.add_argument("--dry-run", action="store_true", help="estimate calls / tokens / hours; no Gemma calls")
    summarize.add_argument("--policy", type=int, nargs="+", help="only these policy ids")
    summarize.add_argument("--max-chars", type=int, help="only policies with at most this much evidence")
    summarize.add_argument("--limit", type=int, help="summarize at most this many policies")

    sub.add_parser("link", help="refresh law-name links (found_by='keyword') from official text")
    sub.add_parser("link-events", help="refresh the policy and law of 院會決議 / 施政報告 events, from their titles")

    relate_parser = sub.add_parser("relate", help="refresh policy similarity links (found_by='similarity', bm25)")
    relate_parser.add_argument("--policy", type=int, nargs="+", help="only these policy ids")
    relate_parser.add_argument("--top-sources", type=int, default=10, help="related documents kept per policy")
    relate_parser.add_argument("--top-policies", type=int, default=5, help="related policies kept per policy")
    relate_parser.add_argument("--chapters", action="store_true",
                               help="instead: link each 國家施政計畫 chapter (source_source); --policy picks plans")

    stats_parser = sub.add_parser("link-statistics",
                                  help="refresh policy → statistic-series links (found_by='keyword')")
    stats_parser.add_argument("--policy", type=int, nargs="+", help="only these policy ids")
    stats_parser.add_argument("--dry-run", action="store_true", help="print the links that would be kept; no writes")

    def with_model(p: argparse.ArgumentParser) -> argparse.ArgumentParser:
        p.add_argument("--model", choices=sorted(MODELS), help="embedding model (default: $EMBED_MODEL or gemini2)")
        return p

    embed_parser = with_model(sub.add_parser("embed", help="embed chunks into chunk.embedding_<model> (store-only)"))
    embed_parser.add_argument("--limit", type=int, help="embed at most this many chunks (probe / partial runs)")
    with_model(sub.add_parser("index", help="build the model's HNSW index if missing"))

    similar = with_model(sub.add_parser("similar", help="print the chunks nearest to a chunk or a text"))
    target = similar.add_mutually_exclusive_group(required=True)
    target.add_argument("--chunk", type=int, help="a chunk id: its stored vector is the query")
    target.add_argument("--text", help="free text: embedded with the model, then searched")
    similar.add_argument("-k", type=int, default=10)

    evaluate = sub.add_parser("eval", help="quality reports")
    evaluate.add_argument("what", choices=["chunks", "links", "cutoff", "chapters", "laws"])
    with_model(evaluate)
    evaluate.add_argument("--sample", type=int, default=50)
    evaluate.add_argument("-k", type=int, default=10)
    evaluate.add_argument("--seed", type=int, default=0)
    evaluate.add_argument("--no-questions", action="store_true", help="skip self-retrieval (no Gemma calls)")
    evaluate.add_argument("--judge", action="store_true",
                          help="links: have Gemma judge pooled pairs missing from evals/relate/qrels.jsonl")
    evaluate.add_argument("--within", nargs="+", choices=sorted(MODELS), default=[],
                          help="also require these models' vectors: compare models on the same pool")

    args = parser.parse_args(argv)
    if args.stage is None:
        parser.print_help()
        return 1

    from pipeline.embedders import get_model

    with _connect() as conn:
        if args.stage == "chunk" and args.check:
            from pipeline import quality

            report = quality.health(conn)
            print(json.dumps({"stage": "chunk-check", **report}, ensure_ascii=False, indent=2))
            return 0 if report["ok"] else 1

        if args.stage == "chunk":
            from pipeline import chunk

            counts = chunk.chunk(conn)
            conn.commit()
            print(json.dumps({"stage": "chunk", **counts}, ensure_ascii=False))
            return 0

        if args.stage == "summarize":
            from pipeline import summarize as summ

            if args.dry_run:
                todo = summ.pending(conn, summ.load_evidence(conn, args.policy))
                if args.max_chars:
                    todo = [e for e in todo if e.chars <= args.max_chars]
                todo = todo[: args.limit] if args.limit else todo
                print(json.dumps({"stage": "summarize-plan", **summ.plan(todo)}, ensure_ascii=False, indent=2))
                return 0
            report = summ.summarize(conn, policy_ids=args.policy, max_chars=args.max_chars, limit=args.limit)
            print(json.dumps({"stage": "summarize", **report}, ensure_ascii=False, indent=2))
            return 0

        if args.stage == "link":
            from pipeline import link

            report = link.link(conn)
            conn.commit()
            print(json.dumps({"stage": "link", **report}, ensure_ascii=False, indent=2))
            return 0

        if args.stage == "link-events":
            from pipeline import link_events

            report = link_events.link_events(conn)
            conn.commit()
            print(json.dumps({"stage": "link-events", **report}, ensure_ascii=False, indent=2))
            return 0

        if args.stage == "relate":
            from pipeline import relate

            if args.chapters:
                report = relate.relate_chapters(conn, policy_ids=args.policy, top_sources=args.top_sources)
                print(json.dumps({"stage": "relate-chapters", **report}, ensure_ascii=False, indent=2))
                return 0
            report = relate.relate(conn, policy_ids=args.policy, top_sources=args.top_sources,
                                   top_policies=args.top_policies)
            print(json.dumps({"stage": "relate", **report}, ensure_ascii=False, indent=2))
            return 0

        if args.stage == "link-statistics":
            import httpx

            from pipeline import link_statistics as stats
            from pipeline.embedders import MODELS, embedder

            with httpx.Client(timeout=300.0) as client:
                embed = embedder(MODELS["qwen3"], client)
                if args.dry_run:
                    chosen = stats.plan(conn, embed, policy_ids=args.policy)
                    for pid, choices in chosen.items():
                        for choice in choices:
                            print(json.dumps({"policy": pid, "concept": choice.concept, "score": round(choice.score, 3),
                                              "why": choice.why, "rows": [r[1] for r in choice.rows]},
                                             ensure_ascii=False))
                    return 0
                report = stats.link_statistics(conn, embed, policy_ids=args.policy)
            print(json.dumps({"stage": "link-statistics", **report}, ensure_ascii=False, indent=2))
            return 0

        model = get_model(args.model)

        if args.stage == "embed":
            from pipeline.embed import embed_chunks

            counts = embed_chunks(conn, model, limit=args.limit, progress=True)
            print(json.dumps({"stage": "embed", "model": model.key, **counts}, ensure_ascii=False))
            return 0

        if args.stage == "index":
            from pipeline.embed import ensure_index

            built = ensure_index(conn, model)
            conn.commit()
            print(json.dumps({"stage": "index", "model": model.key, "index": model.index, "built": built}))
            return 0

        if args.stage == "similar":
            import httpx

            from pipeline.embedders import embedder
            from pipeline.search import format_hits, neighbors, vector_of

            if args.chunk is not None:
                vector = vector_of(conn, model, args.chunk)
                if vector is None:
                    raise SystemExit(f"chunk {args.chunk} has no {model.key} embedding")
            else:
                with httpx.Client(timeout=120.0) as client:
                    [vector] = embedder(model, client)([args.text])
            print(format_hits(neighbors(conn, model, vector, k=args.k)))
            conn.commit()  # keep the index if this search had to build it
            return 0

        if args.stage == "eval" and args.what in ("cutoff", "chapters", "laws"):
            from pipeline import relate_tuning

            if args.what == "laws":
                report = relate_tuning.evaluate_law_chunks(conn, get_model(args.model), run_judge=args.judge,
                                                           seed=args.seed)
            elif args.what == "cutoff":
                report = relate_tuning.evaluate_cutoff(conn)
            else:
                report = relate_tuning.evaluate_chapters(conn, run_judge=args.judge, seed=args.seed)
            print(json.dumps(report, ensure_ascii=False, indent=2))
            return 0

        if args.stage == "eval" and args.what == "links":
            from pipeline.relate_eval import evaluate_links

            report = evaluate_links(conn, model, run_judge=args.judge, seed=args.seed)
            print(json.dumps(report, ensure_ascii=False, indent=2))
            return 0

        if args.stage == "eval":
            from pipeline.evaluate import evaluate as run_eval

            report = run_eval(conn, model, sample=args.sample, k=args.k, seed=args.seed,
                              questions=not args.no_questions, within=[get_model(m) for m in args.within])
            conn.commit()  # keep the index if the eval had to build it
            print(json.dumps(report, ensure_ascii=False, indent=2))
            return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
