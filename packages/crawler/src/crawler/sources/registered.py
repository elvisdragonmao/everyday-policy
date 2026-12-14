"""The one place that imports every registry-based source so it self-registers.

``crawler.sources.base`` fills its registry as a side effect of importing a source module (the
``@base.source(name)`` decorator, or a module-level ``base.register(...)``, runs at import time).
``run.py`` imports *this* module once, so the dispatcher never needs to name sources individually.

Sources include public policy, government reports, statistics, the national law database, Threads,
news stories (三立新聞網, 公視新聞網) and the curated remedy catalog (救濟管道).
"""

from __future__ import annotations

# Every source, imported for its registration side effect. One import line per source.
#
# Skipped on purpose (crawl-data-plan: prefer the API): B2 重要政策 HTML == ey-policies (dataset 34);
# B3 施政方針報告 HTML == ey-reports (dataset 98). B4 國家施政計畫 (NDC) is Cloudflare-gated and lands
# with a browser-based fetch path.
from crawler.sources import central_stats  # noqa: F401  — "central-stats" (E1, 爬資料)
from crawler.sources import dgbas_perf  # noqa: F401  — "dgbas-perf" (C2, 爬施政報告)
from crawler.sources import dgpa_perf  # noqa: F401  — "dgpa-perf" (C3, 爬施政報告)
from crawler.sources import ey_policies  # noqa: F401  — "ey-policies" (dataset 34, 爬公共政策)
from crawler.sources import ey_reports  # noqa: F401  — "ey-reports" (dataset 98, 爬施政報告)
from crawler.sources import ey_resolutions  # noqa: F401  — "ey-resolutions" (dataset 40, 爬公共政策)
from crawler.sources import hccg_opendata  # noqa: F401  — "hccg-opendata" (D4, 爬資料)
from crawler.sources import hccg_perf  # noqa: F401  — "hccg-perf" (D5, 爬施政報告)
from crawler.sources import hccg_plans  # noqa: F401  — "hccg-plans" (D3, 爬公共政策)
from crawler.sources import mof_perf  # noqa: F401  — "mof-perf" (C1, 爬施政報告)
from crawler.sources import moj_law  # noqa: F401  — "moj-law", "moj-order" (A1, 爬法案)
from crawler.sources import ndc_plans  # noqa: F401  — "ndc-plans" (B4, 爬公共政策; needs the browser extra)
from crawler.sources import pts  # noqa: F401  — "pts" (公視新聞網 stories for 人生慘局卡)
from crawler.sources import remedies  # noqa: F401  — "remedies" (救濟管道清單, a curated file; 人生慘局卡)
from crawler.sources import setn  # noqa: F401  — "setn" (三立新聞網 stories for 人生慘局卡)
from crawler.sources import threads  # noqa: F401  — "threads" (爬社群 Threads; needs the browser extra)
