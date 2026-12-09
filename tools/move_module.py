"""Move modules or packages of ``src/activelabel`` and rewrite everything that points at them.

Usage (from the repository root)::

    python tools/move_module.py [--doc PACKAGE=TEXT ...] [--docs] OLD=NEW [OLD=NEW ...]

``OLD`` and ``NEW`` are dotted names relative to ``activelabel`` (``errors=core.errors``); a name may be a
module or a whole package. For every pair the tool

* runs ``git mv`` on the source file (or folder) and on its mirror tests (``test_<name>.py`` and
  ``test_<name>_*.py``, or the whole mirror folder), creating the new packages with a docstring-only
  ``__init__.py`` (``--doc``);
* rewrites, in ``src``, ``tests``, ``.github`` and ``pyproject.toml``, the dotted names
  (``activelabel.old``, including ``:mod:`` roles and ``monkeypatch.setattr`` strings), the
  ``from activelabel[.pkg] import old`` statements (an alias keeps the old local name when the file name
  changes) and the path strings (``src/activelabel/old.py``, ``tests/activelabel/test_old.py``);
* with ``--docs`` also rewrites the Markdown files.

Nothing is left behind at the old path (no shims). The tool formats the Python files it touched with ruff
(import order and layout); run the tests of what moved afterwards.
"""

import argparse
import ast
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "src" / "activelabel"
TESTS = ROOT / "tests" / "activelabel"
CODE_SUFFIXES = {".py", ".toml", ".yml", ".yaml", ".mjs", ".js", ".cfg", ".sh"}


def _git(*args: str) -> None:
    """Run a git command in the repository.

    Args:
        *args: the arguments after ``git``.
    """
    subprocess.run(["git", *args], cwd=ROOT, check=True)


def _source_path(name: str) -> Path:
    """The file or folder of a dotted name under ``src/activelabel``.

    Args:
        name: dotted name relative to ``activelabel``.

    Returns:
        The package folder if there is one, else the module file.
    """
    folder = SOURCE.joinpath(*name.split("."))
    return folder if folder.is_dir() else folder.with_suffix(".py")


def _ensure_package(folder: Path, root: Path, docs: dict[str, str]) -> None:
    """Create the missing packages between ``root`` and ``folder``.

    Args:
        folder: the folder that must exist (a package under ``src``).
        root: ``src/activelabel`` or ``tests/activelabel``: the first folder that is never created here.
        docs: docstring text per dotted package name, for the new ``__init__.py`` files under ``src``.
    """
    for parent in [folder, *folder.parents]:
        if parent == root or root not in parent.parents:
            continue
        if root == SOURCE and not (parent / "__init__.py").exists():
            dotted = ".".join(parent.relative_to(SOURCE).parts)
            if dotted not in docs:
                sys.exit(f"new package {dotted}: give its docstring with --doc {dotted}=TEXT")
            parent.mkdir(parents=True, exist_ok=True)
            (parent / "__init__.py").write_text(f'"""{docs[dotted]}"""\n', encoding="utf-8")
            _git("add", str(parent / "__init__.py"))
        else:
            parent.mkdir(parents=True, exist_ok=True)


def _move(old: Path, new: Path) -> None:
    """Run ``git mv``, also when the new folder has the name of the old file.

    Args:
        old: the existing path.
        new: where it goes.
    """
    new.parent.mkdir(parents=True, exist_ok=True)
    if new.parent.name == old.stem and new.parent.parent == old.parent:  # labels.py -> labels/model.py
        side = old.with_name(f"{old.stem}__moving{old.suffix}")
        _git("mv", str(old), str(side))
        old = side
    _git("mv", str(old), str(new))


