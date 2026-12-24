"""Every module of the package imports.

Importing each module catches a moved, renamed or circular import before a user does. The training workers
run in the managed training environment and need torch: they are skipped where it is absent.
"""

import ast
import importlib
import importlib.util
import pkgutil
from pathlib import Path

import pytest

import activelabel


def _module_names() -> list[str]:
    return sorted(info.name for info in pkgutil.walk_packages(activelabel.__path__, prefix="activelabel."))


@pytest.mark.parametrize("name", _module_names())
def test_module_imports(name):
    if name.startswith("activelabel.training.workers.") and importlib.util.find_spec("torch") is None:
        # the workers run in the managed training environment and import torch at the top
        pytest.skip("torch is not installed in the app environment (the training workers need it)")
    if (
        name.startswith("activelabel.fiftyone_bridge.plugin.activelabel_review")
        and importlib.util.find_spec("fiftyone") is None
    ):
        pytest.skip("the plugin runs inside FiftyOne (the optional extra)")
    importlib.import_module(name)


def test_the_walk_finds_the_package():
    names = _module_names()
    assert len(names) > 50
    assert "activelabel.web.core.app" in names


SOURCE = Path(__file__).resolve().parents[2] / "src" / "activelabel"

#: (importing file under ``src/activelabel``, module imported from, private name) -> why. A symbol used by
#: another module is public (no ``_``, with a docstring); an internal one is not imported. May only shrink.
PRIVATE_IMPORTS: dict[tuple[str, str, str], str] = {}


def _private_imports() -> set[tuple[str, str, str]]:
    """Every ``from activelabel.x import _name`` in the package, anywhere in the code (functions included)."""
    found: set[tuple[str, str, str]] = set()
    for path in SOURCE.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ImportFrom) and (node.module or "").startswith("activelabel"):
                for alias in node.names:
                    if alias.name.startswith("_") and not alias.name.startswith("__"):
                        found.add((path.relative_to(SOURCE).as_posix(), node.module or "", alias.name))
    return found


def test_no_module_imports_a_private_name_of_another():
    new = sorted(_private_imports() - set(PRIVATE_IMPORTS))
    assert not new, (
        f"make the symbol public (drop the underscore, add a docstring) or stop importing it: {new}"
    )


def test_private_import_list_has_no_stale_entries():
    stale = sorted(set(PRIVATE_IMPORTS) - _private_imports())
    assert not stale, f"fixed or moved: remove from PRIVATE_IMPORTS: {stale}"


TESTS = Path(__file__).resolve().parents[1]
#: The job and image states live in ``core/constants.py``; no other module re-exports them for import.
STATE_NAMES = {
    "QUEUED",
    "RUNNING",
    "DONE",
    "FAILED",
    "CANCELLED",
    "FINISHED",
    "UNFINISHED",
    "ACTIVE",
    "EXCLUDED",
}


def test_the_job_and_image_states_are_imported_from_core_constants_only():
    """A state name comes from ``activelabel.core.constants``, not from the module that uses it (#2611)."""
    found = []
    for root in (SOURCE, TESTS):
        for path in sorted(root.rglob("*.py")):
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                if isinstance(node, ast.ImportFrom) and node.module != "activelabel.core.constants":
                    names = {alias.name for alias in node.names} & STATE_NAMES
                    if names and (node.module or "").startswith("activelabel"):
                        found.append(f"{path.relative_to(root.parent)}:{node.lineno} {sorted(names)}")
    assert found == []
