"""Source registry: one uniform entry point per crawler source.

Historically ``run.py`` dispatched sources through a hand-grown if/elif chain, each branch inlining
its own fetch/load loop. As the crawler grows toward one module per government agency (see
``docs/crawler-architecture.md``), that switch does not scale. Under this contract a source registers
a single ``run(conn, client, **opts) -> counts`` callable; ``run.py`` looks the name up and calls it,
so adding a source is "write a module, register it" — no edit to the dispatcher.

Registration happens on import, so ``run.py`` imports each registry-based source module once to let
it self-register (these modules have no other import-time side effects). Legacy loaders not yet
ported keep their branch in ``run.py`` until they are migrated onto this contract (the planned
step after the first per-agency parser proves the shape).
"""

from __future__ import annotations

from typing import Callable

# A source's single entry point: run its whole fetch+load against an open connection and HTTP
# client, and return per-run counts (e.g. {"policies": 1, "sources": 2}) for the CLI output and log.
# Extra per-source options (such as ``file`` for file-based loaders) arrive as keyword arguments.
RunSource = Callable[..., dict[str, int]]

_REGISTRY: dict[str, RunSource] = {}


def register(name: str, run: RunSource) -> None:
    """Register ``run`` under ``name``. A duplicate name is a wiring mistake, so it raises."""

    if name in _REGISTRY:
        raise ValueError(f"source {name!r} is already registered")
    _REGISTRY[name] = run


def source(name: str) -> Callable[[RunSource], RunSource]:
    """Decorator form over a module-level ``run``: ``@base.source(\"nhi\")``."""

    def decorate(run: RunSource) -> RunSource:
        register(name, run)
        return run

    return decorate


def get(name: str) -> RunSource | None:
    """The run callable registered under ``name``, or None when nothing is registered for it."""

    return _REGISTRY.get(name)


def names() -> list[str]:
    """Every registered source name, sorted — for CLI help and the coverage report."""

    return sorted(_REGISTRY)
