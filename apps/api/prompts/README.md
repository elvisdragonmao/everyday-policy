# Prompts and tuning

Every prompt and tuning number used by the AI steps is in this folder. You can tune them here without touching code. The server reads these files on every call, so an edit applies to the next request, with no restart. Each saved page records a hash of the prompt that wrote it (`question_page.prompt_version`, for example `question-page@3f2a9c01de`), so you can tell which version produced which page.

| File                         | Step                                                                                                            | Used by                               |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `analysis.md`                | Reads the user's question and rates its scope: six dimensions, policy clusters, a proposed clarifying question  | `src/features/pages/scope.ts`         |
| `scope-rules.json`           | The numbers that decide between asking a question and generating                                                | `scope.ts` → `decide()`               |
| `digest.md`                  | Writes the answer cards (懶人包) that connect policy to what the user said                                      | `src/features/pages/digest.ts`        |
| `digest-rules.json`          | `cards`: the most cards to write (1 to 8)                                                                       | same                                  |
| `follow-up.md`               | After an answer: replies from the page just read, or rewrites the message to stand alone for analysis           | `src/features/pages/follow-up.ts`     |
| `question-page.md`           | Writes a page from a question, searching the database through the policy tools                                  | `src/features/pages/generate-page.ts` |
| `question-page.example.json` | The example page shown inside `question-page.md` (`{{example}}`)                                                | same                                  |
| `policy-page.md`             | Writes the page for one policy (`pnpm policy generate`)                                                         | `src/features/policies/generate.ts`   |
| `eval/analysis.jsonl`        | Test questions with the expected decision                                                                       | `pnpm policy eval-analysis`           |
| `eval/follow-up.jsonl`       | Follow-up messages, questions and remarks, with the expected kind of reply                                      | `pnpm policy eval-follow-up`          |
| `crisis-screen.md`           | 人生慘局卡: decides whether a news story fits a card, quotes its facts and files it on the two axes             | `src/features/cards/pipeline.ts`      |
| `crisis-card.md`             | 人生慘局卡: matches remedies through the policy tools and writes the front and back                             | same                                  |
| `crisis-audit.md`            | 人生慘局卡: independent audit of a written card against the story and the official evidence                     | `src/features/cards/audit.ts`         |
| `quiz-audit.md`              | 每日一政策: independent audit of a written question against the official evidence                               | `src/features/quiz/audit.ts`          |
| `timeline-card.md`           | 政策時光機: writes a card about one dated event in a law's history                                              | `src/features/timeline/pipeline.ts`   |
| `timeline-audit.md`          | 政策時光機: independent audit of a written card against the law's history and articles                          | `src/features/timeline/audit.ts`      |
| `timeline.json`              | 政策時光機: the 「近期卡片」 window and the illustration library                                                | same                                  |
| `crisis-card.json`           | 人生慘局卡: the keyword prefilter, the 「近期卡片」 window and the illustration library                         | same                                  |
| `quiz-question.md`           | 每日一政策: turns one policy and its evidence into a scenario question with a feedback card per option          | `src/features/quiz/pipeline.ts`       |
| `quiz.json`                  | 每日一政策: which policies may be selected, the 「近期題目」 window, banned titles and the illustration library | same                                  |

`{{name}}` placeholders are filled by the server. `{{categories}}` is the fixed category list (`packages/contracts/src/categories.ts`), and `{{example}}` is the example page. If you remove a placeholder or add an unknown one, the next call fails with an error that names the file. The models must still reply in the JSON shapes defined in `src/features/pages/schema.ts`. If a prompt asks for a field that isn't in that schema, the reply fails validation.

## What the web chat does with a decision

A message can be a question or just a complaint. When analysis reaches a clear topic (`generate` or `results`), the chat writes the answer cards straight away, with the `generation` model setting. The full page is written only when the user presses 「生成深入分析頁面」. Below, "Generate" therefore means "ready to write". Up to three existing pages that analysis named in `matchingPageIds` are offered next to the cards.

