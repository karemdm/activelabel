import random

import pytest

from activelabel.core.errors import CodedError
from activelabel.training.catalog.registry import get_model
from activelabel.training.runs.search import capacity, check, combinations, draw, values

RESNET = [get_model("resnet18")]
SPACE = {
    "lr": {"min": 1e-5, "max": 1e-2, "scale": "log"},
    "batch_size": [8, 16, 32],
    "epochs": {"min": 5, "max": 20},
}


def _search(**kw):
    return {"trials": 10, "seed": 3, "space": SPACE, **kw}


def test_the_same_search_draws_the_same_combinations():
    first = combinations(check(_search(), RESNET, ()))
    again = combinations(check(_search(), RESNET, ()))
    other = combinations(check(_search(seed=4), RESNET, ()))
    assert first == again and first != other
    assert len(first) == 10 and len({repr(c) for c in first}) == 10


def test_drawn_values_stay_inside_the_lists_and_ranges():
    for combo in combinations(check(_search(trials=50), RESNET, ())):
        assert 1e-5 <= combo["lr"] <= 1e-2 and isinstance(combo["lr"], float)
        assert combo["batch_size"] in (8, 16, 32)
        assert 5 <= combo["epochs"] <= 20 and isinstance(combo["epochs"], int)
        assert float(f"{combo['lr']:.3g}") == combo["lr"]


def test_a_log_range_spreads_over_the_orders_of_magnitude():
    entry = {"min": 1e-5, "max": 1e-1, "scale": "log"}
    rng = random.Random(0)
    drawn = [draw(rng, entry) for _ in range(400)]
    below = sum(v < 1e-3 for v in drawn) / len(drawn)
    assert 0.35 < below < 0.65  # half the draws below the middle order of magnitude


def test_check_normalises_the_search():
    out = check({"trials": 2, "space": {"epochs": {"min": 2, "max": 4.0}}}, RESNET, ())
    assert out == {
        "trials": 2,
        "seed": 0,
        "space": {"epochs": {"min": 2, "max": 4, "scale": "linear", "step": 1}},
    }


def test_a_step_keeps_whole_values_on_it():
    out = check({"trials": 4, "space": {"image_size": {"min": 128, "max": 512, "step": 128}}}, RESNET, ())
    assert capacity(out["space"]) == 4
    assert sorted(c["image_size"] for c in combinations(out)) == [128, 256, 384, 512]


def test_names_no_library_has_are_left_out():
    yolo = [get_model("yolov8n")]
    out = check({"trials": 2, "space": {"ema": [True, False], "lr": [0.1, 0.01]}}, yolo, ())
    assert list(out["space"]) == ["lr"]


def test_values_lists_every_drawn_value():
    found = values(check({"trials": 3, "seed": 1, "space": {"batch_size": [8, 16, 32]}}, RESNET, ()))
    assert found == {"batch_size": [16, 32, 8]}


@pytest.mark.parametrize(
    "search, code",
    [
        ([1], "search_not_mapping"),
        ({"trials": 2, "space": {"lr": [0.1]}, "x": 1}, "search_unknown_options"),
        ({"trials": 0, "space": {"lr": [0.1]}}, "search_trials_invalid"),
        ({"trials": 51, "space": {"lr": [0.1]}}, "search_trials_invalid"),
        ({"trials": True, "space": {"lr": [0.1]}}, "search_trials_invalid"),
        ({"trials": 2, "seed": -1, "space": {"lr": [0.1, 0.2]}}, "search_seed_invalid"),
        ({"trials": 2, "space": {}}, "search_space_empty"),
        ({"trials": 2, "space": None}, "search_space_empty"),
        ({"trials": 2, "space": {"seed": [1, 2]}}, "grid_seed_not_allowed"),
        ({"trials": 2, "space": {"lr": []}}, "search_entry_invalid"),
        ({"trials": 2, "space": {"lr": 0.1}}, "search_entry_invalid"),
        ({"trials": 2, "space": {"lr": [0.1, 0.1]}}, "search_list_repeats"),
        ({"trials": 2, "space": {"lr": [0.1, 5.0]}}, "param_max"),
        ({"trials": 2, "space": {"foo": [1, 2]}}, "param_unknown"),
        ({"trials": 2, "space": {"optimizer": {"min": 1, "max": 2}}}, "search_range_invalid"),
        ({"trials": 2, "space": {"lr": {"min": 0.1, "max": 0.2, "x": 1}}}, "search_range_invalid"),
        ({"trials": 2, "space": {"lr": {"min": 0.2, "max": 0.1}}}, "search_range_order"),
        ({"trials": 2, "space": {"lr": {"min": 0.1, "max": 0.2, "scale": "x"}}}, "search_scale_invalid"),
        (
            {"trials": 2, "space": {"grad_clip": {"min": 0, "max": 1, "scale": "log"}}},
            "search_log_needs_positive",
        ),
        ({"trials": 2, "space": {"lr": {"min": 0.1, "max": 0.2, "step": 1}}}, "search_step_invalid"),
        ({"trials": 2, "space": {"epochs": {"min": 1, "max": 9, "step": 0}}}, "search_step_invalid"),
        ({"trials": 5, "space": {"batch_size": [8, 16]}}, "search_trials_exceed_space"),
        ({"trials": 5, "space": {"epochs": {"min": 1, "max": 4}}}, "search_trials_exceed_space"),
        ({"trials": 5, "space": {"lr": {"min": 0.1, "max": 0.1001}}}, "search_trials_exceed_space"),
    ],
)
def test_invalid_searches_are_refused(search, code):
    with pytest.raises(CodedError) as error:
        check(search, RESNET, ())
    assert error.value.code == code


def test_a_value_out_of_range_names_the_model():
    with pytest.raises(CodedError) as error:
        check({"trials": 2, "space": {"lr": [0.1, 5.0]}}, RESNET, ())
    assert error.value.params["model"] == "resnet18"


def test_a_fixed_value_cannot_be_searched():
    with pytest.raises(CodedError) as error:
        check({"trials": 2, "space": {"lr": [0.1, 0.2]}}, RESNET, {"lr"})
    assert error.value.code == "param_fixed_and_search"
