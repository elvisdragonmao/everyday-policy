"""Policy → statistics links (`pipeline link-statistics`): which statistic series a policy page may chart.

Page generation may only chart numbers from ``policy_statistic``, so a wrong link is a wrong chart (a
fuel-price index on an education policy). The linker is built for **precision over recall**: no link
is better than a misleading one. See link-data-plan.md, "Statistics links".

**Unit.** The thing linked is a **series** — one (source, name, unit, region) measured over periods
(``失業率 / 20至24歲``), or one column of a one-year table (新竹市 歲入預算結構表's shares by 科目) — never
a stray number. Each linked series stores only its chart-worthy rows: one granularity (years when
there are three final years, else months), the most recent ``keep`` periods.

**Concepts.** Series are reached through a short, explicit list of :data:`CONCEPTS` — what a reader
would recognise as the subject (失業率, 薪資, 房租…), the series that chart it, and the words a policy
uses when it is about it. Series no concept names (most of the 81 CPI sub-indices, the GDP in US$, …)
are never linked: they are kept, just not offered.

**Decision** (per policy × concept, regions must be equal — a national figure on a 新竹市 page would
read as local):

- the concept's term is in the **policy name** → linked; or
- its terms recur in the policy's **own** text (≥ ``MIN_HITS`` hits and ≥ ``MIN_DENSITY`` per 10k
  characters — a theme, not a passing mention; this also keeps whole-government 施政計畫 out) **and**
  the policy name is semantically close to the concept (qwen3 cosine ≥ ``MIN_SIM``, or
  ``MIN_SIM_PRICE`` for a CPI price item, which fits only when the policy is about that cost).

A sub-concept (青年 → the 15–29 age bands of 失業率; 社工 → that industry's 薪資) is added when its
parent is linked and its own words recur. At most ``MAX_CONCEPTS`` per policy.

**Score.** One score per linked concept (name similarity, +``NAME_BONUS`` for a name hit, distinct
per policy), and its rows get that score plus a tiny recency offset, so ``ORDER BY score DESC`` reads
a policy's best concept first, then period by period (newest first) across its series.
"""

from __future__ import annotations

import math
import re
import sys
import time
from dataclasses import dataclass, field
from typing import Callable

import numpy as np
import psycopg

# --------------------------------------------------------------------------- series and their periods

YOY = " (年增率(%))"  # suffix the 中央統計 loader gives a series' year-on-year companion
TABLE_COLUMN = "｜"  # 新竹市 budget tables: one number per 科目｜column, all for one 年度
TABLE_PREFERRED = "原預算百分比"  # the column that charts as a distribution (the shares sum to 100)


@dataclass
class Series:
    source_id: int | None
    name: str
    unit: str | None
    region: str | None
    points: list[tuple[int, str, float]] = field(default_factory=list)  # (statistic id, period, number)

    @property
    def dataset(self) -> str:
        return self.name.split(" / ", 1)[0] if " / " in self.name else ""

    @property
    def item(self) -> str:
        return self.name.split(" / ", 1)[1] if " / " in self.name else self.name


_PERIOD = re.compile(r"^(?:民國)?(\d{2,4})(?:年度?)?(?:[-/]?(\d{2}))?\s*([ⓅⓇ]?)$")


def parse_period(period: str | None) -> tuple[str, int, bool] | None:
    """``(granularity, sortable, provisional)`` of a period label, or None if it is not one we chart.

    Granularity is ``year`` (``2025``, ``民國115年度``) or ``month`` (``2025-07``, ``202507``). ROC years
    are converted so both calendars sort together. ``Ⓟ`` (preliminary) is returned as a flag: a
    preliminary *annual* figure covers part of a year and is not charted beside full years.
    """

    if not period:
        return None
    match = _PERIOD.match(period.strip())
    if not match:
        return None
    year, month, mark = int(match.group(1)), match.group(2), match.group(3)
    if year < 1911:
        year += 1911
    if month is None:
        return ("year", year * 100, mark == "Ⓟ")
    if not 1 <= int(month) <= 12:
        return None
    return ("month", year * 100 + int(month), mark == "Ⓟ")


