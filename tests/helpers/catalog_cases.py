"""Shared builders of the tests of catalog."""

import ast
from pathlib import Path

from activelabel.training.catalog.registry import MODELS

#: Families listed in the catalogue that no worker trains yet (the API refuses them, the form hides them).
NOT_TRAINABLE: set[str] = set()


def _is_params(node: ast.expr) -> bool:
    """``p`` or ``spec["params"]``: where a worker keeps the hyperparameters."""
    if isinstance(node, ast.Name):
        return node.id == "p"
    return (
        isinstance(node, ast.Subscript)
        and isinstance(node.slice, ast.Constant)
        and node.slice.value == "params"
    )


#: Helpers of another worker that a worker calls with its spec (the regression worker builds and optimises its
#: network with the classification worker's functions, #619).
BORROWED = {"regression.py": ("classification.py", ("make_optimizer",))}


def _modules(script: Path) -> list[Path]:
    """A worker script and its own modules (``detection.py``, ``detection_data.py``)."""
    return [script, *sorted(script.parent.glob(f"{script.stem}_*.py"))]


def _reads(script: Path) -> tuple[set[str], set[str]]:
    """Keys a worker (and its own modules) reads from its hyperparameters, and from the run spec itself."""
    params: set[str] = set()
    spec: set[str] = set()
    roots: list[ast.AST] = [ast.parse(path.read_text(encoding="utf-8")) for path in _modules(script)]
    if script.name in BORROWED:
        other, names = BORROWED[script.name]
        for path in _modules(script.parent / other):
            borrowed = ast.parse(path.read_text(encoding="utf-8"))
            roots += [f for f in borrowed.body if isinstance(f, ast.FunctionDef) and f.name in names]
    for node in (n for root in roots for n in ast.walk(root)):
        if isinstance(node, ast.Subscript) and isinstance(node.slice, ast.Constant):
            key = node.slice.value
            if isinstance(key, str) and _is_params(node.value):
                params.add(key)
            elif isinstance(key, str) and isinstance(node.value, ast.Name) and node.value.id == "spec":
                spec.add(key)
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "get"
            and _is_params(node.func.value)
            and node.args
            and isinstance(node.args[0], ast.Constant)
        ):
            params.add(str(node.args[0].value))
    return params, spec


TRAINABLE = [m for m in MODELS if m.family not in NOT_TRAINABLE]
#: Options a worker still reads from older configurations although its models no longer declare them (#666).
LEGACY_READS = {"ultralytics": {"backbone_lr_factor"}}
