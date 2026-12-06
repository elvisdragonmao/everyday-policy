"""A headless browser fetch — the one network path that is not http.py.

Two kinds of site need a real browser:

- The 國發會 (NDC) site sits behind Cloudflare Bot Management and 403s a plain request (the "Just a
  moment…" JS challenge), so ``ndc_plans`` (B4) fetches its listing pages with ``fetch_html``. The
  plan files themselves live on ``ws.ndc.gov.tw``, which is not gated, so those still go through
  ``http.py``.
- Threads renders client-side: the posts are JSON the page embeds or loads while scrolling, never
  server HTML. ``threads`` reads them with ``capture_json``.

These are the documented exceptions to the "only http.py touches the network" rule.

Optional: install the ``browser`` extra and the browser binary once —
``uv sync --extra browser`` then ``uv run playwright install chromium``. Importing this module does
not require Playwright; only the fetch functions do.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Collection
from urllib.parse import urlsplit

# A current desktop Chrome User-Agent (matches http.BROWSER_USER_AGENT).
BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_last_fetch = 0.0


def _sync_playwright():
    try:
        from playwright.sync_api import sync_playwright
    except ModuleNotFoundError as error:  # pragma: no cover - import guard
        raise RuntimeError(
            "Playwright is required for browser fetches (NDC, Threads). Install it with "
            "`uv sync --extra browser` then `uv run playwright install chromium`."
        ) from error
    return sync_playwright()


def _throttle(min_interval: float) -> None:
    """Polite: at most one navigation per ``min_interval`` seconds across all browser fetches."""

    global _last_fetch
    wait = min_interval - (time.monotonic() - _last_fetch)
    if wait > 0:
        time.sleep(wait)
    _last_fetch = time.monotonic()


def fetch_html(url: str, *, settle_ms: int = 3000, timeout_ms: int = 45000, min_interval: float = 1.0) -> str:
    """Return a Cloudflare-gated page's HTML after the challenge resolves.

    Raises RuntimeError with install instructions if Playwright is not available.
    """

    _throttle(min_interval)
    with _sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            page = browser.new_context(user_agent=BROWSER_USER_AGENT, locale="zh-TW").new_page()
            page.goto(url, wait_until="networkidle", timeout=timeout_ms)
            page.wait_for_timeout(settle_ms)
            return page.content()
        finally:
            browser.close()


def capture_json(
    url: str,
    *,
    response_paths: Collection[str],
    scrolls: int = 0,
    scroll_delay_ms: int = 3000,
    timeout_ms: int = 60000,
    min_interval: float = 1.0,
    storage_state: Path | None = None,
) -> list[str]:
    """Load a client-rendered page and return the JSON it carries, as raw strings.

    That is every embedded ``<script type="application/json" data-sjs>`` block (the first screen of
    data), then the body of each successful same-site response whose path is in ``response_paths``,
    collected while the page is scrolled ``scrolls`` times, ``scroll_delay_ms`` apart. Pass a
    ``storage_state`` saved by ``save_login`` to load the page as that logged-in account.
    """

    _throttle(min_interval)
    host = urlsplit(url).hostname
    with _sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            context = browser.new_context(
                user_agent=BROWSER_USER_AGENT,
                locale="zh-TW",
                storage_state=str(storage_state) if storage_state else None,
            )
            page = context.new_page()
            responses = []
            page.on(
                "response",
                lambda r: responses.append(r)
                if r.ok and urlsplit(r.url).hostname == host and urlsplit(r.url).path in response_paths
                else None,
            )
            page.goto(url, wait_until="networkidle", timeout=timeout_ms)
            payloads = page.eval_on_selector_all(
                'script[type="application/json"][data-sjs]', "scripts => scripts.map(s => s.textContent || '')"
            )
            for _ in range(scrolls):
                page.mouse.wheel(0, 5000)
                page.wait_for_timeout(scroll_delay_ms)
            for response in responses:
                try:
                    payloads.append(response.text())
                except Exception:  # a body the browser already discarded; the rest still count
                    continue
            return payloads
        finally:
            browser.close()


def save_login(url: str, *, state_path: Path, session_cookie: str, timeout_s: int = 600) -> None:
    """Open a visible browser at ``url`` for a person to log in by hand, then save the session.

    The person types their credentials (and any 2FA) into the window themselves; this code never
    sees them, and can finish any follow-up the site asks for (approving the login on another
    device, creating a profile) in the same window. Once the site has set ``session_cookie``, the
    context's cookies and storage are written to ``state_path`` every few seconds (owner-only
    permissions, since the file logs in as that account), and the person closes the window when
    done; the last write is the saved login. Raises RuntimeError, writing nothing, if the window is
    closed before logging in or ``timeout_s`` passes first.
    """

    with _sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=False)
        try:
            context = browser.new_context(locale="zh-TW")
            page = context.new_page()
            page.goto(url, timeout=60000)
            deadline = time.monotonic() + timeout_s
            while not any(cookie["name"] == session_cookie for cookie in context.cookies()):
                if page.is_closed():
                    raise RuntimeError("the login window was closed before logging in")
                if time.monotonic() > deadline:
                    raise RuntimeError(f"not logged in within {timeout_s} seconds")
                time.sleep(1)
            state_path.parent.mkdir(parents=True, exist_ok=True)
            state_path.touch(mode=0o600, exist_ok=True)
            state_path.chmod(0o600)
            print("Logged in. Finish any remaining steps in the window, then close it to save.", flush=True)
            while not page.is_closed():
                try:
                    context.storage_state(path=str(state_path))
                except Exception:  # the window closed mid-save; the previous save stands
                    break
                time.sleep(2)
        finally:
            browser.close()
