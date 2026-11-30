import pytest

from crawler.sources import base


@pytest.fixture(autouse=True)
def clean_registry():
    """Each test gets an empty registry and leaves the real one untouched."""
    saved = dict(base._REGISTRY)
    base._REGISTRY.clear()
    try:
        yield
    finally:
        base._REGISTRY.clear()
        base._REGISTRY.update(saved)


def test_register_and_get_round_trip():
    def run(conn, client, **opts):
        return {"ok": 1}

    base.register("demo", run)
    assert base.get("demo") is run
    assert base.get("missing") is None
    assert base.names() == ["demo"]


def test_source_decorator_registers_the_function():
    @base.source("deco")
    def run(conn, client, **opts):
        return {"ok": 1}

    assert base.get("deco") is run  # decorator returns the function unchanged
    assert run(None, None) == {"ok": 1}


def test_duplicate_name_raises():
    base.register("dup", lambda conn, client, **o: {})
    with pytest.raises(ValueError, match="already registered"):
        base.register("dup", lambda conn, client, **o: {})


def test_names_is_sorted():
    base.register("zeta", lambda conn, client, **o: {})
    base.register("alpha", lambda conn, client, **o: {})
    assert base.names() == ["alpha", "zeta"]
