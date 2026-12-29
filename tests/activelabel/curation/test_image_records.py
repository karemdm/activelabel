"""Deleted images leave the results of the analyses (#3647)."""

from __future__ import annotations

from pathlib import Path

from activelabel.core.storage import read_json, write_json
from activelabel.curation import image_records


def test_deleted_images_leave_the_curation_file(tmp_path: Path) -> None:
    write_json(
        tmp_path / "curation.json",
        {
            "thresholds": {"blur": 50},
            "duplicate_of": {"b": "a", "c": "a", "e": "d"},
            "label_conflicts": {"f": "b"},
            "kept_by_hand": ["a", "d"],
            "reviewed": {"a": ["dark"], "d": ["blurry"]},
        },
    )

    changed = image_records.forget_images(tmp_path, ["a", "f"])

    data = read_json(tmp_path / "curation.json")
    assert changed == ["curation.json"]
    assert data["thresholds"] == {"blur": 50}
    assert data["duplicate_of"] == {"e": "d"}  # a pair whose kept image is gone goes too
    assert data["label_conflicts"] == {}
    assert data["kept_by_hand"] == ["d"]
    assert data["reviewed"] == {"d": ["blurry"]}


def test_deleted_images_leave_the_scores_and_suggestions(tmp_path: Path) -> None:
    for name, key in image_records.PER_IMAGE:
        write_json(tmp_path / name, {"status": "done", key: {"a": 1, "b": 2}}, indent=None)

    changed = image_records.forget_images(tmp_path, ["a"])

    assert sorted(changed) == sorted(name for name, _ in image_records.PER_IMAGE)
    for name, key in image_records.PER_IMAGE:
        data = read_json(tmp_path / name)
        assert data[key] == {"b": 2}
        assert data["status"] == "done"


def test_nothing_is_written_when_no_result_names_the_images(tmp_path: Path) -> None:
    write_json(tmp_path / "uniqueness.json", {"scores": {"b": 0.5}}, indent=None)
    before = (tmp_path / "uniqueness.json").stat().st_mtime_ns

    assert image_records.forget_images(tmp_path, ["a"]) == []
    assert image_records.forget_images(tmp_path, []) == []
    assert (tmp_path / "uniqueness.json").stat().st_mtime_ns == before
    assert not (tmp_path / "curation.json").exists()


def test_a_value_that_is_not_a_map_is_left_as_it_is() -> None:
    assert image_records.without_pairs(["a"], {"a"}) == ["a"]
    assert image_records.without_pairs({"x": "y"}, {"a"}) == {"x": "y"}
