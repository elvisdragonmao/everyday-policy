from crawler.clean import enumerated_markdown


def test_plain_text_passes_through():
    assert enumerated_markdown("推動新竹先導公車試辦計畫。") == "推動新竹先導公車試辦計畫。"


def test_full_width_space_becomes_paragraph_break():
    assert enumerated_markdown("第一段　第二段") == "第一段\n\n第二段"


def test_cjk_enumerations_start_new_paragraphs():
    md = enumerated_markdown("一、前言說明　二、措施內容")
    assert md == "一、前言說明\n\n二、措施內容"


def test_subitems_and_bullets_become_list_lines():
    md = enumerated_markdown("（一）安心生養■推動育兒津貼●擴大公托")
    assert md == "（一）安心生養\n\n- 推動育兒津貼\n\n- 擴大公托"


def test_empty():
    assert enumerated_markdown("") == ""
