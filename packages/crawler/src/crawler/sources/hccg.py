"""Shared helpers for 新竹市政府 main-portal file-download lists (hccg.gov.tw).

The 施政計畫 (D3) and 績效報告 (D5) lists use one engine: ``/hccg/app/fileDownload/list?id={id}`` is a
table of rows (編號 / 標題 / 檔案下載), each download an extension-less ``/hccg/app/data/doc?...`` link
whose real type (PDF, or a ZIP of PDFs) is only known after fetching. Pagination is JavaScript, so we
pass ``pageSize`` to get every row in one request (verified: id=30520 → 364 rows at pageSize=1000).

``extract_pdfs`` is pure (detects PDF vs ZIP from the bytes); ``pdfs_from_download`` wraps it with the
network fetch. A ZIP is read in memory and only its ``.pdf`` members are returned — nothing is written
to disk or executed. Registers no source.
"""

from __future__ import annotations

import io
import re
import zipfile
from dataclasses import dataclass
from urllib.parse import urljoin

from bs4 import BeautifulSoup

from crawler.http import HttpClient

BASE = "https://www.hccg.gov.tw"

# The per-item id is ``serno`` (``detailNo`` is a constant 1 on every download link). The clean title
# is the download anchor's ``title`` attribute, with a trailing "(zip)"/"(pdf)"/"(開啟新視窗)" hint —
# the 標題 cell's own link is HTML-commented, so the title attribute is the reliable source.
_SERNO = re.compile(r"serno=([^&]+)")


def list_url(list_id: int, *, page_size: int = 1000) -> str:
    """The file-download list URL for ``list_id``, asking for every row in one page (JS pager)."""

    return f"{BASE}/hccg/app/fileDownload/list?id={list_id}&pageSize={page_size}"


@dataclass(frozen=True)
class FileItem:
    title: str
    doc_url: str
    serno: str


def parse_file_list(html: bytes | str) -> list[FileItem]:
    """One FileItem per download row (編號 / 標題 / 檔案), deduped by serno."""

    soup = BeautifulSoup(html, "lxml")
    items: list[FileItem] = []
    seen: set[str] = set()
    for anchor in soup.find_all("a", href=lambda h: h and "data/doc" in h):
        match = _SERNO.search(anchor["href"])
        if match is None or match.group(1) in seen:
            continue
        serno = match.group(1)
        title = (anchor.get("title") or "").split("(")[0].strip()  # drop the "(zip)(開啟新視窗)" hint
        if not title:
            continue
        seen.add(serno)
        items.append(FileItem(title=title, doc_url=urljoin(BASE, anchor["href"]), serno=serno))
    return items


def extract_pdfs(data: bytes, url: str) -> list[tuple[str, bytes]]:
    """From downloaded bytes, return (name, pdf_bytes) pairs: the file itself if a PDF, or each PDF
    inside a ZIP. Other types (DOC/ODT) return empty — handled per source if ever needed."""

    if data[:4] == b"PK\x03\x04":
        out: list[tuple[str, bytes]] = []
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                for name in archive.namelist():
                    if name.lower().endswith(".pdf"):
                        out.append((name, archive.read(name)))
        except zipfile.BadZipFile:
            return []
        return out
    if data[:5] == b"%PDF-":
        return [(url, data)]
    return []


def pdfs_from_download(client: HttpClient, url: str) -> list[tuple[str, bytes]]:
    """Fetch a data/doc link and return its PDF(s). Non-200 or non-PDF/ZIP yields an empty list."""

    response = client.get(url)
    if response.status_code != 200:
        return []
    return extract_pdfs(response.content, url)
