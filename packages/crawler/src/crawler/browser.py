"""A headless browser fetch — the one network path that is not http.py.

The 國發會 (NDC) site sits behind Cloudflare Bot Management and 403s a plain request (the "Just a
moment…" JS challenge), so its listing pages are fetched with Playwright Chromium, which clears the
challenge. This is the documented exception to the "only http.py touches the network" rule, used
only by ``ndc_plans`` (B4). The plan files themselves live on ``ws.ndc.gov.tw``, which is not gated,
so those still go through ``http.py``.

Optional: install the ``browser`` extra and the browser binary once —
``uv sync --extra browser`` then ``uv run playwright install chromium``. Importing this module does
not require Playwright; only ``fetch_html`` does.
"""

from __future__ import annotations

import time

# A current desktop Chrome User-Agent (matches http.BROWSER_USER_AGENT).
BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_last_fetch = 0.0


def fetch_html(url: str, *, settle_ms: int = 3000, timeout_ms: int = 45000, min_interval: float = 1.0) -> str:
    """Return a Cloudflare-gated page's HTML after the challenge resolves.

    Polite: at most one navigation per ``min_interval`` seconds. Raises RuntimeError with install
    instructions if Playwright is not available.
    """

    try:
        from playwright.sync_api import sync_playwright
    except ModuleNotFoundError as error:  # pragma: no cover - import guard
        raise RuntimeError(
            "Playwright is required for browser fetches (NDC). Install it with "
            "`uv sync --extra browser` then `uv run playwright install chromium`."
        ) from error

    global _last_fetch
    wait = min_interval - (time.monotonic() - _last_fetch)
    if wait > 0:
        time.sleep(wait)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            page = browser.new_context(user_agent=BROWSER_USER_AGENT, locale="zh-TW").new_page()
            page.goto(url, wait_until="networkidle", timeout=timeout_ms)
            page.wait_for_timeout(settle_ms)
            return page.content()
        finally:
            browser.close()
            _last_fetch = time.monotonic()
