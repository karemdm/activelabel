"""The rewrite rules of ``tools/move_module.py`` (the script that moves modules into packages)."""

import importlib.util
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "tools" / "move_module.py"
spec = importlib.util.spec_from_file_location("move_module", SCRIPT)
assert spec and spec.loader
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)

PAIRS = [("errors", "core.errors"), ("labels", "labels.model"), ("training.runner", "training.runs.runner")]


def _dotted(text):
    pattern, table = tool._build_dotted(PAIRS)
    return tool.rewrite_dotted(text, pattern, table)


def test_dotted_names_are_rewritten_with_their_submodule_text():
    text = ':mod:`activelabel.errors` and monkeypatch.setattr("activelabel.training.runner.X", 1)'
    assert _dotted(text) == (
        ':mod:`activelabel.core.errors` and monkeypatch.setattr("activelabel.training.runs.runner.X", 1)'
    )


def test_a_longer_name_is_not_cut_and_new_names_stay():
    assert _dotted("activelabel.errors_extra activelabel.labels.model") == (
        "activelabel.errors_extra activelabel.labels.model"
    )
    assert _dotted("from activelabel.labels import AnnotationSet") == (
        "from activelabel.labels.model import AnnotationSet"
    )


def test_from_import_of_a_moved_module_keeps_the_local_name():
    source = "if True:\n    from activelabel import __version__, errors, labels\n"
    result = tool.rewrite_from_imports(source, PAIRS)
    assert result == (
        "if True:\n    from activelabel import __version__\n"
        "    from activelabel.core import errors\n    from activelabel.labels import model as labels\n"
    )


def test_path_strings_follow_the_source_and_the_mirror_test():
    text = (
        "src/activelabel/errors.py tests/activelabel/test_errors.py "
        "tests/activelabel/training/test_runner_extra.py"
    )
    assert tool.rewrite_paths(text, PAIRS) == (
        "src/activelabel/core/errors.py tests/activelabel/core/test_errors.py "
        "tests/activelabel/training/runs/test_runner_extra.py"
    )
