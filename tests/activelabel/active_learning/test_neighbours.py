import numpy as np

from activelabel.active_learning import neighbours


def test_vote_gives_the_class_of_the_nearest_examples_and_its_share():
    examples = np.array([[1.0, 0.0]] * 5 + [[0.0, 1.0]] * 5)
    y = np.array([0] * 5 + [1] * 5)
    best, share = neighbours.vote(np.array([[0.9, 0.1], [0.1, 0.9]]), examples, y, 2)
    assert best.tolist() == [0, 1] and (share > 0.99).all()


def test_voters_leave_out_the_classes_with_too_few_images():
    enough, short = neighbours.voters(
        {"a": "cat", **{f"c{i}": "cat" for i in range(5)}, "d": "dog"}, {"cat", "dog", "fox"}
    )
    assert enough == ["cat"] and short == {"dog": 1, "fox": 0}
