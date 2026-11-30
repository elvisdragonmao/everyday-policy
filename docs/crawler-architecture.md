# Crawler architecture: scaling to per-agency sources

This document records _why_ the crawler is moving to a per-agency framework, _what_ that framework is, and the _order_ we migrate to it. It is the companion to [knowledge-graph.md](knowledge-graph.md) — the crawler is what fills the graph, and a specific discovery about how government publishes its data is what drives this change.

## The discovery that forces this

Chasing why the 二代健保補充保險費 pilot had **no `policy_law` link**, we traced the policy on the
健保署 site and found its real structure (verified in a browser, not from memory):

```
衛生福利部中央健康保險署 › 重要政策 › 二代健保         (a policy HUB)
   ├─ 法案內容  → 全民健保法相關法規                  (a curated law list!)
   │     法律:   1. 全民健康保險法
   │             2. 衛生福利部中央健康保險署組織法
   │     法規命令: …全民健康保險扣取及繳納補充保險費辦法…  (+36)
   ├─ 說帖        (explainer)
   ├─ 補充保險費作業區  (operations)
   ├─ Q&A · 實例說明 · 影音文宣 …
```

Two facts changed the plan:

1. **The authoritative source names the law in full** — `全民健康保險法` — which appears in **0 of the 23 documents we actually crawled**. We never fetched this page; the pilot grabbed a weaker MOHW landing page instead.
2. **The agency already published the `policy → law` edges.** That 法案內容 page is a _human-curated, authoritative_ list of the exact laws governing the policy, by full formal name. Harvesting it beats every link-inference we considered — keyword-on-prose (footer noise) and embedding similarity (fuzzy) — because the regulator did the linking.