A message sent after a completed answer goes to `follow-up.md` first, with the `analysis` model setting. It gets the page the user last opened from that conversation, or the latest one offered. An answer must name the page sections it used; the server drops unknown ones, and the chat links to them. Everything else is rewritten to stand alone and analysed as usual.

## How analysis decides

An explicit subject and aspect from separate user replies can establish a specific intention despite a low confidence score when both appear in the normalized issue and ambiguity is at most 1. After reviewAfterTurns (default 3), a new useful question still gets buttons. For an established subject, an explicit request for all aspects or a delegated choice can start an overview. Repeated questions do not count as useful. Chart preferences travel with the plan and are part of the publication key. The server then decides with these rules, in order (page-generation.md §2, §5 and §7). The first rule that applies wins:

| Rule                 | When                                                                                                                 | Result                    |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `not_relevant`       | The model says it isn't about public policy                                                                          | No results                |
| `needs_topic`        | The current intent, confidence or title is too uncertain to publish                                                  | Ask for a concrete topic  |
| `duplicate`          | An existing page answers the same question and no chart format was requested                                         | Show that page            |
| `user_skipped`       | The topic is clear, and the user chose「直接幫我整理」                                                               | Generate                  |
| `overview`           | The user explicitly wants an overview                                                                                | Generate an overview page |
| `clear_and_fits`     | The topic meets the readiness checks above, load ≤ `maxLoadRatio`, coverage ≥ `minCoverage` and score < `broadScore` | Generate                  |
| `useful_question`    | Question utility ≥ `minQuestionUtility`                                                                              | Ask the question          |
| `no_useful_question` | None of the above                                                                                                    | Generate with assumptions |

How the inputs to those rules are computed:

- **Score:** Σ weight × rating / 4, on a 0–100 scale. Each of the six ratings runs from 0 to 4, and `weights` are the percentage weights. 60 or more means too broad for a direct page.
- **Load:** Σ cluster costs / `pageBudget`. Each cluster costs 1–3. A load above `maxLoadRatio` turns the page into an overview.
- **Coverage:** min(1, 1 / load).
- **Confidence:** the model's `intentConfidence`. It counts only when the model's own ambiguity rating agrees (≤ `maxAmbiguity`), so a self-reported confidence isn't trusted by itself.
- **Question utility:** expected reduction − `questionFriction`. After the review point the server charges twice the friction. A still-unresolved subject needs clarification even when utility is low.

## See the result of a change

First set up a local copy with data: [docs/prompt-tuning-setup.md](../../../docs/prompt-tuning-setup.md).

Run these from the repository root. They use the models chosen on the admin page and the local database. Build first (`pnpm --filter @everyday-policy/api build`), or run `node --env-file=.env --import tsx apps/api/src/policy-cli.ts …` from `apps/api`.

```sh
# Analysis only: scores, the rule that fired, and the question or plan, turn by turn
pnpm policy analyze "新竹交通很爛"
pnpm policy analyze "新竹交通很爛" --answer "大眾運輸不便" --answer "公車"

# Run every case in eval/analysis.jsonl and report how many match
pnpm policy eval-analysis

# Follow-up messages on the example page
pnpm policy eval-follow-up

# Analysis, then the answer cards, with the time they took. Nothing is saved
pnpm policy digest "房租一直漲，吃不消" --answer "申請資格"

# The whole pipeline: analysis, then write and save the page (prints its /pages/<id> link)
pnpm policy page "在外租屋，房租補貼我能申請嗎？" --answer "申請資格"
pnpm policy page "長照怎麼申請" --force      # skip any clarifying question
```

To see the full prompt and raw model answer for each step, set `AI_TRACE_DIR`. It works for the dev server and the CLI alike:

```sh
AI_TRACE_DIR=/tmp/ai-trace pnpm policy analyze "公廁都很難用"
```

Each model call writes one JSON file there. The `analysis` step holds the prompt and the answer. `analysis-decision` holds the estimate, the rules file and the decision. `digest` holds the card prompt, the cards and the tools called. `question-page` and `policy-page` hold the generation prompts, answers and the tools called. These files contain users' questions, so leave `AI_TRACE_DIR` unset in production.

