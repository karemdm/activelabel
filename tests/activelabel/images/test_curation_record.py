from concurrent.futures import ThreadPoolExecutor

import pytest

from activelabel.core.errors import CodedError
from activelabel.core.storage import read_json, write_json
from activelabel.images import curation_record
from activelabel.images.curation_record import (
    Thresholds,
    curation_path,
    duplicate_group_of,
    flagged_duplicates,
    hash_pairs,
    load_duplicate_of,
    load_thresholds,
    save_duplicate_of,
    save_thresholds,
)
from activelabel.images.manifest import ImageRecord


def test_thresholds_roundtrip(tmp_path):
    assert load_thresholds(tmp_path) == Thresholds()
    save_thresholds(tmp_path, Thresholds(min_side=100, dark=30.0))
    loaded = load_thresholds(tmp_path)
    assert loaded.min_side == 100 and loaded.dark == 30.0 and loaded.bright == Thresholds().bright


def test_small_images_default_to_64_pixels_not_a_network_input_size():
    """224 px (a network input size) flagged 38 of 40 example images as small (#3981)."""
    assert Thresholds().min_side == 64


def test_a_threshold_out_of_its_limits_is_a_coded_error():
    """The Limits panel showed "dark must be between 0 and 255." in English inside the pt interface."""
    with pytest.raises(CodedError) as caught:
        Thresholds(dark=-5)
    assert caught.value.code == "curation_threshold_range"
    assert caught.value.params == {"threshold": "dark", "min": 0, "max": 255}
    with pytest.raises(CodedError) as caught:
        Thresholds(min_side=10.5)
    assert caught.value.code == "curation_threshold_not_whole"
    with pytest.raises(CodedError) as caught:
        Thresholds(bright="x")  # type: ignore[arg-type]
    assert caught.value.code == "curation_threshold_not_number"


def test_contradictory_limits_are_refused_and_a_saved_pair_is_ignored(tmp_path):
    """#340: dark above bright, or blur_floor above blur_ceiling, flagged almost every image."""
    for kwargs, low, high in (
        ({"dark": 200, "bright": 10}, "dark", "bright"),
        ({"blur_floor": 500, "blur_ceiling": 5}, "blur_floor", "blur_ceiling"),
    ):
        with pytest.raises(CodedError) as caught:
            Thresholds(**kwargs)
        assert caught.value.code == "curation_threshold_order"
        assert caught.value.params == {"low": low, "high": high}
    assert Thresholds(dark=100, bright=100).dark == 100  # equal limits do not contradict each other
    write_json(curation_path(tmp_path), {"thresholds": {"dark": 200, "bright": 10, "min_side": 300}})
    loaded = load_thresholds(tmp_path)  # an older version saved the pair: both go back to the defaults
    assert (loaded.dark, loaded.bright, loaded.min_side) == (Thresholds().dark, Thresholds().bright, 300)
    write_json(curation_path(tmp_path), {"thresholds": {"dark": 250, "bright": 255}})
    assert load_thresholds(tmp_path).dark == 250  # a valid pair is kept though one value is above a default


def test_the_embedding_distance_has_limits():
    with pytest.raises(CodedError):
        Thresholds(embedding_distance=0.5)
    assert Thresholds(embedding_distance=0).embedding_distance == 0.0


def test_hash_pairs_yields_the_close_pairs_with_their_bits():
    hashes = ["0" * 16, "0" * 15 + "3", "f" * 16]
    found = {(a, b): bits for a, b, bits in hash_pairs(hashes, 2)}
    assert found == {(0, 1): 2}
    assert not list(hash_pairs(hashes, 1))
    assert {(a, b) for a, b, _ in hash_pairs(hashes, 64)} == {(0, 1), (0, 2), (1, 2)}


def test_the_duplicate_map_roundtrip_and_its_flagged_part(tmp_path):
    assert load_duplicate_of(tmp_path) == {}
    save_duplicate_of(tmp_path, {"b": "a", "c": "a"})
    assert load_duplicate_of(tmp_path) == {"b": "a", "c": "a"}
    assert flagged_duplicates(load_duplicate_of(tmp_path), {"b": ["near_duplicate"], "c": []}) == {"b": "a"}
    assert duplicate_group_of(load_duplicate_of(tmp_path), "c") == {"a", "b", "c"}
    assert duplicate_group_of(load_duplicate_of(tmp_path), "z") == set()


