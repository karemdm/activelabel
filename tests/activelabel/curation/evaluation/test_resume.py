from activelabel.curation.evaluation import resume
from activelabel.jobs import done_parts
from activelabel.labels.model import Label


class Progress:
    def __init__(self):
        self.updates = []

    def update(self, **fields):
        self.updates.append(fields)


class Pixels:
    def __init__(self):
        self.added = []

    def add(self, image_id, labels):
        self.added.append(image_id)


def items(*ids):
    return [{"id": i, "path": f"{i}.png"} for i in ids]


def events(tmp_path, patches=None, sig="s"):
    patch = (lambda **fields: patches.append(fields)) if patches is not None else (lambda **fields: None)
    return resume.Events(patch, Progress(), tmp_path / "parts", sig)


def test_the_predictions_kept_by_an_earlier_attempt_are_not_asked_again(tmp_path, monkeypatch):
    monkeypatch.setattr(done_parts, "PART_SECONDS", 0.0)
    first = events(tmp_path)
    first({"event": "prediction", "id": "b", "labels": [{"label": "a", "score": 0.9}]})
    first({"event": "skipped", "id": "c"})
    patches = []
    again = events(tmp_path, patches)
    assert again.kept == 2 and [i["id"] for i in again.left(items("a", "b", "c", "d"))] == ["a", "d"]
    again({"event": "progress", "step": 1, "steps": 2})
    assert patches == [{"done": 3, "total": 4}]
    assert events(tmp_path, sig="other").kept == 0  # other settings never reuse them


def test_the_replay_follows_the_order_of_the_part_whatever_the_order_of_the_events(tmp_path):
    collected = events(tmp_path)
    for image_id in ("c", "a"):
        collected({"event": "prediction", "id": image_id, "labels": [{"label": image_id, "score": 0.5}]})
    collected({"event": "skipped", "id": "b"})
    pixels = Pixels()
    predictions, unreadable = collected.replay(items("a", "b", "c"), pixels)
    assert list(predictions) == ["a", "c"] and unreadable == ["b"] and pixels.added == ["a", "c"]
    assert predictions["a"] == [Label("a", score=0.5)]


def test_only_a_canceled_or_interrupted_evaluation_that_kept_something_has_images_left(tmp_path):
    done_parts.save(resume.parts_dir(tmp_path, 1), "s", {"x": []}, [])
    stopped = {"status": "cancelled", "signature": "s", "images": 3}
    assert resume.left(tmp_path, 1, stopped) == 2
    assert resume.left(tmp_path, 1, {**stopped, "status": "failed", "error": "interrupted"}) == 2
    assert resume.left(tmp_path, 1, {**stopped, "status": "failed", "error": "boom"}) == 0
    assert resume.left(tmp_path, 1, {**stopped, "signature": "other"}) == 0
    assert resume.left(tmp_path, 2, stopped) == 0
    assert resume.resumable({}) is False
