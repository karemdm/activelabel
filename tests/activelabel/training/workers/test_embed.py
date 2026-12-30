import json
import urllib.error
from functools import partial

import numpy as np
import pytest
from PIL import Image
from tiny_hf import tiny_clip, tiny_clip_processor
from worker_loader import load_worker

from activelabel.curation.similarity import embedding_models


@pytest.fixture(scope="module")
def module():
    return load_worker("embed")


def test_rows_are_scaled_to_length_one(module):
    out = module.normalise(np.array([[3.0, 4.0], [0.0, 0.0]]))
    assert out.tolist() == [[0.6, 0.8], [0.0, 0.0]]


def test_the_input_is_a_normalised_square(module):
    tensor = module.to_tensor(Image.new("RGB", (50, 30), (124, 116, 104)))
    assert tuple(tensor.shape) == (3, module.SIZE, module.SIZE)
    assert float(tensor.abs().max()) < 0.05  # the ImageNet mean becomes about zero


def test_an_unknown_backbone_is_refused(module):
    with pytest.raises(ValueError, match="Unknown backbone"):
        module.build_backbone("nope")


def test_embed_writes_one_row_per_readable_image(module, tmp_path, monkeypatch, capsys):
    torch = pytest.importorskip("torch")
    monkeypatch.setattr(
        module, "build_backbone", lambda name: torch.nn.Sequential(torch.nn.Flatten(), torch.nn.LazyLinear(4))
    )
    good = tmp_path / "a.png"
    Image.new("RGB", (20, 20), (10, 200, 30)).save(good)
    spec = {
        "items": [{"id": "a", "path": str(good)}, {"id": "b", "path": str(tmp_path / "missing.png")}],
        "device": "cpu",
        "output": str(tmp_path / "out"),
    }
    totals = module.embed(spec)
    assert totals == {"images": 1, "dims": 4, "backbone": module.DEFAULT_BACKBONE, "unreadable": 1}
    assert json.loads((tmp_path / "out" / "ids.json").read_text()) == ["a"]
    vectors = np.load(tmp_path / "out" / "vectors.npy")
    assert vectors.shape == (1, 4) and np.isclose(np.linalg.norm(vectors[0]), 1)
    events = [json.loads(line)["event"] for line in capsys.readouterr().out.splitlines()]
    assert events == ["skipped", "progress"]  # one progress per batch, not one per image


def test_embed_keeps_the_rows_it_made_in_parts_as_it_goes(module, tmp_path, monkeypatch, capsys):
    """#3437: a run cut short keeps its rows; with parts, reading no image is not an error."""
    torch = pytest.importorskip("torch")
    monkeypatch.setattr(
        module, "build_backbone", lambda name: torch.nn.Sequential(torch.nn.Flatten(), torch.nn.LazyLinear(4))
    )
    monkeypatch.setattr(module, "PART_SECONDS", 0.0)
    paths = []
    for k in range(3):
        paths.append(tmp_path / f"{k}.png")
        Image.new("RGB", (20, 20), (10 * k, 200, 30)).save(paths[-1])
    spec = {
        "items": [{"id": str(k), "path": str(p)} for k, p in enumerate(paths)],
        "device": "cpu",
        "output": str(tmp_path / "out"),
        "parts": str(tmp_path / "parts"),
        "batch_size": 2,
    }
    module.embed(spec)
    found = {}
    for part in sorted((tmp_path / "parts").glob("part-*.npz")):
        with np.load(part) as data:
            found.update(zip(data["ids"].tolist(), data["vectors"], strict=True))
    assert sorted(found) == ["0", "1", "2"] and len(list((tmp_path / "parts").glob("*.npz"))) == 2
    assert all(np.isclose(np.linalg.norm(row), 1) for row in found.values())
    assert not list((tmp_path / "parts").glob("*.tmp"))
    spec["items"] = [{"id": "x", "path": str(tmp_path / "missing.png")}]
    assert module.embed(spec)["images"] == 0
    assert json.loads((tmp_path / "out" / "ids.json").read_text()) == []


def _read_image_or_bomb(real, path):
    """``read_image`` that raises a decompression bomb error for ``bomb.png``."""
    if path.endswith("bomb.png"):
        raise Image.DecompressionBombError("too many pixels")  # not an OSError nor a ValueError
    return real(path)


def test_any_error_of_one_image_skips_only_that_image(module, tmp_path, monkeypatch, capsys):
    pytest.importorskip("torch")
    monkeypatch.setattr(module, "read_image", partial(_read_image_or_bomb, module.read_image))
    good = tmp_path / "a.png"
    Image.new("RGB", (8, 8)).save(good)
    assert module.prepared(module.to_tensor, {"id": "a", "path": str(good)}) is not None
    assert module.prepared(module.to_tensor, {"id": "b", "path": str(tmp_path / "bomb.png")}) is None
    skipped = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert skipped == [{"event": "skipped", "id": "b", "message": "too many pixels"}]


