# 日常政策所

日常政策所是「多媒體與人機互動總整與實作」的課程專案，目標是**讓沒興趣的人開始接觸公共政策**。我們從使用者本來就想抱怨的生活經驗出發，例如「我爸退休了，為什麼還要繳健保費？」使用者可以用自己的話描述困擾，系統會找出相關的公共政策，並提供有資料來源的深入分析。

## 使用流程

1. **用語音或文字說出困擾**。使用者可以隨時描述發生了什麼事、遇到什麼問題。
2. **透過簡單選擇題聚焦**。描述太模糊時，系統會先用日常用語追問。例如，使用者想知道的是「退休後健保費由誰付」、「目前有哪些補助」，還是「65 歲以上免保費的修法進度」。
3. **從分析結果選擇具體政策**。系統根據描述和回答列出相關政策，例如「65 歲以上長者健保費中央補助」。點選政策就會進入該政策的分析頁。

## 政策分析頁

頁面先呈現 **TL;DR**，用幾句話交代政策重點，下方搭配一張小型封面圖。使用者可依目錄跳到想讀的章節。

| 區塊 | 使用者可以看到什麼 |
| --- | --- |
| 議題背景 | 用文字說明政策要處理的問題與相關背景，整理研究結果、人口分布等資料，並用適合的圖表呈現。介面設計以臺灣戶籍人口年齡分布和補助經費估算為例。 |
| 方案現狀 | 瞭解有哪些現行或研議中的方案、適用對象及目前進度。涉及修法時，可以點「了解法律通過程序」開啟彈窗，查看提案、各讀會、委員會審查、公布與施行等階段的說明。介面中這個區塊標為「法規現狀」。 |
| 大家看法 | 整理不同政府部門、政黨或團體的主張與理由，並連到原始資料。可搭配研究分析、官方統計或記名表決等資料與圖表，標明數字代表的人或事件。例如，立法院的贊成與反對票數代表該次表決結果。 |
| 相關文件 | 開啟與政策直接相關的法規、修法進度、會議紀錄、政府說明或新聞報導，回到來源查閱全文。 |
| 相關公共政策 | 頁尾連到同一主題下的其他具體政策，例如「臺北市老人健保費自付額補助」或「中低收入戶健保費補助」。議題提供理解政策的背景，每張相關政策卡片則連到可單獨閱讀的政策。 |

## 網頁與 API

本機開發需要先啟動 PostgreSQL 並執行 `pnpm db:migrate`。使用 `pnpm dev` 啟動服務後，在 `/api-docs/` 查看 Scalar。TypeSpec 和 Prompt 契約見 [apps/api/spec](apps/api/spec/) 與 [docs/ai-prompts.md](docs/ai-prompts.md)。

所有政策分析頁都由 PostgreSQL 的 `generated_page` 提供，須符合 `PolicyPage` 契約。開發環境可執行 `pnpm build`、`pnpm db:migrate` 和 `pnpm policy seed`，將 Hi-Fi 示範資料實際寫入 PostgreSQL。示範政策只在 `DEMO_DATA=true` 或本機開發時顯示。正式資料由批次程序寫入同一張表。

## 本機開發

使用 Node.js 24.15.0、根目錄指定的 pnpm 版本，以及 Docker Compose。

```sh
cp .env.example .env
pnpm install --frozen-lockfile
docker compose -p everyday-policy-dev run --rm --publish 127.0.0.1:5432:5432 db
```

等 PostgreSQL 顯示可接受連線後，另開終端機執行以下指令。

```sh
pnpm db:migrate
pnpm dev
```

