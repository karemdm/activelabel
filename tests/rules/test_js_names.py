"""The interface's modules keep names that say what they hold (#1601).

A mechanical split once left numbered stages (``stage1``, ``fooStage2``), numbered temporaries
(``destructured1``) and untyped bags named ``fm`` that tsc reads as ``any``. Each function and object now
has a name for what it does, and each shared object a JSDoc typedef.

``BASELINE`` lists the modules, relative to ``static/js``, that still have such names. It may only shrink:
a new one fails, and so does an entry that no longer has them.
"""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
JS = ROOT / "src" / "activelabel" / "web" / "static" / "js"

BASELINE = {"pages/project_jobs.js", "shell/queue_indicator.js"}

MECHANICAL = re.compile(
    r"\b(?:stage\d+|\w+Stage\d+)\s*\("  # numbered stages
    r"|\bdestructured\d+\b"  # numbered temporaries
    r"|\bconst fm = \{"  # the bag of a split
    r"|\bfunction\s+\w+\s*\(\s*(?:fm|fx|nv)\b"  # a helper that takes it
)


def offenders() -> set[str]:
    """The modules whose code still has a mechanical name."""
    return {
        path.relative_to(JS).as_posix()
        for path in JS.rglob("*.js")
        if MECHANICAL.search(path.read_text(encoding="utf-8"))
    }


def test_no_new_mechanical_names() -> None:
    """No module outside the baseline has numbered stages, numbered temporaries or an ``fm`` bag."""
    assert sorted(offenders() - BASELINE) == []


def test_baseline_only_shrinks() -> None:
    """A module of the baseline that was cleaned leaves it."""
    assert sorted(BASELINE - offenders()) == []


def test_pattern_finds_the_names() -> None:
    """The pattern catches each kind of name, and not words that only look alike."""
    for text in (
        "stage1(fm);",
        "createStepperStage1(fm)",
        "const destructured2 = x;",
        "const fm = {  };",
        "function draw(fm, x) {",
    ):
        assert MECHANICAL.search(text), text
    for text in (
        "setStage(state, 'form')",
        "function draw(state) {",
        "const stageNow = 'form';",
        "stagedBox",
    ):
        assert not MECHANICAL.search(text), text
