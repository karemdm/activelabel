"""The names of the files and folders of the workspace are written once, by the module that owns them (#2610).

A name repeated as text in another module breaks silently when the file is renamed or moved: the copy reads
a file that is not there and falls back to its default. Every other module imports the constant (or calls
the function) of the owner.
"""

import ast
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2] / "src" / "activelabel"
#: Text of a file or folder name -> the module (under ``src/activelabel``) that owns it.
OWNED = {
    "project.json": "core/storage.py",
    "thumbs": "core/storage.py",
    "counter.json": "core/storage.py",
    "log.txt": "core/storage.py",
    "config.yaml": "core/storage.py",
    "spec.json": "core/storage.py",
    "results.json": "core/storage.py",
}
#: The workspace folder ``training`` is also a word elsewhere (a job kind, a phase): only a path is checked.
TRAINING_PATH = "workspace / "


def _docstrings(tree: ast.AST) -> set[int]:
    """The ids of the string nodes that are docstrings (a docstring may name a file).

    Args:
        tree: A parsed module.

    Returns:
        The ``id`` of each docstring node.
    """
    found = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Module | ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef):
            first = node.body[0] if node.body else None
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant):
                found.add(id(first.value))
    return found


def _copies() -> list[str]:
    """Each place outside its owner that writes the name of an owned file or folder as text.

    Returns:
        ``path:line name`` of each copy (the training workers run apart and are left out).
    """
    found = []
    for path in sorted(SOURCE.rglob("*.py")):
        relative = path.relative_to(SOURCE).as_posix()
        if "workers/" in relative:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        skip = _docstrings(tree)
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and id(node) not in skip and node.value in OWNED:
                if OWNED[node.value] != relative:
                    found.append(f"{relative}:{node.lineno} {node.value}")
    return found


def test_the_training_folder_of_the_workspace_is_named_once():
    """``workspace / "training"`` is written as ``workspace / TRAINING_DIR`` (the folder has one owner)."""
    found = []
    for path in sorted(SOURCE.rglob("*.py")):
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if TRAINING_PATH + '"training"' in line:
                found.append(f"{path.relative_to(SOURCE).as_posix()}:{number}")
    assert found == []


def test_no_module_repeats_the_name_of_a_file_or_folder_it_does_not_own():
    assert _copies() == []
