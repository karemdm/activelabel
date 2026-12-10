import json

import pytest

from activelabel.training.catalog.registry import get_model
from activelabel.training.runs import augment_preview
from activelabel.training.runs.augment_preview import PreviewError


def test_train_ids_take_every_fold_of_a_cross_validation_version():
    assert augment_preview.train_ids({"parts": {"train": ["a", "b"], "val": ["c"]}}) == ["a", "b"]
    assert augment_preview.train_ids({"parts": {}, "folds": [["a"], ["b", "c"]]}) == ["a", "b", "c"]
    assert augment_preview.train_ids({}) == []


def test_keypoint_count_only_for_pose_models():
    version = {"labels": {"a": [{"keypoints": [[0, 0, 2]] * 3}], "b": [{"keypoints": [[0, 0, 2]] * 3}]}}
    assert augment_preview.keypoint_count(version, get_model("keypointrcnn_resnet50_fpn")) == 3
    assert augment_preview.keypoint_count(version, get_model("resnet18")) is None


def test_the_worker_answer_is_its_last_done_event():
    done = json.dumps({"event": "done", "results": {"files": ["variant_0.jpg"]}})
    assert augment_preview.worker_answer(f"log line\n{done}\n") == {"files": ["variant_0.jpg"]}


@pytest.mark.parametrize(
    ("stdout", "reason"),
    [(json.dumps({"event": "error", "message": "bad"}), "bad"), ("", ""), ("not json\n[1]", "")],
)
def test_a_worker_without_done_failed(stdout, reason):
    with pytest.raises(PreviewError) as raised:
        augment_preview.worker_answer(stdout)
    assert raised.value.code == "augment_preview_failed"
    assert raised.value.params == {"reason": reason}


def test_no_labelled_training_image_is_refused(tmp_path):
    version = {"classes": ["a"], "parts": {"train": ["x"]}, "labels": {"x": [{"label": "a"}]}}
    with pytest.raises(PreviewError) as raised:  # the image is not in the project
        augment_preview.pick_item(tmp_path, version, get_model("resnet18"), 0)
    assert raised.value.code == "augment_preview_no_image"
