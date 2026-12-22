"""Tests for activelabel.preannotate.marks."""

from activelabel.labels.model import Label
from activelabel.preannotate import marks

SIG = marks.signature(1, {"confidence": 0.5}, None, None)


def test_signature_changes_with_model_settings_classes_and_prompts():
    assert SIG == marks.signature(1, {"confidence": 0.5}, None, None)
    assert SIG != marks.signature(2, {"confidence": 0.5}, None, None)
    assert SIG != marks.signature(1, {"confidence": 0.4}, None, None)
    assert SIG != marks.signature(1, {"confidence": 0.5}, ["a"], None)
    assert marks.signature(1, {}, ["b", "a"], None) == marks.signature(1, {}, ["a", "b"], None)
    assert SIG != marks.signature(1, {"confidence": 0.5}, None, {"a": "cat"})


def test_remaining_skips_what_the_same_run_settled(tmp_path):
    guess = Label("a", score=0.9, model="m1")
    marks.record(tmp_path, SIG, {"found": [guess], "nothing": []})
    images = {"found": [guess]}  # the suggestion still waits; "nothing" is still unlabelled
    assert marks.remaining(tmp_path, ["found", "nothing", "new"], SIG, images) == ["new"]


def test_remaining_predicts_again_after_a_reject_other_settings_or_a_marked_image_that_gained_a_suggestion(
    tmp_path,
):
    guess = Label("a", score=0.9, model="m1")
    marks.record(tmp_path, SIG, {"found": [guess], "nothing": []})
    assert marks.remaining(tmp_path, ["found"], SIG, {}) == [
        "found"
    ]  # rejected: the labels no longer show it
    other = marks.signature(1, {"confidence": 0.1}, None, None)
    assert marks.remaining(tmp_path, ["nothing"], other, {}) == ["nothing"]
    assert marks.remaining(tmp_path, ["nothing"], SIG, {"nothing": [guess]}) == ["nothing"]


def test_a_later_run_replaces_the_mark(tmp_path):
    other = marks.signature(2, {}, None, None)
    marks.record(tmp_path, SIG, {"x": []})
    marks.record(tmp_path, other, {"x": []})
    assert marks.remaining(tmp_path, ["x"], SIG, {}) == ["x"]
    assert marks.remaining(tmp_path, ["x"], other, {}) == []
    marks.record(tmp_path, SIG, {})
