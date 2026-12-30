"""Coverage floors per area (used by the "checks", "fiftyone" and "ui" CI jobs).

Usage::

    python tests/package/check_coverage_floors.py python coverage.xml
    python tests/package/check_coverage_floors.py fiftyone coverage.xml
    python tests/package/check_coverage_floors.py js lcov.info

The global gates (``fail_under`` in pyproject.toml, the ``--test-coverage-*`` flags of the
``test:js:coverage`` script) hide a package or a folder with almost no tests behind a high total. This
check gives every area its own floor, kept in ``coverage_floors.json`` next to this file:

- Python: an area is a package of ``src/activelabel`` (the first folder; ``(root)`` for the files beside
  them). Its value is the one ``coverage`` reports: covered lines plus covered branches over all lines
  plus branches.
- JavaScript: an area is a folder of ``static/js`` (two levels inside ``cv``, one elsewhere). Lines,
  branches and functions each have a floor.

A floor can only go up: when an area is above its floor by more than ``RAISE_AFTER`` points the check
says so, and a person raises the number in the same pull request that added the tests. An area with no
floor fails, so a new package or folder is never left out. Areas listed under ``elsewhere`` are measured
by another job (the FiftyOne one) and skipped here; the ``fiftyone`` floors, for that job, check only the
areas they name (that job runs the tests that need FiftyOne, so it does not measure the other packages).
"""

from __future__ import annotations

import json
import re
import sys
import xml.etree.ElementTree as ET  # noqa: S405 - the file is the output of our own coverage run
from pathlib import Path
from typing import Any

FLOORS = Path(__file__).with_name("coverage_floors.json")
RAISE_AFTER = 3.0  # points above a floor from which the check asks for a higher one
ROOT = "(root)"
JS_DEEP = {"cv"}  # folders of static/js split in one more level
METRICS = ("lines", "branches", "functions")
CONDITION = re.compile(r"\((\d+)/(\d+)\)")


def python_areas(report: Path) -> dict[str, float]:
    """The coverage of each package from a Cobertura report of ``coverage.py``.

    Args:
        report: path of ``coverage.xml`` (made with branch coverage).

    Returns:
        ``{area: percent}``, covered lines plus branches over all lines plus branches.
    """
    totals: dict[str, list[int]] = {}
    for node in ET.parse(report).getroot().iter("class"):  # noqa: S314
        name = str(node.get("filename", "")).replace("\\", "/")
        parts = name.removeprefix("src/").removeprefix("activelabel/").split("/")
        area = parts[0] if len(parts) > 1 else ROOT
        counts = totals.setdefault(area, [0, 0])
        for line in node.iter("line"):
            counts[1] += 1
            counts[0] += int(int(line.get("hits", "0")) > 0)
            found = CONDITION.search(line.get("condition-coverage", ""))
            if line.get("branch") == "true" and found:
                counts[0] += int(found.group(1))
                counts[1] += int(found.group(2))
    return {area: 100.0 * hit / total for area, (hit, total) in totals.items() if total}


def js_area(path: str) -> str:
    """The area of a script of ``static/js``.

    Args:
        path: path of the file, with ``static/js/`` somewhere in it.

    Returns:
        ``cv/images`` for ``.../static/js/cv/images/grid.js``, ``shell`` for a file of ``shell``, ``(root)``
        for a file directly in ``static/js``.
    """
    parts = path.replace("\\", "/").split("static/js/", 1)[-1].split("/")
    if len(parts) == 1:
        return ROOT
    return "/".join(parts[:2]) if parts[0] in JS_DEEP and len(parts) > 2 else parts[0]


