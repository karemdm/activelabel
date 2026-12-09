import numpy as np
import pytest
from PIL import Image
from tiny_hf import TinyTokenizer, tiny_clip, tiny_clip_processor, tiny_siglip
from worker_loader import load_worker

from activelabel.curation.similarity import embedding_models


@pytest.fixture(scope="module")
def module():
    return load_worker("image_text")


@pytest.fixture
def hub(module, monkeypatch):
    """The Hub answers with tiny networks built from configurations: nothing is downloaded."""
    tf = module.hf_models.transformers
    if tf is None:
        pytest.skip("transformers is not installed")
    torch = pytest.importorskip("torch")
    tokenizer = TinyTokenizer(torch)
    asked = []
    builders = {module.CHECKPOINTS["clip_vit_b32"]: tiny_clip, module.CHECKPOINTS["siglip_base"]: tiny_siglip}
    monkeypatch.setattr(
        tf.AutoModel, "from_pretrained", lambda c: asked.append(c) or builders[c](module.hf_models)
    )
    monkeypatch.setattr(tf.AutoTokenizer, "from_pretrained", lambda c: tokenizer)
    monkeypatch.setattr(
        tf.AutoImageProcessor, "from_pretrained", lambda c: tiny_clip_processor(module.hf_models)
    )
    return tokenizer, asked


def test_the_checkpoints_are_those_of_the_application(module):
    for model in embedding_models.MODELS:
        if model.text:
            assert module.CHECKPOINTS[model.key] == model.checkpoint


def test_an_unknown_model_is_refused(module):
    with pytest.raises(ValueError, match="Unknown image-text model"):
        module.checkpoint("dinov2_small")


def test_without_transformers_the_error_says_what_is_missing(module, monkeypatch):
    monkeypatch.setattr(module.hf_models, "transformers", None)
    with pytest.raises(ValueError, match="transformers"):
        module.checkpoint("clip_vit_b32")


def test_clip_texts_have_length_one_and_the_learned_scale(module, hub):
    tokenizer, asked = hub
    vectors, scale, bias = module.encode_texts("clip_vit_b32", ["a dog", "a cat"], "cpu")
    assert vectors.shape == (2, 8) and vectors.dtype == np.float32
    assert np.allclose(np.linalg.norm(vectors, axis=1), 1)
    assert scale == pytest.approx(1 / 0.07, rel=1e-3) and bias == 0.0  # CLIP's initial temperature
    assert tokenizer.calls == [True] and asked == [module.CHECKPOINTS["clip_vit_b32"]]


def test_siglip_texts_are_padded_to_the_full_length_and_have_a_bias(module, hub):
    tokenizer, _ = hub
    network = module.load_model("siglip_base")
    network.logit_bias.data.fill_(-10.0)  # SigLIP's learned bias (a random network starts at 0)
    vectors, scale, bias = module.encode_texts("siglip_base", ["a dog"], "cpu", network)
    assert vectors.shape == (1, 16) and tokenizer.calls == ["max_length"]
    assert scale > 0 and bias == pytest.approx(-10.0)


def test_the_image_features_are_in_the_space_of_the_texts(module, hub):
    network = module.ImageFeatures(module.load_model("clip_vit_b32"))
    tensor = module.Preprocess("clip_vit_b32")(Image.new("RGB", (50, 30), (10, 200, 30)))
    assert tuple(tensor.shape) == (3, 32, 32)  # the processor's resize and centre crop
    assert tuple(network(tensor.unsqueeze(0)).shape) == (1, 8)  # the same projection as the texts
