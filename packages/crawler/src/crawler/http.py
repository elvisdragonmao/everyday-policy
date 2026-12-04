"""The shared HTTP client: the only code in the crawler allowed to touch the network.

Responsibilities, from the data pipeline plan:

- send a browser ``User-Agent`` on every request (立法院 and 公報 reject requests without one),
- allow at most one request per ``min_interval`` seconds **per host** (crawl politely),
- retry transient failures (network errors and 5xx) with a linear backoff,
- log every non-200 response.

robots.txt handling is not here yet; it lands with the first real source loaders.
"""

from __future__ import annotations

import logging
import threading
import time
from urllib.parse import urlsplit

import httpx

logger = logging.getLogger("crawler.http")

# A current desktop Chrome User-Agent.
BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

# A fuller browser header set. Some government sites (e.g. nhi.gov.tw) 403 a request that carries a
# browser User-Agent but none of the other headers a real Chrome sends, so we present the whole set
# a top-level navigation would. Accept-Encoding is left to httpx, which advertises only the codecs it
# can actually decode.
BROWSER_HEADERS = {
    "User-Agent": BROWSER_USER_AGENT,
    "Accept": (
        "text/html,application/xhtml+xml,application/xml;q=0.9,"
        "image/avif,image/webp,image/apng,*/*;q=0.8"
    ),
    "Accept-Language": "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    "Sec-Ch-Ua": '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"',
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": '"macOS"',
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
}


class HttpClient:
    """A rate-limited, retrying HTTP client with a browser identity."""

    def __init__(
        self,
        *,
        min_interval: float = 1.0,
        max_retries: int = 3,
        backoff: float = 1.0,
        timeout: float = 30.0,
        user_agent: str = BROWSER_USER_AGENT,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self._min_interval = min_interval
        self._max_retries = max(1, max_retries)
        self._backoff = backoff
        self._client = httpx.Client(
            headers={**BROWSER_HEADERS, "User-Agent": user_agent},
            timeout=timeout,
            follow_redirects=True,
            transport=transport,
        )
        self._lock = threading.Lock()
        self._next_allowed: dict[str, float] = {}

    def _reserve(self, host: str) -> float:
        """Reserve the next request slot for ``host``; return seconds to wait first."""

        with self._lock:
            now = time.monotonic()
            start = max(now, self._next_allowed.get(host, now))
            self._next_allowed[host] = start + self._min_interval
            return max(0.0, start - now)

    def get(self, url: str, **kwargs) -> httpx.Response:
        """GET ``url``, honoring the per-host rate limit and retrying transient failures."""

        host = urlsplit(url).netloc
        last_error: Exception | None = None

        for attempt in range(1, self._max_retries + 1):
            wait = self._reserve(host)
            if wait > 0:
                time.sleep(wait)

            try:
                response = self._client.get(url, **kwargs)
            except httpx.HTTPError as error:
                last_error = error
                logger.warning(
                    "request error for %s (attempt %d/%d): %s",
                    url,
                    attempt,
                    self._max_retries,
                    error,
                )
            else:
                if response.status_code >= 500:
                    last_error = httpx.HTTPStatusError(
                        f"server error {response.status_code}",
                        request=response.request,
                        response=response,
                    )
                    logger.warning(
                        "non-200 %d for %s (attempt %d/%d)",
                        response.status_code,
                        url,
                        attempt,
                        self._max_retries,
                    )
                else:
                    if response.status_code != 200:
                        logger.warning("non-200 %d for %s", response.status_code, url)
                    return response

            if attempt < self._max_retries:
                time.sleep(self._backoff * attempt)

        assert last_error is not None  # loop runs at least once
        raise last_error

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> HttpClient:
        return self

    def __exit__(self, *_exc) -> None:
        self.close()
