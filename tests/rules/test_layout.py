"""Every module with code has a mirror test file.

The rule: ``src/activelabel/<folders>/x.py`` is tested by ``tests/activelabel/<folders>/test_x.py``. A module
that only has a docstring, imports or ``__all__`` (this includes most ``__init__.py`` files) needs no mirror.
Several tests may live in the mirror file; a test of a module that spans other files stays in the file of the
module it is about.

``BASELINE`` lists today's modules without a mirror, as paths relative to ``src/activelabel``. It may
only shrink: a new module without a mirror fails the test, and so does an entry that is fixed (the mirror
exists, or the module was removed or has no code), so remove an entry in the same change that adds the
test file.

The reverse holds too: every ``tests/activelabel/<folders>/test_<name>.py`` has a module
``src/activelabel/<folders>/<module>.py`` whose name is ``<name>`` or a prefix of it
(``test_runner_roundtrip`` is about ``runner``), so whoever changes a module finds all its tests.
``TRANSVERSAL`` lists the test files that cut across modules on purpose, each with the reason; it may only
shrink too.
"""

import ast
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "src" / "activelabel"
TESTS = ROOT / "tests" / "activelabel"

BASELINE: set[str] = set()  # every module has its mirror test; keep it empty


TRANSVERSAL: dict[str, str] = {
    "annotate/fiftyone_roundtrip/test_roundtrip_edits.py": "round trip through a real FiftyOne session",
    "annotate/fiftyone_roundtrip/test_roundtrip_moves.py": "round trip through a real FiftyOne session",
    "annotate/fiftyone_roundtrip/test_roundtrip_send.py": "round trip through a real FiftyOne session",
    "i18n/test_dynamic_keys.py": "texts of the interface: no module of its own",
    "i18n/test_error_texts.py": "texts of the interface: no module of its own",
    "i18n/test_glossary.py": "texts of the interface: no module of its own",
    "i18n/test_keys_used.py": "texts of the interface: no module of its own",
    "i18n/test_next_step.py": "texts of the interface: no module of its own",
    "i18n/test_no_duplicate_keys.py": "texts of the interface: no module of its own",
    "i18n/test_no_foreign_words.py": "texts of the interface: no module of its own",
    "i18n/test_removal_wording.py": "texts of the interface: no module of its own",
    "i18n/test_us_spelling.py": "texts of the interface: no module of its own",
    "i18n/test_wording.py": "texts of the interface: no module of its own",
    "i18n/test_quotes.py": "texts of the interface: no module of its own",
    "i18n/test_plural_forms.py": "texts of the interface: no module of its own",
    "importing/test_import_links.py": "import through the API: links of images, manifest and origin together",
    "sync/test_cvat_live.py": "needs a real CVAT server",
    "training/workers/test_docstrings.py": "rule over every worker module",
    "training/workers/test_exif_orientation.py": "the same check on the classification and detection workers",
    "training/workers/test_metrics_validation.py": "metric formulas of several workers against hand values",
    "web/api/model/test_start_races.py": "start against delete: one race over several routes",
    "web/test_client_stubs.py": "style and script files of the interface",
    "web/test_contrast.py": "style files of the interface",
    "web/test_frontend_helpers.py": "reading helpers of the front-end tests",
    "web/test_language_switch.py": "every screen of the interface",
    "web/test_visual_system.py": "style files of the interface",
    "workspace/test_package_roundtrip.py": "export then import of a whole project",
}


def _has_code(path: Path) -> bool:
    for node in ast.parse(path.read_text(encoding="utf-8")).body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            continue
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):  # docstring
            continue
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and "__all__" in ast.unparse(node):
            continue
        return True
    return False


def _mirror(path: Path) -> Path:
    relative = path.relative_to(SOURCE)
    return TESTS / relative.parent / f"test_{relative.name}"


def _without_mirror() -> set[str]:
    return {
        path.relative_to(SOURCE).as_posix()
        for path in sorted(SOURCE.rglob("*.py"))
        if _has_code(path) and not _mirror(path).exists()
    }


def test_every_module_with_code_has_a_mirror_test():
    new = sorted(_without_mirror() - BASELINE)
    assert not new, f"add tests/activelabel/<folders>/test_<name>.py for: {new}"


def test_baseline_has_no_stale_entries():
    stale = sorted(BASELINE - _without_mirror())
    assert not stale, f"now covered or removed: remove from BASELINE: {stale}"


def _tests_without_module() -> set[str]:
    """Test files (relative to ``tests/activelabel``) that mirror no module of ``src/activelabel``."""
    found = set()
    for path in sorted(TESTS.rglob("test_*.py")):
        relative = path.relative_to(TESTS)
        folder = SOURCE / relative.parent
        name = relative.name.removeprefix("test_").removesuffix(".py")
        modules = [m.stem for m in folder.glob("*.py")] if folder.is_dir() else []
        if not any(name == m or name.startswith(f"{m}_") for m in modules):
            found.add(relative.as_posix())
    return found


def test_every_test_file_mirrors_a_module_or_is_listed_as_transversal():
    new = sorted(_tests_without_module() - TRANSVERSAL.keys())
    assert not new, (
        f"move the tests to the mirror of the module they exercise, or list them in TRANSVERSAL: {new}"
    )


def test_transversal_list_has_no_stale_entries():
    stale = sorted(TRANSVERSAL.keys() - _tests_without_module())
    assert not stale, f"now mirrors a module or is gone: remove from TRANSVERSAL: {stale}"
