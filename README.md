# 日常政策所

多媒體與人機互動總整與實作。這個版本提供 Hello World 首頁、資料庫連線檢查和爬蟲試跑。

## 本機開發

使用 Node.js 24.15.0、根目錄指定的 pnpm 版本、Docker Compose，以及 uv（執行 Python 爬蟲套件）。

```sh
cp .env.example .env
pnpm install --frozen-lockfile
docker compose -p everyday-policy-dev run --rm --publish 127.0.0.1:5432:5432 db
```

等 PostgreSQL 顯示可接受連線後，另開終端機套用資料庫結構，再啟動開發伺服器。

```sh
pnpm db:migrate
pnpm dev
```

開啟 [localhost:5173](http://localhost:5173)。Vite 會將 `/api` 轉發到 Fastify（連接埠 3000）。若 PostgreSQL 的 5432 已被占用，修改 `--publish` 的主機連接埠及 `.env` 的 `PGPORT`。`pnpm db:migrate` 也會讀取同一組 `PGPORT`。

資料庫映像採用 ParadeDB（PostgreSQL 17），內建 `pg_search`（BM25 全文檢索）與 `pgvector`（向量相似度）。`pnpm db:migrate` 以 node-pg-migrate 依序套用 `db/migrations` 的 SQL，建立資料表、Jieba 中文 BM25 索引與 `vector(1024)` 欄位；`pnpm db:migrate:down` 則回滾最後一筆。

```sh
pnpm format:check
pnpm build
pnpm test
pnpm crawl:dry-run
```

首頁的「試跑爬蟲」與 `pnpm crawl:dry-run` 共用同一個入口。試跑固定回傳空跑結果，不發送外部請求或寫入資料庫。`GET /api/health` 會透過 PostgreSQL 執行 `SELECT 1`，連線異常時回傳 HTTP 503。`pnpm test` 以 Vitest 連線資料庫執行整合測試，需先啟動 `db` 並套用 `pnpm db:migrate`。

### 關鍵字檢索（Python 資料管線）

爬蟲與資料管線以 uv 執行，從儲存庫根目錄啟動；連線設定會自動讀取 `.env`（與 `pnpm db:migrate` 相同的 `PGHOST` / `PGPORT` / `POSTGRES_PASSWORD`），毋需另外匯出環境變數。先收錄幾個來源，切成檢索片段，再以中文關鍵字檢索：

```sh
# 收錄來源（各為一次有禮貌的爬取）
uv run --project packages/crawler crawler moj-law      # 全國法規：約 1,351 部法規、47k 條文
uv run --project packages/crawler crawler ey-policies  # 行政院重要政策
uv run --project packages/crawler crawler pilots       # 二代健保補充費、新竹先導公車

# 切片後以 BM25（Jieba）檢索
uv run --project packages/pipeline pipeline chunk
uv run --project packages/pipeline pipeline search 先導公車
uv run --project packages/pipeline pipeline search 食品安全
```

`pipeline chunk` 將每筆政策、法條與來源切成 300–500 字的片段寫入 `chunk` 資料表；`pipeline search <關鍵字>` 以 ParadeDB 的 BM25 與 Jieba 中文斷詞檢索這些片段，依分數排序並標示命中的法條、來源或政策。此關鍵字檢索只需 PostgreSQL，不需向量模型或 API 金鑰，可在任何已套用 `pnpm db:migrate` 的機器上直接試用，是最穩定的展示路徑。

#### 進階：語意（向量）檢索

語意檢索再加上向量相似度，並以倒數排名融合（RRF）與關鍵字結果合併，讓查詢不必與片段共用字詞也能命中。向量由 `packages/embed-service` 這個 sidecar 服務產生（`POST /embed`，Qwen3-Embedding-0.6B）。

正式（真實語意）流程：

```sh
# 1. 安裝模型相依套件（torch 等）；約 1.2GB 權重於步驟 2 啟動時下載
uv sync --project packages/embed-service --extra model

# 2. 以正式模式啟動 sidecar（預設連接埠 8000；啟動時即載入模型，待印出 ready 再做步驟 3）
uv run --project packages/embed-service embed-service &

# 3. 回填所有片段的向量（一次性，量大時較久；只處理尚未嵌入的片段，可中斷續跑）
uv run --project packages/pipeline pipeline embed

# 4. 語意 + 關鍵字混合檢索
uv run --project packages/pipeline pipeline search 先導公車 --hybrid
```

不想下載模型時，可改用決定性假向量快速驗證流程（語意結果無意義，僅供串接測試）：以 `EMBED_FAKE=1 uv run --project packages/embed-service embed-service &` 取代步驟 1、2。

`--hybrid` 需要 sidecar；若 sidecar 未啟動，`pipeline search --hybrid` 會印出警告並自動退回關鍵字檢索。`pipeline embed` 與 `pipeline search` 以 `EMBED_ENDPOINT`（預設 `http://127.0.0.1:8000`）連到 sidecar。

#### 以政策為單位的檢索（`--policy`）

政策的摘要只有兩句話，但它關聯的來源全文（施政績效報告等）早已切片並嵌入為 `source` 片段。`--policy` 沿用 `--hybrid` 的 BM25 ⊕ 向量檢索，但**把命中的片段歸戶到它所屬的政策**（政策自身的摘要片段，加上 `policy_source` 關聯來源的片段），以每個政策最佳片段的分數排序——等於檢索整份政策文件，而非只有摘要。法條為眾多政策共用的參考資料，不歸戶到單一政策。

```sh
uv run --project packages/pipeline pipeline search 扣繳門檻從五千調到兩萬 --policy
```

例如查詢「扣繳門檻從五千調到兩萬」時，`--hybrid` 的前幾名都是泛泛的稅法條文，政策不見蹤影；`--policy` 則讓「二代健保補充保險費」躍居第一，命中片段正是來源全文中的「利息所得因自105年扣繳門檻由5千元調高至2萬元」——這段內容在摘要裡沒有，只在來源文件裡。

### 以 Gemma 擷取統計數字

施政績效報告是整段敘述文字而非表格，`pipeline stats` 以 Gemma（Google AI Studio）讀出其中「明確陳述的數字」，整理成 `{名稱, 數值, 單位, 期間, 原文引句}` 寫入 `statistic`。**硬性檢查：引句必須一字不差地出現在報告原文中，否則整筆捨棄**，以此擋掉模型幻覺並為每筆數字留下可核對的出處。

需先在 `.env` 設定 `GOOGLE_AI_STUDIO_KEY`（模型預設 `gemma-4-31b-it`，可用 `GEMMA_MODEL` 覆寫）。Gemma 單一閘道 `pipeline/llm.py` 內建免費額度的速率限制（每分鐘 30 次、1 萬 tokens）與 429/503 退避重試。

```sh
# 先收錄報告（text 已抽出），再擷取數字
uv run --project packages/crawler crawler perf-reports
uv run --project packages/pipeline pipeline stats --dry-run   # 先估算 token 用量，不呼叫模型
uv run --project packages/pipeline pipeline stats             # 逐份報告處理並即時提交，可中斷續跑
```

每份報告處理完即提交，故中途中斷（或遇到 503）不會丟失已完成的部分；重跑只處理尚未擷取過的報告。

### 以 Gemma 生成政策摘要

政策列的起點只有名稱、機關與關鍵字，沒有敘述文字。`pipeline summarize` 匯整已關聯到該政策的證據（相關來源摘要、引用法規），請 Gemma **僅根據這些證據**寫出兩段繁體中文摘要：`short_summary`（一句話，供檢索比對）與 `full_summary`（一小段，供頁面 TL;DR）。

摘要**一次寫成並快取**，不在查詢時產生：以「證據 + 模型 + prompt 版本」的雜湊存於 `policy.summary_input_hash`，證據未變的政策會跳過，證據變動的會重寫；`--force` 則不管快取全部重寫。

```sh
uv run --project packages/pipeline pipeline summarize --dry-run   # 先估算 token 用量
uv run --project packages/pipeline pipeline summarize             # 逐筆政策處理並即時提交
```

政策在有摘要之前沒有任何 `chunk`（切片來源是 `short_summary || full_summary`），所以生成摘要後需再跑一次 `pipeline chunk` 與 `pipeline embed`，政策本身才會進入檢索結果。

### 無人值守排程（Gemma 階段）

免費額度在高負載時會回 `503`，單次呼叫未必成功。兩個 Gemma 階段的待辦都由資料庫推導（未入摘要雜湊的政策、尚無 `source_statistic` 的績效報告），所以**重跑只會處理尚未完成的部分**：一個暫時的 `503` 只是把該筆留到下一輪，不會遺失。因此無人值守靠兩件事：排程重跑 + 待辦監控。

`pipeline run-pending` 是給排程器（cron／systemd timer）呼叫的單輪清空：依序跑 `summarize` 與 `stats`，單筆 `503` 快速放棄並留待下輪（`--max-retries` 控制每次呼叫的重試次數，預設 2，刻意小，避免 worker 為單筆卡上數分鐘）。缺金鑰視為系統性錯誤，離開碼非 0。

`pipeline status` 印出每個階段的待辦數與「最舊待辦的年齡（秒）」JSON，供告警使用：加 `--max-age-hours N`，當任一階段最舊待辦超過 N 小時時離開碼為 2——待辦能持續清空是正常的，但一筆越拖越舊代表卡在非暫時性的錯誤，需要人介入。

```sh
uv run --project packages/pipeline pipeline run-pending            # 排程每輪呼叫：清空可處理的待辦
uv run --project packages/pipeline pipeline status                # 印出待辦數與最舊年齡（JSON）
uv run --project packages/pipeline pipeline status --max-age-hours 24   # 待辦超過 24 小時則離開碼 2
```

crontab 範例（每 10 分鐘清一輪，每小時檢查積壓；`status` 離開碼 2 時觸發告警）：

```cron
*/10 * * * * cd /srv/everyday-policy && uv run --project packages/pipeline pipeline run-pending >> /var/log/policy-pending.log 2>&1
17   * * * * cd /srv/everyday-policy && uv run --project packages/pipeline pipeline status --max-age-hours 24 || /usr/local/bin/notify "policy backlog stale"
```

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
  crawler/               Python 爬蟲套件（uv）：HTTP 客戶端、ROC 日期與來源解析
    src/crawler/         http.py、dates.py、run.py，以及各來源模組
    tests/               以 pytest 驗證，不連線實際網站
  pipeline/              Python 資料處理套件（uv）：對已收錄的紀錄做關聯、切片、嵌入與檢索
    src/pipeline/        link.py（法規關聯）、chunk.py（切片）、embed.py（回填向量）、search.py（BM25 與 hybrid 檢索）、run.py
    tests/               以 pytest 驗證，不連線實際網站
  embed-service/         Python 嵌入 sidecar（uv）：POST /embed → vector(1024)，Qwen3 或決定性假向量
    src/embed_service/   embedder.py、server.py（stdlib HTTP；基礎安裝不含 torch）
    tests/               以 pytest 驗證，使用假向量不下載模型
db/
  migrations/            依序套用的資料庫結構 SQL
  migrate.js             node-pg-migrate 進入點（pnpm db:migrate）
  chunk-search.test.ts   以 Jieba BM25 檢索中文的整合測試
```

前端以 Vite 建置，使用 React、TanStack Query、Phosphor Icons、Tailwind CSS、daisyUI 和 TypeScript。已安裝 Zustand，後續有跨元件的介面狀態時可使用。API 採用 Fastify，透過 `pg` 連接 PostgreSQL（ParadeDB，內建 pg_search 與 pgvector）；資料庫結構以 node-pg-migrate 管理。爬蟲與資料處理以 Python 實作：`packages/crawler` 負責擷取與各來源解析，`packages/pipeline` 負責對已收錄紀錄做關聯、擷取與檢索（例如 `pipeline link` 以關鍵字把議案、來源與政策關聯到其引用的法規）；兩者皆由 uv 管理相依套件，與前後端共用同一個 PostgreSQL。

### 產品功能的分工

- **困擾描述與澄清**收納語音、文字輸入和選擇題，產出可用於找政策的查詢條件。
- **政策分析**以具體公共政策為閱讀與連結單位。議題背景交代政策處理的問題。民意、各方主張、客觀統計與立法表決各自標明來源與統計範圍。
- **方案與文件**呈現現行方案、進度、立法程序、法規、新聞及會議紀錄。相關政策連到其他具體政策。
- **政策資料擷取**由 `packages/crawler` 維護來源與解析。實際收錄時保留來源網址、擷取時間和原始文件位置。若日後開放網頁觸發實際擷取，由有權限的 API 排入背景工作。