def chart_points(points: list[tuple[int, str, float]], keep: int) -> list[tuple[int, str, float]]:
    """The points worth charting, most recent first: one granularity, at most ``keep`` periods.

    Annual figures when there are at least three final years (no monthly seasonality, e.g. the
    年終獎金 spike in 薪資); otherwise the months. Points without a parseable period are skipped
    (they stay in the table; they are only not charted).
    """

    parsed = [(parse_period(period), sid, period, number) for sid, period, number in points]
    years = [p for p in parsed if p[0] and p[0][0] == "year" and not p[0][2]]
    months = [p for p in parsed if p[0] and p[0][0] == "month"]
    chosen = years if len(years) >= 3 or not months else months
    chosen.sort(key=lambda p: (-p[0][1], p[1]))
    seen: set[int] = set()
    out = []
    for info, sid, period, number in chosen:
        if info[1] not in seen:  # one point per period
            seen.add(info[1])
            out.append((sid, period, number))
    return out[:keep]


_BASE = re.compile(r"\(指數基期：[^)]*\)")
_ENUM = re.compile(r"^(?:[一二三四五六七八九十]+\.|\d+\.|\(\d+\))")
_AGE = re.compile(r"^age (\d+) (\d+|over)$")
_LATIN = re.compile(r"\s+[A-Za-z][A-Za-z ,&'-]*")  # an English translation after the Chinese name


def clean_item(item: str) -> str:
    """``(1)燃氣(指數基期：民國110年=100)`` → ``燃氣``; ``製造業 Manufacturing 金額`` → ``製造業``."""

    item = _BASE.sub("", item.removesuffix(YOY)).strip()
    age = _AGE.match(item)
    if age:
        low, high = age.groups()
        return f"{low}歲以上" if high == "over" else f"{low}至{high}歲"
    item = _ENUM.sub("", item)
    item = _LATIN.sub(" ", item).replace("金額", " ")
    return re.sub(r"\s+", " ", item).strip()


def load_series(conn: psycopg.Connection) -> tuple[list[Series], dict[int, str]]:
    """Every statistic with a number, grouped into series; and each statistic source's title."""

    with conn.cursor() as cursor:
        cursor.execute("SELECT id, source_id, name, unit, region, period, number FROM statistic "
                       "WHERE number IS NOT NULL ORDER BY id")
        series: dict[tuple, Series] = {}
        for sid, source_id, name, unit, region, period, number in cursor.fetchall():
            key = (source_id, name, unit, region)
            if key not in series:
                series[key] = Series(source_id, name, unit, region)
            series[key].points.append((sid, period, float(number)))
        cursor.execute("SELECT id, coalesce(nullif(summary, ''), publisher, '') FROM source "
                       "WHERE id IN (SELECT DISTINCT source_id FROM statistic)")
        titles = dict(cursor.fetchall())
    return list(series.values()), titles


# --------------------------------------------------------------------------- concepts


@dataclass(frozen=True)
class Concept:
    key: str
    dataset: str  # the series' dataset (before " / "), or for a table a substring of its source title
    phrase: str  # what is measured, in words; compared with the policy name
    terms: tuple[str, ...]  # regexes: a policy that is about this uses these words
    items: tuple[str, ...] = ()  # cleaned item names of the series charted (``clean_item``)
    parent: str | None = None  # a sub-concept is only considered when its parent is linked
    price: bool = False  # a CPI price item: needs ``MIN_SIM_PRICE``
    table: bool = False  # a one-year table: the year nearest the policy's own is charted


_CPI = "消費者物價基本分類指數"
_JOBLESS = "人力資源調查失業率"
_WAGE = "歷年受僱員工每人每月總薪資"
_NI = "國民所得統計-常用資料-年"
_FAMILY = "家庭收支調查-戶數五等分位組之平均每戶可支配所得、消費支出及儲蓄"
_QUINTILES = ("最低所得組", "次低所得組", "中間所得組", "次高所得組", "最高所得組")
_WAGE_WORDS = ("薪資", "工資", "薪水", "加薪", "調薪")

