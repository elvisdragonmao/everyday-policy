# 日常政策所觀測服務

Grafana 透過 Traefik 提供 HTTPS。Prometheus 從網站容器的內部 `9464/metrics` 抓取指標。Loki 透過 Compose 私網接收結構化錯誤日誌。兩個資料來源皆由 Grafana 提供給已登入使用者。

將此目錄部署到 bamboofox 的 `/opt/everyday-policy-observability`。設定 `GRAFANA_DOMAIN` 和 `APP_NETWORK`，並在 `secrets/grafana-admin` 放置 Grafana 管理員密碼。該檔是唯讀掛載，須讓 Grafana 容器的 UID 472 可讀。使用既有的 `dokploy-network` 及應用的 Compose 網路，執行 `docker compose up -d --remove-orphans`。保留三個命名 volume 以延續儀表板帳號及觀測資料。

儀表板包含公開 API 的請求數、錯誤率、依路由分組的錯誤及日誌。HTTP 4xx、5xx 與狀態碼為 200 的生成串流失敗都計為錯誤。瀏覽器主動中斷列為取消。錯誤編號可用來查找日誌，查看路由、錯誤代碼、生成階段和耗時。日誌的資料欄位使用允許清單，不包含對話、附件、帳號、請求標頭或查詢參數。Prometheus 保留 30 天，Loki 保留 14 天。