def move_files(pairs: list[tuple[str, str]], docs: dict[str, str]) -> None:
    """Move the sources and the mirror tests of every pair.

    Args:
        pairs: (old, new) dotted names.
        docs: docstring text per new package.
    """
    for old, new in pairs:
        source = _source_path(old)
        if not source.exists():
            sys.exit(f"{old}: not found")
        target = SOURCE.joinpath(*new.split("."))
        target = target if source.is_dir() else target.with_suffix(".py")
        was_package = source.is_dir()
        _ensure_package(target.parent, SOURCE, docs)
        _move(source, target)
        old_parts, new_parts = old.split("."), new.split(".")
        if was_package:
            old_tests = TESTS.joinpath(*old_parts)
            if old_tests.is_dir():
                _ensure_package(TESTS.joinpath(*new_parts).parent, TESTS, docs)
                _move(old_tests, TESTS.joinpath(*new_parts))
            continue
        old_folder, new_folder = TESTS.joinpath(*old_parts[:-1]), TESTS.joinpath(*new_parts[:-1])
        found = [
            old_folder / f"test_{old_parts[-1]}.py",
            *sorted(old_folder.glob(f"test_{old_parts[-1]}_*.py")),
        ]
        siblings = {path.stem for path in (SOURCE.joinpath(*old_parts[:-1])).glob("*.py")}
        for test in (
            path
            for path in found
            if path.is_file() and path.stem.removeprefix("test_") not in siblings - {old_parts[-1]}
        ):
            _ensure_package(new_folder, TESTS, docs)
            name = test.name.replace(f"test_{old_parts[-1]}", f"test_{new_parts[-1]}", 1)
            _move(test, new_folder / name)


def _build_dotted(pairs: list[tuple[str, str]]) -> tuple[re.Pattern[str], dict[str, str]]:
    """The pattern that finds ``activelabel.<old>`` and the old -> new table.

    Args:
        pairs: (old, new) dotted names.

    Returns:
        The compiled pattern (longest names first) and the table.
    """
    table = dict(pairs)
    names = "|".join(re.escape(name) for name in sorted(table, key=len, reverse=True))
    return re.compile(rf"(?<![\w.])activelabel\.({names})(?![\w])"), table


def rewrite_dotted(text: str, pattern: re.Pattern[str], table: dict[str, str]) -> str:
    """Replace ``activelabel.<old>`` by ``activelabel.<new>`` in a text.

    Args:
        text: the text.
        pattern: from :func:`_build_dotted`.
        table: old -> new names.

    Returns:
        The text with the dotted names rewritten (names that are already new are left as they are).
    """

    def replace(match: re.Match[str]) -> str:
        old = match.group(1)
        new = table[old]
        suffix = new[len(old) :] if new.startswith(old + ".") else None
        if suffix and text.startswith(suffix, match.end()):
            return match.group(0)
        return f"activelabel.{new}"

    return pattern.sub(replace, text)


def rewrite_paths(text: str, pairs: list[tuple[str, str]]) -> str:
    """Replace the path strings of moved modules (``src/activelabel/old.py``, tests included).

    Args:
        text: the text.
        pairs: (old, new) dotted names.

    Returns:
        The text with the paths rewritten.
    """
    for old, new in sorted(pairs, key=lambda pair: len(pair[0]), reverse=True):
        old_path, new_path = old.replace(".", "/"), new.replace(".", "/")
        old_dir, _, old_leaf = old_path.rpartition("/")
        new_dir, _, new_leaf = new_path.rpartition("/")
        text = re.sub(
            rf"(?<![\w/.])((?:src/)?activelabel/){re.escape(old_path)}(?=\.py\b|/)",
            lambda m, n=new_path: f"{m.group(1)}{n}",
            text,
        )
        prefix = f"{old_dir}/" if old_dir else ""
        text = re.sub(
            rf"(?<![\w/.])(tests/activelabel/){re.escape(prefix)}test_{re.escape(old_leaf)}(?=\.py\b|_)",
            lambda m, d=new_dir, leaf=new_leaf: f"{m.group(1)}{d + '/' if d else ''}test_{leaf}",
            text,
        )
    return text


def rewrite_from_imports(text: str, pairs: list[tuple[str, str]]) -> str:
    """Rewrite ``from activelabel.pkg import old`` statements whose imported name is a moved module.

    Args:
        text: the Python source.
        pairs: (old, new) dotted names.

    Returns:
        The source with each such statement split into one that keeps the other names and one per
        moved module (``from <new parent> import <leaf> [as <old leaf>]``).
    """
    table = dict(pairs)
    lines = text.splitlines(keepends=True)
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return text
    nodes = [
        n
        for n in ast.walk(tree)
        if isinstance(n, ast.ImportFrom)
        and n.level == 0
        and n.module
        and n.module.split(".")[0] == "activelabel"
    ]
    for node in sorted(nodes, key=lambda n: n.lineno, reverse=True):
        parent = (node.module or "").removeprefix("activelabel").lstrip(".")
        moved = [a for a in node.names if (f"{parent}.{a.name}" if parent else a.name) in table]
        if not moved:
            continue
        kept = [a for a in node.names if a not in moved]
        indent = " " * node.col_offset
        out: list[str] = []
        if kept:
            names = ", ".join(a.name + (f" as {a.asname}" if a.asname else "") for a in kept)
            out.append(f"{indent}from {node.module} import {names}\n")
        for alias in moved:
            new = table[f"{parent}.{alias.name}" if parent else alias.name]
            new_parent, _, leaf = new.rpartition(".")
            local = alias.asname or alias.name
            suffix = f" as {local}" if local != leaf else ""
            module = f"activelabel.{new_parent}" if new_parent else "activelabel"
            out.append(f"{indent}from {module} import {leaf}{suffix}\n")
        lines[node.lineno - 1 : node.end_lineno] = out
    return "".join(lines)


