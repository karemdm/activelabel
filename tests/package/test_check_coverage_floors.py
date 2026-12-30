"""The coverage floors per area (tests/package/check_coverage_floors.py)."""

import importlib.util
import json
from pathlib import Path

import pytest

_SPEC = importlib.util.spec_from_file_location(
    "check_coverage_floors", Path(__file__).with_name("check_coverage_floors.py")
)
assert _SPEC is not None and _SPEC.loader is not None
floors = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(floors)

COBERTURA = """<?xml version="1.0" ?>
<coverage><packages><package name="x"><classes>
<class filename="annotate/flow.py"><lines>
<line number="1" hits="1"/><line number="2" hits="0"/>
<line number="3" hits="1" branch="true" condition-coverage="50% (1/2)"/>
</lines></class>
<class filename="annotate/more.py"><lines><line number="1" hits="1"/></lines></class>
<class filename="cli.py"><lines><line number="1" hits="1"/></lines></class>
</classes></package></packages></coverage>
"""

LCOV = """SF:C:\\x\\src\\activelabel\\web\\static\\js\\cv\\images\\grid.js
FNF:4
FNH:3
LF:10
LH:9
BRF:4
BRH:2
end_of_record
SF:C:\\x\\src\\activelabel\\web\\static\\js\\cv\\images\\lightbox.js
FNF:6
FNH:3
LF:10
LH:5
BRF:0
BRH:0
end_of_record
SF:C:\\x\\src\\activelabel\\web\\static\\js\\shell\\api.js
FNF:1
FNH:1
LF:2
LH:2
BRF:0
BRH:0
end_of_record
"""


def test_a_python_area_counts_lines_and_branches_of_all_its_files(tmp_path):
    report = tmp_path / "coverage.xml"
    report.write_text(COBERTURA, encoding="utf-8")
    areas = floors.python_areas(report)
    assert areas["annotate"] == pytest.approx(
        100 * (2 + 1 + 1) / (3 + 2 + 1)
    )  # lines 2/3 and 1/1, branch 1/2
    assert areas[floors.ROOT] == 100.0


@pytest.mark.parametrize(
    ("path", "area"),
    [
        ("src/activelabel/web/static/js/cv/images/grid.js", "cv/images"),
        ("C:\\a\\static\\js\\cv\\annotator\\shapes\\x.js", "cv/annotator"),
        ("src/activelabel/web/static/js/shell/api.js", "shell"),
        ("src/activelabel/web/static/js/app.js", "(root)"),
    ],
)
def test_a_script_belongs_to_its_folder_two_levels_inside_cv(path, area):
    assert floors.js_area(path) == area


def test_js_areas_add_the_counts_of_the_files_of_a_folder(tmp_path):
    report = tmp_path / "lcov.info"
    report.write_text(LCOV, encoding="utf-8")
    areas = floors.js_areas(report)
    assert areas["cv/images"] == {"lines": 70.0, "branches": 50.0, "functions": 60.0}
    assert areas["shell"]["lines"] == 100.0


def test_python_floors_fail_under_the_floor_and_for_an_area_without_one():
    measured = {"a": 90.0, "b": 70.0, "c": 99.0, "fiftyone_bridge": 10.0}
    spec = {"elsewhere": ["fiftyone_bridge"], "floors": {"a": 89, "b": 80, "gone": 50}}
    failures, raise_to = floors.check_python(measured, spec)
    assert [f.split(":")[0] for f in failures] == ["b", "c", "gone"]
    assert raise_to == []
    _, higher = floors.check_python({"a": 95.0}, {"elsewhere": [], "floors": {"a": 90}})
    assert higher == ["a: 95.0% (floor 90%): raise it to 95"]


def test_the_fiftyone_floors_check_only_the_areas_they_name():
    spec = {"only": True, "floors": {"fiftyone_bridge": 80}}
    assert floors.check_python({"fiftyone_bridge": 82.0, "web": 10.0}, spec) == ([], [])
    failures, _ = floors.check_python({"fiftyone_bridge": 70.0, "web": 10.0}, spec)
    assert [f.split(":")[0] for f in failures] == ["fiftyone_bridge"]


def test_js_floors_are_checked_for_lines_branches_and_functions():
    area = {"lines": 95.0, "branches": 70.0, "functions": 90.0}
    failures, raise_to = floors.check_js(
        {"shell": area, "new": area}, {"shell": {"lines": 90, "branches": 75, "functions": 80}}
    )
    assert [f.split(":")[0] for f in failures] == ["new", "shell"] and "branches" in failures[1]
    assert [r.split(" ")[1] for r in raise_to] == ["lines", "functions"]


def test_the_floors_file_lists_every_area_with_a_number(tmp_path):
    data = json.loads(floors.FLOORS.read_text(encoding="utf-8"))
    assert all(isinstance(v, int) for v in data["python"]["floors"].values())
    assert all(set(v) == set(floors.METRICS) for v in data["js"].values())


def test_main_exits_one_when_an_area_is_under_its_floor(tmp_path, monkeypatch, capsys):
    report = tmp_path / "coverage.xml"
    report.write_text(COBERTURA, encoding="utf-8")
    spec = tmp_path / "floors.json"
    spec.write_text(
        json.dumps({"python": {"elsewhere": [], "floors": {"annotate": 90, "(root)": 100}}}), "utf-8"
    )
    monkeypatch.setattr(floors, "FLOORS", spec)
    assert floors.main(["python", str(report)]) == 1
    assert "FAIL annotate" in capsys.readouterr().out
    spec.write_text(
        json.dumps({"python": {"elsewhere": [], "floors": {"annotate": 60, "(root)": 100}}}), "utf-8"
    )
    assert floors.main(["python", str(report)]) == 0
    assert floors.main(["nothing"]) == 2
