from crawler.html import extract_text

PAGE = b"""
<!doctype html>
<html>
  <head>
    <title>t</title>
    <style>.x{color:red}</style>
    <script>var a = 1;</script>
  </head>
  <body>
    <nav>  menu </nav>
    <p>\xe5\x85\x88\xe5\xb0\x8e\xe5\x85\xac\xe8\xbb\x8a</p>

    <p>   </p>
    <p>second   line</p>
  </body>
</html>
"""


def test_extract_text_drops_script_and_style():
    text = extract_text(PAGE)
    assert "var a" not in text
    assert "color:red" not in text


def test_extract_text_keeps_visible_text_and_collapses_blank_lines():
    text = extract_text(PAGE)
    lines = text.splitlines()
    assert "先導公車" in lines
    assert "second   line" in lines  # inner whitespace kept, only blank lines dropped
    assert "" not in lines
    assert lines == [line.strip() for line in lines]


def test_extract_text_accepts_str():
    assert "先導公車" in extract_text("<p>先導公車</p>")