def test_the_worker_offers_the_models_of_the_application(module):
    hub = {**module.HF_BACKBONES, **module.image_text.CHECKPOINTS}
    assert {m.key for m in embedding_models.MODELS} <= {*module.BACKBONES, *hub}
    for model in embedding_models.MODELS:
        if model.source == "huggingface":
            assert hub[model.key] == model.checkpoint
        assert (model.key in module.image_text.CHECKPOINTS) == bool(model.text)
    assert module.DEFAULT_BACKBONE == embedding_models.DEFAULT


def test_dinov2_without_transformers_says_what_is_missing(module, monkeypatch):
    monkeypatch.setattr(module.hf_models, "transformers", None)
    with pytest.raises(ValueError, match="transformers"):
        module.build_backbone("dinov2_small")


def test_dinov2_embeds_with_its_class_token(module, tmp_path, monkeypatch):
    transformers = module.hf_models.transformers
    if transformers is None:
        pytest.skip("transformers is not installed")
    config = transformers.Dinov2Config(
        hidden_size=16, num_hidden_layers=1, num_attention_heads=2, image_size=module.SIZE, patch_size=14
    )
    tiny = transformers.Dinov2Model(config)  # random weights: nothing is downloaded
    asked = []
    monkeypatch.setattr(
        transformers.AutoModel, "from_pretrained", lambda checkpoint: asked.append(checkpoint) or tiny
    )
    network = module.build_backbone("dinov2_small")
    assert asked == ["facebook/dinov2-small"] and isinstance(network, module.ClassToken)
    image = tmp_path / "a.png"
    Image.new("RGB", (30, 20), (10, 200, 30)).save(image)
    totals = module.embed(
        {
            "items": [{"id": "a", "path": str(image)}],
            "backbone": "dinov2_small",
            "device": "cpu",
            "output": str(tmp_path / "out"),
        }
    )
    assert totals == {"images": 1, "dims": 16, "backbone": "dinov2_small", "unreadable": 0}
    vectors = np.load(tmp_path / "out" / "vectors.npy")
    assert vectors.shape == (1, 16) and np.isclose(np.linalg.norm(vectors[0]), 1)


def test_an_image_text_model_embeds_with_its_own_processor(module, tmp_path, monkeypatch):
    hf = module.hf_models
    if hf.transformers is None:
        pytest.skip("transformers is not installed")
    asked = []
    monkeypatch.setattr(
        hf.transformers.AutoModel, "from_pretrained", lambda c: asked.append(c) or tiny_clip(hf)
    )
    monkeypatch.setattr(
        hf.transformers.AutoImageProcessor, "from_pretrained", lambda c: tiny_clip_processor(hf)
    )
    assert module.input_of("mobilenet_v3_small") is module.to_tensor
    image = tmp_path / "a.png"
    Image.new("RGB", (50, 30), (10, 200, 30)).save(image)
    spec = {"items": [{"id": "a", "path": str(image)}], "backbone": "clip_vit_b32", "device": "cpu"}
    totals = module.embed({**spec, "output": str(tmp_path / "out")})
    assert totals == {"images": 1, "dims": 8, "backbone": "clip_vit_b32", "unreadable": 0}  # the projection
    assert asked == [module.image_text.CHECKPOINTS["clip_vit_b32"]]
    assert np.isclose(np.linalg.norm(np.load(tmp_path / "out" / "vectors.npy")[0]), 1)


def _offline(name):
    raise urllib.error.URLError("[Errno 11001] getaddrinfo failed")


def test_main_gives_the_code_of_the_error_for_the_interface(module, tmp_path, monkeypatch, capsys):
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"items": [{"id": "a", "path": "x.jpg"}], "backbone": "nope", "output": "o"}))
    assert module.main(["embed.py", str(spec)]) == 1
    last = json.loads(capsys.readouterr().out.splitlines()[-1])
    assert (last["code"], last["params"]) == ("embed_backbone_unknown", {"name": "nope"})
    monkeypatch.setattr(module, "build_backbone", _offline)  # no internet for the weights
    spec.write_text(json.dumps({"items": [{"id": "a", "path": "x.jpg"}], "backbone": "mobilenet_v3_small"}))
    assert module.main(["embed.py", str(spec)]) == 1
    last = json.loads(capsys.readouterr().out.splitlines()[-1])
    assert last["code"] == "model_download_failed" and "getaddrinfo" in last["message"]
