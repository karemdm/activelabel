import json
import threading
from unittest import mock

import pytest

from activelabel.labels import model as labels
from activelabel.labels.model import (
    AnnotationSet,
    Label,
    annotations_path,
    image_values,
    is_preannotation,
    load_annotations,
    load_annotations_readonly,
    revision,
    same_value,
    save_annotations,
    task_of,
)
from activelabel.labels.tasks import Task


def test_task_of():
    assert task_of([]) is None
    assert task_of([Label("cat")]) is Task.CLASSIFICATION
    assert task_of([Label("cat", bbox=[0, 0, 1, 1])]) is Task.DETECTION
    assert (
        task_of([Label("cat", bbox=[0, 0, 1, 1], polygons=[[[0, 0], [1, 0], [1, 1]]])]) is Task.SEGMENTATION
    )
    assert task_of([Label("p", bbox=[0, 0, 1, 1], keypoints=[[0.5, 0.5, 2]])]) is Task.KEYPOINTS


def test_round_trip(tmp_path):
    assert load_annotations(tmp_path) is None
    data = AnnotationSet(
        Task.DETECTION, ["cat"], {"a": [Label("cat", bbox=[0.1, 0.2, 0.3, 0.4])]}, {"format": "coco"}
    )
    save_annotations(tmp_path, data)
    loaded = load_annotations(tmp_path)
    assert loaded is not None
    assert loaded.images["a"][0].bbox == [0.1, 0.2, 0.3, 0.4]
    assert loaded.source["format"] == "coco" and "saved" in loaded.source
    assert loaded.images["a"][0].as_dict() == {"label": "cat", "bbox": [0.1, 0.2, 0.3, 0.4]}


def test_a_pose_box_adjusted_by_hand_survives_the_dict_round_trip():
    pose = Label("p", bbox=[0.1, 0.1, 0.5, 0.5], keypoints=[[0.2, 0.2, 2.0]], box_fixed=True)
    assert pose.as_dict()["box_fixed"] is True and Label.from_dict(pose.as_dict()) == pose
    assert pose.copy() == pose and "box_fixed" not in Label("p").as_dict()
    assert Label.from_dict({"label": "p", "box_fixed": False}).box_fixed is None


def test_track_in_dict_round_trip():
    label = Label("cat", bbox=[0, 0, 1, 1], track=7)
    assert label.as_dict()["track"] == 7 and Label.from_dict(label.as_dict()) == label
    assert "track" not in Label("cat").as_dict() and Label.from_dict({"label": "cat"}).track is None


def test_same_value() -> None:
    assert same_value(None, None)
    assert not same_value(None, 1)
    assert not same_value(1, None)
    assert same_value(1.0, 1.0 + 1e-12)
    assert not same_value(1.0, 1.001)
    assert same_value(0, 0)


def test_tags_in_dict_round_trip(tmp_path):
    label = Label("cat", bbox=[0, 0, 1, 1], tags=["check", "hard"])
    assert label.as_dict()["tags"] == ["check", "hard"] and Label.from_dict(label.as_dict()) == label
    assert "tags" not in Label("cat").as_dict() and Label.from_dict({"label": "cat"}).tags is None
    assert Label.from_dict({"label": "cat", "tags": []}).tags is None
    save_annotations(tmp_path, AnnotationSet(Task.DETECTION, ["cat"], {"a": [label]}, {}))
    assert load_annotations(tmp_path).images["a"][0].tags == ["check", "hard"]


def test_a_pre_annotation_has_a_score_or_a_model():
    assert is_preannotation(Label("cat", score=0.4)) and is_preannotation(Label("age", value=3.0, model="m1"))
    assert not is_preannotation(Label("cat")) and not is_preannotation(Label("age", value=3.0))


def test_image_values_keep_the_predicted_values_apart():
    labels = [Label("age", value=30.0), Label("h", value=1.7, model="m2"), Label("cat")]
    assert image_values(labels) == ({"age": 30.0}, {"h": {"value": 1.7, "model": "m2"}})
    assert image_values([]) == ({}, {})


def test_attributes_in_dict_round_trip(tmp_path):
    """#702: the attribute values are kept in the dict form; labels made before them read as None."""
    label = Label("cat", bbox=[0, 0, 1, 1], attributes={"color": "red", "size": 2.5, "ok": True})
    assert label.as_dict()["attributes"] == {"color": "red", "size": 2.5, "ok": True}
    assert Label.from_dict(label.as_dict()) == label
    assert "attributes" not in Label("cat").as_dict() and Label.from_dict({"label": "cat"}).attributes is None
    assert Label.from_dict({"label": "cat", "attributes": {}}).attributes is None
    save_annotations(tmp_path, AnnotationSet(Task.DETECTION, ["cat"], {"a": [label]}, {}))
    assert load_annotations(tmp_path).images["a"][0].attributes == {"color": "red", "size": 2.5, "ok": True}


