import numpy as np
import pytest

from activelabel.curation.label_check import scores as ls


def noisy_model(classes=3, per_class=100, margin=4.0, seed=0):
    """Logits of a model that is mostly right: the true class leads by ``margin`` plus noise."""
    rng = np.random.default_rng(seed)
    truth = np.repeat(np.arange(classes), per_class)
    logits = rng.normal(0.0, 1.0, size=(len(truth), classes))
    logits[np.arange(len(truth)), truth] += margin
    return truth, logits


def swap_labels(truth, share, classes, seed=1):
    """The labels with ``share`` of them changed to another class, and which ones."""
    rng = np.random.default_rng(seed)
    swapped = rng.choice(len(truth), size=int(len(truth) * share), replace=False)
    given = truth.copy()
    given[swapped] = (truth[swapped] + rng.integers(1, classes, size=len(swapped))) % classes
    return given, np.isin(np.arange(len(truth)), swapped)


def test_swapped_labels_are_caught_by_confident_learning():
    truth, logits = noisy_model()
    given, swapped = swap_labels(truth, 0.1, 3)
    flagged, suggested = ls.label_issues(ls.softmax(logits), given)
    assert flagged[swapped].mean() >= 0.85  # recall
    assert flagged[~swapped].mean() < 0.05  # false alarms
    assert (suggested[flagged & swapped] == truth[flagged & swapped]).all()  # and it says what the class is


def test_clean_labels_raise_no_flag():
    truth, logits = noisy_model()
    flagged, _ = ls.label_issues(ls.softmax(logits), truth)
    assert flagged.mean() < 0.05


def test_thresholds_are_the_mean_probability_of_each_class_on_its_own_images():
    probs = np.array([[0.9, 0.1], [0.7, 0.3], [0.2, 0.8]])
    assert ls.class_thresholds(probs, np.array([0, 0, 1])).tolist() == pytest.approx([0.8, 0.8])


def test_a_class_without_images_is_never_confident():
    probs = np.array([[0.1, 0.9], [0.2, 0.8]])
    thresholds = ls.class_thresholds(probs, np.array([1, 1]))
    assert np.isinf(thresholds[0]) and thresholds[1] == pytest.approx(0.85)
    assert ls.confident_classes(np.array([[1.0, 0.0]]), thresholds).tolist() == [-1]


def test_an_image_that_reaches_no_threshold_or_has_no_known_label_is_not_flagged():
    probs = np.array([[0.5, 0.5], [0.9, 0.1], [0.1, 0.9], [0.95, 0.05]])
    flagged, suggested = ls.label_issues(probs, np.array([0, 0, 1, -1]))
    assert not flagged[3] and suggested[3] == 0  # label outside the model: nothing to say
    assert not flagged[0]


def test_the_likeliest_of_the_confident_classes_is_suggested():
    probs = np.array([[0.4, 0.5, 0.1]])
    assert ls.confident_classes(probs, np.array([0.3, 0.45, 0.9])).tolist() == [1]


def test_softmax_and_entropy():
    probs = ls.softmax(np.array([[0.0, 0.0], [1000.0, 0.0]]))  # no overflow
    assert probs.ravel().tolist() == pytest.approx([0.5, 0.5, 1.0, 0.0])
    assert ls.entropy(probs).tolist() == pytest.approx([np.log(2), 0.0])
    assert ls.softmax(np.array([1.0, 1.0])).tolist() == pytest.approx([0.5, 0.5])


def test_hardness_is_higher_for_the_undecided_image():
    hard = ls.hardness(np.array([[0.1, 0.0], [5.0, 0.0]]))
    assert hard[0] > hard[1] > 0


def test_mistakenness_from_logits_rates_a_sure_disagreement_highest():
    logits = np.array([[6.0, 0.0], [6.0, 0.0], [0.1, 0.0]])
    result = ls.mistakenness_from_logits(logits, np.array([1, 0, 1]))
    assert result[0] > 0.95 > 0.5 > result[1]  # sure disagreement, then sure agreement
    assert result[2] == pytest.approx(0.75, abs=0.01)  # unsure: the weight of the doubt is exp(-ln 2)
    assert ls.mistakenness_from_logits(logits[:1], np.array([-1]))[0] > 0.95  # label the model lacks


def test_mistakenness_from_labels_uses_the_confidence():
    result = ls.mistakenness_from_labels([1, 1, 0, None], [0.9, 0.9, 0.5, 0.0], np.array([0, 1, 0, 0]))
    assert result.tolist() == pytest.approx([0.95, 0.05, 0.25, ls.NO_PREDICTION])


def test_every_image_whose_likeliest_class_is_another_gets_a_suggestion():
    """#1936: the second image prefers class 1 but reaches no threshold: not flagged, still suggested."""
    probs = np.array([[0.9, 0.1], [0.45, 0.55], [0.1, 0.9], [0.05, 0.95], [0.8, 0.2]])
    given = np.array([0, 0, 1, 1, 0])
    flagged, suggested, confidence = ls.suggestions(probs, given)
    assert not flagged[1] and suggested[1] == 1 and confidence[1] == pytest.approx(0.55)
    assert (suggested[[0, 2, 3, 4]] == -1).all() and (confidence[[0, 2, 3, 4]] == 0).all()
    old_flagged, old = ls.label_issues(probs, given)
    assert old[1] == -1 and (flagged == old_flagged).all()  # confident learning alone had none for it


def test_the_labeled_share_is_the_probability_of_the_labeled_class():
    probs = np.array([[0.7, 0.3], [0.1, 0.9]])
    assert ls.labeled_shares(probs, np.array([1, -1])) == [0.3, None]  # -1: not a class of the model
