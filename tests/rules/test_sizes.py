"""No very long module and no very long function.

The aim is about 600 lines for a module and about 80 for a function; the limits below are the tolerance, a
guide rather than an exact count (cohesive code is not split to reach a number). A module has at most
``MAX_MODULE_LINES`` lines and a function or method at most ``MAX_FUNCTION_LINES`` (from its ``def`` line to
its last line). Longer code is split along its responsibilities: a module into a package, a function into
helpers.

``LONG_MODULES`` and ``LONG_FUNCTIONS`` list today's offenders by file name (``errors.py``, not the folder, so
the lists survive the move of a module into a package) and, for a function, ``Class.method`` or ``function``:
``file.py:Class.method``. They may only shrink: a new offender fails the test, and so does an entry that is
back under the limit or no longer exists, so remove an entry in the same change that splits the code.
"""

import ast
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2] / "src" / "activelabel"
MAX_MODULE_LINES = 800
MAX_FUNCTION_LINES = 120
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)

LONG_MODULES: set[str] = {
    "__init__.py",
    "annotate_api.py",
    "catalog.py",
    "classification.py",
    "cvat_remote.py",
    "datasets.py",
    "detection.py",
    "engine.py",
    "environment.py",
    "fiftyone_bridge.py",
    "options.py",
    "own_model.py",
    "own_models.py",
    "predict.py",
    "runner.py",
    "segmentation.py",
    "training_api.py",
    "yolo.py",
}

LONG_FUNCTIONS: set[str] = {
    "classification.py:train",
    "datasets.py:plan_split",
    "detection.py:train",
    "engine.py:apply_plan",
    "engine.py:make_plan",
    "images_api.py:list_images",
    "importer.py:apply",
    "predict.py:predict",
    "regression.py:train",
    "runner.py:TrainingRunner._run_children",
    "runner.py:build_spec",
    "segmentation.py:train",
}


def _long_modules() -> set[str]:
    return {
        path.name
        for path in SOURCE.rglob("*.py")
        if len(path.read_text(encoding="utf-8").splitlines()) > MAX_MODULE_LINES
    }


def _walk(node: ast.AST, scope: list[str], found: set[str], file: str) -> None:
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (*FUNCTIONS, ast.ClassDef)):
            name = ".".join([*scope, child.name])
            if (
                isinstance(child, FUNCTIONS)
                and (child.end_lineno or 0) - child.lineno + 1 > MAX_FUNCTION_LINES
            ):
                found.add(f"{file}:{name}")
            _walk(child, [*scope, child.name], found, file)
        else:
            _walk(child, scope, found, file)


def _long_functions() -> set[str]:
    found: set[str] = set()
    for path in sorted(SOURCE.rglob("*.py")):
        _walk(ast.parse(path.read_text(encoding="utf-8")), [], found, path.name)
    return found


def test_no_new_long_modules():
    new = sorted(_long_modules() - LONG_MODULES)
    assert not new, f"more than {MAX_MODULE_LINES} lines: split the module into a package: {new}"


def test_long_modules_list_has_no_stale_entries():
    stale = sorted(LONG_MODULES - _long_modules())
    assert not stale, f"now under the limit or gone: remove from LONG_MODULES: {stale}"


def test_no_new_long_functions():
    new = sorted(_long_functions() - LONG_FUNCTIONS)
    assert not new, f"more than {MAX_FUNCTION_LINES} lines: split the function into helpers: {new}"


def test_long_functions_list_has_no_stale_entries():
    stale = sorted(LONG_FUNCTIONS - _long_functions())
    assert not stale, f"now under the limit or gone: remove from LONG_FUNCTIONS: {stale}"
