import json

import numpy as np
import pytest
from PIL import Image
from tiny_hf import tiny_sam2
from worker_loader import load_worker

from activelabel import box_masks, preannotate


@pytest.fixture(scope="module")
def module():
    return load_worker("box_masks")


def test_a_relative_box_becomes_corners_in_pixels_inside_the_image(module):
    assert module.pixel_box([0.1, 0.2, 0.5, 0.25], 200, 100) == pytest.approx([20, 20, 120, 45])
    assert module.pixel_box([-0.1, 0.9, 0.5, 0.5], 100, 100) == pytest.approx([0, 90, 40, 100])


def test_sam_needs_transformers(module, monkeypatch):
    monkeypatch.setattr(module.hf_models, "transformers", None)
    with pytest.raises(ValueError, match="transformers"):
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
