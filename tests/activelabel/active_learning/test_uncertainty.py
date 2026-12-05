import pytest

from activelabel.active_learning import uncertainty


def test_strategies_per_kind_with_the_default_first():
    assert uncertainty.strategies("classification") == ("entropy", "margin", "least_confidence")
    for kind in ("detection", "keypoints", "instance"):
        assert uncertainty.strategies(kind) == (
            "object_entropy",
            "mean_confidence",
            "min_confidence",
            "count_disagreement",
        )
    assert uncertainty.strategies("semantic") == ("pixel_confidence",)


def test_regression_and_unknown_kinds_have_no_strategy():
    assert uncertainty.strategies("regression") == ()
    assert uncertainty.strategies("nonsense") == ()


def test_least_confidence_is_one_minus_the_top_probability():
    assert uncertainty.least_confidence(0.7) == pytest.approx(0.3)
    assert uncertainty.least_confidence(1.0) == 0.0
    assert uncertainty.least_confidence(0.0) == 1.0


def test_least_confidence_is_clipped_to_zero_one():
    assert uncertainty.least_confidence(1.2) == 0.0
    assert uncertainty.least_confidence(-0.1) == 1.0


def test_margin_is_one_minus_the_gap_between_the_two_best():
    assert uncertainty.margin(0.6, 0.3) == pytest.approx(0.7)
    assert uncertainty.margin(0.5, 0.5) == 1.0
    assert uncertainty.margin(1.0, 0.0) == 0.0


def test_kept_keeps_the_scores_at_or_above_the_threshold():
    assert uncertainty.kept([0.9, 0.5, 0.49, 0.1], 0.5) == [0.9, 0.5]
    assert uncertainty.kept([], 0.5) == []


def test_box_confidence_mean_and_min_of_the_kept_objects():
    scores = [0.9, 0.7, 0.2]
    assert uncertainty.box_confidence(scores, 0.5, worst=False) == pytest.approx(0.2)  # 1 - mean(0.9, 0.7)
    assert uncertainty.box_confidence(scores, 0.5, worst=True) == pytest.approx(0.3)  # 1 - 0.7


def test_box_confidence_without_a_kept_object_uses_the_best_candidate():
    assert uncertainty.box_confidence([0.3, 0.2], 0.5, worst=False) == pytest.approx(0.7)
    assert uncertainty.box_confidence([0.3, 0.2], 0.5, worst=True) == pytest.approx(0.7)


def test_box_confidence_without_any_candidate_is_zero():
    assert uncertainty.box_confidence([], 0.5, worst=False) == 0.0
    assert uncertainty.box_confidence([], 0.5, worst=True) == 0.0


def test_count_disagreement_counts_objects_that_depend_on_the_threshold():
    # threshold 0.5: loose = at least 0.25 (3 objects), strict = at least 0.75 (1 object)
    assert uncertainty.count_disagreement([0.9, 0.6, 0.3, 0.1], 0.5) == pytest.approx(2 / 3)


def test_count_disagreement_is_zero_when_objects_are_clear_or_absent():
    assert uncertainty.count_disagreement([0.9, 0.8], 0.5) == 0.0
    assert uncertainty.count_disagreement([], 0.5) == 0.0
    assert uncertainty.count_disagreement([0.1, 0.05], 0.5) == 0.0  # nothing reaches even the loose level


def test_count_disagreement_is_one_when_no_object_is_certain():
    assert uncertainty.count_disagreement([0.6, 0.55, 0.3], 0.5) == 1.0


def test_score_classification_strategies():
    signals = {"p1": 0.6, "p2": 0.3, "entropy": 0.45}
    assert uncertainty.score("classification", "entropy", signals) == 0.45
    assert uncertainty.score("classification", "margin", signals) == 0.7
    assert uncertainty.score("classification", "least_confidence", signals) == 0.4


def test_score_semantic_uses_the_mean_pixel_confidence():
    assert uncertainty.score("semantic", "pixel_confidence", {"confidence": 0.8}) == 0.2


def test_score_detection_strategies_with_the_threshold_of_the_run():
    signals = {"scores": [0.9, 0.7, 0.2]}
    assert uncertainty.score("detection", "mean_confidence", signals, 0.5) == 0.2
    assert uncertainty.score("detection", "min_confidence", signals, 0.5) == 0.3
    assert (
        uncertainty.score("detection", "count_disagreement", {"scores": [0.9, 0.6, 0.3, 0.1]}, 0.5) == 0.6667
    )
    # the default threshold is 0.5; a higher one keeps fewer objects
    assert uncertainty.score("detection", "mean_confidence", signals) == 0.2
    assert uncertainty.score("detection", "mean_confidence", signals, 0.8) == 0.1  # 1 - 0.9


def test_score_clips_values_out_of_range():
    assert uncertainty.score("classification", "entropy", {"entropy": 1.5}) == 1.0
    assert uncertainty.score("classification", "entropy", {"entropy": -0.2}) == 0.0
    assert uncertainty.score("classification", "least_confidence", {"p1": 1.3}) == 0.0


def test_score_rounds_to_four_digits():
    assert uncertainty.score("classification", "entropy", {"entropy": 0.123456}) == 0.1235


def test_score_is_none_when_the_signals_lack_what_the_strategy_needs():
    assert uncertainty.score("classification", "margin", {"p1": 0.6}) is None
    assert uncertainty.score("classification", "entropy", {}) is None
    assert uncertainty.score("detection", "mean_confidence", {"p1": 0.6}) is None
    assert uncertainty.score("detection", "mean_confidence", {"scores": None}) is None
    assert uncertainty.score("classification", "entropy", {"entropy": "high"}) is None


def test_score_refuses_a_strategy_of_another_kind():
    with pytest.raises(ValueError, match="does not fit"):
        uncertainty.score("classification", "mean_confidence", {"scores": [0.5]})
    with pytest.raises(ValueError, match="does not fit"):
        uncertainty.score("detection", "entropy", {"entropy": 0.5})


def test_score_refuses_every_strategy_of_a_regression_model():
    with pytest.raises(ValueError, match="does not fit"):
        uncertainty.score("regression", "entropy", {"entropy": 0.5})


def test_binary_entropy_is_one_at_half_and_zero_at_the_ends():
    assert uncertainty.binary_entropy(0.5) == pytest.approx(1.0)
    assert uncertainty.binary_entropy(0.0) == 0.0 and uncertainty.binary_entropy(1.0) == 0.0
    assert uncertainty.binary_entropy(0.95) == pytest.approx(uncertainty.binary_entropy(0.05))


def test_object_entropy_sees_candidates_below_the_threshold():
    hesitant = {"scores": [0.95, 0.45, 0.45, 0.45, 0.45, 0.45]}  # one sure object, five candidates below 0.5
    sure = {"scores": [0.95, 0.95, 0.95]}
    hesitant_value = uncertainty.score("detection", "object_entropy", hesitant, 0.5)
    sure_value = uncertainty.score("detection", "object_entropy", sure, 0.5)
    assert hesitant_value > sure_value
    assert hesitant_value > 0.5  # not capped at 1 - threshold like the mean confidence
    assert uncertainty.score("detection", "mean_confidence", hesitant, 0.5) == pytest.approx(0.05)


def test_object_entropy_of_an_image_without_candidates_is_zero():
    assert uncertainty.score("instance", "object_entropy", {"scores": []}, 0.5) == 0.0