## Tuning loop

1. Add the questions you care about to `eval/analysis.jsonl`, one JSON object per line:
   - `conversation` alternates user and assistant messages, starting and ending with the user.
   - `expect` lists the acceptable decisions: `clarify`, `generate`, `results` or `no_match`.
   - `intent` (`analysis` or `overview`) is optional.
2. Run `pnpm policy eval-analysis` and note the score.
3. Edit `analysis.md` or `scope-rules.json`, then run it again. The model's ratings vary a little from run to run, so run it two or three times before trusting a change.
4. For page quality, generate a few pages with `pnpm policy page … --force` and read them at `/pages/<id>`.

## Checking answer cards

No eval file scores the cards: whether a card is right can only be checked against the law or document it cites. Run `pnpm policy digest` on a range of messages (questions, complaints, ones with a deadline, ones only some people qualify for) with `AI_TRACE_DIR` set. The `digest` trace holds the hidden notes the model writes before the cards: `general` (the rule that applies to everyone) and, for each card, `evidence` (the source text it copied, with the scheme's dates). For each card, check:

- Every amount, condition and eligibility name is in the cited source, spelled as the source spells it (中低收入戶 and 中低收入老人 are different).
- Rates and formulas are turned into money, and an example amount says 「例如」.
- A scheme whose period has ended is not shown; an old document's figure carries its year.
- Phone numbers, offices and documents to bring come from the source, not from the model.

Each line must be within `cardLength` in `src/features/pages/schema.ts`; the model rewrites a longer card. The prompt asks for much less than this limit, because a rewrite costs several seconds and an answer is lost after five.

### How a card is drawn

Each card is a 400×400 infographic with four short lines: `topic`, `figure` (the largest), `point` and `detail`. `digest.md` writes them, so how a card reads is decided there. The server sets them in fixed sizes and places (`cardLayout` in `card-canvas.ts`), so all cards match. Between `figure` and `point` is a picture, drawn by one model call per card (`card-draw.md`), all at the same time. `digest-rules.json` sets which model setting draws (`drawWith`) and how hard it thinks (`drawEffort`). The digest stores the same words as `title` (topic) and `text` (the other three).

The drawing model writes the picture as a JSON string: a tree of `box`, `text`, `icon` (a Phosphor icon name) and `chart` (an ECharts option) nodes styled with Tailwind classes. `card-draw.md` has the model decide what the card most needs to explain, and `card-layout.md` says how to draw each kind: rows of icons for proportions, bars for amounts, two groups for who qualifies, icons with arrows for steps.

- `src/features/pages/card-canvas.ts` parses the layout. It reports broken JSON, unknown Tailwind classes, icons and chart types, images or URLs, and text that is too long. It then renders static HTML and CSS: icons are inlined and charts are drawn to SVG on the server.
- `src/features/pages/card-check.ts` measures the card in headless Chromium, in a shadow root as the web app shows it. It reports content outside the canvas or clipped, text under 20px, headlines that wrap, a last line of one character, and chart labels outside their chart.
- The digest writer proposes each card’s `visual` and `iconQuery`. After citation filtering the server assigns icon suggestions and shares the group plan with parallel drawing calls. Codex and Claude Code use MCP. The OpenAI and Anthropic APIs call the same two tools directly.
- `search_icons` searches the installed Phosphor SVG catalog by name, English tag or curated Chinese topic. Browse with an empty keyword and offset. The drawing model must pass its picture through `check_card`. `check_card` saves every picture under an ID, and the model answers with the ID instead of writing the picture again. The server checks the saved picture once more. A card that fails is drawn once more with the problems listed, and after that it gets a plain icon.
- The web app (`apps/web/src/app/CardCanvas.tsx`) scales the 400×400 canvas to the card's width. It does not lay the card out again, so what was checked is what is shown.

Chromium comes from `CHROMIUM_PATH` (the Docker image installs Debian's `chromium` and `fonts-noto-cjk`). Without it, the installed Google Chrome is used. Each answer logs a `digest_timing` line with the time spent writing and drawing. Cards and analysis pages are made by background jobs (`turn-jobs.ts`): a job finishes and saves its result even if the reader opens another page, and a reader who comes back rejoins it. Jobs live in the API process, so a restart ends them. To look at cards, call `screenshotCanvases` in `card-check.ts` on `digest.cards[].canvas`.

## Generating pages from a program

`pnpm policy pages` reads one question per line from stdin. Each line is either plain text or `{"question": "...", "answers": ["..."]}`. It prints one JSON line per question: `created` or `existing` (both with `pageId` and `url`), `clarify` (the question and its choices), `no_match`, or `error`. Add `--force` to generate even when a clarifying question is still open. The exit code is 1 if any question failed.

```sh
printf '%s\n' "長照2.0怎麼申請" '{"question":"新竹交通很爛","answers":["大眾運輸不便"]}' | pnpm policy pages --force
```

From TypeScript, call `pageFromQuestion(db, question, { answers, force })` in `src/features/pages/pipeline.ts`. That is the same function the CLI uses.

## 人生慘局卡

A card is written offline, in steps that each leave a `crisis_card` row (see `docs/db-schema.md`), and only cards a person approved are served (`GET /api/cards/today`). Before the first run, load the stories and the remedy catalog:

```sh
uv run --project packages/crawler crawler remedies   # the 救濟管道 the back of a card cites (needs moj-law)
uv run --project packages/crawler crawler setn       # 三立新聞網 stories from the last ~3 days
uv run --project packages/crawler crawler pts        # 公視新聞網 stories from the last ~3 days
```

Then, from the repository root:

```sh
pnpm policy cards prefilter                 # stories that pass the keywords in crisis-card.json (no model)
pnpm policy cards screen --limit 10         # the analysis model screens them (crisis-screen.md)
pnpm policy cards screen --news 1955461     # screen chosen stories (news IDs), skipping the prefilter
pnpm policy cards generate --limit 3        # the generation model writes cards for the best candidates (crisis-card.md)
pnpm policy cards audit                     # independent audit of written cards (crisis-audit.md)
pnpm policy cards list --status pending_review
pnpm policy cards show card-12              # the screening, the card and what the checks said
pnpm policy cards approve card-12           # or: pnpm policy cards reject card-12 "解方和困境無關"
pnpm policy cards generate --id card-12     # write a card again after changing a prompt
```

**Audit.** `cards audit` sends each written card to a separate model call that did not write it (`crisis-audit.md`, with the policy tools and the story's full text). It breaks the card into checkable statements and records, per check, the card's text, the evidence (with source IDs), the result (`pass` / `fail` / `uncertain`), the problem and a fix that uses only existing data. Its verdict goes in `crisis_card.audit_status`: `approved` (a person still approves the card), `revision_required` (the next `cards generate --id` gets the findings as feedback; audit again afterwards), `pending_review` (a person judges) or `rejected` (the card is rejected). The server turns an `approved` verdict that has any failed or uncertain finding into `pending_review`.

Cards that are good enough to keep are saved as files in `apps/api/data/crisis-cards/` (one per story, named `<source>-<news ID>.json`), so a fresh database gets them without asking the model again:

```sh
pnpm policy cards export card-15 card-16    # write the files
pnpm policy cards import                    # put every file in the folder into this database
```

Policy, law and source IDs differ between databases, so import matches them by policy name, 全國法規資料庫 pcode and source URL, and refuses a card (writing nothing) when one is missing: load the remedies and laws first. The files hold the story's headline, link and date and screening's short quotes, never the story's text; a story the database has not crawled gets a stub source without text.

What the server checks, whatever the prompts say:

- **Screening.** Each fact must quote the story word for word (6 characters or more, whitespace ignored). A fact whose quote is not in the story is dropped; a story left with no facts is screened out.
- **Card.** The card model sees the screening, never the story. Every number in the scenario must be a number the story states. Every solution needs a policy that exists and at least one citable official source (a current law or an official document, as the tools return them). Pictures must come from the illustration library, and the button must say what the reader will find (「了解更多」 is refused). An error sends the card back to the model once with the list of problems, and a second failure rejects it. Title length (8–18), scenario length (50–100) and repeats of recent titles or pictures are warnings for the reviewer.
- **Assembly.** Policy names, agencies, channels, source titles and URLs are filled in from the database. The story's headline, date and link are shown; its text is not.

Candidates are written least-used (生活領域, 慘局類型) pair first, counting cards from the last `recentDays` days, so a batch spreads over categories without the model having to.

## 每日一政策

A daily multiple-choice question about one real policy. Each option has its own feedback card: a title that reveals a policy fact, the explanation, what it means in everyday life, and something to do (types A, B) or the trade-off the choice brings (types C, D). The input is a **policy**, not news. Like 人生慘局卡, questions are written offline, each step leaves a `quiz_question` row (see `docs/db-schema.md`), and only questions a person approved are served (`GET /api/quiz/today`, `GET /api/quiz/quiz-<n>`).

From the repository root:

```sh
pnpm policy quiz select --dry-run --limit 10   # policies that would be picked (no model, nothing written)
pnpm policy quiz select --limit 10             # pick them: each gets a candidate row
pnpm policy quiz select --policy 1234          # pick chosen policies, skipping the evidence and name filters
pnpm policy quiz generate --limit 3            # the generation model writes questions for candidates (quiz-question.md)
pnpm policy quiz audit                         # independent audit of written questions (quiz-audit.md)
pnpm policy quiz list --status pending_review
pnpm policy quiz show quiz-12                  # why it was selected, the question and what the checks said
pnpm policy quiz approve quiz-12               # or: pnpm policy quiz reject quiz-12 "選項 B 的回饋不正確"
pnpm policy quiz generate --id quiz-12         # write a question again after changing a prompt
pnpm policy quiz export quiz-12                # save to apps/api/data/quiz/<policy name>.json
pnpm policy quiz import                        # put every file in that folder into this database
```

**Selection** (code, `quiz.json`). A policy qualifies when it is in the remedy catalog (`policy_remedy`, which `crawler remedies` loads), is linked to articles of a current law, or has at least `selection.minOwnChars` characters in its own official documents. Names containing an `selection.excludeNames` entry (a whole agency's 施政計畫, a 成果 review) are skipped. Remedies come first, then policies with law articles, then the most official text; the picks are spread over (生活領域, 題型組) pairs least used in the last `recentDays` days. Remedies and policies with law articles are hinted as types A/B, other programmes as C/D; the model may pick another type. A policy gets one question in play at a time; a policy that was selected once is not selected again automatically (pass `--policy` to retry a rejected one).

**Generation** (model with the policy tools). The model gets the policy, its evidence (the same as `get_policy_evidence`), the status the database settles, the type hint, recent questions and the illustration keys. It may return `rejected` when the data is too thin or no everyday scenario fits. The data has no fields for 適用對象, 申請條件 or 政策爭議, so the prompt allows them only when the evidence states them.

**Policy status.** The database has no status column, and `policy_event` holds only 院會決議 and 施政報告 (no 提案/三讀/施行 stages), so the server settles the status only for a remedy: its hand-picked articles are current, so it is 現行. Other policy–law links are found by keyword and may name an old law the policy merely mentions (言論自由日 → 懲治叛亂條例), so "every linked law is repealed" is passed to the model and warned about, not enforced. Otherwise the model decides from the documents and events with their dates and writes the basis in `statusNote`; the reviewer checks it. The status is stored with the date it was judged (`status_as_of`).

What the server checks, whatever the prompt says (`src/features/quiz/checks.ts`):

- **Errors** (the question goes back to the model once with the list, then is rejected): fewer than 2 or more than 4 options; two options with the same text, the same feedback title or nearly the same explanation (character-pair similarity ≥ 0.8); a banned generic title (`bannedTitles`); a title that only restates its option; an illustration not in the library; a feedback card left with no citable official source (a current law or an official web document); a correct answer on any type but 權益認知型 (B), or one that names no option; 權益認知型 on a policy that is not 現行 or 已通過未施行; a status that contradicts the one the database settles.
- **Warnings** (shown to the reviewer): a scenario outside 20–60 characters; 日常困境型 on a policy that is not 現行 or 已通過未施行; a binding status on a policy whose linked laws are all repealed; a status with no citable source; two options with nearly the same action or trade-off, or the same illustration; a scenario or feedback title too close to a recent question; citations and related policies the database does not hold (they are removed).
- **Assembly.** Option IDs (A–D) are given in order; policy names, agencies, source titles and URLs come from the database.

**Audit.** `quiz audit` works like `cards audit` (shared code in `src/features/audit/audit.ts`, prompt `quiz-audit.md`): a separate model call checks every option's feedback against the official evidence, adds the 每日一政策 checks (題型、選項差異、專屬回饋、立場引導、草案不得當現行法、正確答案的依據) and records a verdict in `quiz_question.audit_status`. A `revision_required` question gets the findings as feedback on the next `quiz generate --id`.

**Publishing.** For all three features, the manual `approve` command requires an audit verdict of `approved` or `pending_review` on the current draft. A `revision_required` draft must be corrected and audited again. Importing a reviewed bundle keeps its recorded publication status. Replacing a draft on import clears the destination's previous audit whenever the published content changes.

**Fixing by hand.** A finding that names one wrong word or a missing exception is often quicker to fix in place than to rewrite: change `content_json` (only with facts the cited law or document states), append a note to `issues`, set `audit_status` to NULL, check the result still matches the `QuizQuestion` (or `CrisisCard`) schema, and audit it again. The audit can be wrong too — check its claim against the article before changing anything (a first audit once insisted on 「申訴之日起」; 消費者保護法施行細則 §36 says the 15 days run from 「接獲申訴之日」).

Import matches policies by name, laws by 全國法規資料庫 pcode and sources by URL, and refuses a question (writing nothing) when one is missing.

## 政策時光機

A card about one dated event in a law's history (制定, 修正, 廢止 or 施行), told as 以前的生活 / 歷史上的改變 / 與現在的關係, with the policy's status today. Like the other two features it is written offline, audited, and served only once a person approves it (`GET /api/timeline/today`, `GET /api/timeline/timeline-<n>`).

```sh
pnpm policy timeline select --dry-run --limit 10   # remedies whose law has a history (no model, nothing written)
pnpm policy timeline select --policy 864           # pick chosen policies; default: one per law, unused laws first
pnpm policy timeline generate --limit 3            # the generation model writes cards (timeline-card.md)
pnpm policy timeline audit                         # independent audit (timeline-audit.md)
pnpm policy timeline list --status pending_review
pnpm policy timeline show timeline-3
pnpm policy timeline approve timeline-3            # or: pnpm policy timeline reject timeline-3 "<理由>"
pnpm policy timeline export timeline-3             # save to apps/api/data/timeline/<policy name>.json
pnpm policy timeline import                        # put every file in that folder into this database
```

**The history.** Every law's 全國法規資料庫 record (kept in `raw_document`) has `LawHistories`: numbered entries with the 公布 date and often the 施行 date (「並自公布日施行」, 「發布定自九十二年一月一日施行」), in 民國 years written in Chinese numerals. `src/features/timeline/history.ts` splits the entries and turns every date into an ISO date. The history has **no 三讀 dates**, so `passed` is empty unless an official document the card cites states one.

**Predecessor regulations.** 「以前的生活」 is best supported by the regulation the law replaced (for example 汽車投保責任險辦法 before 強制汽車責任保險法): a timeline card may cite repealed laws (`citable(…, { abandoned: true })`, titled 「（已廢止）」), and the audit gets the history and articles of every law the card cites. The search tools return only current laws, so the writing model cannot find a predecessor by itself yet; look it up in `law` (`abandoned = true`) and add it by hand.

### `TimelineCard` 欄位（`GET /api/timeline/today`）

| 欄位                                               | 內容                                                                                   | 來源                   |
| -------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------- |
| `id`                                               | `timeline-<n>`                                                                         | 伺服器                 |
| `asOf`                                             | 卡片寫成的日期，政策狀態以這天為準                                                     | 伺服器                 |
| `category.lifeDomain`                              | 主要生活領域（12 選 1，同人生慘局卡）                                                  | 模型                   |
| `category.secondaryTags`                           | 其他標籤，最多 3 個                                                                    | 模型                   |
| `event.name`                                       | 事件名稱，用沿革的用語                                                                 | 模型                   |
| `event.type`                                       | `制定`、`修正`、`廢止` 或 `施行`                                                       | 模型                   |
| `event.dates.passed`                               | 立法院通過日；沿革沒有三讀日期，除非引用的官方文件寫明，否則為 `null`                  | 模型，伺服器比對       |
| `event.dates.promulgated`                          | 總統公布日                                                                             | 模型，伺服器比對沿革   |
| `event.dates.effective`                            | 施行日；沿革沒寫則為 `null`                                                            | 模型，伺服器比對沿革   |
| `event.dates.note`                                 | 每個日期出自沿革第幾筆或哪份文件                                                       | 模型                   |
| `home.title`                                       | 首頁標題，以生活或反差切入，原則 8–20 字                                               | 模型                   |
| `home.summary`                                     | 首頁摘要，40–70 字，交代日期、事件與改變                                               | 模型                   |
| `home.illustration`                                | `key`（插圖庫代號）、`label`（可當圖說，例如「FIG. 01 / 車輪」）、`prompt`（生圖描述） | 模型選 key，其餘伺服器 |
| `story.eventTitle`                                 | 當時實際發生的事件，例如「強制汽車責任保險法制定公布」                                 | 模型                   |
| `story.before`                                     | 以前的生活：`text` 與 `sources`（引用來源，至少一筆）                                  | 模型寫字，來源伺服器   |
| `story.change`                                     | 這一天改變了什麼：`text` 與 `sources`                                                  | 同上                   |
| `story.now`                                        | 與現在的關係，以現行條文為準：`text` 與 `sources`                                      | 同上                   |
| `policy.id`、`name`、`agency`、`url`               | 這張卡連結的政策                                                                       | 伺服器                 |
| `policy.hasPage`                                   | `/policies/{id}` 是否有分析頁，決定要不要顯示「認識……」按鈕                            | 伺服器                 |
| `policy.status`                                    | `現行`、`已修正`、`已廢止` 或 `已通過未施行`；法規已廢止時不得為現行                   | 模型，伺服器檢查       |
| `policy.statusAsOf`、`statusNote`、`statusSources` | 判斷狀態的日期、依據說明與來源                                                         | 伺服器、模型、伺服器   |
| `relatedPolicies[]`                                | `id`、`name`、`relation`（`取代`、`延續`、`依據`、`相關`）、`hasPage`                  | 模型選，伺服器帶名稱   |

每筆 `sources` 是 `Citation`：`id`（`law-<n>` 或文件編號）、`title`（已廢止的法規加註「（已廢止）」）、`url`、`publisher`、`date`（法規為最近修正日）、`kind`（一律 `official`）。

What the server checks (`src/features/timeline/checks.ts`):

- **Errors:** a 通過, 公布 or 施行 date that is neither in the law's history nor in a cited official document; neither a 公布 nor a 施行 date; a history entry that does not exist; an abolished law marked 現行; a section (以前的生活 / 歷史上的改變 / 與現在的關係) with no citable official source; an illustration outside the library.
- **Warnings:** a 公布 date from another history entry than the event's; 通過 and 公布 on the same day; a 廢止 event on a law still in force; a summary outside 40–70 characters or a title outside 8–20; a status with no citable source; a repeat of a recent card.

### Chart preferences

Cards and pages accept pie, bar, line, scatter, gauge, funnel and radar preferences. The plan retains the first chartPreference for existing consumers. chartOptions carries the ordered preferences, excluded kinds and variety request. Both drawing checks and page assembly reject excluded series. Preferences yield to evidence. On full pages both scatter coordinates must occur in cited statistics. Gauge and radar require percentages, and funnels require nonincreasing counts. The writer must still verify units, pairing and cohort consistency. See `question-page.md` and `card-layout.md`.
