import pytest

from crawler.html import extract_text, select_content, text_of

PAGE = """
<!doctype html>
<html>
  <head><title>t</title><style>.x{color:red}</style><script>var a = 1;</script></head>
  <body>
    <nav>導覽選單 側欄</nav>
    <main id="content" class="accesskey_c">
      <h1>先導公車</h1>
      <style>.y{}</style>
      <script>var b = 2;</script>
      <p>試辦計畫擴大服務路線</p>
      <p>   </p>
      <p>second   line</p>
    </main>
    <footer>頁尾版權</footer>
  </body>
</html>
"""


def test_selector_scopes_to_the_content_container():
    text = extract_text(PAGE, selector="#content")
    lines = text.splitlines()
    assert "先導公車" in lines
    assert "試辦計畫擴大服務路線" in lines
    assert "second   line" in lines  # inner whitespace kept, blank lines dropped
    # include-only: nav/footer outside the container are not harvested
    assert "導覽選單 側欄" not in lines
    assert "頁尾版權" not in lines


def test_selector_drops_script_and_style_inside_the_container():
    text = extract_text(PAGE, selector="#content")
    assert "var b" not in text
    assert ".y{}" not in text


def test_missing_selector_raises():
    with pytest.raises(ValueError, match="matched nothing"):
        extract_text(PAGE, selector="#does-not-exist")


def test_fallback_without_selector_returns_body_text():
    text = extract_text(PAGE)
    assert "先導公車" in text
    assert "導覽選單 側欄" in text  # no container given → whole body, including chrome
    assert "var a" not in text  # script still dropped


def test_select_content_and_text_of_compose():
    node = select_content(PAGE, ".accesskey_c")
    assert "先導公車" in text_of(node)


def test_accepts_bytes():
    assert "先導公車" in extract_text("<main id=c><p>先導公車</p></main>".encode("utf-8"), selector="#c")
