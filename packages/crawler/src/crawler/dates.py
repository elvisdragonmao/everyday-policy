"""Republic of China (ROC / 民國) date conversion.

Official sources date documents in the ROC calendar, e.g. 中華民國115年11月27日 or the short
115/11/27. The ROC year plus 1911 gives the Gregorian year (115 + 1911 = 2026).
"""

from __future__ import annotations

import re
from datetime import date

# 中華民國115年11月27日 / 民國115年11月27日 / 115年11月27日, possibly embedded in a longer string.
_CJK = re.compile(r"(?:中華)?民?國?\s*(\d{1,3})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日")

# 115/11/27, 115-11-27, 115.11.27 as a standalone value. The 1-3 digit year keeps a 4-digit
# Gregorian year such as 2026/11/27 from being misread as ROC.
_SLASH = re.compile(r"^\s*(\d{1,3})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*$")


def roc_to_date(value: str) -> date:
    """Parse a ROC date string into a Gregorian :class:`datetime.date`.

    Raises :class:`ValueError` if no ROC date is found.
    """

    match = _CJK.search(value) or _SLASH.match(value)
    if match is None:
        raise ValueError(f"Unrecognized ROC date: {value!r}")
    roc_year, month, day = (int(group) for group in match.groups())
    return date(roc_year + 1911, month, day)


def roc_to_iso(value: str) -> str:
    """Parse a ROC date string and return it as an ISO ``YYYY-MM-DD`` string."""

    return roc_to_date(value).isoformat()