def _saved(tmp_path, name="a.jpg", label="cat"):
    ground_truth = AnnotationSet(
        Task.DETECTION, [label], {name: [Label(label, bbox=[0.1, 0.1, 0.2, 0.2])]}, {}
    )
    save_annotations(tmp_path, ground_truth)
    return ground_truth


def test_cache_hit_reads_the_file_once(tmp_path):
    _saved(tmp_path)
    labels.invalidate_annotations(tmp_path)
    with mock.patch.object(labels, "read_json", wraps=labels.read_json) as reader:
        first = load_annotations_readonly(tmp_path)
        second = load_annotations_readonly(tmp_path)
    assert reader.call_count == 1
    assert first is second


def test_load_annotations_returns_an_editable_copy(tmp_path):
    _saved(tmp_path)
    mine = load_annotations(tmp_path)
    mine.images["a.jpg"][0].bbox[0] = 0.9
    mine.images.clear()
    again = load_annotations(tmp_path)
    assert again.images["a.jpg"][0].bbox[0] == 0.1


def test_a_label_copy_and_its_dict_share_nothing_with_it():
    full = Label(
        "p",
        bbox=[0.1, 0.1, 0.2, 0.2],
        polygons=[[[0, 0], [1, 0], [1, 1]]],
        keypoints=[[0.5, 0.5, 2]],
        score=0.9,
        track=3,
        model="m1",
        value=None,
        tags=["t"],
        attributes={"color": "red"},
    )
    twin = full.copy()
    assert twin == full
    data = full.as_dict()
    assert list(data) == [
        "label",
        "bbox",
        "polygons",
        "keypoints",
        "score",
        "track",
        "model",
        "tags",
        "attributes",
    ]
    for edited in (twin, Label.from_dict(data)):
        edited.bbox[0] = 0.9
        edited.polygons[0][0][0] = 0.9
        edited.keypoints[0][0] = 0.9
        edited.tags.append("u")
        edited.attributes["color"] = "blue"
    data["bbox"][1] = 0.9
    assert full == Label(
        "p",
        bbox=[0.1, 0.1, 0.2, 0.2],
        polygons=[[[0, 0], [1, 0], [1, 1]]],
        keypoints=[[0.5, 0.5, 2]],
        score=0.9,
        track=3,
        model="m1",
        value=None,
        tags=["t"],
        attributes={"color": "red"},
    )


def test_an_annotation_set_copy_is_independent():
    original = AnnotationSet(Task.DETECTION, ["cat"], {"a": [Label("cat", bbox=[0, 0, 1, 1])]}, {"from": "x"})
    twin = original.copy()
    assert twin == original
    twin.classes.append("dog")
    twin.images["a"][0].bbox[0] = 0.5
    twin.images["b"] = []
    twin.source["from"] = "y"
    assert original == AnnotationSet(
        Task.DETECTION, ["cat"], {"a": [Label("cat", bbox=[0, 0, 1, 1])]}, {"from": "x"}
    )


def test_the_cache_follows_a_save(tmp_path):
    _saved(tmp_path, label="cat")
    assert load_annotations_readonly(tmp_path).classes == ["cat"]
    _saved(tmp_path, label="dog")
    assert load_annotations_readonly(tmp_path).classes == ["dog"]


def test_a_save_keeps_the_cache_warm_with_what_the_file_holds(tmp_path):
    mine = AnnotationSet(
        Task.DETECTION,
        ["cat"],
        {"a.jpg": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], value=None, tags=["x"], attributes={"k": 1})]},
        {"cvat": {"task": 3}},
    )
    save_annotations(tmp_path, mine)
    with mock.patch.object(labels, "read_json", side_effect=AssertionError("read again")):
        kept = load_annotations_readonly(tmp_path)
    mine.images["a.jpg"][0].bbox[0] = 0.9
    mine.images["a.jpg"][0].tags.append("y")
    mine.source["cvat"]["task"] = 4
    mine.classes.append("dog")
    labels.invalidate_annotations(tmp_path)
    assert kept == load_annotations_readonly(tmp_path)
    assert kept.images["a.jpg"][0].bbox[0] == 0.1 and kept.source["cvat"] == {"task": 3}


def test_a_failed_save_forgets_the_cached_labels(tmp_path):
    _saved(tmp_path)
    assert load_annotations_readonly(tmp_path) is not None
    with mock.patch.object(labels, "write_json", side_effect=OSError("disk full")):
        with pytest.raises(OSError):
            _saved(tmp_path, label="dog")
    assert labels.annotations_path(tmp_path).resolve() not in labels._CACHE


