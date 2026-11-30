"""The one place that imports every registry-based source so it self-registers.

``crawler.sources.base`` fills its registry as a side effect of importing a source module (the
``@base.source(name)`` decorator runs at import time). ``run.py`` imports *this* module once, and
this module imports each registry-based source, so the dispatcher never needs to name them
individually. Add one import line here when a new per-agency source is written.

Legacy loaders (moj_law, gazette, …) are not listed here — they still dispatch through ``run.py``'s
explicit chain until they are ported onto the ``base.source`` contract.
"""

from __future__ import annotations

# Every source, imported for its registration side effect. One import line per source.
from crawler.sources import dgbas_stats  # noqa: F401  — "dgbas-stats"
from crawler.sources import ey_policies  # noqa: F401  — "ey-policies"
from crawler.sources import gazette  # noqa: F401  — "gazette"
from crawler.sources import ly_bills  # noqa: F401  — "ly-bills"
from crawler.sources import moj_law  # noqa: F401  — "moj-law", "moj-order"
from crawler.sources import nhi  # noqa: F401  — "nhi" per-agency source
from crawler.sources import perf_reports  # noqa: F401  — "perf-reports"
from crawler.sources import pilots  # noqa: F401  — "pilots"
