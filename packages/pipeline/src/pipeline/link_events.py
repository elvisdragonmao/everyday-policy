"""Event linking: connect each crawled ``policy_event`` to the policy and the law it is about.

The crawler stores a 行政院院會決議 (stage 院會決議) or a 施政方針與報告 PDF (stage 施政報告) as a
``source`` plus one dated ``policy_event`` anchored only to that source (``source_id``): the policy
and law tables are not complete at crawl time, so it cannot know what the event is about. This
stage fills in ``policy_id`` / ``law_id``, so a policy page's 方案 timeline can show the event.

An event on a policy's timeline claims "this policy reached this stage on this date", so a link is
made only when the event's **subject** is the policy, never because its body mentions it:

- **Title only.** The subject of the event is its official title (``source.summary``: the 院會
  議案 title or the report title). Bodies are not scanned. A general 施政報告 or 施政方針 covers
  every ministry, so it names no policy in its title and links to nothing; a 專案報告 on one plan
  (因應美國關稅我國出口供應鏈支持方案專案報告) links to that plan.
- **Policy, by name.** A policy matches when its name, without the slogan after a dash
  (性別暴力防治國家行動計畫—營造性別平權的社會 → 性別暴力防治國家行動計畫), occurs in the title,
  or when the title, without bracketed years (性別暴力防治國家行動計畫（114-116年）), occurs in
  the policy's name. Both sides are normalized (NFKC; spaces, quotes and middle dots removed;
  台 → 臺; 第三期 → 第3期; 2.0版 → 2.0). A name shorter than ``MIN_NAME`` characters is too
  generic to match. Commas are not split on: the part before one is usually a generic phrase
  (落實居住正義，建立永續都市).
- **Policy, by law.** A policy whose name names a law (修正《財政收支劃分法》) matches an event
  whose title names the same law (行政院通過「財政收支劃分法」部分條文修正草案).
- **Ambiguity links nothing.** A matching key shared by several policies (前瞻基礎建設計畫 is the
  core of nine policies; 產業創新條例 is amended by four) cannot say which one the event is
  about, so none of them is linked through that key; likewise a title found inside several policy
  names. A missed link is preferred over a wrong one.
- **Versions must agree.** A title that names a version or phase (社會創新行動方案 2.0,
  投資青年就業方案第二期, 第三期 == 第3期) does not match a policy whose name lacks it (the 1.0
  社會創新行動方案, the first 投資青年就業方案).
- **Law.** ``law_id`` is set when the title names exactly one law (the ``pipeline link``
  matcher: full names, leftmost-longest). With several laws named, the event is about all of
  them together, and no single law is claimed.
- Only national policies (region 全國) are candidates: both feeds are 行政院's.

One row per (event, policy): an event about two policies becomes two rows sharing stage, date
and source_id. An event with no policy but a law keeps one row with ``law_id`` only; an event with
neither keeps its source-only row. The run is a **refresh** over the managed stages: the rows of
each event (keyed by stage, date and source_id) are made equal to the current matches, so re-runs
never duplicate rows and a link that no longer holds is undone. Source content is never changed.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

import psycopg

from pipeline import link

STAGES = ("院會決議", "施政報告")  # the crawler's source-anchored event stages this step manages
REGION = "全國"
MIN_NAME = 5  # shortest policy core / event title (normalized characters) that may match

_DROP = re.compile(r"[\s《》「」『』〈〉“”\"'‘’‧•·・]")
_BRACKETED = re.compile(r"[（(][^（）()]*[）)]")
# The slogan after a dash (NFKC turns full-width － into -). Commas are not split on: the part
# before a comma is usually a generic phrase (落實居住正義，建立永續都市).
_SLOGAN = re.compile(r"\s*(?:—|─|–|\s-\s|-(?=[^\x00-\x7f]))")
# Version / phase markers: 2.0, 1.5版, 第三期, 第2輪.
_VERSION = re.compile(r"(\d+\.\d+)|第([0-9〇零一二三四五六七八九十]+)([期版輪階])")
_PHASE = re.compile(r"第([〇零一二三四五六七八九十]+)([期版輪階])")  # 第三期, to be written 第3期
_VERSION_SUFFIX = re.compile(r"(\d+\.\d+)版")  # 2.0版, to be written 2.0


def normalize(text: str) -> str:
    """Matching copy: NFKC, lower-case ASCII, no spaces, quotes or middle dots, 台 as 臺, Chinese
    phase numbers as digits (第三期 → 第3期) and 2.0版 as 2.0."""

    text = _DROP.sub("", unicodedata.normalize("NFKC", text or "")).lower().replace("台", "臺")
    text = _VERSION_SUFFIX.sub(r"\1", text)
    return _PHASE.sub(lambda m: f"第{link.chinese_number(m.group(1))}{m.group(2)}", text)


def policy_core(name: str) -> str:
    """The policy's name without the slogan after a dash, without brackets, normalized."""

    head = _SLOGAN.split(unicodedata.normalize("NFKC", name or ""), maxsplit=1)[0]
    return normalize(_BRACKETED.sub("", head))


def versions(text: str) -> set[str]:
    """Version or phase markers in a text: {'2.0'}, {'期3'} (第三期 == 第3期)."""

    found = set()
    for decimal, number, unit in _VERSION.findall(unicodedata.normalize("NFKC", text or "")):
        found.add(decimal or f"{unit}{link.chinese_number(number)}")
    return found


def title_core(title: str) -> str:
    """The event title without bracketed years or notes, normalized."""

    return normalize(_BRACKETED.sub("", unicodedata.normalize("NFKC", title or "")))


