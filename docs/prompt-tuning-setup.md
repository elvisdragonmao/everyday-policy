# Set up a local copy for prompt tuning

This guide takes you from a fresh clone to generating pages on your own machine, so you can tune the prompts in [`apps/api/prompts/`](../apps/api/prompts/README.md).

There are two ways to get the data:

- **Load a snapshot** from the team (step 3A). Setup takes about 15 minutes.
- **Crawl and link it yourself** (step 3B). This takes several hours, mostly unattended.

## What you need

- **Node.js 24.15.0** and **pnpm**. Run `corepack enable` once; pnpm's version comes from `package.json`.
- **Docker** (Docker Desktop on macOS or Windows).
- **One model provider**. Use the Claude Code or Codex CLI with an account login, or provide an Anthropic or OpenAI API key. Every model call uses that account’s quota or API credit.
- **For 3A:** the database snapshot `everyday-policy.dump` (about 210 MB). Ask the team for the Google Drive link and download it.
  - It contains the crawled data: 448 policies, 2,338 official documents, 11,809 laws with 222,172 articles, 362 statistic series (9,813 data points), the links between them and the search index.
  - It has no user accounts, sessions, chat history or generated question pages.
- **For 3B:** [uv](https://docs.astral.sh/uv/), which runs the Python crawler and pipeline, and about 5 GB of free disk.

## 1. Install

```sh
git clone https://github.com/elvisdragonmao/everyday-policy.git
cd everyday-policy
cp .env.example .env
pnpm install --frozen-lockfile
```

For direct API access, configure an admin password of at least 16 characters (`ADMIN_MASTER_PASSWORD`) and continue with database setup. After the migrations, start `pnpm dev`, open `/admin`, paste the OpenAI or Anthropic key under its provider and click 驗證並儲存. Choose the provider for each task and click 儲存. API providers do not require CLI login.

For the local default (`claude`), sign in with Claude Code. For `codex`, set `DEFAULT_AI_PROVIDER=codex` and use `codex login` with ChatGPT.

```sh
npm install -g @anthropic-ai/claude-code
claude auth login        # sign in with your claude.ai account in the browser
```

## 2. Start PostgreSQL

```sh
docker compose -p everyday-policy-dev run --rm --publish 127.0.0.1:5432:5432 db
```

Keep this terminal open. Wait until it prints `database system is ready to accept connections`, then use a second terminal for the rest of the steps. If port 5432 is taken, change both the host port in `--publish` and `PGPORT` in `.env`.

## 3A. Load the snapshot

Load the snapshot into the **empty** database before running any migration. Run this from the repository root. Replace `/path/to/everyday-policy.dump` with where you saved the download, for example `~/Downloads/everyday-policy.dump`:

```sh
set -a; . ./.env; set +a
docker run --rm -i --add-host=host.docker.internal:host-gateway -e PGPASSWORD="$POSTGRES_PASSWORD" \
  paradedb/paradedb:0.27.1-pg17 \
  pg_restore -h host.docker.internal -p "${PGPORT:-5432}" -U everyday_policy -d everyday_policy --no-owner \
  < /path/to/everyday-policy.dump
```

It takes about 20 seconds. One error is expected and harmless: `schema "paradedb" already exists`, followed by `errors ignored on restore: 1`.

Then apply any migrations newer than the snapshot. If it is already up to date, this does nothing:

```sh
pnpm db:migrate
```

To start over, stop the database (Ctrl-C in its terminal), remove its data with `docker volume rm everyday-policy-dev_postgres_data`, and repeat steps 2 and 3A.

Then skip to step 4.

## 3B. Crawl and link the data yourself

Use this when you need fresh data, or have no snapshot. Run every command from the repository root, in the second terminal; they read the database settings from `.env`. Each step is safe to rerun:

- The crawler saves each document once, keyed by a hash of its content.
- Each pipeline stage rebuilds its own links.

### Prepare

```sh
pnpm db:migrate                                              # create the empty tables
uv sync --project packages/crawler --extra browser           # ndc-plans needs a headless browser
uv run --project packages/crawler playwright install chromium
```

### Crawl

The crawler fetches at most one request per second per site. Run the sources below in this order: the policy lists first, then the reports and events that refer to them, then statistics and laws. The counts are from the last full crawl (December 2026). Run times were not recorded.

| Source                                             | What it stores                                         | Last crawl                    |
| -------------------------------------------------- | ------------------------------------------------------ | ----------------------------- |
| `ey-policies`                                      | 行政院重要政策: policies and their pages               | 344 documents                 |
| `hccg-plans`                                       | 新竹市施政計畫: policies                               | 433 documents                 |
| `ndc-plans`                                        | 國家施政計畫 (browser): policies and ministry chapters | 591 documents                 |
| `ey-resolutions`                                   | 行政院院會決議: documents and dated events             | 500 documents                 |
| `ey-reports`                                       | 行政院施政方針與報告: report PDFs and events           | 122 documents                 |
| `mof-perf`, `dgbas-perf`, `dgpa-perf`, `hccg-perf` | Agencies' performance reports                          | 8, 20, 6 and 307 documents    |
| `central-stats`, `hccg-opendata`                   | Statistic series (主計總處, 新竹市)                    | 362 series, 9,813 data points |
| `moj-law`, `moj-order`                             | 全國法規資料庫: laws and every article                 | 11,809 laws                   |

```sh
for source in ey-policies hccg-plans ndc-plans ey-resolutions ey-reports \
    mof-perf dgbas-perf dgpa-perf hccg-perf central-stats hccg-opendata moj-law moj-order; do
  uv run --project packages/crawler crawler "$source" || break
done
```

Each source prints its counts when it finishes. If a source fails, fix the cause and rerun the loop. Sources that already finished only re-save documents that changed.

Two known problems:

- `moj-law` and `moj-order` can fail while 全國法規資料庫 regenerates its export, with an error text instead of a ZIP. Rerun them later.
- Leave out `threads`: social media is no longer used as a source.

### Link

These stages build the search index and the links that page generation reads. Run them in this order:

```sh
pipeline="uv run --project packages/pipeline pipeline"
$pipeline chunk                 # split documents and law articles into indexed paragraphs
$pipeline chunk --check         # quality check; stop if it reports a failure
$pipeline link                  # documents and policies → the laws they name
$pipeline link-events           # 院會決議 and 施政報告 events → their policy and law
$pipeline relate                # each policy → its 10 most related documents and 5 policies (about 30 minutes)
$pipeline relate --chapters     # each 國家施政計畫 chapter → related documents (about 8 minutes)
```

Linking statistics needs the local embedding service. Start it in a third terminal and wait until it prints `embed-service ready`. The first start downloads a 1.2 GB model.

```sh
uv run --project packages/embed-service --extra model embed-service
```

Then, back in the second terminal:

```sh
$pipeline link-statistics       # policy → the statistic series its page may chart
```

### Optional extras

None of these is needed to generate pages:

- `$pipeline summarize` writes policy summaries with Gemma. It needs `GOOGLE_AI_STUDIO_KEY` in `.env` and takes about 4.7 hours on the free tier for all policies. Try `--limit` first.
- `$pipeline embed --model qwen3` stores chunk embeddings, using the embedding service above. It takes 3–4 hours on an M4 Mac and can be stopped and resumed. Afterwards, set `EMBED_URL=http://127.0.0.1:8000` in `.env`; the page-generation tools then add vector search to BM25.
- `pnpm policy generate <policy id> claude` writes a policy's own page. A question page links only related policies that have their own page.

## 4. Generate a page

Two ways, both running the same pipeline.

**Command line.** Use this for tuning: it prints the scores and the rule behind each decision. Build the API once, and again after any code change. Prompt edits need no rebuild.

```sh
pnpm --filter @everyday-policy/api build
pnpm policy analyze "新竹交通很爛"                        # analysis only, about $0.002 a question
pnpm policy eval-analysis                                  # the test questions in prompts/eval/analysis.jsonl
pnpm policy page "公共廁所的無障礙廁所設置有什麼規定？"      # analysis, then write and save a page
```

A page takes 30–90 seconds. With the default Sonnet model it costs about $0.20 of usage. The command prints the page's path, for example `/pages/7`.

**Website.** Run `pnpm dev`, open http://localhost:5173, register any email and password (local only), and ask a question in the chat. Open the pages you generated from the command line at http://localhost:5173/pages/7, using the id it printed.

## 5. Tune

[`apps/api/prompts/README.md`](../apps/api/prompts/README.md) explains:

- which file drives which step,
- how the analysis decides between asking a question and generating,
- the tuning loop,
- `AI_TRACE_DIR`, which saves every prompt and model answer to files.

To choose models, set `ADMIN_MASTER_PASSWORD` in `.env` (at least 16 characters), restart `pnpm dev` and sign in to `/admin`. Saved task settings take precedence over the CLI defaults, including settings restored from a snapshot. Select a provider and model for each task. Testing a reply uses the selected account without saving changes. Click 儲存 to apply the change to the web app and CLI.

After saving a key in the admin panel, use the same OS account or app container for a single API check. Build the API and run `pnpm policy smoke anthropic` or `pnpm policy smoke openai`. This uses API credit. An optional model ID can follow the provider.

## When something fails

| Message                                       | Fix                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `Claude is not signed in`                     | For `claude`, run `claude auth login`. Select `anthropic` to use an API key.                                 |
| `connect ECONNREFUSED 127.0.0.1:5432`         | The database from step 2 is not running, or uses another port (check `PGPORT`).                              |
| `relation "…" already exists` while restoring | The database was not empty, usually because `pnpm db:migrate` ran first. Start over as described in step 3A. |
| `pnpm policy` runs old code                   | Rebuild with `pnpm --filter @everyday-policy/api build`.                                                     |

## Sharing a snapshot

To make a new snapshot for the team from a running database, leave out the user data:

```sh
docker exec <db container> pg_dump -U everyday_policy -d everyday_policy -Fc -Z 6 \
  --exclude-table-data=public.app_account --exclude-table-data=public.app_session \
  --exclude-table-data=public.app_analysis --exclude-table-data=public.app_ai_usage \
  --exclude-table-data=public.app_admin_session --exclude-table-data=public.app_follow \
  --exclude-table-data=public.app_policy_reaction --exclude-table-data=public.question_page \
  -f /tmp/everyday-policy.dump
docker cp <db container>:/tmp/everyday-policy.dump .
```
