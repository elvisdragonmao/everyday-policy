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
| 議題背景 | 用文字說明政策要處理的問題與相關背景，整理研究結果、人口分布等資料，並用適合的圖表呈現。Hi-Fi 原型以臺灣戶籍人口年齡分布和補助經費估算為例。 |
| 方案現狀 | 瞭解有哪些現行或研議中的方案、適用對象及目前進度。涉及修法時，可以點「了解法律通過程序」開啟彈窗，查看提案、各讀會、委員會審查、公布與施行等階段的說明。原型中這個區塊標為「法規現狀」。 |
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

開啟 [localhost:5173](http://localhost:5173)。Vite 會將 `/api` 轉發到 Fastify（連接埠 3000）。若 PostgreSQL 的 5432 已被占用，修改 `--publish` 的主機連接埠及 `.env` 的 `PGPORT`。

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

### 管理頁與模型帳號

在 Dokploy 的伺服器環境設定至少 16 字元的 `ADMIN_MASTER_PASSWORD`，再以 HTTPS 開啟 `/admin`。公開註冊帳號與管理登入各自使用獨立的工作階段。

管理員可從後台啟動容器中原版 Codex CLI 的裝置授權。ChatGPT 帳號或工作空間需先開啟裝置碼登入。授權在 OpenAI 網站完成，登入狀態存在容器的 `codex_home` volume。這個部署使用一個 app replica 來處理裝置授權。 [Codex 裝置登入](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices)

Claude 使用部署者的 Anthropic Console API 金鑰。金鑰從伺服器環境提供，管理頁顯示設定狀態。 [Claude Code 認證說明](https://code.claude.com/docs/en/legal-and-compliance)

### 分析模型與離線發布

- `AI_MODE=mock` 以同一套 API 在資料庫中比對文字、聚焦問題及取回政策頁，方便開發和驗證。圖片也會送至同一端點並驗證格式。
- `AI_MODE=openai` 使用 OpenAI Responses API 產生查詢和聚焦問題。圖片會隨查詢送至支援圖像的模型。以 BM25 和已發布頁面的向量找候選，線上不生成政策頁。
- `AI_MODE=auto` 依是否有環境變數 `OPENAI_API_KEY` 選擇模式。付費查詢需要登入。使用 `OPENAI_DAILY_REQUEST_LIMIT` 限制全站每日 OpenAI 請求數，預設 100 次。模型可用 `OPENAI_MODEL` 調整。
- 驗證一次真實 API 呼叫可執行 `pnpm policy smoke`，Docker 部署可執行 `docker compose exec app node dist/policy-cli.js smoke`。此操作會消耗一次 API 額度。
- 使用 `pnpm policy generate <政策 ID>` 讀取已匯入的關聯資料，產生、驗證及發布頁面。付費模式同時儲存頁面的檢索向量。使用 `pnpm policy publish <檔案.json>` 可直接發布 `{ "policyId": "...", "page": { ... } }`。
- Dokploy 預設使用 `TRUST_PROXY_HOST=dokploy-traefik`。其他反向代理環境應設定可信代理的 DNS 名稱。

[OpenAI Responses API](https://developers.openai.com/api/docs/guides/structured-outputs) · [圖像輸入](https://developers.openai.com/api/docs/guides/images-vision)
