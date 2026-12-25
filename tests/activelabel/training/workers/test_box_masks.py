import json
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image
from tiny_hf import tiny_sam2, tiny_sam2_video
from worker_loader import load_worker

from activelabel.preannotate import run as preannotate
from activelabel.training.inference import box_masks


@pytest.fixture(scope="module")
def module():
    return load_worker("box_masks")


def test_a_relative_box_becomes_corners_in_pixels_inside_the_image(module):
    assert module.pixel_box([0.1, 0.2, 0.5, 0.25], 200, 100) == pytest.approx([20, 20, 120, 45])
    assert module.pixel_box([-0.1, 0.9, 0.5, 0.5], 100, 100) == pytest.approx([0, 90, 40, 100])


def test_sam_needs_transformers(module, monkeypatch):
    monkeypatch.setattr(module.hf_models, "transformers", None)
    with pytest.raises(module.run_failures.CodedFailure, match="transformers"):
        module.load_sam("facebook/sam2.1-hiera-small")


def test_every_model_offered_is_a_sam2_checkpoint():
    assert {m.checkpoint.split("/")[0] for m in box_masks.MODELS} == {"facebook"}
    assert all("sam2.1" in m.checkpoint and m.licence == "Apache-2.0" for m in box_masks.MODELS)


def test_run_gives_one_mask_per_box_and_skips_unreadable_files(module, tmp_path, monkeypatch, capsys):
    pytest.importorskip("transformers")
    torch = pytest.importorskip("torch")
    torch.manual_seed(0)
    monkeypatch.setattr(module, "load_sam", lambda checkpoint: tiny_sam2(module.hf_models))
    good = tmp_path / "a.png"
    Image.fromarray(np.random.default_rng(0).integers(0, 255, (90, 120, 3), dtype=np.uint8)).save(good)
    boxes = [{"label": "cat", "bbox": [0.1, 0.1, 0.4, 0.5]}, {"label": "dog", "bbox": [0.5, 0.3, 0.4, 0.6]}]
    spec = {
        "checkpoint": "tiny",
        "device": "cpu",
        "items": [
            {"id": "a", "path": str(good), "boxes": boxes},
            {"id": "b", "path": str(tmp_path / "missing.png"), "boxes": boxes[:1]},
        ],
    }
    assert module.run(spec) == {"images": 1, "objects": 2}
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    masks = next(e for e in events if e["event"] == "masks")
    assert masks["id"] == "a"
    assert [(o["label"], o["bbox"]) for o in masks["objects"]] == [(b["label"], b["bbox"]) for b in boxes]
    for found in masks["objects"]:
        assert 0.0 <= found["score"] <= 1.0
        assert preannotate.decode_mask(found["mask"]).shape == (
            90,
            120,
        )  # the whole image
    assert [e["id"] for e in events if e["event"] == "skipped"] == ["b"]
    assert [e["step"] for e in events if e["event"] == "progress"] == [1, 2]


def test_main_reports_an_error_event(module, tmp_path, capsys):
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"device": "cpu", "items": []}), encoding="utf-8")
    assert module.main(["box_masks.py", str(spec)]) == 1
    assert json.loads(capsys.readouterr().out.splitlines()[-1])["event"] == "error"


def test_sam_video_needs_transformers(module, monkeypatch):
    monkeypatch.setattr(module.hf_models, "transformers", None)
    with pytest.raises(module.run_failures.CodedFailure, match="transformers"):
        module.load_sam_video("facebook/sam2.1-hiera-small")


def test_run_video_follows_the_prompted_objects_through_the_frames(module, tmp_path, monkeypatch, capsys):
    pytest.importorskip("transformers")
    torch = pytest.importorskip("torch")
    torch.manual_seed(0)
    monkeypatch.setattr(module, "load_sam_video", lambda checkpoint: tiny_sam2_video(module.hf_models))
    monkeypatch.setattr(module, "VIDEO_MEMORY", 1)  # the memory of old frames is freed as the video goes
    rng = np.random.default_rng(0)
    paths = []
    for k in range(5):
        paths.append(tmp_path / f"{k}.png")
        Image.fromarray(rng.integers(0, 255, (90, 120, 3), dtype=np.uint8)).save(paths[-1])
    cat = {"label": "cat", "bbox": [0.1, 0.1, 0.4, 0.5], "track": 1}
    dog = {"label": "dog", "bbox": [0.5, 0.3, 0.4, 0.6], "track": 7}
    frames = [
        {"id": "f0", "path": str(paths[0]), "boxes": [cat]},
        {"id": "f1", "path": str(tmp_path / "missing.png"), "boxes": []},
        {"id": "f2", "path": str(paths[2]), "boxes": [{**cat, "label": "lion"}, dog]},
        {"id": "f3", "path": str(paths[3]), "boxes": []},
        {"id": "f4", "path": str(paths[4]), "boxes": []},
    ]
    assert module.run({"checkpoint": "tiny", "device": "cpu", "frames": frames}) == {
        "images": 4,
        "objects": 7,
    }
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    masks = {e["id"]: e["objects"] for e in events if e["event"] == "masks"}
    assert list(masks) == ["f0", "f2", "f3", "f4"]
    assert [(o["label"], o["track"]) for o in masks["f0"]] == [("cat", 1)]
    assert [(o["label"], o["track"]) for o in masks["f4"]] == [
        ("lion", 1),
        ("dog", 7),
    ]  # the last prompt's class
    for found in (o for objects in masks.values() for o in objects):
        assert 0.0 <= found["score"] <= 1.0
        assert preannotate.decode_mask(found["mask"]).shape == (90, 120)
    assert [e["id"] for e in events if e["event"] == "skipped"] == ["f1"]
    assert [e["step"] for e in events if e["event"] == "progress"] == [1, 2, 3, 4, 5]


def test_forget_frees_the_pixels_and_old_memory_but_keeps_the_last_prompt(module):
    outputs = {
        "cond_frame_outputs": {0: {"pred_masks": 1}, 2: {"pred_masks": 1}},
        "non_cond_frame_outputs": {1: {"pred_masks": 1}, 30: {"pred_masks": 1, "high_res_masks": 2}},
    }

    session = SimpleNamespace(processed_frames={30: "pixels"}, output_dict_per_obj={0: outputs})
    module.forget(session, 30)
    assert session.processed_frames == {}
    assert outputs == {
        "cond_frame_outputs": {2: {"pred_masks": 1}},
        "non_cond_frame_outputs": {30: {"pred_masks": 1}},
    }
