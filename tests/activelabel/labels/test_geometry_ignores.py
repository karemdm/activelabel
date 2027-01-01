from activelabel.core.storage import write_json
from activelabel.labels.flags import flag, load_flags
from activelabel.labels.geometry_checks import Limits, geometry_count, geometry_findings
from activelabel.labels.geometry_ignores import (
    MAX_PER_IMAGE,
    is_ignored,
    load_ignored,
    rounded,
    set_ignored,
    shape_of,
)
from activelabel.labels.marks import marks_path
from activelabel.labels.model import Label

TINY = Label("a", bbox=[0, 0, 0.001, 0.001])


def test_4079_an_ignore_is_kept_with_the_image_and_the_undo_takes_it_back(tmp_path):
    flag(tmp_path, ["x"], "look")
    kept = set_ignored(tmp_path, "x", "tiny", ["a", [0, 0, 0.001, 0.001], None, None], True)
    assert [(e["kind"], e["shape"]) for e in kept] == [("tiny", ["a", [0.0, 0.0, 0.001, 0.001], None, None])]
    assert load_ignored(tmp_path) == {"x": kept}
    again = set_ignored(tmp_path, "x", "tiny", shape_of(TINY), True)
    assert [e["shape"] for e in again] == [kept[0]["shape"]], "ignoring it again keeps one"
    assert load_flags(tmp_path)["x"]["note"] == "look", "the flags stay in the file"
    assert set_ignored(tmp_path, "x", "tiny", shape_of(TINY), False) == []
    assert load_ignored(tmp_path) == {}
    assert "geometry_ignored" not in marks_path(tmp_path).read_text(encoding="utf-8")


def test_4079_an_ignored_finding_leaves_the_count_while_the_object_does_not_change(tmp_path):
    labels = [TINY, Label("a", bbox=[0.2, 0.2, 0.5, 0.5])]
    assert [kind for kind, _ in geometry_findings(labels, (100, 100), Limits())] == ["tiny"]
    ignored = set_ignored(tmp_path, "x", "tiny", shape_of(TINY), True)
    assert geometry_count(labels, (100, 100), Limits(), ignored) == 0
    assert geometry_count(labels, (100, 100), Limits(), []) == 1
    moved = Label("a", bbox=[0, 0, 0.001, 0.0011])
    assert geometry_count([moved], (100, 100), Limits(), ignored) == 1, "a changed object shows again"
    assert not is_ignored(ignored, "duplicate", TINY), "another kind"


def test_4079_a_shape_compares_at_the_stored_precision_and_an_empty_part_is_none():
    assert rounded(["a", [0.1000000001, 1], None, True]) == ["a", [0.1, 1.0], None, True]
    assert shape_of(Label("a", bbox=[0.1, 0.2, 0.3, 0.4], holes=[])) == [
        "a",
        [0.1, 0.2, 0.3, 0.4],
        None,
        None,
    ]


def test_4079_a_broken_file_reads_as_no_ignore_and_an_image_keeps_the_newest(tmp_path):
    write_json(
        marks_path(tmp_path), {"geometry_ignored": {"x": [{"kind": "nope", "shape": [], "at": "t"}], "y": 3}}
    )
    assert load_ignored(tmp_path) == {}
    write_json(marks_path(tmp_path), {"geometry_ignored": []})
    assert load_ignored(tmp_path) == {}
    for n in range(MAX_PER_IMAGE + 2):
        kept = set_ignored(tmp_path, "x", "tiny", ["a", [n, 0, 0, 0], None, None], True)
    assert len(kept) == MAX_PER_IMAGE
    assert kept[-1]["shape"][1][0] == MAX_PER_IMAGE + 1.0
