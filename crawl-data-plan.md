# Crawl Data Plan

A per-source crawling and extraction plan for the 日常政策所 data pipeline. For every source it records: **the live-probed data type**, **the real structure**, **where the useful text lives**, **the extraction tool/method**, and **how we convert to Markdown while preserving document structure and pulling bold/underlined runs as keywords**.

Companion to [`Data Collection & Storage Plan for Policy Page Generation.md`](Data%20Collection%20%26%20Storage%20Plan%20for%20Policy%20Page%20Generation.md). The source types below were confirmed by fetching the live endpoints on 2026-12-04, not inferred from the URLs.

## Target output format

Every source, whatever its input type, is normalised to the same shape before it enters the DB:

- **Raw copy first.** Save the exact fetched bytes to `raw_document` (url, content_hash, mime, raw) before parsing. Parsers read the raw copy, never the network.
- **Clean Markdown body.** Preserve document structure: headings (`#`/`##`/`###`), ordered/unordered lists, tables (GFM pipe tables), blockquotes for forewords/notes. Chinese enumerations (`一、二、三、`, `（一）（二）`, `1. 2.`) become list structure; full-width space (`　`) paragraph indents are stripped and used only as paragraph boundaries.
- **Keywords from emphasis.** Pull **bold** and <u>underlined</u> runs out of the cleaned document into the `keyword` table (`抓粗體`), in addition to free-text `plain_keywords`. In HTML these are `<strong>`/`<b>`/`<u>`; in PDFs they are detected from per-character font weight/flags; in the law and open-data JSON there is no inline emphasis, so keyword candidates come from defined terms, article numbers and quoted law names (`「」`/`《》`).
- **Metadata.** title, publish/amend date (ROC→Gregorian), category, source URL, attachment links.

## Cross-cutting conventions

These apply to almost every source — handle them once in shared helpers (`crawler/http.py`, `crawler/dates.py`) rather than per source.

| Convention | Rule |
| --- | --- |
| **User-Agent** | Send a normal browser User-Agent on every request. Several `.gov.tw` ASP.NET/JSP sites behave better with one; none of the probed APIs required auth or a key. |
| **ROC dates** | Gregorian year = ROC year + 1911 (`115 → 2026`). Formats seen: `115-11-27`, `115.04.15`, `115/11/27`, prose `中華民國三十六年`. Normalise all in `crawler/dates.py`. |
| **File links have no extension** | EY `/File/{ID}`, MOF `/download/{id}`, DGBAS `Download.ashx?...`, DGPA `/FileConversion?filename=...`, HCCG `data/doc?...` and `uploaddowndoc?file=...` all hide the real type. **Do not filter links by `.pdf`.** Detect type from the link's title text / `icon=` param / `Content-Type` / magic bytes, and get the filename from `Content-Disposition`. |
| **Encoding** | All UTF-8 Traditional Chinese. DGBAS pages carry a UTF-8 BOM — strip it. Several EY JSON fields carry HTML entities (`&mdash;`, `&ndash;`, `&times;`) and stray markup — decode/sanitise. |
| **Politeness** | ≤1 request/second per host, follow robots.txt, log every non-200. Raw copies are kept, so a parser fix never needs a re-download. |
| **JS pagination** | Some listings page via `javascript:...` calls, not hrefs (see HCCG gazette / fileDownload). Prefer raising the page-size param or replicating the backing request; fall back to a headless browser only if plain `requests` returns an empty list. |
| **Treat downloads as untrusted** | Download each ZIP/PDF into its own new empty directory; run any extraction with isolated interpreters; never execute from the download dir. |
| **Crawl the list, not the single item** | Every source URL is treated as a **list**. When a given URL resolves to a single document/detail page, the crawl entry point is the **enclosing list** that contains it, so we capture every item in that list — not just the one the URL happens to point at. (Affects C3 → `informationlist?uid=98`; B1 → the `/Page/B7DE…` bill list, not the hub; D5 → `fileDownload/list?id=30521`, not the folder.) |

## Tooling cheat-sheet

| Input type | Tool | Notes |
| --- | --- | --- |
| JSON API / ZIP-of-JSON | `requests` → `.json()`; `ijson` for the ~26 MB law dump (stream) | strip UTF-8 BOM before `json.load` |
| HTML listing / detail | `requests` + `BeautifulSoup` (lxml) | scope to the main-content container, not site chrome |
| HTML → Markdown | `markdownify` on the content block | keeps headings/lists/tables/`<strong>`/`<u>` |
| Digital PDF | `pdfplumber` (text + `extract_tables()`), `pymupdf`/`fitz` as fallback | per-char `fontname`/flags → bold/underline keyword runs |
| PDF **tables** | ruled/grid tables → `pdfplumber.extract_tables()`; fallback `pymupdf` `page.find_tables()` → `.to_markdown()`/`.to_pandas()`; borderless/merged-cell → `camelot` (lattice/stream) or `tabula` | the 績效報告 budget/KPI tables are mostly ruled, so `pdfplumber` handles them; emit every table as a GFM pipe table |
| Scanned PDF | `ocrmypdf` + `tesseract` lang `chi_tra` | only when `pdfplumber` returns near-empty text for a page |
| DOC / DOCX / ODT | `python-docx`, or LibreOffice `--headless --convert-to` | none observed yet, but keep the path ready |
| JS-rendered / Cloudflare | Playwright / headless browser (or `claude-in-chrome`) | NDC and some HCCG JS-paged lists |

---

# Group A — 全國法規資料庫 + 行政院開放資料 API

The easiest group: full text arrives as JSON (or ZIP-of-JSON), mostly inline, no HTML parsing.

## A1. 全國法規資料庫 API