def test_cache_notices_an_external_change_and_a_removal(tmp_path):
    _saved(tmp_path)
    assert load_annotations_readonly(tmp_path) is not None
    path = labels.annotations_path(tmp_path)
    path.write_text(path.read_text(encoding="utf-8").replace("cat", "mouse"), encoding="utf-8")
    assert load_annotations_readonly(tmp_path).classes == ["mouse"]
    path.unlink()
    assert load_annotations_readonly(tmp_path) is None


def test_cache_is_bounded(tmp_path):
    for number in range(labels._CACHE_SIZE + 3):
        folder = tmp_path / str(number)
        folder.mkdir()
        _saved(folder)
        load_annotations_readonly(folder)
    assert len(labels._CACHE) <= labels._CACHE_SIZE


def _read_often(folder, errors: list[Exception]) -> None:
    """Load the annotations 30 times, keeping any error."""
    try:
        for _ in range(30):
            assert load_annotations(folder).task is Task.DETECTION
    except Exception as exc:  # noqa: BLE001
        errors.append(exc)


def _write_often(folder, errors: list[Exception]) -> None:
    """Save the annotations 10 times, keeping any error."""
    try:
        for number in range(10):
            _saved(folder, name=f"{number}.jpg")
    except Exception as exc:  # noqa: BLE001
        errors.append(exc)


def test_concurrent_readers_and_a_writer_never_fail(tmp_path):
    _saved(tmp_path)
    errors: list[Exception] = []

    threads = [threading.Thread(target=_read_often, args=(tmp_path, errors)) for _ in range(4)]
    threads.append(threading.Thread(target=_write_often, args=(tmp_path, errors)))
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []


def test_annotations_are_saved_compact_and_an_indented_file_still_loads(tmp_path):
    """Compact JSON is about five times faster to write than indented (#902); old files keep loading."""
    labels = {"a": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]}
    save_annotations(tmp_path, AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    text = annotations_path(tmp_path).read_text(encoding="utf-8")
    assert chr(10) not in text.strip()
    annotations_path(tmp_path).write_text(json.dumps(json.loads(text), indent=1), encoding="utf-8")
    loaded = load_annotations(tmp_path)
    assert loaded is not None and loaded.images["a"][0].label == "cat"


def _many(n: int) -> dict[str, list[Label]]:
    return {f"i{k}.jpg": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], tags=["é"])] * (k % 3) for k in range(n)}


def test_a_handed_over_save_writes_the_same_text_and_reuses_the_text_of_unchanged_images(tmp_path):
    """#1957: saving one image of a big project serializes only that image; the file is the same."""
    save_annotations(tmp_path, AnnotationSet(Task.DETECTION, ["cat", "ação"], _many(30), {"format": "x"}))
    shared = load_annotations_readonly(tmp_path)
    save_annotations(  # the first one after a read from disk makes every text
        tmp_path, AnnotationSet(shared.task, list(shared.classes), dict(shared.images), {}), handed_over=True
    )
    shared = load_annotations_readonly(tmp_path)
    mine = AnnotationSet(shared.task, list(shared.classes), dict(shared.images), dict(shared.source))
    mine.images["i4.jpg"] = [Label("ação", bbox=[0.3, 0.3, 0.1, 0.1])]
    mine.images["new.jpg"] = []
    made = []
    real = Label.as_dict
    with mock.patch.object(Label, "as_dict", lambda self: made.append(self.label) or real(self)):
        save_annotations(tmp_path, mine, handed_over=True)
    assert made == ["ação"]  # only the changed image
    text = annotations_path(tmp_path).read_text(encoding="utf-8")
    labels.invalidate_annotations(tmp_path)
    again = load_annotations_readonly(tmp_path)
    assert again == mine and again is not mine
    assert text == json.dumps(labels.stamped(annotations_path(tmp_path), mine.as_dict()), ensure_ascii=False)
    assert load_annotations_readonly(tmp_path).images["i5.jpg"] == shared.images["i5.jpg"]


