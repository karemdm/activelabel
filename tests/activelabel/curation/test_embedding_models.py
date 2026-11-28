import pytest

from activelabel.curation import embedding_models
from activelabel.errors import CodedError


def test_the_default_is_the_small_torchvision_network():
    default = embedding_models.get(embedding_models.DEFAULT)
    assert default.source == "torchvision" and default.packages == ()
    assert [m.key for m in embedding_models.MODELS if m.key == embedding_models.DEFAULT] == [default.key]


def test_dinov2_comes_from_the_hub_with_its_licence_and_needs_transformers():
    for key in ("dinov2_small", "dinov2_base"):
        model = embedding_models.get(key)
        assert model.source == "huggingface" and model.licence == "Apache-2.0"
        assert model.checkpoint.startswith("facebook/dinov2-")
        assert embedding_models.packages(key) == (*embedding_models.BASE_PACKAGES, "transformers")
    assert embedding_models.packages(embedding_models.DEFAULT) == embedding_models.BASE_PACKAGES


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
