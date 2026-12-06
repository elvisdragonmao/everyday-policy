"""Pure helpers of the link-tuning evals (no database)."""

from pipeline.relate_tuning import _auc, chapter_title, ministry


def test_chapter_title_reads_the_heading_and_drops_spaces():
    assert chapter_title("# 教育部112 年度施政計畫 \n\n教育部（以下簡稱本部）") == "教育部112年度施政計畫"
    assert chapter_title("no heading") == ""


def test_ministry_is_the_name_before_the_year():
    assert ministry("教育部112年度施政計畫") == "教育部"
    assert ministry("行政院人事行政總處105年度施政目標與重點") == "行政院人事行政總處"
    assert ministry("無年度") == "無年度"


def test_auc():
    assert _auc([0.9, 0.8, 0.1, 0.2], [True, True, False, False]) == 1.0
    assert _auc([0.5, 0.5], [True, False]) == 0.5
    assert _auc([0.1, 0.9], [True, False]) == 0.0
    assert _auc([0.1], [True]) is None