def test_a_handed_over_set_is_kept_as_the_cache_and_a_second_save_reuses_its_texts(tmp_path):
    save_annotations(tmp_path, AnnotationSet(Task.DETECTION, ["cat"], _many(10), {}))
    for n in range(2):
        shared = load_annotations_readonly(tmp_path)
        mine = AnnotationSet(shared.task, list(shared.classes), dict(shared.images), dict(shared.source))
        mine.images[f"i{n}.jpg"] = [Label("cat", bbox=[0.5, 0.5, 0.1, 0.1])]
        with mock.patch.object(labels, "read_json", side_effect=AssertionError("read again")):
            with mock.patch.object(Label, "as_dict", autospec=True, side_effect=Label.as_dict) as made:
                save_annotations(tmp_path, mine, handed_over=True)
            assert load_annotations_readonly(tmp_path) is mine
        assert made.call_count == 1 or n == 0  # the first save after a read from disk makes every text once
    labels.invalidate_annotations(tmp_path)
    got = load_annotations_readonly(tmp_path)
    assert got.images["i0.jpg"] == got.images["i1.jpg"] == [Label("cat", bbox=[0.5, 0.5, 0.1, 0.1])]
    assert got.images["i2.jpg"] == _many(10)["i2.jpg"]


def test_a_save_that_names_the_changed_images_writes_the_same_text_without_a_pass_over_the_others(tmp_path):
    """#2141: saving one image takes the texts of the others as they are, without looking at each list."""
    save_annotations(tmp_path, AnnotationSet(Task.DETECTION, ["cat"], _many(12), {"format": "x"}))
    shared = load_annotations_readonly(tmp_path)
    first = AnnotationSet(shared.task, list(shared.classes), dict(shared.images), dict(shared.source))
    save_annotations(tmp_path, first, handed_over=True)  # every text made once after the read from disk
    for name, labels_of in (("i3.jpg", [Label("cat", bbox=[0.4, 0.4, 0.1, 0.1])]), ("new.jpg", [])):
        shared = load_annotations_readonly(tmp_path)
        mine = AnnotationSet(shared.task, list(shared.classes), dict(shared.images), dict(shared.source))
        mine.images[name] = labels_of
        with mock.patch.object(labels, "_entry", autospec=True, side_effect=labels._entry) as made:
            save_annotations(tmp_path, mine, handed_over=True, changed=(name,))
        assert [call.args[0] for call in made.call_args_list] == [name]
    text = annotations_path(tmp_path).read_text(encoding="utf-8")
    assert text == json.dumps(labels.stamped(annotations_path(tmp_path), mine.as_dict()), ensure_ascii=False)
    labels.invalidate_annotations(tmp_path)
    assert load_annotations_readonly(tmp_path) == mine


def test_a_save_kept_by_the_caller_never_reuses_a_text(tmp_path):
    """A set the caller may still change is serialized in full; a later handed-over save does not trust it."""
    mine = AnnotationSet(Task.DETECTION, ["cat"], _many(5), {})
    save_annotations(tmp_path, mine)
    assert labels._TEXTS[annotations_path(tmp_path).resolve()] == {}
    mine.images["i1.jpg"][0].bbox[0] = 0.7  # allowed: the caller kept its set
    labels.invalidate_annotations(tmp_path)
    assert load_annotations_readonly(tmp_path).images["i1.jpg"][0].bbox[0] == 0.1


def test_holes_round_trip_and_labels_without_holes_keep_their_keys():
    holed = labels.Label(
        "cat",
        polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
        holes=[[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
    )
    again = labels.Label.from_dict(holed.as_dict())
    assert again == holed and again.copy() == holed and again.copy().holes is not holed.holes
    plain = labels.Label("cat", polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]])
    assert "holes" not in plain.as_dict()
    assert (
        labels.Label.from_dict(
            {"label": "cat", "polygons": [[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]], "holes": []}
        ).holes
        is None
    )


def test_a_hole_of_fewer_than_3_points_is_a_problem():
    label = labels.Label(
        "cat", polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]], holes=[[[0.4, 0.4], [0.5, 0.5]]]
    )
    assert labels.geometry_problem(Task.SEGMENTATION, label) == "polygon_too_few_points"


def test_revision_changes_with_any_field():
    box = [0.1, 0.1, 0.3, 0.3]
    base = [Label("cat", bbox=box)]
    assert revision(base) == revision([Label("cat", bbox=list(box))])
    assert len(revision(base)) == 16
    for other in (
        [],
        [Label("dog", bbox=box)],
        [Label("cat", bbox=[0.1, 0.1, 0.3, 0.31])],
        [Label("cat", bbox=box, score=0.5)],
        [Label("cat", bbox=box, track=3)],
    ):
        assert revision(other) != revision(base)


def test_the_interpolated_mark_is_stored_only_when_set():
    filled = Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], track=7, interpolated=True)
    assert filled.as_dict()["interpolated"] is True
    assert Label.from_dict(filled.as_dict()) == filled
    assert "interpolated" not in Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], track=7).as_dict()
    assert Label.from_dict({"label": "cat", "interpolated": False}).interpolated is None
    assert filled.copy() == filled
