"""Tests of ``workers/loss_functions.py``."""

import pytest
from worker_loader import load_worker


@pytest.fixture(scope="module")
def loss_functions():
    return load_worker("loss_functions")


@pytest.fixture(scope="module")
def torch():
    return pytest.importorskip("torch")


def test_focal_loss_discounts_easy_examples(loss_functions, torch):
    logits = torch.tensor([[4.0, 0.0], [0.0, 0.5]])
    target = torch.tensor([0, 0])
    plain = torch.nn.functional.cross_entropy(logits, target)
    assert float(loss_functions.FocalLoss(0.0)(logits, target)) == pytest.approx(float(plain))
    assert 0 < float(loss_functions.FocalLoss(2.0)(logits, target)) < float(plain)
    weighted = loss_functions.build_loss("focal", [1.0, 3.0], 0.1, 2.0)(logits, target)
    assert float(weighted) > 0


def test_dice_loss_is_near_zero_for_a_perfect_prediction(loss_functions, torch):
    target = torch.zeros(1, 4, 4, dtype=torch.long)
    target[0, :2] = 1
    perfect = torch.nn.functional.one_hot(target, 2).permute(0, 3, 1, 2).float() * 40.0
    assert float(loss_functions.DiceLoss()(perfect, target)) < 0.05
    background_only = torch.zeros(1, 2, 4, 4)
    background_only[:, 0] = 40.0
    assert float(loss_functions.DiceLoss()(background_only, target)) > 0.3
    assert float(loss_functions.DiceLoss(torch.tensor([1.0, 3.0]))(background_only, target)) > float(
        loss_functions.DiceLoss()(background_only, target)
    )


def test_build_loss_gives_each_kind(loss_functions, torch):
    logits = torch.randn(2, 3, 4, 4)
    target = torch.randint(0, 3, (2, 4, 4))
    for name in ("cross_entropy", "focal", "dice", "cross_entropy_dice"):
        loss = loss_functions.build_loss(name, [1.0, 2.0, 0.5])(logits, target)
        assert loss.ndim == 0 and float(loss) > 0
    both = loss_functions.build_loss("cross_entropy_dice")(logits, target)
    assert float(both) > float(loss_functions.build_loss("dice")(logits, target))
    with pytest.raises(ValueError, match="Unknown loss"):
        loss_functions.build_loss("hinge")
