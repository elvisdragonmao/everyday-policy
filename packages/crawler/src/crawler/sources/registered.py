"""The one place that imports every registry-based source so it self-registers.

``crawler.sources.base`` fills its registry as a side effect of importing a source module (the
``@base.source(name)`` decorator, or a module-level ``base.register(...)``, runs at import time).
``run.py`` imports *this* module once, so the dispatcher never needs to name sources individually.

No source modules exist yet — this stack ships only the harness. Add one import line here per source
as it is written, e.g.::

    from crawler.sources import ey_policies  # noqa: F401  — "ey-policies"

Scope for the current stack: 爬公共政策, 爬施政報告 and 爬資料 sources (A2, A3, A4, B2, B3, B4, C1,
C2, C3, D3, D4, D5), plus 爬法案 A1 (全國法規資料庫). Other 爬法案 and 爬社群 Threads sources are out
of scope here.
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
