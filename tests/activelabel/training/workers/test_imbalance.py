from activelabel.training.workers import imbalance


def test_rebalanced_sampling_with_inverse_weights_compensates_twice():
    assert imbalance.compensates_twice({"sampling": "balanced", "class_weights": "inverse"})
    assert imbalance.compensates_twice({"sampling": "repeat_factor", "class_weights": "inverse"})


def test_one_of_the_two_alone_does_not():
    assert not imbalance.compensates_twice({"sampling": "balanced", "class_weights": "none"})
    assert not imbalance.compensates_twice({"sampling": "uniform", "class_weights": "inverse"})
    assert not imbalance.compensates_twice({"class_weights": "inverse"})
    assert not imbalance.compensates_twice({"sampling": "balanced"})


def test_the_warning_is_sent_with_its_code_only_when_both_are_on():
    sent = []
    assert imbalance.warn(
        {"sampling": "balanced", "class_weights": "inverse"}, lambda *a, **kw: sent.append((a, kw))
    )
    assert sent[0][0] == ("warning",)
    assert sent[0][1]["code"] == "double_compensation" and sent[0][1]["params"] == {"sampling": "balanced"}
    assert "balanced" in sent[0][1]["message"] and "twice" in sent[0][1]["message"]
    assert not imbalance.warn(
        {"sampling": "uniform", "class_weights": "inverse"}, lambda *a, **kw: sent.append(a)
    )
    assert len(sent) == 1