def test_a_problem_kept_by_a_person_stops_counting_but_a_new_one_does(tmp_path):
    """open_issues drops the problems an image was kept with; new ones and informative checks stay (#2939)."""
    image = ImageRecord("a", "a.png", "images/a.png", 8, 8, 1, "t", issues=["dark", "small", "blurry"])
    assert curation_record.load_reviewed(tmp_path) == {}
    curation_record.save_reviewed(tmp_path, {"a": ["dark"]})
    reviewed = curation_record.load_reviewed(tmp_path)
    assert curation_record.open_issues(image, reviewed) == ["small", "blurry"]
    assert curation_record.open_issues(image, {}) == ["dark", "small", "blurry"]
    curation_record.save_reviewed(tmp_path, {"a": ["dark", "blurry"]})
    assert curation_record.open_issues(image, curation_record.load_reviewed(tmp_path)) == ["small"]
    left = curation_record.open_issues(image, curation_record.load_reviewed(tmp_path))
    assert not curation_record.has_problem(left)
    curation_record.save_reviewed(tmp_path, {})
    assert curation_record.load_reviewed(tmp_path) == {} and "reviewed" not in read_json(
        curation_record.curation_path(tmp_path), {}
    )


@pytest.mark.parametrize(
    ("issues", "kept"),
    [
        ([], None),
        (["small"], None),
        (["dark", "small"], None),
        (["dark"], ["dark"]),
        (["dark", "blurry"], ["dark"]),
    ],
)
def test_has_open_problem_says_what_has_problem_of_open_issues_says(issues, kept):
    """#3140: the same answer without building the list of open issues for each image."""
    image = ImageRecord("a", "a.png", "images/a.png", 8, 8, 1, "t", issues=issues)
    reviewed = {"a": kept} if kept else {}
    expected = curation_record.has_problem(curation_record.open_issues(image, reviewed))
    assert curation_record.has_open_problem(image, reviewed) is expected


def test_limit_ranges_are_the_table_the_server_checks_against():
    ranges = curation_record.limit_ranges()
    assert set(ranges) == set(curation_record.LIMITS)
    for name, (low, high) in curation_record.LIMITS.items():
        assert (ranges[name]["min"], ranges[name]["max"]) == (low, high)
        partner = dict(curation_record.ORDERED).get(name)  # a low limit at its top needs its pair there too
        top = {name: high, **({partner: high} if partner else {})}
        curation_record.Thresholds(**top)  # the ends of the range the field shows are accepted
        with pytest.raises(CodedError):
            curation_record.Thresholds(**{name: high + 1})  # one above is refused
    assert ranges["min_side"]["whole"] and not ranges["blur_relative"]["whole"]


def test_each_writer_of_curation_json_keeps_the_entries_of_the_others(tmp_path):
    """An analysis saving the duplicate map while a person keeps images dropped one of the two."""
    save_duplicate_of(tmp_path, {"b": "a"}, {"c": "a"})
    curation_record.save_reviewed(tmp_path, {"b": ["dark"]})
    save_thresholds(tmp_path, Thresholds(min_side=100))
    curation_record.update_curation(tmp_path, {"kept_by_hand": ["a"]})
    assert load_duplicate_of(tmp_path) == {"b": "a"}
    assert curation_record.load_label_conflicts(tmp_path) == {"c": "a"}
    assert curation_record.load_reviewed(tmp_path) == {"b": ["dark"]}
    assert curation_record.load_kept_by_hand(tmp_path) == ["a"]
    curation_record.save_reviewed(tmp_path, {})
    assert "reviewed" not in read_json(curation_path(tmp_path)) and load_thresholds(tmp_path).min_side == 100


def test_writers_at_the_same_time_all_stay_in_curation_json(tmp_path):
    keys = [f"k{n}" for n in range(16)]
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda key: curation_record.update_curation(tmp_path, {key: 1}), keys))
    assert set(keys) <= set(read_json(curation_path(tmp_path)))


def test_update_curation_takes_out_the_keys_dropped(tmp_path):
    curation_record.update_curation(tmp_path, {"duplicate_of": {"b": "a"}, "thresholds": {}})
    curation_record.update_curation(tmp_path, {}, dropped=("duplicate_of",))
    assert read_json(curation_path(tmp_path)) == {"thresholds": {}}
    with curation_record.locked(tmp_path):  # reentrant: a writer holding it still saves
        save_duplicate_of(tmp_path, {"c": "a"})
    assert load_duplicate_of(tmp_path) == {"c": "a"}


def _record(key, issues, status="active"):
    return ImageRecord(key, f"{key}.png", f"images/{key}.png", 8, 8, 1, "t", issues=issues, status=status)


def test_to_keep_lists_the_active_images_with_a_problem_not_kept_yet():
    """#4574: what "Keep" keeps, so its button counts the same images."""
    record = _record
    records = [
        record("a", ["dark"]),
        record("b", ["small"]),
        record("c", ["blurry"], "excluded"),
        record("d", ["dark", "blurry"]),
        record("e", []),
    ]
    reviewed = {"d": ["dark", "blurry"]}
    assert curation_record.to_keep(records, reviewed, "abcde") == {"a": ["dark"]}
    assert curation_record.to_keep(records, {"d": ["dark"]}, ["d"]) == {
        "d": ["dark", "blurry"]
    }  # a new problem