def _files(markdown: bool) -> list[Path]:
    """Every file the rewrite looks at.

    Args:
        markdown: include the Markdown files of the repository.

    Returns:
        The paths.
    """
    found = [ROOT / "pyproject.toml"]
    for folder in ("src", "tests", ".github"):
        found += [
            p
            for p in (ROOT / folder).rglob("*")
            if p.is_file()
            and p.suffix in CODE_SUFFIXES
            and "node_modules" not in p.parts
            and "__pycache__" not in p.parts
            and p.name != "test_move_module.py"
        ]
    if markdown:
        found += list(ROOT.glob("*.md")) + list((ROOT / "docs").rglob("*.md"))
    return [p for p in found if p.is_file()]


def rewrite_files(pairs: list[tuple[str, str]], markdown: bool) -> list[Path]:
    """Rewrite the dotted names, paths and ``from`` imports in the repository.

    Args:
        pairs: (old, new) dotted names.
        markdown: also rewrite the Markdown files.

    Returns:
        The Python files that changed (for the formatter).
    """
    pattern, table = _build_dotted(pairs)
    changed: list[Path] = []
    for path in _files(markdown):
        before = path.read_bytes().decode("utf-8")
        after = rewrite_paths(rewrite_dotted(before, pattern, table), pairs)
        if path.suffix == ".py":
            after = rewrite_from_imports(after, pairs)
        if after != before:
            path.write_bytes(after.encode("utf-8"))
            if path.suffix == ".py":
                changed.append(path)
    return changed


def warn_leftovers(pairs: list[tuple[str, str]]) -> None:
    """Print what a text rewrite cannot settle: code inside strings and paths built from ``__file__``.

    Args:
        pairs: (old, new) dotted names.
    """
    names = "|".join(re.escape(old.rpartition(".")[2]) for old, _ in pairs)
    in_string = re.compile(rf"from activelabel(?:\.\w+)* import .*\b({names})\b")
    for path in _files(markdown=False):
        if path.suffix != ".py":
            continue
        text = path.read_text(encoding="utf-8")
        relative = path.relative_to(ROOT).as_posix()
        for number, line in enumerate(text.splitlines(), 1):
            if line.strip().startswith(("from ", "import ")):
                continue
            if in_string.search(line):
                print(f"CHECK {relative}:{number}: import inside a string: {line.strip()}")
        moved = any(
            f"/{new.replace('.', '/')}" in relative or f"test_{new.rpartition('.')[2]}" in relative
            for _, new in pairs
        )
        if moved and re.search(r"__file__|\.parents\[", text):
            print(f"CHECK {relative}: builds a path from __file__ or parents[]; the folder depth changed")


def main(argv: list[str]) -> int:
    """Move the modules and rewrite the references.

    Args:
        argv: the command line (see the module docstring).

    Returns:
        The exit code.
    """
    parser = argparse.ArgumentParser(description="Move modules and rewrite their references.")
    parser.add_argument("pairs", nargs="+", help="OLD=NEW dotted names relative to activelabel")
    parser.add_argument("--doc", action="append", default=[], help="PACKAGE=docstring of a new package")
    parser.add_argument("--docs", action="store_true", help="also rewrite the Markdown files")
    args = parser.parse_args(argv)
    pairs = [(old, new) for old, new in (item.split("=", 1) for item in args.pairs)]
    docs = dict(item.split("=", 1) for item in args.doc)
    move_files(pairs, docs)
    changed = rewrite_files(pairs, args.docs)
    files = [str(p) for p in changed]
    if files:
        subprocess.run(
            [sys.executable, "-m", "ruff", "check", "--fix", "--select", "I", "-q", *files], cwd=ROOT
        )
        subprocess.run([sys.executable, "-m", "ruff", "format", "-q", *files], cwd=ROOT)
    print(f"moved {len(pairs)} module(s); rewrote {len(changed)} Python file(s)")
    warn_leftovers(pairs)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
