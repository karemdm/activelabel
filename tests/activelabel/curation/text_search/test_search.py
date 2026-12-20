import os

import numpy as np
import pytest

from activelabel.core.errors import CodedError
from activelabel.curation.text_search import search as text_search


def unit(*rows):
    vectors = np.array(rows, dtype=np.float32)
    return vectors / np.linalg.norm(vectors, axis=1, keepdims=True)


def test_a_description_is_trimmed_and_its_spaces_collapsed():
    assert text_search.clean_text("  a  dog\n at night ") == "a dog at night"


@pytest.mark.parametrize(("text", "code"), [("   ", "text_query_empty"), ("x" * 201, "text_query_long")])
def test_an_empty_or_too_long_description_is_refused(text, code):
    with pytest.raises(CodedError) as error:
        text_search.clean_text(text)
    assert error.value.code == code


def test_each_class_gets_a_prompt_with_its_name_read_as_words():
    prompts = text_search.class_prompts(["traffic_light", "fire-hydrant", "cat"])
    assert prompts == ["a photo of a traffic light.", "a photo of a fire hydrant.", "a photo of a cat."]
    assert text_search.class_prompts(["dog"], "  {} at night ") == ["dog at night"]


@pytest.mark.parametrize("template", ["a photo", "{} and {}"])
def test_a_template_needs_exactly_one_place_for_the_class(template):
    with pytest.raises(CodedError) as error:
        text_search.class_prompts(["a", "b"], template)
    assert error.value.code == "zero_shot_template"


def test_the_images_are_ranked_by_their_cosine_with_the_description():
    vectors = unit([1, 0], [0.6, 0.8], [0, 1])
    ranked = text_search.rank(["a", "b", "c"], vectors, unit([0, 1])[0])
    assert list(ranked) == ["c", "b", "a"]
    assert ranked["c"] == pytest.approx(1.0) and ranked["b"] == pytest.approx(0.8) and ranked["a"] == 0.0


def test_softmax_shares_the_probability_between_the_classes():
    probs = text_search.probabilities(np.array([[2.0, 0.0], [0.0, 0.0]]), "softmax")
    assert probs.sum(axis=1) == pytest.approx([1.0, 1.0])
    assert probs[0, 0] > probs[0, 1] and probs[1, 0] == pytest.approx(0.5)


def test_sigmoid_scores_each_class_on_its_own():
    probs = text_search.probabilities(np.array([[0.0, -100.0]]), "sigmoid")
    assert probs[0, 0] == pytest.approx(0.5) and probs[0, 1] == pytest.approx(0.0)


def test_an_unknown_scoring_is_an_error():
    with pytest.raises(ValueError, match="scoring"):
        text_search.probabilities(np.zeros((1, 2)), "nope")


def test_each_image_gets_its_most_probable_class_and_that_confidence():
    vectors = unit([1, 0.1], [0.1, 1])
    classes = unit([1, 0], [0, 1])
    got = text_search.classify(["a", "b"], vectors, classes, ["cat", "dog"], 100.0, 0.0, "softmax")
    assert [got["a"][0], got["b"][0]] == ["cat", "dog"]
    assert 0.99 < got["a"][1] <= 1.0


def test_siglip_confidences_use_the_bias():
    vectors = unit([1, 0])
    classes = unit([1, 0], [0, 1])
    low = text_search.classify(["a"], vectors, classes, ["cat", "dog"], 10.0, -10.0, "sigmoid")
    assert low["a"][0] == "cat" and low["a"][1] == pytest.approx(0.5)


def test_the_summary_counts_the_images_of_each_class():
    summary = text_search.class_summary(
        {"a": ["cat", 0.9], "b": ["cat", 0.5], "c": ["dog", 0.6]}, ["cat", "dog", "x"]
    )
    assert summary == [
        {"name": "cat", "images": 2, "confidence": 0.7},
        {"name": "dog", "images": 1, "confidence": 0.6},
        {"name": "x", "images": 0, "confidence": 0.0},
    ]


def test_the_cache_answers_only_for_texts_of_the_same_model(tmp_path):
    cache = text_search.TextCache(tmp_path)
    assert cache.get("clip_vit_b32", ["a dog"]) is None
    cache.put("clip_vit_b32", ["a dog", "a cat"], unit([1, 0], [0, 1]), 100.0, 0.0)
    vectors, scale, bias = cache.get("clip_vit_b32", ["a cat"])
    assert vectors.tolist() == [[0.0, 1.0]] and (scale, bias) == (100.0, 0.0)
    assert cache.get("clip_vit_b32", ["a cat", "a bird"]) is None  # one missing: the worker embeds them all
    assert cache.get("siglip_base", ["a cat"]) is None
    cache.put("siglip_base", ["a bird"], unit([1, 1]), 10.0, -10.0)  # another model: the old texts go
    assert cache.get("clip_vit_b32", ["a cat"]) is None and cache.get("siglip_base", ["a bird"]) is not None


def test_the_cache_keeps_the_newest_texts(tmp_path, monkeypatch):
    monkeypatch.setattr(text_search, "CACHE_LIMIT", 2)
    cache = text_search.TextCache(tmp_path)
    for text in ("one", "two", "three"):
        cache.put("m", [text], unit([1, 0]), 1.0, 0.0)
    assert cache.get("m", ["one"]) is None and cache.get("m", ["two", "three"]) is not None


def test_the_stores_use_their_own_files(tmp_path):
    text_search.search_store(tmp_path).update(query="q")
    text_search.zero_shot_store(tmp_path).update(template="t")
    assert (tmp_path / text_search.SEARCH_FILE).exists() and (tmp_path / text_search.ZERO_SHOT_FILE).exists()
    assert text_search.search_store(tmp_path).read() == {"query": "q"}


def test_matches_reads_the_search_file_again_only_when_it_changed(tmp_path, monkeypatch):
    """#1743: the scores of the last search are parsed once while the file stays the same."""
    store = text_search.search_store(tmp_path)
    store.update(query="a red flower", scores={"a": 0.9, "b": 0.5, "c": 0.1})
    old = 1_000_000_000_000_000_000
    os.utime(store.path, ns=(old, old))
    reads = []
    real = text_search.read_json
    monkeypatch.setattr(text_search, "read_json", lambda *a: reads.append(1) or real(*a))
    assert text_search.matches(tmp_path, " a  red flower", {"a", "c"}, 5) == {"a": 0.9, "c": 0.1}
    assert text_search.matches(tmp_path, "a red flower", {"a", "b", "c"}, 2) == {"a": 0.9, "b": 0.5}
    assert len(reads) == 1
    with pytest.raises(CodedError):
        text_search.matches(tmp_path, "a blue flower", {"a"}, 5)
    store.update(query="a blue flower", scores={"b": 0.7})
    assert text_search.matches(tmp_path, "a blue flower", {"a", "b"}, 5) == {"b": 0.7}