CONCEPTS: tuple[Concept, ...] = (
    Concept("失業率", _JOBLESS, "失業率與就業", ("失業",), ("總計",)),
    Concept("失業率/青年", _JOBLESS, "", ("青年", "青少年"), ("15至19歲", "20至24歲", "25至29歲"), parent="失業率"),
    Concept("失業率/中高齡", _JOBLESS, "", ("中高齡",), ("45至49歲", "50至54歲", "55至59歲", "60至64歲"),
            parent="失業率"),
    Concept("失業率/高齡", _JOBLESS, "", ("(?<!中)高齡者", "65歲以上"), ("65歲以上",), parent="失業率"),
    Concept("失業率/女性", _JOBLESS, "", ("婦女", "女性"), ("女",), parent="失業率"),
    Concept("薪資", _WAGE, "薪資水準與調薪", _WAGE_WORDS, ("工業及服務業",)),
    Concept("薪資/製造業", _WAGE, "", ("製造業",), ("製造業",), parent="薪資"),
    Concept("薪資/社工", _WAGE, "", ("社工", "社會工作"), ("醫療保健及社會工作服務業",), parent="薪資"),
    Concept("薪資/教育", _WAGE, "", ("教師", "教研人員"), ("教育業",), parent="薪資"),
    Concept("薪資/營建", _WAGE, "", ("營造業", "營建業"), ("營建工程業",), parent="薪資"),
    Concept("薪資/餐飲", _WAGE, "", ("餐飲業",), ("住宿及餐飲業",), parent="薪資"),
    Concept("薪資/女性", _WAGE, "", ("婦女", "女性"), ("女性",), parent="薪資"),
    Concept("經濟成長", _NI, "經濟成長與國內生產毛額", ("經濟成長", "國內生產毛額", "GDP"), ("經濟成長率(%)",)),
    Concept("經濟成長/GDP", _NI, "", ("國內生產毛額", "GDP"), ("國內生產毛額GDP(名目值，百萬元)",),
            parent="經濟成長"),
    Concept("經濟成長/人均所得", _NI, "", ("國民所得", "人均所得", "平均每人所得"), ("平均每人所得(名目值，元)",),
            parent="經濟成長"),
    Concept("家庭所得", _FAMILY, "家庭所得分配與貧富差距",
            ("可支配所得", "所得分配", "所得差距", "貧富差距", "家庭收支", "五等分位"), ("平均每戶可支配所得",)),
    Concept("家庭所得/五等分位", _FAMILY, "", ("五等分位", "所得分配", "所得差距", "貧富差距"),
            tuple(f"可支配所得按戶數五等分位組 {q}" for q in _QUINTILES), parent="家庭所得"),
    Concept("歲入", "歲入預算結構表", "政府財政歲入預算", ("歲入",), table=True),
    Concept("物價", _CPI, "物價上漲與通貨膨脹", ("物價", "通膨", "通貨膨脹"), ("總指數",), price=True),
    Concept("房租", _CPI, "房租與租屋負擔", ("房租", "租金"), ("房租",), price=True),
    Concept("學雜費", _CPI, "學費與學雜費負擔", ("學雜費", "學費"), ("學雜費",), price=True),
    Concept("電費", _CPI, "電價調漲與家庭電費負擔", ("電價", "電費"), ("電費",), price=True),
    Concept("水費", _CPI, "水價調漲與水費負擔", ("水價", "水費"), ("水費",), price=True),
    Concept("油料費", _CPI, "油價上漲", ("油價",), ("油料費",), price=True),
    Concept("燃氣", _CPI, "瓦斯與天然氣價格", ("瓦斯價", "天然氣價", "燃氣費"), ("燃氣",), price=True),
    Concept("醫療費用", _CPI, "醫療費用與就醫負擔", ("醫療費用", "部分負擔"), ("醫療費用",), price=True),
    Concept("補習費", _CPI, "補習費用", ("補習費",), ("補習及學習費",), price=True),
    Concept("運輸費", _CPI, "大眾運輸票價", ("票價",), ("運輸費",), price=True),
    Concept("外食費", _CPI, "外食價格", ("外食",), ("外食費",), price=True),
)

KEEP = 10  # periods stored per series (generate.ts reads the top 10 rows)
MAX_CONCEPTS = 3  # concepts linked per policy
MIN_HITS = 4  # term occurrences in the policy's own text…
MIN_DENSITY = 15.0  # …per 10k characters of it
MIN_SIM = 0.55  # policy name ↔ concept phrase (qwen3 cosine)
MIN_SIM_PRICE = 0.65  # for a CPI price item
NAME_BONUS = 0.3  # score bonus when the concept's term is in the policy name
SUB_HITS = 2  # a sub-concept's words must recur at least this often (or be in the name)…
SUB_SHARE = 0.25  # …and at least this share of its parent's hits (a side remark is not the subject)


def _variant(series: Series, by_name: dict[tuple, Series]) -> bool:
    """Whether this is the variant charted for its concept: an index's 年增率, otherwise the level."""

    if series.name.endswith(YOY):
        base = by_name.get((series.source_id, series.name.removesuffix(YOY), series.region))
        return base is None or base.unit == "指數"
    companion = by_name.get((series.source_id, series.name + YOY, series.region))
    return not (series.unit == "指數" and companion is not None)


