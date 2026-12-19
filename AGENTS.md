# Repository Guidelines

## 產品與資料設計原則

- 日常政策所的目標是「讓沒興趣的人開始接觸公共政策」。讓使用者用自己的話，以語音或文字描述困擾。描述不足以定位政策時，先用簡單的選擇題澄清，再提供具體政策結果。
- 以具體公共政策為搜尋結果、分析頁與相關政策連結的單位。用議題交代生活問題及政策背景。政策卡片應連到可獨立閱讀的具體方案、措施或修法提案。
- 政策頁先提供 TL;DR 與小型封面圖，再用文字、合適的圖表和來源連結呈現背景、方案現狀、各方看法、相關文件與相關公共政策。
- 呈現數據時，區分各方主張、民調、客觀統計、研究結果及立法表決。依資料類型標明來源、日期、涵蓋對象或統計範圍。記名表決應標示為該次立法院表決。整理政策進度時，區分現行方案與研議或修法中的方案，依官方文件標示截至日期和所處階段。

## 功能與操作入口

接手任何功能前，先讀對應的文件；文件記錄了每個指令、前置條件與伺服器會強制的檢查。

| 功能                            | 說明                                                                                     | 文件                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 爬蟲（政策、報告、法規等）      | 各來源一個模組，`uv run --project packages/crawler crawler <來源>`                       | `packages/crawler/README.md`、`crawl-data-plan.md`          |
| 新聞（三立 `setn`、公視 `pts`） | 人生慘局卡的故事來源，存成非官方 `source`                                                | `packages/crawler/README.md`                                |
| 救濟管道清單（`remedies`）      | 人工整理的救濟管道與其依據條文，檔案在 `packages/crawler/src/crawler/data/remedies.json` | `packages/crawler/README.md`                                |
| 問題分析與分析頁                | `pnpm policy analyze / digest / page / pages`                                            | `apps/api/prompts/README.md`、`docs/prompt-tuning-setup.md` |
| 人生慘局卡                      | 新聞 → 篩選 → 寫卡 → 查核 → 人工核准，`pnpm policy cards …`                              | `apps/api/prompts/README.md`「人生慘局卡」                  |
| 每日一政策（選擇題）            | 政策 → 挑選 → 出題 → 查核 → 人工核准，`pnpm policy quiz …`                               | `apps/api/prompts/README.md`「每日一政策」                  |
| 政策時光機                      | 法規沿革中的一個歷史事件 → 寫卡 → 查核 → 人工核准，`pnpm policy timeline …`              | `apps/api/prompts/README.md`「政策時光機」                  |
| 資料表                          | 各表欄位與狀態的意義                                                                     | `docs/db-schema.md`                                         |

操作規則：

- **核准只能由人決定。** `cards approve`、`quiz approve` 要使用者明確同意後才執行；查核結果 `approved` 只代表可以考慮核准。
- **模型呼叫會花用使用者的額度**（篩選、寫卡、出題、查核、`smoke`）。先說明數量與大約費用，經使用者同意再跑。
- **事實只能來自官方來源。** 卡片與題目引用的依據必須是現行法條或官方文件；新聞只能當情境來源，不能當政策事實的依據。人工修正內容時（直接改 `content_json`），要把修改記在 `issues`，清空 `audit_status`，再跑一次 `cards audit`、`quiz audit` 或 `timeline audit`。
- **已核准的卡片與題目要匯出成檔案**（`cards export`、`quiz export`、`timeline export`，存在 `apps/api/data/`），換資料庫時用 `import` 匯回，不必再呼叫模型。檔案不得包含新聞全文。
- **爬蟲要有禮貌。** 遵守 robots.txt，每個網站至少間隔一秒；新聞爬蟲遇到 429 或 403 會立刻停止，不要重跑硬抓，稍後再試。Yahoo 奇摩新聞的 robots.txt 禁止 AI 與爬蟲，不爬。

本機環境的已知陷阱：

- **`.env` 是 CRLF 換行。** 不要用 shell 的 `source .env`（密碼會多一個 `\r`）；用 `node --env-file=.env …`，例如 `node --env-file=.env node_modules/vitest/vitest.mjs run` 跑 TS 測試。
- **migration**：`node --env-file-if-exists=.env db/migrate.js up`（等同 `pnpm db:migrate`）。
- **Python 爬蟲測試會 TRUNCATE 內容表**（在交易中，結束時 rollback），會擋住同時進行的資料庫寫入；有爬蟲或產卡在跑時不要執行 `pytest`。
- **WSL 的 `/mnt/c` 出現 I/O error 時**，Claude Code 讀不到 Windows 端的受管理設定而拒絕執行，`pnpm policy` 的模型呼叫會失敗（`spawn EIO` 或 `Unable to read managed policy settings`）。需在 Windows 執行 `wsl --shutdown` 重啟 WSL，不要嘗試繞過。

## Commit And PR Guidance

Use Linux kernel/Git-style commit subjects with a concrete area, subsystem, component, directory, package, or file prefix:

```
area: imperative patch summary
sub/sys: imperative patch summary
```

The prefix should name the repository area primarily changed. Prefer specific prefixes such as a directory, package, file, subsystem, or component name.

Do not use generic Conventional Commit prefixes such as `fix:`, `feat:`, `chore:`, `docs:`, or `refactor:` unless they are actual repository areas in this repository. The prefix should describe where the change belongs, not what type of change it is.

Use an imperative verb in the summary after the colon, such as `fix`, `clarify`, `split`, `validate`, `rename`, `remove`, `add`, `update`, `document`, etc. Do not use past tense verbs like `fixed` or `added`.

When a patch spans multiple areas, choose the narrowest common area if one exists. If no clear common area exists, use the primary behavior changed rather than listing multiple unrelated prefixes.

The summary after the colon should briefly describe what the patch does, because it becomes the first line shown in the git changelog. Keep it short, imperative, and specific. Prefer subjects under 72 characters. Use lowercase for the first word after the colon unless it is a proper noun, and do not end the subject with a period.

Examples:

```
storybook: clarify build ownership
web/routes: split route-level chunks
ui/field: fix select menu positioning
server/auth: validate session cookie
githooks.txt: improve the intro section
```

Use a commit body when the reason for the change is not obvious from the diff. Explain why the change is needed, not just what changed.

PRs should describe the changed area, summarize the user-visible or developer-visible impact, list validation commands run, link related issues, and include screenshots for visible web UI changes.

If no validation was run, state that explicitly and explain why. Do not claim to have run commands that were not actually executed.

For UI changes that are not easily captured in a screenshot, describe the visual change and any manual checks performed.