- **URL / data endpoints:** Swagger UI `https://law.moj.gov.tw/api/swagger/index.html` (JS app — renders nothing to a fetcher; real spec at `/api/swagger/docs/v1`, Swagger 2.0). Bulk: `GET https://law.moj.gov.tw/api/ch/law/json` (法規) and `.../api/ch/order/json` (命令). `{fileType}` = `XML` or `json`; `Ch`/`En` variants exist.
- **Data type:** the bulk endpoint returns a **ZIP** (`application/octet-stream`, ~6 MB for ch/law), not a raw JSON body. Inside: a UTF-8-BOM JSON file (~26 MB uncompressed) + `schema.csv` + `manifest.csv`. One whole-database dump per call — no params, no pagination.
- **Structure:** `{ "UpdateDate": "...", "Laws": [ {law}, ... ] }`. Each law: `LawLevel`, `LawName`, `LawURL`, `LawCategory`, `LawModifiedDate` (`YYYYMMDD`, Gregorian), `LawEffectiveDate`, `LawForeword`, `LawHistories`, `LawAttachements[]` (`{FileName, FileURL}`), and `LawArticles[]` (`{ArticleType, ArticleNo, ArticleContent}`). `ArticleType "C"` = chapter/section heading (章節, empty `ArticleNo`); `"A"` = an actual article (`第 1 條`).
- **Where the info lives:** title = `LawName`; body = `LawArticles[].ArticleContent` (+ `LawForeword`) — **full article text is inline**, no secondary fetch; date = `LawModifiedDate`/`LawEffectiveDate`; category = `LawCategory`/`LawLevel`; canonical link = `LawURL`.
- **Extraction:** GET ZIP → unzip (own dir) → stream-parse `ChLaw.json` with `ijson`. `order/json` is the same shape. Cache the ZIP; it updates daily (`UpdateDate`). → fills `law`, `law_article`.
- **Markdown:** `# LawName`; `LawForeword` as intro blockquote; iterate `LawArticles` — `"C"` rows → `##`/`###` headings, `"A"` rows → `**第 1 條**` + content. Normalise `\r\n` and strip leading spaces on chapter headings (`"   第 一 章 總綱"`).
- **Keywords:** no inline emphasis; candidates are 條 numbers, defined terms, and law names in `「」`/`《》`. (This corpus is also the `law` lookup table for law-name matching across all other sources.)
- **Relations:** `LawURL` `pcode` is the **universal law join key** (dedup + the target every other source's policy→law link resolves to); `LawAttachements[].FileURL` = law→attachment; cross-law citations in article text are **plain text** (regex-extract). See _Structured relation signals_.
- **Gotchas:** UTF-8 BOM; `\r\n`; Gregorian `YYYYMMDD` in fields but ROC prose years in `LawHistories`; large download — cache it.

## A2. 行政院重要政策 API — dataset 34

- **URL:** landing `https://www.ey.gov.tw/opendata/BF42D887A7B414E2/34`; **data** `https://www.ey.gov.tw/NewOpenData/json/34` (also `/xml/34`, `/csv/34`).
- **Data type:** JSON array of flat objects (~675 KB), no nesting, no pagination.
- **Structure / where:** 5 keys — `來源網址`, `標題` (title), `內容` (**full body inline**), `上版日期` (ROC `115-11-27`), `相關連結` (comma-joined relative paths). `來源網址` is the canonical HTML page if needed.
- **Extraction:** `requests` → `.json()` → read `標題`/`內容`/`上版日期`. No secondary fetch needed for body. → fills `policy` (this is a policy-listing source).
- **Markdown:** `內容` is one text run using `一、二、` sections, `■` bullets, `　` indents — split on those to rebuild headings/paragraphs. Decode HTML entities.
- **Keywords:** no inline markup; take 政策 names / numbered strategy headings.
- **Relations (structured `link`):** `相關連結` gives explicit **policy→law** (`law.moj…?pcode=`) and **policy→press** (`/Page/9277…/<guid>`) edges; `來源網址` is the policy's own canonical id. Build these without similarity. See _Structured relation signals_.
- **Gotchas:** HTML entities in `內容`/`標題`; ROC dates; `相關連結` is a comma-joined string, not an array.

## A3. 行政院院會決議 / 院會議案 API — dataset 40

- **URL:** landing `.../opendata/BF42D887A7B414E2/40`; **data** `https://www.ey.gov.tw/NewOpenData/json/40` (~494 KB).
- **Data type:** JSON array of flat objects, no pagination.
- **Structure / where:** 7 keys — `來源網址`, `標題`, `內容` (full text inline, often a summary of the attached report), `上版日期`, `相關圖片`, `相關檔案` (`https://www.ey.gov.tw/File/{ID}` download links, usually PDF/doc), `相關連結`. `相關圖片`/`相關檔案` can be comma-separated multi-URL strings.
- **Extraction:** `requests` → json → `標題`/`內容`/`上版日期`; for the complete official report also GET each `相關檔案` `/File/{ID}` (binary → likely PDF → `pdfplumber`). → fills `source`, `policy_event`.
- **Markdown:** same as A2; append links to `相關檔案` attachments.
- **Relations (structured `link`):** `相關檔案` = report→**official file** (`/File/{ID}`); `相關連結` was empty in the sampled records. See _Structured relation signals_.
- **Gotchas:** some records carry HTML junk inside fields — entities and even a stray CSS rule (`#photoshow {display:none;}`) at the start of some `內容` values — sanitise. Comma-separated link strings. ROC dates.

## A4. 行政院施政方針與報告 API — dataset 98

- **URL:** landing `.../opendata/BF42D887A7B414E2/98`; **data** `https://www.ey.gov.tw/NewOpenData/json/98` (120 records).
- **Data type:** JSON array — **metadata only, no body field**.
- **Structure / where:** 3 keys — `標題`, `上版日期`, `相關檔案` (`https://www.ey.gov.tw/File/{ID}`). The actual report content lives **entirely in the linked file** (typically PDF). Range 105-06-03 → 115-11-03.
- **Extraction:** `requests` → json for title+date+link; then **you must GET each `相關檔案`** → PDF → `pdfplumber` (OCR fallback if scanned). → fills `source`, `policy_event`.
- **Markdown:** header from `標題` + `上版日期`, then PDF-to-markdown (paragraph/heading reconstruction, `extract_tables()` for budget tables).
- **Relations (structured `link`):** `相關檔案` = report→its PDF (1:1). Any law/number relations are inside that PDF (extract). See _Structured relation signals_.
- **Gotchas:** no body in the API; ROC dates; occasional leading spaces; dataset marked update-frequency "never".

**Group A note:** EY datasets 34/40/98 share host pattern `landing /opendata/BF42D887A7B414E2/{id}` → `data /NewOpenData/{json|xml|csv}/{id}`. JSON easiest. No auth/UA needed. 34 & 40 carry full body inline; 98 is metadata + PDF link.

---

# Group B — 行政院 + 國發會 HTML pages

HTML listings; content is either inline detail pages or PDF downloads. All EY pages are ASP.NET WebForms, server-rendered, static listing HTML, with a `中間主要內容區` (`accesskey_c`) main-content region.

## B1. 行政院進行中法案 (法案動態)

- **List URL (crawl entry):** `https://www.ey.gov.tw/Page/B7DE21A992672E7E` — the actual bill list (`第11屆立法委員任期中本院送請審議尚未完成立法程序法案`). The URL in the brief, `/Page/C2041ED9723C27D9`, is a short **hub** that just links to this list plus a roll-up PDF (`行政院處理中之法律案` → `/File/ED422CCA69424B06?A=C`); per the "crawl the list, not the single item" rule the hub is only a pointer — we crawl the bill list it points to.
- **Data type:** HTML list of in-progress bills (the hub carries no dates/pagination itself).
- **Extraction:** `requests` + `BeautifulSoup` → from the hub grab the two `<a>` hrefs → crawl the bill-list detail page (`markdownify` the content region, one row per bill) and download the roll-up `/File/...` PDF (`pdfplumber`/`pymupdf`, detect type via `Content-Type`). → fills `law` (progress), `source`.
- **Keywords/markdown:** convert the list page's content div to a per-bill structure; PDF handled separately.
- **Gotchas:** `/File/` link has no extension; the hub itself is not the data — resolve through it to the list.

## B2. 行政院重要政策 (含分類) — HTML — ⚠ DUPLICATE (not implemented; use A2)

> Skipped: same content as the A2 dataset-34 API. We crawl A2 (`ey-policies`) instead; this HTML view is A2's `WEBSITE_URL`.

- **URL:** `https://www.ey.gov.tw/Page/2124AB8A95F79A75` (listing actually lives at `/Page/5A8A0CB5B41DA11E`). _(Same content as the A2 dataset-34 API — prefer the API; use HTML only for fields the API lacks.)_
- **Data type:** paginated HTML listing → each item links to an **inline HTML detail page** (not PDF). 344 items, 23 pages at 15/page.
- **Structure:** each item = title + truncated summary; detail links `/Page/5A8A0CB5B41DA11E/<GUID>`. Pagination via `?page=N&PS=15` (`PS` up to 200 — use `PS=200`). A `議題分類` filter (9 categories: 內政及國土 / 外交國防 / 法務 / 教育文化及科技 / 財政經濟 / 交通建設 / 農業環保 / 衛生福利勞動 / 綜合行政) is a query filter, not physical grouping; keyword box uses `__doPostBack`.
- **Extraction:** loop `?page=N&PS=200`, collect detail hrefs, fetch each, `markdownify` the `accesskey_c` content block. → fills `policy`.
- **Keywords:** `<strong>`/`<b>` runs in article bodies; `<u>` possible.
- **Relations:** for structured edges prefer the **A2 JSON `相關連結`** — the HTML body's related links are wrapped in `PageRedirect.aspx?l=<guid>` indirection and in-body prose citations are plain text. See _Structured relation signals_.
- **Gotchas:** prefer plain `?page/PS` over `__doPostBack` viewstate POSTs.

## B3. 行政院施政方針與報告 — HTML — ⚠ DUPLICATE (not implemented; use A4)

> Skipped: same dataset as the A4 API (dataset 98). We crawl A4 (`ey-reports`) instead; this HTML view is A4's `WEBSITE_URL`.

- **URL:** `https://www.ey.gov.tw/Page/5C208DA85C814C47` _(same dataset as the A4 API; the API gives clean title+date+link, this page is the human view)._
- **Data type:** paginated HTML listing where **every item is a PDF download**. 122 items, 9 pages at 15/page.
- **Structure:** each row = title + ROC date (`115-11-03`) + `/File/{ID}/{GUID}?A=C` PDF link (filename in title attr). `?page=N&PS=N` pagination; a pre-2016 archive link exists.
- **Extraction:** scrape title/date/href rows, download each `/File/...`, `pdfplumber` (text + `extract_tables()` for budget tables; these are budget/policy report PDFs). ROC→Gregorian dates. → fills `source`, `policy_event`.
- **Keywords:** from PDF font weight (no inline HTML body).
- **Gotchas:** all content is PDF; `/File` links lack extension.

## B4. 國家施政計劃 (國發會 NDC) — ⚠ Cloudflare-gated

- **URL:** `https://www.ndc.gov.tw/Content_List.aspx?n=2421206077EBB11F`
- **Status:** **could not fetch.** The whole `ndc.gov.tw` site sits behind Cloudflare Bot Management; WebFetch and `curl` (even with a browser UA) get a 403 "Just a moment…" JS-challenge interstitial, not the page. Plain `requests`/`BeautifulSoup`/`curl` will **not** work.
- **Expected type (from URL convention, unverified):** ASP.NET WebForms listing — `Content_List.aspx?n={nodeGUID}` category list → `Content.aspx?n=…&sms=…&s={id}` HTML detail pages; paging likely via `__VIEWSTATE`/`__doPostBack` POSTs.
- **Extraction (needs a distinct path):** drive it with a real browser engine — **Playwright/Selenium** (headful or stealth) or `claude-in-chrome` — to clear the JS challenge and carry cookies; or a `cloudscraper`/FlareSolverr-style solver. **First check** whether NDC exposes the same 國家施政計畫 data via `data.gov.tw` or an RSS/API endpoint that is not Cloudflare-gated — that would avoid the browser path entirely.
- **TODO:** once a browser can load it, confirm the list container (tag/class), pagination params, and whether items are HTML detail pages or PDF downloads, then slot it into the normal pipeline. Flag this as the one source that cannot use the shared `crawler/http.py`.

---

# Group C — 各部會績效報告 (PDF behind listings)

All three are static HTML (no JS engine needed for the listing), Traditional Chinese, and the reports themselves are **digital-born PDFs behind links** — none serve report text inline, none expose `.doc/.docx/.odt`.

## C1. 財政部 施政績效報告

- **URL:** `https://www.mof.gov.tw/multiplehtml/dd0a877d7a4b4b1cba1c067fee5ff3bd`
- **Data type:** HTML index of 8 annual reports (114→107 年度) linking to PDFs. No inline content, no pagination.
- **Structure / where:** list in the `主要內容區`; one anchor per year. Hrefs are extension-less (`/download/{id}`, mixing absolute + relative); the format is only in the title attr (`…(pdf格式)`). Per-item dates absent (only page-level 發布/更新日期).
- **Extraction:** `BeautifulSoup` → anchors whose href contains `/download/` and title contains `施政績效報告`; resolve relative URLs; fetch, verify `Content-Type: application/pdf`, parse with `pdfplumber` (text + tables), `pymupdf` fallback. → fills `source`, `statistic`.
- **Markdown/keywords:** map `施政計畫` / `關鍵績效指標` / `衡量標準` headings to `##`/`###`; numbered items → ordered lists; figure tables → GFM tables. `pdfplumber` per-char `fontname` (look for "Bold") → KPI keyword runs.
- **Gotchas:** no extension on hrefs; `另開視窗` markers; inline base64 images bloat HTML.

## C2. 行政院主計總處 年度施政績效報告

- **URL:** `https://www.dgbas.gov.tw/News.aspx?n=1132&sms=10588`
- **Data type:** ASP.NET listing with **mixed targets** — recent years (114/113/112) link to `News_Content.aspx?n=1132&s=NNNNNN` detail pages (which then hold the PDF link); older years link directly to a PDF handler. Reports are PDFs.
- **Structure / where:** a `<table>` (`主題` / `發布單位`); no usable per-item date column. Direct PDF links use `https://ws.dgbas.gov.tw/Download.ashx?u=…&n=<base64>&icon=.pdf` — extension is in the Base64 (`…LnBkZg` = ".pdf") and `&icon=.pdf`, not the path. Pagination `?...&page=N&PageSize=N` (up to 200; counter showed `/34` so iterate pages or `PageSize=200`). `n=1132` = category, `sms=10588` = menu section — keep fixed, vary `page`.
- **Extraction:** `BeautifulSoup` over content-table rows; branch per link — if `News_Content.aspx`, fetch it and grab the inner `Download.ashx` link; if `Download.ashx`, download directly. Then `pdfplumber`/`pymupdf` → markdown (same mapping as C1). → fills `source`, `statistic`.
- **Gotchas:** **strip UTF-8 BOM**; HTML-decode raw `&` in hrefs before requesting; Base64 download params; nav menus repeat 2–3× — scope to the content table and dedupe; `javascript:` print links are UI only.

## C3. 行政院人事行政總處 施政績效報告

- **List URL (crawl entry):** `https://www.dgpa.gov.tw/informationlist?uid=98` — the 施政計畫 category listing. The URL in the brief, `information?uid=98&pid=12916`, is just **one item** of this list (the 114 年度 report); per the "crawl the list, not the single item" rule we enumerate the whole `uid=98` list.
- **Data type:** list of `information?uid=98&pid=XXXXX` detail pages; each detail page = inline HTML (title + `公告時間：115.03.19`) + one linked PDF.
- **Where:** content block between breadcrumb (`現在位置`) and `回上一頁`; PDF href `/FileConversion?filename=dgpa/files/…/<uuid>.pdf&nfix=&name=…` (`.pdf` is inside the `filename=` value).
- **Extraction:** crawl the `informationlist?uid=98` list → item links `information?uid=98&pid=XXXXX`; on each detail page select the `/FileConversion` anchor, resolve to absolute, download, `pdfplumber`/`pymupdf` → markdown (C1 mapping). → fills `source`, `statistic`.
- **Gotchas:** Chinese chars in `filename`/`name` params are percent-encoded — pass the href through unchanged; ROC dates (`115.03.19`); normalise malformed leading `//` hrefs; `javascript:` hrefs are UI only.

**Group C note:** all reports are digital-born PDFs — `pdfplumber`/`pymupdf` text+tables should work directly; add an OCR fallback (`ocrmypdf`, tesseract `chi_tra`) only when a page returns near-empty text. None expose a `.pdf` path extension — detect via title text / `icon=.pdf` / `Content-Type` / magic bytes.

---

# Group D — 新竹市政府 (四個不同平台)

Four distinct platforms: **(a)** `law.hccg.gov.tw` ASP.NET law portal; **(b)** `*.hccg.gov.tw/ch/home.jsp` JSP departmental sites (gazette) with JS pagination; **(c)** `www.hccg.gov.tw/hccg/app/…` main-portal Java app (`folder`/`fileDownload`/`menuDoc`) with `javascript:void(0)` pagination; **(d)** `opendata.hccg.gov.tw` ASP.NET Swagger REST JSON API. All public, no key, UTF-8, ROC dates.

## D1. 新竹市政府主管法規

- **URL:** `https://law.hccg.gov.tw/LawCategoryMain.aspx?CategoryID=01`
- **Data type:** ASP.NET HTML listing (category tree → law index). Article text is **not** here — it lives on `LawContent.aspx?id=XXXX` detail pages.
- **Structure / where:** left = 26 法規體系 categories (`CategoryID=01..26`); right = a `<table>` of laws (序 / 日期 ROC `115.04.15` / 標題 / 法規類別), each 標題 linking to `LawContent.aspx?id=...` (e.g. `GL000194`, `FL085214`). Abolished/suspended prefixed `廢`/`停`. Paging via the print route `LawCategoryContentList.aspx?media=print&CategoryID=NN&size=500&page=1`.
- **Extraction:** two-stage. (a) Use the print endpoint (`media=print&size=500`) per `CategoryID=01..26` to harvest all `LawContent.aspx?id=` links in one flat request each. (b) Fetch each `LawContent.aspx?id=...` and parse the 法條 body. → fills `law`, `law_article`.
- **Markdown/keywords:** map 章/節/條/項/款 to headings + nested lists (條 → numbered, 項/款 → sub-bullets); keep 沿革 amendment dates as a metadata block. Bold/underline rare; keyword candidates are 條 numbers and defined terms.
- **Relations:** `LawContent.aspx?id=` is the city-law identity/dedup key (a **separate namespace** from central PCode); `CategoryID` groups laws; cross-references in text are plain text (extract). See _Structured relation signals_.
- **Gotchas:** `__VIEWSTATE` only needed if you POST the search form (GET nav by `CategoryID`/`id` is fine); the `media=print&size=...` route is the crawl-friendly one.

## D2. 新竹市政府公報

- **URL:** `https://dep-administration.hccg.gov.tw/ch/home.jsp?id=7&parentpath=0,1`
- **Data type:** JSP HTML listing → PDF/ZIP downloads (city gazette). 84 items, 6 pages (15/25/50/100/全部).
- **Structure / where:** content after breadcrumb (`首頁 > 訊息公告 > 市政府公報`); rows = ROC date (`115-10-15`) + title. Download pattern `/uploaddowndoc?file=Municipalbulletin/<id>.<ext>&filedisplay=<name>&flag=doc` — extensions `.pdf` (most) / `.zip` (some years). Some rows instead link to an HTML detail page (`...mcustomize=onemessages_view.jsp&dataserno=...`).
- **Extraction:** `BeautifulSoup` → grab `/uploaddowndoc?file=...` hrefs. PDF → `pdfplumber`/`pymupdf`. ZIP → extract into its own empty dir (untrusted) → process contained PDFs. → fills `source`, `law` (progress), `policy_event`.
- **Markdown/keywords:** gazette PDFs are the content — `pymupdf` text, preserve 令/公告/規則 section titles + tables; bold/large-font runs (section headers, case numbers) → keywords.
- **Gotchas:** **pagination is JS** (`javascript:list(2,1)`) — not href-followable; replicate the backing `list(page,…)` request or raise page size. Filter buttons are `javascript:qry()`. One malformed `..pdf` filename seen — handle gracefully.

## D3. 新竹市施政計畫

- **URL:** `https://www.hccg.gov.tw/hccg/app/fileDownload/list?id=30520`
- **Data type:** HTML file-download list (施政公開資料 > 施政計畫). 3-col table (編號 | 標題 | 檔案下載). 304 records, 21 pages (15/page).
- **Structure / where:** download URL pattern `/hccg/app/data/doc?id=30520&module=GovernanceProject&detailNo={n}&serno={serno}&type=s...` — **no extension in the URL**; the icon class signals type (rows 1–8 / 115→108年度 = `.zip`; rows 9–15 / 107年 = `.pdf`).
- **Extraction:** `BeautifulSoup` → scrape `data/doc?...` hrefs + year label + icon class. Download each (follow redirect; `Content-Disposition` gives real filename+ext). ZIP → extract (own dir) → inner PDFs/docs. PDF → `pdfplumber`/`pymupdf`; any DOC/ODT → LibreOffice `--convert-to` or `python-docx`. → fills `policy`/`source`.
- **Markdown/keywords:** unit → goal → measure hierarchy → headings + bullet lists; bold = strategy names/KPIs → keywords.
- **Gotchas:** **pagination is `javascript:void(0)`** — 21 pages not href-reachable; use the 全部 page-size option or find the backing list request; if `requests` returns an empty table, fall back to a headless browser.

## D4. 新竹市政府公開資料 API

- **URL (given):** `https://opendata.hccg.gov.tw/api/v3/page` is the **Swagger UI HTML page**, not a data endpoint — do not crawl it.
- **Data type:** JSON REST API. Catalog spec at `https://opendata.hccg.gov.tw/API/V3/docs` (Swagger 2.0 JSON; `basePath=/API/v3/Rest`). Each dataset = path `/OpenData/{16-hex-id}` with a `summary` (dataset name) and `tags:["News"]`.
- **Structure / where:** a dataset GET returns a **plain JSON array of flat objects** (no envelope); keys are Chinese column names specific to the dataset; **all values are strings**. Params: `take` (max 500, default 10) + `skip` (default 0) = pagination. Example `GET /API/v3/Rest/OpenData/59CB8D383D4CB50D?take=2` → `[{"科目":"稅課收入","民國115年度原預算金額":"38541087000",...}, ...]`.
- **Extraction:** `requests` → `/API/V3/docs` → `json.loads` → iterate `paths` (operationId = dataset ID, summary = title). For each, GET `/API/v3/Rest/OpenData/{id}?take=500&skip=0`, paging `skip` until fewer than `take` rows return. No HTML parsing. → fills `statistic`.
- **Markdown/keywords:** tabular JSON → render each dataset as a GFM table (keys = header row); the swagger `summary` = table title. No emphasis markup; column names are the keyword candidates.
- **Relations:** each dataset's `summary` carries a topic + period (e.g. `115年度歲入預算結構表`) that ties a `statistic` to a year/topic; linking a dataset to a specific policy is **by topic name, not a structured link** — tag `keyword`/`llm`, not `link`. See _Structured relation signals_.
- **Gotchas:** no auth; `take` capped at 500 (page with `skip`); numeric values are strings; use capitalised `/API/V3/docs`, not `/api/v3/page`.

## D5. 新竹市政府施政績效報告

- **Folder URL (given):** `https://www.hccg.gov.tw/hccg/app/folder/215` — an HTML **folder/index** of ~10 sub-items (as `<h4>` links), not files directly.
- **List URL (crawl entry for the reports):** `https://www.hccg.gov.tw/hccg/app/fileDownload/list?id=30521` — the 績效報告 download **list** one level down. Per the "crawl the list, not the single item" rule, the folder is only a pointer; the report list `id=30521` is what we actually enumerate (siblings: 施政計畫 `id=30520` = D3, 施政報告 `id=30522`).
- **Data type:** folder index → file-download lists (same engine as D3). The real 績效報告 PDFs are on the `id=30521` list.
- **Child link grammar:** `/hccg/app/folder/{id}` = folder index; `/hccg/app/fileDownload/list?id={id}` = file list (same engine as D3); `/hccg/menuDoc/{id}` = direct document; `/hccg/app/artwebsite?...` = article. Key children: 施政計畫 → `fileDownload/list?id=30520` (= D3); **績效報告 → `fileDownload/list?id=30521`** (the actual report list); 施政報告 → `id=30522`. Some items are external (`dep-auditing.hccg.gov.tw`, `icity.hccg.gov.tw`).
- **Extraction:** `BeautifulSoup` → read `<h4> a` links, then recurse: `fileDownload/list?id=...` → D3 approach (`data/doc` links → download → `pdfplumber`/`pymupdf`, DOC → LibreOffice/`python-docx`); `menuDoc/N` → fetch directly. The real 績效報告 PDFs come via `fileDownload/list?id=30521`. → fills `source`, `statistic`.
- **Markdown/keywords:** folder page → a link index (bullet list); report PDFs → headings + tables (`pymupdf`); bold = section titles/metrics → keywords.
- **Gotchas:** same Java app as D3 — child lists carry the `javascript:void(0)` pagination caveat; file types only appear on the child `fileDownload/list` pages; external `home.jsp` links are different JSP sites.

---

# Group E — 中央統計 (主計總處 總體統計) — probed 2026-12-05

Central-government macro statistics (CPI, 失業率, 薪資, GDP, 家庭收支…). Two access paths were probed. The clean standalone API is **frozen**, so the recommended path is the provider file reached through data.gov.tw's keyless metadata. Both fill `statistic` (爬資料). Numbers here are already structured (not report prose), so no Gemma.

## E1. 主計總處總體統計 — via data.gov.tw metadata → provider XML — ✅ RECOMMENDED

- **Why this path:** the nstatdb SDMX-JSON API (E2) is frozen at 2020–2021, but each statistics dataset's **current** file is published on the agency's own server and indexed by data.gov.tw, whose dataset **metadata is keyless**. So: a curated set of dataset ids → data.gov.tw metadata (current resource URL) → provider `<Obs>` XML (fresh) → `statistic`. The XML is the same `<DataSet><Obs>` shape the PoC `dgbas_stats` already parses, so that parser is reused; resolving the URL from metadata keeps it current instead of hardcoding a file path.
- **URLs (verified 2026-12-05):**
  - WEBSITE_URL: `https://data.gov.tw/dataset/6019` (消費者物價基本分類指數)
  - LIST_URL: a curated dataset-id allowlist (no keyless search — see gotchas). Metadata: `GET https://data.gov.tw/api/v2/rest/dataset/{id}` → `result.distribution[].resourceDownloadUrl` (keyless, 200 JSON).
  - EXAMPLE_URL: `https://ws.dgbas.gov.tw/001/Upload/461/relfile/11525/230555/pr0101a1m.xml` (CPI; latest period **2026M10**, 81 series — confirmed current).
- **Data type / structure:** data.gov.tw metadata JSON → provider XML `<DataSet><Obs>` with `Item` (indicator; base/unit often in parens, e.g. 指數基期：民國110年=100), `TIME_PERIOD` (`2026M10`), `FREQ` (M/Q/A), `TYPE` (原始值 / 年增率(%)), `Item_VALUE` (can be empty). One `<Obs>` with a value = one `statistic`.
- **Extraction:** `requests` → metadata JSON → resource URL → stream-parse the XML (up to ~16 MB; iterate `<Obs>`). → fills `source`, `statistic`, `source_statistic`.
- **Mapping to `statistic`:** `name` = `{dataset title} / {Item}` (+ TYPE qualifier); `number` = `Item_VALUE`; `unit` = inferred (index base from the `Item` parens; `%` when TYPE=年增率); `period` = normalized `TIME_PERIOD` (2026M10 → 2026-10); `region` = 全國/臺灣地區; `quote` = `行政院主計總處 {table}:{Item}|{TYPE}|{TIME_PERIOD}`.
- **Gotchas:** no keyless search → curate dataset ids; Cloudflare fronts data.gov.tw (metadata/download OK with a browser UA, keep ≤1 req/s); large XML → stream; mixed ROC/Gregorian (file periods Gregorian, index base years ROC); many data.gov.tw datasets are document indexes, not numbers → whitelist statistical ones only; skip empty `Item_VALUE` rows.
- **Verdict:** clean, fresh, low-junk **with curation**. Recommended for the central macro indicators.

## E2. 主計總處 nstatdb 總體統計資料庫 SDMX-JSON API — ⚠ INVESTIGATED, SKIP (stale)

- A clean, self-describing SDMX-JSON REST API, no key: `…/dgbasAll/webMain.aspx?sdmx/<CODE>/all` (metadata) and `?sdmx/<CODE>/<dims>.<FREQ>&startTime=&endTime=` (data). Catalog = the API-doc PDF's 附表一 (~230 功能代碼 like `A040101020`). Series keyed by `i:j:k` composite index, decoded via the response `structure`.
- **Blocker — frozen:** verified CPI `A030601015` ends **2020-M5**, labour `A040101020` ends 2021-M7, despite a fresh `prepared` timestamp. Current figures are not here; they are the provider files (E1).
- Other gotchas (if ever revived): errors return **HTTP 200** plaintext (sniff content-type, don't trust status); unit is not a field (hardcode per table); per-table filter quirks; the double-slash `sdmx//<CODE>/all` form is broken (use single slash).
- **Verdict:** nicer than raw XML, but a legacy/dead endpoint. **SKIP** unless DGBAS exposes a current instance.

## E3. 政府資料開放平臺 (data.gov.tw) as a general source — ⚠ SKIP (as a generic crawler)

- Not CKAN; custom **v2 REST + Nuxt SPA + Cloudflare**. Dataset **metadata + resource download are keyless**; **keyword search needs a free API key** (the public search page is a data-less SPA, so datasets cannot be discovered anonymously).
- Heterogeneous: every dataset invents its own columns, formats vary (XML/CSV/JSON), and many "datasets" are attachment/document indexes, not numeric rows → a blind sweep is very junky.
- **Verdict:** do **not** build a generic data.gov.tw crawler. Use it only as the keyless metadata resolver for a curated dataset-id allowlist — that is exactly path E1. Optionally register one API key later to discover new candidate ids for manual review.

---

# Summary table

| #   | Source                             | Data type                                                  | Content location        | Primary tool                   | Fills                    |
| --- | ---------------------------------- | ---------------------------------------------------------- | ----------------------- | ------------------------------ | ------------------------ |
| A1  | 全國法規資料庫                     | ZIP-of-JSON                                                | inline (`LawArticles`)  | `requests`+`ijson`             | `law`, `law_article`     |
| A2  | 行政院重要政策 (34)                | JSON array                                                 | inline (`內容`)         | `requests`                     | `policy`                 |
| A3  | 行政院院會決議 (40)                | JSON array                                                 | inline + `/File` PDFs   | `requests`+`pdfplumber`        | `source`, `policy_event` |
| A4  | 行政院施政方針與報告 (98)          | JSON (metadata)                                            | `/File` PDFs only       | `requests`+`pdfplumber`        | `source`, `policy_event` |
| B1  | 行政院進行中法案                   | HTML hub→bill list (`/Page/B7DE…`)                         | list HTML + roll-up PDF | `bs4`+`pdfplumber`             | `law`, `source`          |
| B2  | 行政院重要政策 (HTML)              | ⚠ DUPLICATE of A2 — not implemented (use the API)          | —                       | —                              | — (see A2)               |
| B3  | 行政院施政方針與報告 (HTML)        | ⚠ DUPLICATE of A4 — not implemented (use the API)          | —                       | —                              | — (see A4)               |
| B4  | 國家施政計劃 (NDC)                 | ⚠ Cloudflare                                               | unknown (needs browser) | Playwright / check data.gov.tw | `policy`                 |
| C1  | 財政部績效報告                     | HTML list→PDF                                              | PDF                     | `bs4`+`pdfplumber`             | `source`, `statistic`    |
| C2  | 主計總處績效報告                   | HTML list (mixed)→PDF                                      | PDF                     | `bs4`+`pdfplumber`             | `source`, `statistic`    |
| C3  | 人事行政總處績效報告               | HTML list (`informationlist?uid=98`)→detail→PDF            | PDF                     | `bs4`+`pdfplumber`             | `source`, `statistic`    |
| D1  | 新竹市主管法規                     | ASP.NET list→detail                                        | `LawContent.aspx` HTML  | `bs4` (print route)            | `law`, `law_article`     |
| D2  | 新竹市公報                         | JSP list→PDF/ZIP                                           | PDF/ZIP                 | `bs4`+`pdfplumber`             | `source`, `policy_event` |
| D3  | 新竹市施政計畫                     | HTML list→ZIP/PDF                                          | ZIP/PDF                 | `bs4`+`pdfplumber`             | `policy`/`source`        |
| D4  | 新竹市公開資料 API                 | JSON REST                                                  | inline JSON tables      | `requests` (`/API/V3/docs`)    | `statistic`              |
| D5  | 新竹市施政績效報告                 | HTML folder→report list (`fileDownload/list?id=30521`)→PDF | PDF                     | `bs4`+`pdfplumber`             | `source`, `statistic`    |
| E1  | 主計總處總體統計 (via data.gov.tw) | dataset metadata (keyless) → provider `<Obs>` XML          | XML (fresh)             | `requests`+`xml`               | `source`, `statistic`    |
| E2  | 主計總處 nstatdb API               | SDMX-JSON (⚠ frozen 2020–2021) — not implemented           | —                       | —                              | — (skip; stale)          |
| E3  | data.gov.tw (generic)              | ⚠ key-gated search + SPA — not a generic crawler           | —                       | —                              | — (skip; use E1)         |

# Structured relation signals (building source↔entity relations)

The 關聯資訊 stage (see [`docs/workflow.md`](docs/workflow.md) and the companion plan's _Relation building_) finds links three ways — law-name match against the `law` table, bold-keyword match, and hybrid embedding/BM25 similarity — and tags each link-table row with how it was found (`keyword` / `llm` / `manual`). **Some sources hand us the relation explicitly**, as a machine-readable link, ID or reference field. Build those first as a fourth, highest-confidence signal — proposed match type **`link`** (structured) — and fall back to keyword/similarity only where no structured link exists. Verified live on 2026-12-04.

## Deterministic links available now (no similarity needed)

| Source | Field / element | Edge | Target & join key | Link table (`match_type`) |
| --- | --- | --- | --- | --- |
| A2 重要政策 (34) | `相關連結` → `law.moj.gov.tw/…?pcode=<CODE>` | policy → law | `law` by **PCode** | `policy_law` (`link`) |
| A2 重要政策 (34) | `相關連結` → `/Page/9277F759E41CCD91/<guid>` | policy → press release | `source` (is_official) by EY page GUID | `policy_source` (`link`) |
| A2 重要政策 (34) | `來源網址` → `/Page/5A8A0CB5B41DA11E/<guid>` | self-identity | this policy's canonical id | dedup key |
| A3 院會決議 (40) | `相關檔案` → `/File/{ID}` | report → official file | `source`/`raw_document` by File ID | `policy_source` / source↔file |
| A4 施政方針 (98) | `相關檔案` → `/File/{ID}` | report → PDF (1:1) | `source` by File ID | source↔`raw_document` |
| A1 全國法規 | `LawURL` (`?pcode=`) | self-identity | `law.moj_pcode` — the **universal law join key** | dedup / target of every policy→law link |
| A1 全國法規 | `LawAttachements[].FileURL` | law → attachment | file by URL | `source_law` / law↔file |
| A1 全國法規 | article `flno` → `LawSingle.aspx?pcode=&flno=N` | article identity | `law_article` permalink | dedup key |
| D1 新竹市法規 | `LawContent.aspx?id=<id>` + `CategoryID` | law identity + category | city law by its `id` (separate namespace from PCode) | dedup / grouping |
| all | publisher/agency + ROC date in the record | source → agency, source → period | `source.publisher`, `policy_event.date` | metadata, deterministic |

**Normalising the join keys**

- **PCode is case-inconsistent** in EY `相關連結` (both `pcode=` and `PCode=` seen in one record) — upper-case before matching to `law.moj_pcode`.
- **The EY channel GUID tells the target type:** `5A8A0CB5B41DA11E` = 重要政策 (policy), `9277F759E41CCD91` = 新聞稿 (press → `source`), `448DE008087A1971` = 院會議案/報告 (`source`). Route the edge by channel.
- Dedup each target before linking (a law by PCode, an EY page by its GUID, a file by `/File/{ID}`): the same law/press item is cited by many policies — one node, many `policy_*` rows.

## Still needs text extraction (no structured link exists)

- **law → law / article → article** citations inside law-page prose (`依○○法第○條`) are **plain text, not hyperlinks** — regex `《…》` / `「…法第…條」`, then map the name to a `law.moj_pcode`.
- **policy → law / policy → policy** citations inside EY policy _article bodies_ are plain text; the on-page 相關連結 anchors are wrapped in opaque `PageRedirect.aspx?l=<guid>` indirection — **use the open-data JSON `相關連結` field above, not the HTML body.**
- **績效報告 / 施政計畫 / 公報 PDFs** (C1–C3, B3, D2/D3/D5, A4-linked files): relations (mentioned laws, KPIs, numbers) live in the PDF text — extract after PDF→Markdown (law-name match + Gemma statistic extraction, per the companion plan).
- **B1 bills** reference the law they amend by **name**, not ID — match the name to `law` (semi-structured; tag `keyword`, not `link`).

> Reference: the central **行政院公報** open data (companion plan, a _Later_ source) is the gold standard here — its per-notice XML carries explicit `Doc_Style_SName` (legal basis, e.g. 行政程序法第159條) and `Keyword` (law names) fields that map straight to `source_law`. 新竹市公報 (D2) has **no** such XML — its notices are PDFs, so D2 relations need text extraction.

## Open items

- **Extend the link match-type.** The companion plan tags each link row `keyword` / `llm` / `manual`; add **`link`** (structured, deterministic) for the edges above, and record it in the schema and `CLAUDE.md` in the same PR.
- **B4 (NDC)** — implemented via a headless-browser fetch (`crawler.browser`, the optional `browser` extra); Cloudflare clears and the plan PDFs on `ws.ndc.gov.tw` fetch over plain HTTP.
- **Central statistics (E1).** Reach the current macro stats (CPI, 失業率, 薪資, GDP, 家庭收支) through a curated **data.gov.tw dataset-id allowlist → keyless metadata → provider `<Obs>` XML** (confirmed fresh, CPI latest 2026M10). The nstatdb SDMX-JSON API (E2) is **frozen at 2020–2021** and is not used; a generic data.gov.tw crawler (E3) is skipped (key-gated search, heterogeneous/junky). Decide the first-round dataset-id allowlist; reuse the PoC `dgbas_stats` `<Obs>` parser.
- **JS pagination** (D2, D3, D5) needs either the backing request replicated or a `PageSize=全部`/`size=500` override; keep a headless-browser fallback ready.
- **ZIP sources** (D2, D3, A1): extract into isolated dirs, keep raw ZIP in `raw_document`.
- Confirm no source hides **DOC/DOCX/ODT** (none seen so far) before dropping that extraction path.
