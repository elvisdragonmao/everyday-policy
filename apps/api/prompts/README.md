# Prompts and tuning

Every prompt and tuning number used by the AI steps is in this folder. You can tune them here without touching code. The server reads these files on every call, so an edit applies to the next request, with no restart. Each saved page records a hash of the prompt that wrote it (`question_page.prompt_version`, for example `question-page@3f2a9c01de`), so you can tell which version produced which page.

| File                         | Step                                                                                                           | Used by                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `analysis.md`                | Reads the user's question and rates its scope: six dimensions, policy clusters, a proposed clarifying question | `src/features/pages/scope.ts`         |
| `scope-rules.json`           | The numbers that decide between asking a question and generating                                               | `scope.ts` → `decide()`               |
| `question-page.md`           | Writes a page from a question, searching the database through the policy tools                                 | `src/features/pages/generate-page.ts` |
| `question-page.example.json` | The example page shown inside `question-page.md` (`{{example}}`)                                               | same                                  |
| `policy-page.md`             | Writes the page for one policy (`pnpm policy generate`)                                                        | `src/features/policies/generate.ts`   |
| `eval/analysis.jsonl`        | Test questions with the expected decision                                                                      | `pnpm policy eval-analysis`           |

`{{name}}` placeholders are filled by the server. `{{categories}}` is the fixed category list (`packages/contracts/src/categories.ts`), and `{{example}}` is the example page. If you remove a placeholder or add an unknown one, the next call fails with an error that names the file. The models must still reply in the JSON shapes defined in `src/features/pages/schema.ts`. If a prompt asks for a field that isn't in that schema, the reply fails validation.

## How analysis decides

The analysis model only rates the question. The server then decides with these rules, in order (page-generation.md §2, §5 and §7). The first rule that applies wins:

| Rule                 | When                                                                                                                                            | Result                    |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `not_relevant`       | The model says it isn't about public policy                                                                                                     | No results                |
| `duplicate`          | An existing page answers the same question                                                                                                      | Show that page            |
| `user_skipped`       | The user chose「直接幫我整理」                                                                                                                  | Generate                  |
| `overview`           | The user explicitly wants an overview                                                                                                           | Generate an overview page |
| `clear_and_fits`     | Confidence ≥ `minIntentConfidence`, ambiguity rating ≤ `maxAmbiguity`, load ≤ `maxLoadRatio`, coverage ≥ `minCoverage` and score < `broadScore` | Generate                  |
| `turn_limit`         | The user has already answered `maxClarifyingTurns` questions                                                                                    | Generate with assumptions |
| `useful_question`    | Question utility ≥ `minQuestionUtility`                                                                                                         | Ask the question          |
| `no_useful_question` | None of the above                                                                                                                               | Generate with assumptions |

How the inputs to those rules are computed:

- **Score:** Σ weight × rating / 4, on a 0–100 scale. Each of the six ratings runs from 0 to 4, and `weights` are the percentage weights. 60 or more means too broad for a direct page.
- **Load:** Σ cluster costs / `pageBudget`. Each cluster costs 1–3. A load above `maxLoadRatio` turns the page into an overview.
- **Coverage:** min(1, 1 / load).
- **Confidence:** the model's `intentConfidence`. It counts only when the model's own ambiguity rating agrees (≤ `maxAmbiguity`), so a self-reported confidence isn't trusted by itself.
- **Question utility:** expected reduction − `questionFriction`. The friction is the same on every turn, so a later question is judged the same way as the first.

## See the result of a change

First set up a local copy with data: [docs/prompt-tuning-setup.md](../../../docs/prompt-tuning-setup.md).

Run these from the repository root. They use the models chosen on the admin page and the local database. Build first (`pnpm --filter @everyday-policy/api build`), or run `node --env-file=.env --import tsx apps/api/src/policy-cli.ts …` from `apps/api`.

```sh
# Analysis only: scores, the rule that fired, and the question or plan, turn by turn
pnpm policy analyze "新竹交通很爛"
pnpm policy analyze "新竹交通很爛" --answer "大眾運輸不便" --answer "公車"

# Run every case in eval/analysis.jsonl and report how many match
pnpm policy eval-analysis

# The whole pipeline: analysis, then write and save the page (prints its /pages/<id> link)
pnpm policy page "在外租屋，房租補貼我能申請嗎？" --answer "申請資格"
pnpm policy page "長照怎麼申請" --force      # skip any clarifying question
```

To see the full prompt and raw model answer for each step, set `AI_TRACE_DIR`. It works for the dev server and the CLI alike:

```sh
AI_TRACE_DIR=/tmp/ai-trace pnpm policy analyze "公廁都很難用"
```

Each model call writes one JSON file there. The `analysis` step holds the prompt and the answer. `analysis-decision` holds the estimate, the rules file and the decision. `question-page` and `policy-page` hold the generation prompts, answers and the tools called. These files contain users' questions, so leave `AI_TRACE_DIR` unset in production.

## Tuning loop

1. Add the questions you care about to `eval/analysis.jsonl`, one JSON object per line:
   - `conversation` alternates user and assistant messages, starting and ending with the user.
   - `expect` lists the acceptable decisions: `clarify`, `generate`, `results` or `no_match`.
   - `intent` (`analysis` or `overview`) is optional.
2. Run `pnpm policy eval-analysis` and note the score.
3. Edit `analysis.md` or `scope-rules.json`, then run it again. The model's ratings vary a little from run to run, so run it two or three times before trusting a change.
4. For page quality, generate a few pages with `pnpm policy page … --force` and read them at `/pages/<id>`.

## Generating pages from a program

`pnpm policy pages` reads one question per line from stdin. Each line is either plain text or `{"question": "...", "answers": ["..."]}`. It prints one JSON line per question: `created` or `existing` (both with `pageId` and `url`), `clarify` (the question and its choices), `no_match`, or `error`. Add `--force` to generate even when a clarifying question is still open. The exit code is 1 if any question failed.

```sh
printf '%s\n' "長照2.0怎麼申請" '{"question":"新竹交通很爛","answers":["大眾運輸不便"]}' | pnpm policy pages --force
```

From TypeScript, call `pageFromQuestion(db, question, { answers, force })` in `src/features/pages/pipeline.ts`. That is the same function the CLI uses.
