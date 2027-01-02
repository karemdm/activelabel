from activelabel.labels.model import Label
from activelabel.labels.provenance import (
    ACCEPTED_BATCH,
    CONFIRMED,
    CORRECTED,
    person_boxes_win,
    settle_sources,
    teaches,
)

BOX = [0.1, 0.1, 0.3, 0.3]
MOVED = [0.2, 0.1, 0.3, 0.3]


def test_the_origin_goes_and_comes_back_with_the_label():
    label = Label("cat", bbox=BOX, source=ACCEPTED_BATCH)
    assert label.as_dict()["source"] == ACCEPTED_BATCH
    assert Label.from_dict(label.as_dict()) == label
    assert label.copy() == label
    assert "source" not in Label("cat").as_dict()  # a person's label is stored as before


def test_an_unchanged_label_keeps_its_origin_whatever_the_client_says():
    stored = [Label("cat", bbox=BOX, source=ACCEPTED_BATCH), Label("dog", bbox=MOVED)]
    sent = [Label("cat", bbox=BOX), Label("dog", bbox=MOVED, source=CONFIRMED)]
    assert [lb.source for lb in settle_sources(stored, sent)] == [ACCEPTED_BATCH, None]


def test_4174_a_batch_label_is_confirmed_as_it_is_and_the_confirmation_can_be_undone():
    stored = [Label("cat", bbox=BOX, source=ACCEPTED_BATCH), Label("dog", bbox=MOVED)]
    sent = [Label("cat", bbox=BOX, source=CONFIRMED), Label("dog", bbox=MOVED, source=ACCEPTED_BATCH)]
    confirmed = settle_sources(stored, sent)
    assert [lb.source for lb in confirmed] == [CONFIRMED, None]  # a person's label never becomes unchecked
    undone = settle_sources(confirmed, [Label("cat", bbox=BOX, source=ACCEPTED_BATCH)])
    assert undone[0].source == ACCEPTED_BATCH
    kept = [Label("cat", bbox=BOX, source=CORRECTED)]
    assert settle_sources(kept, [Label("cat", bbox=BOX, source=ACCEPTED_BATCH)])[0].source == CORRECTED


def test_a_changed_batch_label_was_checked_by_someone_and_is_corrected():
    stored = [Label("cat", bbox=BOX, source=ACCEPTED_BATCH)]
    moved = settle_sources(stored, [Label("cat", bbox=MOVED, source=ACCEPTED_BATCH)])
    renamed = settle_sources(stored, [Label("dog", bbox=BOX, source=ACCEPTED_BATCH)])
    assert moved[0].source == CORRECTED and renamed[0].source == CORRECTED


def test_a_suggestion_accepted_one_by_one_is_confirmed_and_changed_is_corrected():
    stored = [Label("cat", bbox=BOX, score=0.9, model="m1")]
    assert settle_sources(stored, [Label("cat", bbox=BOX, source=CONFIRMED)])[0].source == CONFIRMED
    assert settle_sources(stored, [Label("cat", bbox=BOX)])[0].source == CONFIRMED  # accepted, no origin said
    assert settle_sources(stored, [Label("dog", bbox=BOX, source=CORRECTED)])[0].source == CORRECTED
    assert settle_sources(stored, [Label("cat", bbox=MOVED, source=CONFIRMED)])[0].source == CORRECTED


def test_a_client_never_makes_an_unchecked_label_nor_an_origin_for_a_suggestion():
    assert settle_sources([], [Label("cat", bbox=BOX, source=ACCEPTED_BATCH)])[0].source == CORRECTED
    assert settle_sources([], [Label("cat", bbox=BOX)])[0].source is None
    pending = settle_sources([], [Label("cat", bbox=BOX, score=0.4, source=CONFIRMED)])
    assert pending[0].source is None and pending[0].score == 0.4


def test_a_batch_label_teaches_only_when_the_project_allows_it():
    images = {
        "a": [Label("cat", source=ACCEPTED_BATCH)],
        "b": [Label("cat", source=CONFIRMED), Label("dog", source=CORRECTED)],
        "c": [],
    }
    assert not teaches(images["a"], False) and teaches(images["a"], True)
    assert teaches(images["b"], False) and teaches(images["c"], False)


def test_an_interpolated_box_teaches_and_keeps_its_mark_only_unchanged():
    filled = Label("cat", bbox=BOX, track=3, interpolated=True)
    assert teaches([Label("cat", bbox=BOX), filled], False)
    kept, moved, confirmed, made = settle_sources(
        [filled],
        [
            Label("cat", bbox=BOX, track=3, interpolated=True),
            Label("cat", bbox=MOVED, track=3, interpolated=True),
            Label("cat", bbox=BOX, track=3),
            Label("dog", bbox=BOX, track=4, interpolated=True),
        ],
    )
    assert (kept.interpolated, moved.interpolated, confirmed.interpolated, made.interpolated) == (
        True,
        None,
        None,
        None,
    )
    assert teaches([confirmed], False)


def test_4495_a_box_of_a_person_beats_a_filled_box_of_its_track_and_is_never_dropped():
    person = Label("cat", bbox=MOVED, track=3)
    filled = Label("cat", bbox=BOX, track=3, interpolated=True)
    other = Label("dog", bbox=BOX, track=4, interpolated=True)
    free = Label("dog", bbox=MOVED)
    assert person_boxes_win([filled, person, other, free]) == [person, other, free]
    alone = [filled, other, free]
    assert person_boxes_win(alone) is alone


def test_4496_the_confirmation_of_a_filled_box_can_be_taken_back():
    confirmed = Label("cat", bbox=BOX, track=3)
    back, moved, untracked = settle_sources(
        [confirmed, Label("dog", bbox=BOX)],
        [
            Label("cat", bbox=BOX, track=3, interpolated=True),
            Label("cat", bbox=MOVED, track=3, interpolated=True),
            Label("dog", bbox=BOX, interpolated=True),
        ],
    )
    assert (back.interpolated, moved.interpolated, untracked.interpolated) == (True, None, None)
