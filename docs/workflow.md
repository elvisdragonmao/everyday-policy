# Workflow

This flowchart reproduces the team's design in Figma — file **人機互動統整與實作**, frame **workflow** ([link](https://www.figma.com/design/Prevq6MUf4pDVSGBxyrMbH/%E4%BA%BA%E6%A9%9F%E4%BA%92%E5%8B%95%E7%B5%B1%E6%95%B4%E8%88%87%E5%AF%A6%E4%BD%9C?node-id=753-493)). The Figma frame is the single source of truth for the pipeline; the written build spec is in [`../Data Collection & Storage Plan for Policy Page Generation.md`](../Data%20Collection%20%26%20Storage%20Plan%20for%20Policy%20Page%20Generation.md).

The three offline stages — **爬取資訊 → 關聯資訊 → 生頁面** — run as a batch pipeline. The **使用者查詢** path is the only thing that runs online: it finds a policy and serves the page the batch already built.

```mermaid
flowchart LR

  %% ================= 爬取資訊 =================
  subgraph CRAWL["爬取資訊"]
    direction TB

    subgraph SR["爬施政報告"]
      direction TB
      SR_PDF["開放資料 PDF"]
    end

    subgraph SP["爬公共政策"]
      direction TB
      SP_NEWS["爬新聞稿"]
      SP_PDF["開放資料 PDF"]
      SP_JSON["JSON"]
    end

    subgraph SD["爬資料"]
      direction TB
      SD_NEWS["爬新聞稿"]
      SD_PDF["開放資料 PDF"]
      SD_JSON["JSON"]
    end

    subgraph CLEAN["洗資料"]
      direction TB
      CL_PDF["抓 PDF 文字與標題"]
      CL_HTML["抓 HTML Tag"]
      CL_MD["洗成 Markdown"]
      CL_SUM["AI 百字 Summary"]
      CL_STORE["儲存 Title / Markdown / 網址 / 網站"]
      CL_PDF --> CL_MD
      CL_HTML --> CL_MD
      CL_MD --> CL_SUM --> CL_STORE
    end

    subgraph TH["爬社群 Threads"]
      direction LR
      TH_CLEAN["洗出留言"]
      TH_STORE["儲存 板 / 內文 / comment / 網址 / 網站"]
      TH_CLEAN --> TH_STORE
    end

    subgraph LAW["爬法案"]
      direction LR
      LAW_ONE["一條一條存"]
      LAW_MD["轉 Markdown"]
      LAW_STORE["儲存 法律名稱 / 第幾條 / 條文 / 連結"]
      LAW_ONE --> LAW_MD --> LAW_STORE
    end

    SR --> CLEAN
    SP --> CLEAN
    SD --> CLEAN
  end

  %% ================= 關聯資訊 =================
  subgraph RELATE["關聯資訊"]
    direction TB
    RE_CHART["丟給AI畫圖表，生總結，存資料庫"]
    RE_KW["抓粗體，存到關鍵字表"]
    RE_PARA["內文切成 paragraph"]
    RE_EMB["embedding、BM25"]
    RE_NOTE["（從 paragraph 對回文件 paragraph）"]
    RE_QUERY["拿公共政策的文件去 Query"]
    RE_TOPP["取出 Top N 相關政策"]
    RE_TOPD["取出 Top N 相關文件（法律、新聞、等）"]
    RE_REL["存 database 公共政策對於所有東西的 relation"]

    RE_PARA --> RE_EMB
    RE_EMB -.-> RE_NOTE
    RE_EMB --> RE_QUERY
    RE_QUERY --> RE_TOPP
    RE_QUERY --> RE_TOPD
    RE_TOPP --> RE_REL
    RE_TOPD --> RE_REL
  end

  %% ================= 生頁面 =================
  subgraph GEN["生頁面"]
    direction LR
    GEN_JSON["把 database 的東西整理成一個 JSON"]
    GEN_AI["餵給 AI w/ prompt"]
    GEN_VALID["驗證回傳 JSON 格式"]
    GEN_SAVE["存回資料庫"]
    GEN_JSON --> GEN_AI --> GEN_VALID --> GEN_SAVE
  end

  %% crawl -> relate
  CLEAN --> RE_CHART
  CLEAN --> RE_KW
  TH --> RE_KW
  LAW --> RE_KW
  RE_CHART --> RE_PARA
  RE_KW --> RE_PARA

  %% relate -> generate
  RE_REL -->|"for i in 公共政策 · if 有 diff"| GEN_JSON

  %% ================= 使用者查詢（線上） =================
  subgraph QUERY["使用者查詢（線上）"]
    direction LR
    Q_ASK["使用者提問"]
    Q_MODEL["Model 產 Query"]
    Q_SEARCH["Embedding, BM25查 Policy"]
    Q_CHECK["查出的 Policy 最好的 similarity 有沒有過 threshold、candidate 不多"]
    Q_SERVE["直接給頁面"]
    Q_ASK --> Q_MODEL --> Q_SEARCH --> Q_CHECK
    Q_CHECK -->|"通過門檻且候選有限"| Q_SERVE
    Q_CHECK -->|"未通過且尚有嘗試次數"| Q_MODEL
    Q_CHECK -->|"用完嘗試次數"| Q_FOCUS["提出聚焦問題或回傳查無政策"]
  end

  %% the page served online is the one the batch built
  GEN_SAVE -. 讀取已生成的頁面 .-> Q_SERVE
```

## Legend / mapping to the build spec

| Figma stage | What it does | Code / tables |
| --- | --- | --- |
| **爬取資訊** | Crawl 施政報告 / 公共政策 / 資料 / 社群 Threads / 法案; clean to Markdown, summarize, store raw + parsed | `crawler/sources/*`, `raw_document`, `source`, `law`, `law_article` |
| **洗資料** | Extract PDF text + titles and HTML tags → Markdown → AI 百字 summary → store | `crawler` stores Markdown. The 100-character source summary is a planned enrichment |
| **關聯資訊** | Chunk by paragraph, embed + BM25, use each policy's doc as a query to pull Top-N related policies and documents, store every relation; also charts + keyword table | `pipeline/chunk.py`, `embed.py`, `relate.py`, `crawler/keywords.py`, link tables, `chunk`, `keyword`. Chart production is planned |
| **生頁面** | `for i in 公共政策`, `if 有 diff`: assemble JSON → Gemma → validate JSON → store | `generated_page` is the publication table. The generation worker is planned |
| **使用者查詢** | 使用者提問 → Gemma 產 query → hybrid search → threshold/candidate check → serve pre-built page, otherwise reformulate within a three-attempt budget | Planned online API and the `generated_page` table |

> The dotted edge from **存回資料庫** to **直接給頁面** is not drawn in the Figma; it is shown here only to make explicit that the online path serves the page the offline batch produced. The frame labels the success edge `true || i<3` and the retry edge `false; i++`. Taken literally they overlap. The Mermaid uses three total attempts, returns a confident match as soon as one exists, and uses the Hi-Fi prototype’s clarification path for unresolved intent before presenting any policy.
