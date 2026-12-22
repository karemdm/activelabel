"""Every public function and method of ``src/activelabel`` has a docstring with ``Args:`` and ``Returns:``.

``Args:`` is required when the function takes a parameter besides ``self``/``cls``, ``Returns:`` when it
returns a value (a property too). A name that starts with an underscore is private and may have a short one.
"""

import ast
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2] / "src" / "activelabel"
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)


def _returns_a_value(function: ast.AST) -> bool:
    for node in ast.walk(function):
        if isinstance(node, ast.Return) and node.value is not None:
            if not (isinstance(node.value, ast.Constant) and node.value.value is None):
                return True
    return False


def _parameters(function: ast.FunctionDef | ast.AsyncFunctionDef) -> list[str]:
    arguments = function.args
    names = [a.arg for a in [*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs]]
    names += [a.arg for a in (arguments.vararg, arguments.kwarg) if a is not None]
    return [name for name in names if name not in ("self", "cls")]


def _problems(function: ast.FunctionDef | ast.AsyncFunctionDef) -> list[str]:
    doc = ast.get_docstring(function)
    if not doc:
        return ["no docstring"]
    found = []
    if _parameters(function) and "Args:" not in doc:
        found.append("no Args")
    if _returns_a_value(function) and "Returns:" not in doc:
        found.append("no Returns")
    return found


def _public_functions(tree: ast.AST) -> list[ast.FunctionDef | ast.AsyncFunctionDef]:
    found = []
    for node in ast.walk(tree):
        if isinstance(node, FUNCTIONS) and not node.name.startswith("_"):
            found.append(node)
    return found


def test_every_public_function_documents_its_arguments_and_what_it_returns() -> None:
    bad = []
    for path in sorted(SOURCE.rglob("*.py")):
        if "static" in path.parts:
            continue
        relative = path.relative_to(SOURCE).as_posix()
        for function in _public_functions(ast.parse(path.read_text(encoding="utf-8"))):
            bad += [f"{relative}:{function.name} ({problem})" for problem in _problems(function)]
    assert bad == []


def test_the_rule_sees_a_missing_returns() -> None:
    tree = ast.parse('def f():\n    """Text."""\n    return 1\n\ndef g(x):\n    """Text."""\n')
    assert [_problems(f) for f in _public_functions(tree)] == [["no Returns"], ["no Args"]]
