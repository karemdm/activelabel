"""Write ``requirements-constraints.txt``: the versions of every package ``activelabel[dev]`` installs.

Usage, in an environment where ``pip install -e ".[dev]"`` has just run and the tests pass::

    python tests/package/make_constraints.py > requirements-constraints.txt

The list is read from the installed packages (their metadata), not resolved again, so it is exactly the
environment that was tested. ``pip install -e . -c requirements-constraints.txt`` then installs the same
versions. Only packages the application needs (and the tools of ``dev``) are listed, not what else the
environment holds.
"""

from __future__ import annotations

import re
import sys
from importlib import metadata

from packaging.markers import default_environment
from packaging.requirements import Requirement

PACKAGE = "activelabel"
EXTRAS = ("fiftyone", "dev")
HEADER = """\
# The tested versions of the dependencies of activelabel[dev] (the core, FiftyOne and the development tools).
# Install with: pip install -e . -c requirements-constraints.txt
# Regenerate (a new environment with pip install -e ".[dev]", tests passing) with:
#   python tests/package/make_constraints.py > requirements-constraints.txt
"""


def normalise(name: str) -> str:
    """The name of a distribution as pip compares it.

    Args:
        name: A distribution name, in any spelling.

    Returns:
        The lower case name with runs of ``-``, ``_`` and ``.`` made one ``-``.
    """
    return re.sub(r"[-_.]+", "-", name).lower()


def applies(requirement: Requirement, extras: tuple[str, ...]) -> bool:
    """Whether a requirement counts in this environment for the given extras.

    Args:
        requirement: One ``Requires-Dist`` line of a distribution.
        extras: The extras that were asked for (an empty tuple: none).

    Returns:
        True without a marker, or when the marker holds here for at least one of the extras.
    """
    if requirement.marker is None:
        return True
    environment = default_environment()
    return any(requirement.marker.evaluate({**environment, "extra": extra}) for extra in extras or ("",))


def collect(name: str, extras: tuple[str, ...], found: dict[str, str]) -> None:
    """Add a distribution and, below it, every distribution it needs, with their installed versions.

    Args:
        name: Distribution name.
        extras: Extras asked of it.
        found: The ``{normalised name: version}`` collected so far (changed).

    Raises:
        PackageNotFoundError: A needed package is not installed.
    """
    key = normalise(name)
    if key in found:
        return
    dist = metadata.distribution(name)
    found[key] = dist.version
    for line in dist.requires or []:
        requirement = Requirement(line)
        if applies(requirement, extras):
            collect(requirement.name, tuple(sorted(requirement.extras)), found)


def constraints() -> list[str]:
    """The ``name==version`` lines of the installed environment of the application.

    Returns:
        One line per package, sorted, without the application itself.
    """
    found: dict[str, str] = {}
    root = metadata.distribution(PACKAGE)
    for line in root.requires or []:
        requirement = Requirement(line)
        if applies(requirement, EXTRAS):
            collect(requirement.name, tuple(sorted(requirement.extras)), found)
    found.pop(PACKAGE, None)
    return [f"{key}=={found[key]}" for key in sorted(found)]


def main() -> int:
    """Print the file to the standard output, with LF line ends.

    Returns:
        The exit code.
    """
    text = HEADER + "\n".join(constraints()) + "\n"
    sys.stdout.buffer.write(text.encode("utf-8"))  # bytes, so the file keeps LF line ends on Windows too
    return 0


if __name__ == "__main__":
    sys.exit(main())