def interleave(per_series: list[list[tuple[int, str, float]]]) -> list[tuple[int, str, float]]:
    """Period-major order: every series' newest point, then every series' next one, and so on.

    A reader that stops early (generate.ts reads the top rows) then loses the oldest period of a
    multi-series concept (the 中高齡 age bands), not whole series.
    """

    depth = max((len(rows) for rows in per_series), default=0)
    return [rows[i] for i in range(depth) for rows in per_series if i < len(rows)]


@dataclass
class Target:
    """The rows one concept would chart for one region (a table: one per year)."""

    concept: Concept
    region: str
    year: int | None  # a table's year
    rows: list[tuple[int, str, float]]  # newest period first (``interleave``), the order they are read


def targets(series_list: list[Series], titles: dict[int, str], *, keep: int = KEEP) -> list[Target]:
    """Resolve every concept to the rows it charts, per region (and per year for a table)."""

    by_name = {(s.source_id, s.name, s.region): s for s in series_list}
    out: list[Target] = []
    for concept in CONCEPTS:
        if concept.table:
            columns: dict[tuple, list[tuple[int, str, float]]] = {}
            for s in series_list:
                if (TABLE_COLUMN in s.name and s.name.split(TABLE_COLUMN, 1)[1] == TABLE_PREFERRED
                        and concept.dataset in titles.get(s.source_id, "")):
                    columns.setdefault((s.source_id, s.region or "全國"), []).extend(s.points)
            for (_, region), points in sorted(columns.items(), key=lambda kv: str(kv[0])):
                dated = [(parse_period(p[1]), p) for p in sorted(points)]
                rows = [p for info, p in dated if info][:keep]
                if len(rows) >= 2:
                    out.append(Target(concept, region, parse_period(rows[0][1])[1] // 100, rows))
            continue
        by_region: dict[str, list[list[tuple[int, str, float]]]] = {}
        for item in concept.items:
            for s in series_list:
                if s.dataset == concept.dataset and clean_item(s.item) == item and _variant(s, by_name):
                    rows = chart_points(s.points, keep)
                    if len(rows) >= 2:
                        by_region.setdefault(s.region or "全國", []).append(rows)
        for region, per_series in sorted(by_region.items()):
            out.append(Target(concept, region, None, interleave(per_series)))
    return out


# --------------------------------------------------------------------------- the decision


def _hits(patterns: tuple[str, ...], text: str) -> int:
    return sum(len(re.findall(p, text)) for p in patterns)


def _in_name(patterns: tuple[str, ...], name: str) -> bool:
    return any(re.search(p, name) for p in patterns)


_ROC_YEAR = re.compile(r"(\d{3})年")


def _policy_year(name: str) -> int | None:
    match = _ROC_YEAR.search(name)
    return int(match.group(1)) + 1911 if match else None


@dataclass
class Choice:
    concept: str
    score: float
    rows: list[tuple[int, str, float]]
    why: str


def choose(name: str, region: str, text: str, available: list[Target], sims: dict[str, float],
           *, max_concepts: int = MAX_CONCEPTS) -> list[Choice]:
    """The concepts linked to one policy, best first (see the module docstring for the rule).

    ``sims`` maps a top-level concept key to cosine(policy name, concept phrase).
    """

    mine: dict[str, list[Target]] = {}
    for target in available:
        if target.region == region:
            mine.setdefault(target.concept.key, []).append(target)
    density_unit = max(len(text), 1) / 10_000
    picked: list[tuple[float, int, Choice]] = []
    linked: dict[str, float] = {}
    parent_hits: dict[str, int] = {}
    for concept in CONCEPTS:  # parents come before their sub-concepts
        if concept.key not in mine:
            continue
        hits, named = _hits(concept.terms, text), _in_name(concept.terms, name)
        if concept.parent is None:
            sim = sims.get(concept.key, 0.0)
            floor = MIN_SIM_PRICE if concept.price else MIN_SIM
            themed = hits >= MIN_HITS and hits / density_unit >= MIN_DENSITY and sim >= floor
            if not (named or themed):
                continue
            score = min(1.0, sim + (NAME_BONUS if named else 0.0))
            why = "+".join(w for w, on in (("name", named), ("theme", themed)) if on) + f" hits={hits} sim={sim:.2f}"
            linked[concept.key] = score
            parent_hits[concept.key] = hits
            rank = 1
        else:
            if concept.parent not in linked:
                continue
            if not (named or (hits >= SUB_HITS and hits >= SUB_SHARE * parent_hits[concept.parent])):
                continue
            score, why, rank = linked[concept.parent], f"sub hits={hits}", 0  # specific before general
        if concept.table:
            year = _policy_year(name)
            targets_ = sorted(mine[concept.key], key=lambda t: (abs((t.year or 0) - year) if year else 0,
                                                                -(t.year or 0)))
            rows = targets_[0].rows
        else:
            rows = [row for t in mine[concept.key] for row in t.rows]
        picked.append((score, rank, Choice(concept.key, score, rows, why)))
    picked.sort(key=lambda p: (-p[0], p[1], p[2].concept))
    return [choice for _, _, choice in picked[:max_concepts]]


def row_scores(choices: list[Choice]) -> list[tuple[int, float]]:
    """``(statistic_id, score)`` rows: concepts in order with distinct scores, newest rows first.

    Concept scores are rounded to 0.001 and forced strictly decreasing; a row adds an offset below
    0.001 that shrinks with its position, so a reader sorting by score sees concept by concept.
    """

    out: dict[int, float] = {}
    previous = math.inf
    for choice in choices:
        base = min(round(choice.score, 3), round(previous - 0.001, 3))
        previous = base
        for position, (sid, _, _) in enumerate(choice.rows):
            if sid not in out:
                out[sid] = round(base + (100 - min(position, 99)) * 1e-6, 6)
    return sorted(out.items(), key=lambda item: (-item[1], item[0]))


# --------------------------------------------------------------------------- running it

EmbedFn = Callable[[list[str]], list[list[float]]]


def _name_sims(embed: EmbedFn, names: dict[int, str]) -> dict[int, dict[str, float]]:
    parents = [c for c in CONCEPTS if c.parent is None]
    ids = sorted(names)
    vectors = np.array(embed([c.phrase for c in parents] + [names[i] for i in ids]), dtype=np.float32)
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    sims = vectors[len(parents):] @ vectors[:len(parents)].T
    return {pid: {c.key: float(sims[i, j]) for j, c in enumerate(parents)} for i, pid in enumerate(ids)}


def plan(conn: psycopg.Connection, embed: EmbedFn, *, policy_ids: list[int] | None = None,
         keep: int = KEEP) -> dict[int, list[Choice]]:
    """Every policy's chosen concepts (no writes)."""

    from pipeline.relate import load_policies

    own, texts = load_policies(conn)
    with conn.cursor() as cursor:
        cursor.execute("SELECT id, name, region FROM policy ORDER BY id")
        policies = {pid: (name, region) for pid, name, region in cursor.fetchall()}
    todo = sorted(policies) if policy_ids is None else sorted(set(policy_ids) & set(policies))
    series_list, titles = load_series(conn)
    available = targets(series_list, titles, keep=keep)
    sims = _name_sims(embed, {pid: policies[pid][0] for pid in todo}) if todo and available else {}
    chosen: dict[int, list[Choice]] = {}
    for pid in todo:
        name, region = policies[pid]
        text = "\n".join(t for source in sorted(own.get(pid, ())) for t in texts.get(source, []))
        chosen[pid] = choose(name, region, text, available, sims.get(pid, {})) if available else []
    return chosen


def link_statistics(conn: psycopg.Connection, embed: EmbedFn, *, policy_ids: list[int] | None = None,
                    keep: int = KEEP, progress: bool = True, commit: bool = True) -> dict:
    """Refresh every policy's ``found_by='keyword'`` statistic links (or only ``policy_ids``').

    Idempotent: a re-run converges, removing links that no longer qualify; rows another linker or a
    person added (other ``found_by``) are never touched. Nothing in ``statistic`` is changed.
    """

    from pipeline.relate import _replace

    started = time.monotonic()
    chosen = plan(conn, embed, policy_ids=policy_ids, keep=keep)
    totals = {"added": 0, "updated": 0, "removed": 0}
    concepts: dict[str, int] = {}
    with conn.cursor() as cursor:
        for pid, choices in chosen.items():
            for key, value in _replace(cursor, "policy_statistic", "statistic_id", pid, row_scores(choices),
                                       found_by="keyword").items():
                totals[key] += value
            for choice in choices:
                concepts[choice.concept] = concepts.get(choice.concept, 0) + 1
            if progress and choices:
                print(f"link-statistics: policy {pid}: " + "; ".join(f"{c.concept} ({c.why})" for c in choices),
                      file=sys.stderr, flush=True)
    if commit:
        conn.commit()
    linked = [pid for pid, choices in chosen.items() if choices]
    return {"policies": len(chosen), "linked_policies": len(linked),
            "rows": sum(len(row_scores(chosen[pid])) for pid in linked),
            "concepts": dict(sorted(concepts.items(), key=lambda kv: (-kv[1], kv[0]))),
            "seconds": round(time.monotonic() - started, 1), **totals}
