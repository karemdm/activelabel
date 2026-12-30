"""build-constraints.txt (#3837): the build tools of the wheel are pinned, so one commit builds one wheel."""

import tomllib
from pathlib import Path

from packaging.requirements import Requirement
from packaging.version import Version

ROOT = Path(__file__).resolve().parents[2]


def _pins() -> dict[str, str]:
    """Package name and version of every ``name==version`` line of the file."""
    lines = (ROOT / "build-constraints.txt").read_text(encoding="utf-8").splitlines()
    return dict(line.split("==") for line in lines if line and not line.startswith("#"))


def test_every_build_requirement_is_pinned_inside_its_range() -> None:
    """Each package of ``[build-system] requires`` has an exact version that its own range accepts."""
    requires = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["build-system"][
        "requires"
    ]
    pins = _pins()
    for text in requires:
        requirement = Requirement(text)
        assert requirement.name in pins, requirement.name
        assert Version(pins[requirement.name]) in requirement.specifier, requirement.name


def test_the_workflows_that_build_apply_the_constraints() -> None:
    """The release and the package job set PIP_CONSTRAINT, otherwise the pins would change nothing."""
    for name in ("release.yml", "ci.yml"):
        text = (ROOT / ".github" / "workflows" / name).read_text(encoding="utf-8")
        assert "PIP_CONSTRAINT: ${{ github.workspace }}/build-constraints.txt" in text, name
