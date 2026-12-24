"""No test module defines the same name twice at its top level.

The second ``def`` replaces the first, so the first test (or helper) never runs and nobody notices: two tests
copied into the same file, or two files merged. Give each its own name, or delete the copy.
"""

import ast
from collections import Counter
from pathlib import Path

TESTS = Path(__file__).resolve().parents[1]
DEFINITIONS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)


def _repeated(source: str) -> list[str]:
    """The names defined more than once at the top level of ``source``."""
    names = Counter(node.name for node in ast.parse(source).body if isinstance(node, DEFINITIONS))
    return sorted(name for name, count in names.items() if count > 1)


def test_no_test_module_defines_a_name_twice() -> None:
    found = {
        path.relative_to(TESTS).as_posix(): repeated
        for path in sorted(TESTS.rglob("*.py"))
        if (repeated := _repeated(path.read_text(encoding="utf-8")))
    }
    assert not found, f"the second definition hides the first (rename one or delete the copy): {found}"


def test_the_rule_sees_a_repeated_name() -> None:
    assert _repeated("def test_a(): ...\n\ndef test_b(): ...\n\ndef test_a(): ...\n") == ["test_a"]
    assert _repeated("def test_a(): ...\n\nclass T:\n    def test_a(self): ...\n") == []
