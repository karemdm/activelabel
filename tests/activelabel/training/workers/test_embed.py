import json

import numpy as np
import pytest
from PIL import Image
from worker_loader import load_worker

from activelabel.curation import embedding_models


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
    assert events == ["progress", "skipped", "progress"]


def test_the_worker_offers_the_models_of_the_application(module):
    offered = {*module.BACKBONES, *module.HF_BACKBONES}
    assert {m.key for m in embedding_models.MODELS} <= offered
    for model in embedding_models.MODELS:
        if model.source == "huggingface":
            assert module.HF_BACKBONES[model.key] == model.checkpoint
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
