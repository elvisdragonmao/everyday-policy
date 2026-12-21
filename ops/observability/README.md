# 日常政策所監控

開啟 [正式站 Grafana](https://grafana-everyday-policy.elvismao.com/d/everyday-policy/f71afa5)。先看三個功能各自的成功率、成功與失敗數，接著查看「最近異常與重試」。展開日誌後按「查看同一工作」，或把前端的 `ep-…` 編號貼到「請求或工作編號」。日誌範圍選「全部」才會包含 HTTP 以外的事件。上方成功率仍顯示整個時段。

## 讀取數字

- Prometheus 每 15 秒抓取內網 `app:9464/metrics`，保留 30 天。成功率只計成功與失敗的工作。沒有執行紀錄時顯示「—」。時間範圍內的計數由計數器增量估算，精確事件請比對日誌。
- `analysis` 包含分析、追問和儲存，`digests` 是懶人包背景工作，`pages` 是深入分析頁。離開後重連的讀者共用原工作。遇到重連時，從 `job_id` 找原始工作。取消、對話版本衝突與送出前的 4xx 分開計算。
- HTTP 200 只代表串流已開始回傳。全站需排查率的分母是已完成的公開 API 回應，分子是 5xx 加上以成功狀態開始但以錯誤結束的串流。登入、限流或不存在的頁面請看 HTTP 明細。工作 P50、P95 包含失敗工作，另有 HTTP 延遲圖。
- 文字與來源可保留時，圖卡檢查失敗會回傳文字版。這算成功交付，另計文字備援張數並發出告警。圖卡重試、工具呼叫與模型結果可用同一個編號追查。Token 統計包含供應商列出的快取輸入。費用只加總已回報的金額，沒有回報不代表免費。
- 健康狀態、版本與告警顯示選定時段末的狀態。CPU 與記憶體只統計 API 程序。部署版本取自建置時的 main 或 detached HEAD，無 Git 資訊時改用建置內容指紋。

## 資料流與隱私

API 先將例外轉為受控原因代碼、中文說明、例外類型及專案程式位置，未知錯誤保留類型與程式位置。附上請求編號、階段和版本。請勿把原始錯誤、SQL、對話、附件、帳號、金鑰、完整 URL、模型輸出或標頭寫入事件。正式環境不開啟 `AI_TRACE_DIR`。

網站將 JSONL 寫到 `OBSERVABILITY_LOG_DIR`，保留當天與前兩個 UTC 日。Grafana Alloy 以唯讀方式掛載這個 volume，依檔案位置續讀，重試傳送至 Loki。Alloy 不掛載 Docker socket。Loki 保留 14 天。請求編號與堆疊存放在 JSON 內容，避免大量索引。新部署不再由 API 直接推送 Loki。

## 安裝與更新

1. 先部署根目錄的網站 Compose，讓 Docker 建立 `telemetry` volume，並從映像檔複製正確的 node 權限。建置會以執行帳號離線渲染測試卡。正式站啟動後每分鐘檢查 Chromium，`/api/health` 也檢查 PostgreSQL。
2. 將本目錄的設定同步到 bamboofox 的 `/opt/everyday-policy-observability`。保留主機的 `.env` 與 `secrets/grafana-admin`，密碼檔須讓容器 UID 472 可讀。設定 `GRAFANA_DOMAIN`、`APP_NETWORK`，並確認 `EVENT_VOLUME` 對應網站的實際 volume 名稱。預設值為正式站的 `service-everyday-policy-gazcd5_telemetry`。
3. 在監控目錄執行以下指令。僅更動儀表板時，Grafana 每 15 秒自動讀取檔案。修改資料來源時需重啟 Grafana。若只修改掛載的 Prometheus 或 Alloy 設定，重建相應容器以套用新檔。

```sh
sudo docker compose config --quiet
sudo docker compose up -d
sudo docker compose exec prometheus promtool check config /etc/prometheus/prometheus.yml
sudo docker compose exec alloy alloy validate /etc/alloy/config.alloy
sudo docker compose ps
```

4. 確認三個 scrape target 都是 up，`ep_dependency_up` 的兩個值都是 1，`ep_build_info` 符合部署版本。用下列 LogQL 查新版啟動紀錄。更新監控服務時保留 Grafana、Loki、Prometheus 與 Alloy 的命名 volume。

```logql
{service="everyday-policy"} | json | event="service_started"
```

## 告警

Prometheus 每 30 秒評估 `rules.yml`，Grafana 的「目前告警」顯示 pending 與 firing。外部通知須另外設定收件管道。

| 規則                    | 觸發條件                              | 先查什麼                              |
| ----------------------- | ------------------------------------- | ------------------------------------- |
| PolicyTargetDown        | API、Loki 或 Alloy 一分鐘沒有回應抓取 | 服務狀態與 Compose 網路               |
| PolicyDependencyDown    | Chromium 或資料庫探測失敗持續 30 秒   | `probe_failed` 事件與圖卡設定目錄權限 |
| PolicyTaskFailed        | 最近十分鐘有失敗工作                  | 工作階段、原因和對應版本              |
| PolicyTextFallback      | 最近十分鐘圖卡退回文字                | `card_text_only`、排版檢查與 Chromium |
| PolicyLogDeliveryFailed | 最近十分鐘有寫入失敗或丟棄的日誌      | 磁碟空間、volume 權限與 Alloy 日誌    |
