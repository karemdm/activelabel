import uuid

import fiftyone as fo
import pytest

from activelabel.curation.runs import fiftyone_runs
from activelabel.curation.text_search import fiftyone as tf

pytestmark = pytest.mark.integration


@pytest.fixture
def dataset(tmp_path):
    ds = fo.Dataset(f"test-text-search-{uuid.uuid4().hex[:8]}")
    ds.add_samples([fo.Sample(filepath=str(tmp_path / f"{k}.png"), image_id=f"i{k}") for k in range(4)])
    yield ds
    ds.delete()


def by_image(dataset, field):
    return dict(zip(dataset.values("image_id"), dataset.values(field), strict=True))


def test_a_search_writes_its_scores_and_a_view_best_first(dataset):
    written = tf.publish_search(dataset, "a dog", "clip_vit_b32", {"i2": 0.3, "i0": 0.1, "gone": 0.9})
    assert written == 2  # an image no longer in the dataset is left out
    assert by_image(dataset, tf.SEARCH_FIELD) == {"i0": 0.1, "i1": None, "i2": 0.3, "i3": None}
    view = dataset.load_saved_view(tf.SEARCH_VIEW)
    assert view.values("image_id") == ["i2", "i0"]
    assert fiftyone_runs.RUN_KEYS["text_search"] in dataset.list_runs()


def test_a_new_search_replaces_the_previous_scores(dataset):
    tf.publish_search(dataset, "a dog", "clip_vit_b32", {"i0": 0.5, "i1": 0.4})
    tf.publish_search(dataset, "a cat", "clip_vit_b32", {"i3": 0.2})
    assert by_image(dataset, tf.SEARCH_FIELD) == {"i0": None, "i1": None, "i2": None, "i3": 0.2}
    assert tf.publish_search(dataset, "x", "clip_vit_b32", {"gone": 1.0}) == 0


def test_zero_shot_writes_suggestions_apart_from_the_ground_truth(dataset):
    sample = dataset.first()
    sample["ground_truth"] = fo.Classification(label="cat")
    sample.save()
    written = tf.publish_zero_shot(
        dataset, "siglip_base", "a photo of a {}.", {"i0": ["dog", 0.4], "i1": ["cat", 0.9]}
    )
    assert written == 2
    suggested = by_image(dataset, tf.ZERO_SHOT_FIELD)
    assert suggested["i0"].label == "dog" and suggested["i0"].confidence == pytest.approx(0.4)
    assert suggested["i2"] is None
    assert dataset.first()["ground_truth"].label == "cat"  # the label stays as it was
    assert dataset.load_saved_view(tf.ZERO_SHOT_VIEW).values("image_id") == ["i1", "i0"]
    assert fiftyone_runs.RUN_KEYS["zero_shot"] in dataset.list_runs()
    tf.publish_zero_shot(dataset, "siglip_base", "{}", {"i3": ["cat", 0.5]})
    assert [k for k, v in by_image(dataset, tf.ZERO_SHOT_FIELD).items() if v is not None] == ["i3"]
