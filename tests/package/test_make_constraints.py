"""The generator of requirements-constraints.txt (tests/package/make_constraints.py), #894."""

import importlib.util
from pathlib import Path

import pytest
from packaging.requirements import Requirement

_SPEC = importlib.util.spec_from_file_location(
    "make_constraints", Path(__file__).with_name("make_constraints.py")
)
assert _SPEC is not None and _SPEC.loader is not None
make_constraints = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(make_constraints)

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize("name", ["Pillow", "python_multipart", "ruamel.yaml", "opencv-python-headless"])
def test_names_are_compared_the_way_pip_does(name: str) -> None:
    assert make_constraints.normalise(name) == name.lower().replace("_", "-").replace(".", "-")


def test_a_requirement_with_a_marker_counts_only_when_the_marker_holds() -> None:
    always = Requirement("fastapi>=0.115")
    extra = Requirement('fiftyone>=1.22; extra == "fiftyone"')
    never = Requirement('thing; python_version < "3"')
    assert make_constraints.applies(always, ())
    assert make_constraints.applies(extra, ("fiftyone",))
    assert not make_constraints.applies(extra, ("dev",))
    assert not make_constraints.applies(never, ("dev",))


def test_the_lines_of_the_installed_environment_are_sorted_exact_pins_without_the_application() -> None:
    lines = make_constraints.constraints()
    names = [line.split("==")[0] for line in lines]
    assert names == sorted(names) and len(set(names)) == len(names)
    assert all("==" in line and " " not in line for line in lines)
    assert "activelabel" not in names
    assert {"fastapi", "pydantic", "numpy", "fiftyone", "pytest"} <= set(names)


def test_the_committed_file_pins_the_core_dependencies() -> None:
    text = (ROOT / "requirements-constraints.txt").read_text(encoding="utf-8")
    pinned = {line.split("==")[0] for line in text.splitlines() if line and not line.startswith("#")}
    assert {
        "fastapi",
        "uvicorn",
        "pydantic",
        "numpy",
        "pillow",
        "opencv-python-headless",
        "fiftyone",
    } <= pinned
    assert text.startswith("# The tested versions")