def js_areas(report: Path) -> dict[str, dict[str, float]]:
    """The coverage of each folder of the scripts from an lcov report of ``node --test``.

    Args:
        report: path of the lcov file.

    Returns:
        ``{area: {"lines": percent, "branches": percent, "functions": percent}}``.
    """
    sums: dict[str, dict[str, list[int]]] = {}
    current: dict[str, list[int]] = {}
    keys = {"LF": ("lines", 1), "LH": ("lines", 0), "BRF": ("branches", 1), "BRH": ("branches", 0),
            "FNF": ("functions", 1), "FNH": ("functions", 0)}  # fmt: skip
    for raw in report.read_text(encoding="utf-8").splitlines():
        tag, _, value = raw.partition(":")
        if tag == "SF":
            current = sums.setdefault(js_area(value), {m: [0, 0] for m in METRICS})
        elif tag in keys and value.isdigit():
            metric, slot = keys[tag]
            current[metric][slot] += int(value)
    return {
        area: {m: (100.0 * hit / total if total else 100.0) for m, (hit, total) in found.items()}
        for area, found in sums.items()
    }


def check_python(measured: dict[str, float], floors: dict[str, Any]) -> tuple[list[str], list[str]]:
    """Compare the Python areas with their floors.

    Args:
        measured: ``{area: percent}`` from :func:`python_areas`.
        floors: the ``python`` or ``fiftyone`` part of the floors file (``floors``, and ``elsewhere``
            or ``only``).

    Returns:
        The failures and the areas that could have a higher floor.
    """
    failures: list[str] = []
    raise_to: list[str] = []
    for area, value in sorted(measured.items()):
        if area in floors.get("elsewhere", []) or (floors.get("only") and area not in floors["floors"]):
            continue
        floor = floors["floors"].get(area)
        if floor is None:
            failures.append(f"{area}: {value:.1f}% and no floor (add it to coverage_floors.json)")
        elif value < floor:
            failures.append(f"{area}: {value:.1f}% is under its floor of {floor}%")
        elif value >= floor + RAISE_AFTER:
            raise_to.append(f"{area}: {value:.1f}% (floor {floor}%): raise it to {int(value)}")
    for area in floors["floors"]:
        if area not in measured:
            failures.append(f"{area}: has a floor but is not in the report (renamed or removed?)")
    return failures, raise_to


def check_js(
    measured: dict[str, dict[str, float]], floors: dict[str, dict[str, int]]
) -> tuple[list[str], list[str]]:
    """Compare the folders of the scripts with their floors.

    Args:
        measured: from :func:`js_areas`.
        floors: ``{area: {"lines": n, "branches": n, "functions": n}}``.

    Returns:
        The failures and the folders that could have a higher floor.
    """
    failures: list[str] = []
    raise_to: list[str] = []
    for area, values in sorted(measured.items()):
        floor = floors.get(area)
        if floor is None:
            failures.append(f"{area}: no floor (add it to coverage_floors.json)")
            continue
        for metric in METRICS:
            if values[metric] < floor[metric]:
                failures.append(
                    f"{area}: {metric} {values[metric]:.1f}% is under its floor of {floor[metric]}%"
                )
            elif values[metric] >= floor[metric] + RAISE_AFTER:
                raise_to.append(f"{area}: {metric} {values[metric]:.1f}% (floor {floor[metric]}%)")
    failures += [f"{area}: has a floor but is not in the report" for area in floors if area not in measured]
    return failures, raise_to


def main(argv: list[str]) -> int:
    """Check one report against the floors file.

    Args:
        argv: ``["python" or "fiftyone", "coverage.xml"]`` or ``["js", "lcov.info"]``.

    Returns:
        0 when every area is at or above its floor, 1 otherwise.
    """
    if len(argv) != 2 or argv[0] not in ("python", "fiftyone", "js"):
        print(__doc__)
        return 2
    kind, report = argv[0], Path(argv[1])
    floors = json.loads(FLOORS.read_text(encoding="utf-8"))[kind]
    if kind in ("python", "fiftyone"):
        failures, raise_to = check_python(python_areas(report), floors)
    else:
        failures, raise_to = check_js(js_areas(report), floors)
    for line in raise_to:
        print(f"can be raised: {line}")
    for line in failures:
        print(f"FAIL {line}")
    print(f"{kind} coverage floors: {'FAILED' if failures else 'ok'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
