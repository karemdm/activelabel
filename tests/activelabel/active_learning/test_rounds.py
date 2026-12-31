import pytest

from activelabel.active_learning import rounds

EARLY = "2026-01-01T00:00:00+00:00"
LATER = "2026-01-02T00:00:00+00:00"


def model(number, created, metric="accuracy", value=0.5):
    return {"number": number, "created": created, "metric": metric, "value": value}


def test_the_first_round_is_number_one_and_keeps_how_it_was_chosen(tmp_path):
    entry, new = rounds.RoundStore(tmp_path).create(
        ["a", "b"], run=3, strategy="entropy", diversity="kcenter"
    )
    assert new is True
    assert entry["number"] == 1 and entry["images"] == ["a", "b"] and entry["created"]
    assert (entry["run"], entry["strategy"], entry["diversity"]) == (3, "entropy", "kcenter")


def test_rounds_are_numbered_in_order_and_listed_newest_first(tmp_path):
    store = rounds.RoundStore(tmp_path)
    assert store.list() == []
    store.create(["a"])
    store.create(["b"])
    store.create(["c"])
    assert [r["number"] for r in store.list()] == [3, 2, 1]
    assert [r["images"] for r in store.list()] == [["c"], ["b"], ["a"]]


def test_the_same_images_again_give_back_the_newest_round(tmp_path):
    store = rounds.RoundStore(tmp_path)
    first, _ = store.create(["a", "b"])
    again, new = store.create(["a", "b"], run=9)
    assert new is False and again == first
    assert len(store.list()) == 1


def test_the_same_images_in_another_order_are_a_new_round(tmp_path):
    store = rounds.RoundStore(tmp_path)
    store.create(["a", "b"])
    entry, new = store.create(["b", "a"])
    assert new is True and entry["number"] == 2


def test_the_same_images_as_an_older_round_are_a_new_round(tmp_path):
    store = rounds.RoundStore(tmp_path)
    store.create(["a"])
    store.create(["b"])
    entry, new = store.create(["a"])
    assert new is True and entry["number"] == 3


def test_rounds_survive_a_new_store_object(tmp_path):
    rounds.RoundStore(tmp_path).create(["a"])
    assert [r["number"] for r in rounds.RoundStore(tmp_path).list()] == [1]
    assert rounds.RoundStore(tmp_path).create(["b"])[0]["number"] == 2


def test_progress_counts_the_size_and_the_annotated_images():
    stored = [{"number": 1, "created": EARLY, "run": 2, "images": ["a", "b", "c"]}]
    (view,) = rounds.progress(stored, ["a", "c", "z"], [])
    assert view["size"] == 3 and view["annotated"] == 2
    assert view["number"] == 1 and view["run"] == 2
    assert "images" not in view


def test_progress_without_model_has_no_after():
    stored = [{"number": 1, "created": EARLY, "images": ["a"]}]
    assert rounds.progress(stored, [], [])[0]["after"] is None


def test_progress_after_is_the_newest_model_saved_before_the_next_round():
    stored = [
        {"number": 2, "created": LATER, "images": ["c"]},
        {"number": 1, "created": EARLY, "images": ["a", "b"]},
    ]
    models = [
        model(1, "2025-12-31T00:00:00+00:00", value=0.1),  # before every round
        model(2, "2026-01-01T06:00:00+00:00", value=0.6),
        model(3, "2026-01-01T12:00:00+00:00", value=0.7),  # the newest one before round 2
        model(4, "2026-01-02T05:00:00+00:00", value=0.9),  # after round 2
    ]
    newest, oldest = rounds.progress(stored, [], models)
    assert newest["after"] == {"number": 4, "metric": "accuracy", "value": 0.9}
    assert oldest["after"] == {"number": 3, "metric": "accuracy", "value": 0.7}


def test_progress_a_model_saved_with_the_round_counts_as_after_it():
    stored = [{"number": 1, "created": EARLY, "images": ["a"]}]
    assert rounds.progress(stored, [], [model(7, EARLY)])[0]["after"]["number"] == 7


def test_progress_a_model_made_before_the_newest_round_is_not_after_it():
    stored = [
        {"number": 2, "created": LATER, "images": ["b"]},
        {"number": 1, "created": EARLY, "images": ["a"]},
    ]
    newest, oldest = rounds.progress(stored, [], [model(1, "2026-01-01T12:00:00+00:00")])
    assert newest["after"] is None
    assert oldest["after"]["number"] == 1


def test_progress_does_not_depend_on_the_order_of_the_models():
    stored = [{"number": 1, "created": EARLY, "images": ["a"]}]
    models = [model(2, "2026-01-01T12:00:00+00:00"), model(1, "2026-01-01T06:00:00+00:00")]
    assert rounds.progress(stored, [], models)[0]["after"]["number"] == 2


def test_progress_of_a_model_without_metric_keeps_none():
    stored = [{"number": 1, "created": EARLY, "images": ["a"]}]
    after = rounds.progress(stored, [], [{"number": 1, "created": LATER}])[0]["after"]
    assert after == {"number": 1, "metric": None, "value": None}


def test_useful_order_without_rounds_has_no_round():
    assert rounds.useful_order([], ["a"]) == {"round": None, "items": []}


def test_useful_order_keeps_the_newest_round_and_its_images_still_to_annotate():
    """#4075: the stored reasons go with each image; the annotated ones leave the order."""
    newest = {"number": 2, "images": ["c", "a", "b"], "run": 1, "reasons": ["looks_new", "unsure", None]}
    older = {"number": 1, "images": ["d"], "run": None}
    assert rounds.useful_order([newest, older], ["a", "b", "d"]) == {
        "round": 2,
        "items": [{"id": "a", "reason": "unsure"}, {"id": "b", "reason": "unsure"}],
    }


@pytest.mark.parametrize(("run", "reason"), [(3, "unsure"), (None, "variety")])
def test_useful_order_of_a_round_kept_before_the_reasons(run, reason):
    entry = {"number": 1, "images": ["a"], "run": run}
    assert rounds.useful_order([entry], ["a"])["items"] == [{"id": "a", "reason": reason}]
