from activelabel.labels import (
    AnnotationSet,
    Label,
    image_values,
    is_preannotation,
    load_annotations,
    same_value,
    save_annotations,
    task_of,
)
from activelabel.tasks import Task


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
