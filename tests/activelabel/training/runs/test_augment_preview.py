import base64
import json
from functools import partial
from pathlib import Path

import pytest
from sample_images import make_image

from activelabel.images.ingest import ingest_folder
from activelabel.images.manifest import Manifest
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


def _run_worker(calls, answer, cmd, timeout):
    """The preview worker: records the spec, writes its pictures and prints ``done`` (or ``answer``, failing).

    Args:
        calls: List that receives ``(cmd, spec)``.
        answer: Output to fail with, or None to succeed.
        cmd: The command line; its third item is the spec file.
        timeout: Ignored.

    Returns:
        ``(exit code, stdout)``.
    """
    spec = json.loads(Path(cmd[2]).read_text(encoding="utf-8"))
    calls.append((cmd, spec))
    if answer is not None:
        return 1, answer
    out = Path(spec["output_dir"])
    out.mkdir(parents=True)
    files = [f"variant_{i}.jpg" for i in range(spec["count"] + 1)]
    for name in files:
        (out / name).write_bytes(b"jpeg")
    return 0, "noise\n" + json.dumps({"event": "done", "results": {"files": files, "objects": [1] * 7}})


def _worker(calls, answer=None):
    """A stand-in for the preview worker, ready to replace ``shell.capture``."""
    return partial(_run_worker, calls, answer)


def _version(tmp_path):
    """A project folder with one real image and a classification version that trains on it."""
    make_image(tmp_path / "src" / "a.png", size=(40, 30), seed=1, fmt="PNG")
    manifest = Manifest(tmp_path / "p")
    ingest_folder(manifest, tmp_path / "src", tmp_path / "src")
    image = manifest.all()[0].id
    version = {"classes": ["cat"], "parts": {"train": [image]}, "labels": {image: [{"label": "cat"}]}}
    return tmp_path / "p", version, image


def test_preview_draws_the_pictures_of_the_image_a_run_would_use(tmp_path, monkeypatch):
    folder, version, image = _version(tmp_path)
    calls = []
    monkeypatch.setattr(augment_preview.shell, "capture", _worker(calls))
    model = get_model("resnet18")
    answer = augment_preview.preview(
        Path("python"), folder, version, model, {"augmentation": "standard", "seed": 3, "image": image}
    )
    _, spec = calls[0]
    assert spec["kind"] == "classification" and spec["classes"] == ["cat"] and spec["count"] == 6
    assert spec["seed"] == 3 and spec["resize"] == "stretch" and spec["item"]["path"].endswith(".png")
    assert answer["image"] == image and answer["techniques"] and answer["objects"] == [1] * 7
    assert len(answer["pictures"]) == 7
    assert answer["pictures"][0] == "data:image/jpeg;base64," + base64.b64encode(b"jpeg").decode("ascii")


def test_preview_says_what_the_worker_said_when_it_fails(tmp_path, monkeypatch):
    folder, version, _ = _version(tmp_path)
    failed = json.dumps({"event": "error", "message": "out of memory"})
    monkeypatch.setattr(augment_preview.shell, "capture", _worker([], failed))
    with pytest.raises(PreviewError) as raised:
        augment_preview.preview(
            Path("python"), folder, version, get_model("resnet18"), {"augmentation": "light"}
        )
    assert raised.value.code == "augment_preview_failed" and raised.value.params == {
        "reason": "out of memory"
    }


def test_a_model_that_augments_with_its_own_code_has_no_preview(tmp_path):
    folder, version, _ = _version(tmp_path)
    model = get_model("yolo26n")
    with pytest.raises(PreviewError) as raised:
        augment_preview.preview(Path("python"), folder, version, model, {"augmentation": "light"})
    assert raised.value.code == "augment_preview_own_engine"
