"""The one place that imports every registry-based source so it self-registers.

``crawler.sources.base`` fills its registry as a side effect of importing a source module (the
``@base.source(name)`` decorator runs at import time). ``run.py`` imports *this* module once, and
this module imports each registry-based source, so the dispatcher never needs to name them
individually. Add one import line here when a new per-agency source is written.

Legacy loaders (moj_law, gazette, …) are not listed here — they still dispatch through ``run.py``'s
explicit chain until they are ported onto the ``base.source`` contract.
"""

from __future__ import annotations

# Registry-based sources (import for their registration side effect):
#   from crawler.sources import nhi  # noqa: F401  — added with the first per-agency parser (step b)