@dataclass
class EventMatcher:
    """Policies (and laws) an event title is about."""

    policies: dict[int, str]  # policy id → name
    laws: link.LawMatcher

    def __post_init__(self) -> None:
        by_core: dict[str, set[int]] = {}
        by_law: dict[int, set[int]] = {}
        self._name = {pid: normalize(name) for pid, name in self.policies.items()}
        self._versions = {pid: versions(name) for pid, name in self.policies.items()}
        for pid, name in self.policies.items():
            core = policy_core(name)
            if len(core) >= MIN_NAME:
                by_core.setdefault(core, set()).add(pid)
            for law_id in self.laws.laws_in(name):
                by_law.setdefault(law_id, set()).add(pid)
        # A key shared by several policies cannot tell them apart: it links none of them.
        self._core = {core: next(iter(ids)) for core, ids in by_core.items() if len(ids) == 1}
        self._law = {law_id: next(iter(ids)) for law_id, ids in by_law.items() if len(ids) == 1}

    def law_ids(self, title: str) -> set[int]:
        return set(self.laws.laws_in(title or ""))

    def policy_ids(self, title: str) -> set[int]:
        text, core, marked = normalize(title), title_core(title), versions(title)
        # A title naming a version or phase (第二期, 2.0) is not about a policy that lacks it.
        same_version = lambda pid: marked <= self._versions[pid]  # noqa: E731
        found = {pid for key, pid in self._core.items() if (key in text or key in core) and same_version(pid)}
        if len(core) >= MIN_NAME:
            within = {pid for pid, name in self._name.items() if core in name and same_version(pid)}
            if len(within) == 1:  # a title inside several names cannot tell them apart
                found |= within
        found |= {self._law[law_id] for law_id in self.law_ids(title) if law_id in self._law}
        return found

    def targets(self, title: str) -> list[tuple[int | None, int | None]]:
        """The (policy_id, law_id) rows the event should have; [(None, None)] when it has no subject."""

        laws = self.law_ids(title)
        law_id = next(iter(laws)) if len(laws) == 1 else None
        policies = sorted(self.policy_ids(title))
        if policies:
            return [(pid, law_id) for pid in policies]
        return [(None, law_id)]


def load_matcher(conn: psycopg.Connection) -> EventMatcher:
    with conn.cursor() as cursor:
        cursor.execute("SELECT id, name FROM policy WHERE region = %s AND name IS NOT NULL ORDER BY id", (REGION,))
        policies = dict(cursor.fetchall())
    return EventMatcher(policies, link.load_matcher(conn))


_EVENTS = """
    SELECT e.id, e.stage, e.date, e.source_id, e.policy_id, e.law_id, coalesce(s.summary, '')
    FROM policy_event e JOIN source s ON s.id = e.source_id
    WHERE e.stage = ANY(%s)
    ORDER BY e.source_id, e.stage, e.date, e.id
"""


def link_events(conn: psycopg.Connection) -> dict[str, object]:
    """Refresh policy_id / law_id on the managed events. Does not commit (the CLI does)."""

    matcher = load_matcher(conn)
    events: dict[tuple, dict] = {}
    with conn.cursor() as cursor:
        cursor.execute(_EVENTS, (list(STAGES),))
        for event_id, stage, date, source_id, policy_id, law_id, title in cursor.fetchall():
            event = events.setdefault((stage, date, source_id), {"title": title, "rows": []})
            event["rows"].append((event_id, policy_id, law_id))

        added = updated = removed = 0
        for (stage, date, source_id), event in events.items():
            wanted = matcher.targets(event["title"])
            rows = event["rows"]
            # Keep rows that already carry a wanted pair; reuse the others for the remaining pairs.
            missing = [pair for pair in wanted if pair not in {(p, l) for _, p, l in rows}]
            kept_pairs: set[tuple] = set()
            spare: list[int] = []
            for event_id, policy_id, law_id in rows:
                pair = (policy_id, law_id)
                if pair in wanted and pair not in kept_pairs:
                    kept_pairs.add(pair)
                else:
                    spare.append(event_id)
            for pair in missing:
                if spare:
                    cursor.execute("UPDATE policy_event SET policy_id = %s, law_id = %s WHERE id = %s",
                                   (*pair, spare.pop(0)))
                    updated += 1
                else:
                    cursor.execute(
                        "INSERT INTO policy_event (policy_id, law_id, stage, date, source_id) VALUES (%s, %s, %s, %s, %s)",
                        (*pair, stage, date, source_id))
                    added += 1
            if spare:
                cursor.execute("DELETE FROM policy_event WHERE id = ANY(%s)", (spare,))
                removed += len(spare)

        cursor.execute(
            """
            SELECT stage, count(DISTINCT (date, source_id)),
                   count(DISTINCT (date, source_id)) FILTER (WHERE policy_id IS NOT NULL),
                   count(DISTINCT (date, source_id)) FILTER (WHERE law_id IS NOT NULL),
                   count(*) FILTER (WHERE policy_id IS NOT NULL),
                   count(DISTINCT policy_id)
            FROM policy_event WHERE stage = ANY(%s) GROUP BY stage ORDER BY stage
            """,
            (list(STAGES),),
        )
        by_stage = {stage: {"events": n, "with_policy": wp, "with_law": wl, "policy_rows": pr, "policies": pc}
                    for stage, n, wp, wl, pr, pc in cursor.fetchall()}
        cursor.execute("SELECT count(DISTINCT policy_id) FROM policy_event WHERE stage = ANY(%s)", (list(STAGES),))
        policies = cursor.fetchone()[0]
    return {"events": len(events), "added": added, "updated": updated, "removed": removed,
            "stages": by_stage, "policies_with_events": policies}