**Conclusion:** the highest-value crawl target is the **per-agency policy hub** (`重要政策/<policy>` and its `相關法規` child), not the central listings we started with. Different agencies keep their policy information — and its legal basis — on their own sites, in their own structure. Covering them needs a crawler _per agency_, and the framework has to make that cheap. (This is the concrete form of the high-level plan's open decision #2, "scattered / page-less policy discovery.")

## What the current structure already gives us

The foundation is sound and was built with this in mind. Source-agnostic helpers that every agency parser reuses for free:

| helper             | role                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `crawler/http.py`  | the only code that touches the network: browser UA, ≤1 req/s/host, retries, logs every non-200, robots |
| `crawler/raw.py`   | `save_raw_document()` — content hash, one `raw_document` row; parsers read it, never the network       |
| `crawler/html.py`  | `extract_text()` — shared _content-only_ fallback (drops `script/style/svg/head`)                      |
| `crawler/pdf.py`   | PDF text extraction (PyMuPDF)                                                                          |
| `crawler/dates.py` | ROC → ISO date conversion                                                                              |
| `crawler/db.py`    | connection + `.env` loading                                                                            |

Plus two design choices that anticipate per-agency work:

- **`sources/*.py`, one module per source** — the reserved home for per-agency parsers. `html.py`'s own docstring states the split: _"Structured per-agency parsing … lives in each `sources/*` module; this is the shared, content-only fallback."_
- **A proven data-driven pattern:** [`sources/pilots.py`](../packages/crawler/src/crawler/sources/pilots.py) maps a key → a declarative `PilotPolicy` (URL list + metadata) in a `PILOTS` dict, with one generic fetch/load. An agency whose need is "curated URLs → save raw → extract text" is a **new dict entry, zero new code**.

## The three gaps that stop it scaling

1. **No source registry.** [`run.py::run_source`](../packages/crawler/src/crawler/run.py) is a hand-grown `if/elif` chain with a **bespoke orchestration loop inlined per source**, and no uniform contract: `moj` is `fetch`+`load`; `ey` is `fetch_listing`+`fetch_detail`+`load`; `pilots` iterates a dict; `perf-reports`/`dgbas` loop their own constant lists. Twenty agencies ⇒ twenty branches and twenty inlined loops. Every new source reinvents its wiring.
2. **No structured harvest of the law list.** The win above needs _structured_ parsing (find the `相關法規` child, read the law-name list into edges). Generic `extract_text` yields prose, not edges — that logic must live in a per-agency parser (or a generic law-list recognizer).
3. **`extract_text` keeps nav/footer.** It drops scripts/styles but not `nav`/`header`/`footer`, so chrome — including .gov.tw footer law links — lands in `raw_text`. This is the exact footer-noise that made body-text keyword linking unusable (the 補充費 page matched 遊說法 from its footer).

## Target framework

### 1. A source registry + a uniform `Source` contract

Replace the `run_source` switch with a registry. Each source module exposes **one** entry point that owns its own fetch/load loop internally; `run.py` becomes a thin dispatcher.

```python
# crawler/sources/base.py  (sketch)
class Source(Protocol):
    name: str                       # CLI name, e.g. "nhi"
    def run(self, conn, client, **opts) -> dict[str, int]: ...

# registry: name -> Source; run.py does registry[name].run(conn, client)
```

Adding an agency becomes **"drop a module, register it"** — not "edit a switch." The per-source loops that currently live in `run_source` move into each module's `run()`. This is the single change that most unblocks per-agency scaling, and it is step (a) of the migration.

### 2. Three tiers of per-agency source (they coexist)

| tier                                         | when                                   | cost                                 | gives us                                                          |
| -------------------------------------------- | -------------------------------------- | ------------------------------------ | ----------------------------------------------------------------- |
| **A — data-driven curation**                 | curated URLs + generic text are enough | a `PILOTS`-style dict entry; no code | `raw_document` + `source` + `policy_source`                       |
| **B — per-agency parser** (`sources/nhi.py`) | we want the structured win             | one module                           | the above **+ authoritative `policy_law` from the 相關法規 list** |
| **C — generic hub-crawler**                  | once B reveals a common shape          | heuristic engine                     | tier-B value across many agencies without a module each           |

Tier B is where the value is and where we start (the NHI reference parser, step (b)). Tier C is a later optimization, attempted only after a couple of tier-B parsers show the shared pattern.

### 3. Strip page chrome

Give `extract_text` (or a content-region helper) nav/header/footer removal, so the generic fallback stops injecting footer noise — independent of which tier an agency uses.

## How this feeds the knowledge graph

A tier-B parser turns an agency's `相關法規` page into `policy_law` edges **by full law name, from the authority itself**. That is a higher grade of link than the two in [knowledge-graph.md](knowledge-graph.md):

- better than `found_by='keyword'` over prose (no footer noise — it's a clean law list),
- better than `found_by='llm'` embedding similarity (authoritative, not fuzzy).

**Open question for the graph:** the `found_by` enum is `keyword | llm | manual`. An agency-curated list matched to our `law` table is mechanically a keyword match but _authoritative_ in origin — worth considering a new `found_by='official'` (or a high `score`) so consumers can prefer it. Decide when the NHI parser lands.

## Migration order

1. **(a) Registry + `Source` contract.** Introduce the registry and port `run.py` to it. _No crawler behaviour changes yet_ — this is pure plumbing, kept green by the existing per-source tests.
2. **(b) `sources/nhi.py` — the reference tier-B parser.** Crawl the 二代健保 hub, follow 法案內容, parse the law-name list, write authoritative `policy_law` for the pilot. Proves the pattern end-to-end and finally satisfies Task 8's pilot done-when (補充費 → 全民健康保險法).
3. **Migrate existing sources onto the new contract.** Once the NHI parser works well, port `moj_law`, `gazette`, `ly_bills`, `dgbas_stats`, `ey_policies`, `perf_reports`, `pilots` to the `Source` contract so **every source is consistent** — one shape, one registry, loops out of `run.py`. (Requested explicitly: consistency across all sources is the end state.)
4. **Then** revisit tier C (generic hub-crawler) and the `found_by='official'` question with real tier-B experience.

Steps 1–2 are additive and low-risk; step 3 touches every loader but is mechanical (move the loop, keep the logic) and guarded by each source's existing fixture test.