開啟 [localhost:5173](http://localhost:5173)。Vite 會將 `/api` 轉發到 Fastify（連接埠 3000）。要在本機生成分析頁或調整提示，依 [docs/prompt-tuning-setup.md](docs/prompt-tuning-setup.md) 載入資料庫快照並設定模型服務。若 PostgreSQL 的 5432 已被占用，修改 `--publish` 的主機連接埠及 `.env` 的 `PGPORT`。

```sh
pnpm format:check
pnpm build
pnpm crawl:dry-run
```

`POST /api/crawler/dry-run` 固定回傳空跑結果。要驗證爬蟲 CLI 的參數與來源設定，可執行 `pnpm crawl:dry-run`。`GET /api/health` 會透過 PostgreSQL 執行 `SELECT 1`，連線異常時回傳 HTTP 503。兩個端點都收錄在 `/api-docs/`。

若要在本機驗證正式映像，先停止 `pnpm dev`，再執行以下指令，開啟 [localhost:3000](http://localhost:3000)。

```sh
docker compose run --rm --build --publish 127.0.0.1:3000:3000 app
```

本機與 Dokploy 共用 `compose.yaml`。本機指令只將指定連接埠綁到 `127.0.0.1`，Dokploy 透過網域設定直接連到容器。

## Dokploy 部署

1. 建立 **Docker Compose** 服務，來源選 GitHub 儲存庫，分支選 `main`，Compose 檔案指定根目錄的 `compose.yaml`。
2. 開啟 **Isolated Deployments**，讓 `app` 與 `db` 使用此部署的網路。在 **Environment** 設定正式用的 `POSTGRES_PASSWORD`。
3. 在 **Domains** 將網域綁定服務 `app`，容器連接埠填 `3000`，路徑填 `/`，並設定 HTTPS。
4. 開啟 **Auto Deploy** 並執行首次部署。之後 GitHub 推送至 `main` 時，Dokploy 會從儲存庫重新建置。部署完成後，可開啟首頁並檢查 `/api/health`。

Fastify 在同一個網域提供 React 靜態檔案與 API。PostgreSQL 只透過容器網路供應用程式存取，資料存放在 Compose 的 `postgres_data` volume。

[Dokploy Compose](https://docs.dokploy.com/docs/core/docker-compose) · [網域設定](https://docs.dokploy.com/docs/core/docker-compose/domains) · [自動部署](https://docs.dokploy.com/docs/core/auto-deploy)

## 專案結構

```text
apps/
  web/src/
    app/                 React 入口與全域樣式
    features/            依功能放置畫面、請求與介面狀態
  api/src/
    db/                  PostgreSQL 連線池
    features/            依功能放置 Fastify 路由與服務
packages/
  contracts/             前後端共用的 Zod schema 與型別
  crawler/               獨立的爬蟲入口，供 CLI 與 API 呼叫
```

前端以 Vite 建置，使用 React、TanStack Query、Phosphor Icons、Tailwind CSS、daisyUI 和 TypeScript。已安裝 Zustand，後續有跨元件的介面狀態時可使用。API 採用 Fastify，透過 `pg` 連接 PostgreSQL。

### 政策資料擷取

`packages/crawler` 負責資料來源與解析。實際收錄時保留來源網址、擷取時間和原始文件位置。若日後開放網頁觸發實際擷取，由有權限的 API 排入背景工作。

### 人生慘局卡、每日一政策與政策時光機

三個離線產生、人工核准後才上線的內容功能，都只以官方來源為依據，並經過獨立的模型查核：

- **人生慘局卡**：從三立、公視新聞挑出生活困境，寫成第二人稱故事，背面是可用的救濟管道與條文。`GET /api/cards/today`。
- **每日一政策**：以一項政策出情境選擇題，每個選項有自己的政策知識回饋。`GET /api/quiz/today`。
- **政策時光機**：從全國法規資料庫的法規沿革挑出一個歷史事件，說明以前的生活、當時的改變與現在的關係，日期一律以沿革為準。`GET /api/timeline/today`。

已核准的內容存在 `apps/api/data/`，用 `pnpm policy cards import`、`pnpm policy quiz import`、`pnpm policy timeline import` 匯入。匯入完成後，執行 `pnpm policy publish-daily-pages`，從已核准的內容發布相連的分析頁。完整操作見 [apps/api/prompts/README.md](apps/api/prompts/README.md)，給 agent 的操作規則見 [AGENTS.md](AGENTS.md)。

### 政策封面

`policy_cover` 用 PostgreSQL 的 `bytea` 儲存 WebP 圖檔，並保留替代文字和來源。匯入時透過標準輸入傳入 JSON，其中 `base64` 是 WebP 檔案的 Base64 字串，`alt` 是替代文字，`credit` 與 `creditUrl` 可選填。以 `pnpm policy cover <政策 ID> < cover.json` 新增或更新封面。已發布的政策會透過 `/api/policy-covers/{id}` 提供圖片。

### 管理頁與模型帳號

以 HTTPS 開啟 `/admin`。管理密碼可由 Dokploy 的 `ADMIN_MASTER_PASSWORD` 提供，或從唯讀的 `admin_secret` volume 載入。密碼至少 16 字元。公開註冊帳號與管理登入各自使用獨立的工作階段。

正式環境預設使用 Codex，可在管理頁為分析和生成分別選擇服務。管理員可從後台啟動容器中原版 Codex CLI 的裝置授權。ChatGPT 帳號或工作空間需先開啟裝置碼登入。授權在 OpenAI 網站完成，登入狀態存在容器的 `codex_home` volume。這個部署使用一個 app replica 來處理裝置授權。 [Codex 裝置登入](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices)

Claude 也可從後台登入。伺服器在容器中執行 `claude setup-token`，管理頁顯示 Anthropic 的授權連結。管理員授權後把頁面上的授權碼貼回管理頁。取得的長效權杖以 0600 權限存在 `claude_home` volume（`CLAUDE_CONFIG_DIR`）。 [Claude Code 認證說明](https://code.claude.com/docs/en/authentication)

管理頁的「AI 任務」可為「分析問題」及「生成分析頁」各選服務、模型與支援的 Thinking 程度。兩項任務可以使用不同服務。

| 服務             | 伺服器設定              | 連線方式                                                                                 |
| ---------------- | ----------------------- | ---------------------------------------------------------------------------------------- |
| Codex（ChatGPT） | Codex CLI 帳號登入      | Codex CLI                                                                                |
| Claude           | Claude Code 帳號登入    | Claude Code CLI                                                                          |
| OpenAI API       | 後台輸入 OpenAI 金鑰    | [Responses API](https://developers.openai.com/api/docs/guides/function-calling)          |
| Anthropic API    | 後台輸入 Anthropic 金鑰 | [Messages API](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) |

1. 本機先執行 `pnpm db:migrate`，Compose 部署會自動執行。登入 `/admin`，在 OpenAI API 或 Anthropic API 的欄位貼上金鑰，按「驗證並儲存」。
2. 伺服器會先確認該金鑰能讀取相容的模型清單。驗證失敗時保留舊金鑰。儲存後可在同一處更換或移除，無須重新部署。
3. 在「AI 任務」為分析和生成分別選好服務與模型。選用 API 且未指定模型時，OpenAI 使用 `gpt-5.4-mini`，Anthropic 使用 `claude-haiku-5-5`。按「測試回覆」會花用一次模型額度。按「儲存」才會切換任務，網站和離線指令共用設定。

金鑰存在執行服務帳號的 `~/.config/everyday-policy/api-keys/`（目錄 0700、檔案 0600）。Compose 透過獨立的 `ai_api_keys` volume 保留金鑰。後台不會回傳金鑰內容，資料庫只記錄任務設定。CLI 要使用同一個帳號及儲存空間，Docker 上請在 app 容器內執行。若移除使用中的金鑰，該服務的任務會暫停，直到補上新金鑰或切換服務。

### 問題分析、即時生成與離線發布

- 使用者登入後，分析服務把文字、語音轉寫及最近對話交給管理員設定的分析模型，連同資料庫找到的政策與既有分析頁候選。模型依 `page-generation.md` 的範圍估計，判斷要追問、顯示既有頁面，還是生成新頁。若附上圖片，分析模型也會收到該圖片。
- 需要生成時，生成模型透過唯讀工具（CLI 由 `dist/mcp-server.js` 提供，API 直接呼叫同一組工具）查詢政策、官方文件、法條及統計，寫成一頁分析頁。伺服器檢查每筆引用都是官方來源或現行法條後，才存入 `question_page` 並開放在 `/pages/<id>`。生成時頁面以串流回報進度。社群來源不用於生成。
- 可設定 `EMBED_URL` 指向 embed 服務，讓工具在 BM25 之外加入向量搜尋。
- 使用 `pnpm policy seed`（Docker 為 `docker compose exec app node dist/policy-cli.js seed`）載入可重跑的示範政策。Compose 預設使用正式資料。開發測試需要展示資料時，設 `DEMO_DATA=true`。
- `pnpm policy smoke <服務> [模型]` 送出一次簡短的 JSON 測試，不需要資料庫。例如 `pnpm policy smoke anthropic` 或 `pnpm policy smoke openai gpt-5.4-mini`。也可選 `codex` 或 `claude`。
- `pnpm policy generate <政策 ID> <服務> [模型]` 支援相同的四種服務，讀取資料庫的政策與證據，並驗證及發布結果。命令需在有 PostgreSQL 存取權的環境執行。Docker 中的 Codex 可由管理員在終端機執行 `docker compose exec app node dist/policy-cli.js generate <政策 ID> codex`。
- `pnpm policy generate <政策 ID> mock` 使用資料庫的來源及統計生成測試頁面。`pnpm policy publish <檔案.json>` 可直接發布 `{ "policyId": "...", "page": { ... } }`。
- Dokploy 預設使用 `TRUST_PROXY_HOST=dokploy-traefik`。其他反向代理環境應設定可信代理的 DNS 名稱。

[Codex CLI](https://learn.chatgpt.com/docs/non-interactive-mode) · [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)
