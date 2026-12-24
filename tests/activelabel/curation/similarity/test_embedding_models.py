import pytest

from activelabel.core.errors import CodedError
from activelabel.curation.similarity import embedding_models
from activelabel.training.environment.packages import IMAGE_PACKAGES


def test_the_default_is_the_small_torchvision_network():
    default = embedding_models.get(embedding_models.DEFAULT)
    assert default.source == "torchvision" and default.packages == ()
    assert [m.key for m in embedding_models.MODELS if m.key == embedding_models.DEFAULT] == [default.key]


def test_dinov2_comes_from_the_hub_with_its_licence_and_needs_transformers():
    for key in ("dinov2_small", "dinov2_base"):
        model = embedding_models.get(key)
        assert model.source == "huggingface" and model.licence == "Apache-2.0"
        assert model.checkpoint.startswith("facebook/dinov2-")
        assert embedding_models.packages(key) == (*IMAGE_PACKAGES, "transformers")
    assert embedding_models.packages(embedding_models.DEFAULT) == IMAGE_PACKAGES


def test_gated_models_are_not_offered():
    assert not [m for m in embedding_models.MODELS if "dinov3" in m.key or "dinov3" in m.checkpoint]


def test_an_unknown_model_is_a_coded_error():
    with pytest.raises(CodedError) as error:
        embedding_models.get("dinov3_small")
    assert error.value.code == "embedding_model_unknown" and error.value.params == {"model": "dinov3_small"}
    with pytest.raises(CodedError):
        embedding_models.packages("nope")


def test_the_listing_marks_the_default_and_carries_what_the_interface_shows():
    rows = embedding_models.listing()
    assert [r["key"] for r in rows] == [m.key for m in embedding_models.MODELS]
    assert [r["key"] for r in rows if r["default"]] == [embedding_models.DEFAULT]
    assert {"label", "source", "checkpoint", "licence", "size_mb", "packages"} <= set(rows[0])


def test_the_image_text_models_are_open_and_say_how_they_score_texts():
    clip, siglip = embedding_models.get("clip_vit_b32"), embedding_models.get("siglip_base")
    assert (clip.licence, clip.text) == ("MIT", "softmax") and clip.checkpoint.startswith("laion/")
    assert (siglip.licence, siglip.text) == ("Apache-2.0", "sigmoid") and "sentencepiece" in siglip.packages
    assert [m.key for m in embedding_models.MODELS if m.text] == ["clip_vit_b32", "siglip_base"]


def test_only_the_image_text_models_read_text():
    assert embedding_models.reads_text("clip_vit_b32") and embedding_models.reads_text("siglip_base")
    assert not embedding_models.reads_text(embedding_models.DEFAULT)
    assert not embedding_models.reads_text("dinov2_small") and not embedding_models.reads_text("gone")
