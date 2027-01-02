"""Tests of ``workers/scheduling.py``."""

import pytest
from worker_loader import load_worker


@pytest.fixture(scope="module")
def resuming():
    return load_worker("resuming")


@pytest.fixture(scope="module")
def scheduling():
    return load_worker("scheduling")


@pytest.fixture(scope="module")
def torch():
    return pytest.importorskip("torch")


class _Optimizer:
    def __init__(self):
        self.param_groups = [{"lr": 0.1}, {"lr": 1.0}]


class _CountingSgd:
    """An SGD that counts its steps."""

    def __init__(self, torch, params):
        self.inner = torch.optim.SGD(params, lr=0.1)
        self.param_groups = self.inner.param_groups
        self.steps = 0

    def step(self):
        self.steps += 1
        self.inner.step()

    def zero_grad(self):
        self.inner.zero_grad()


def test_warmup_ramps_then_the_schedule_takes_over(scheduling):
    # 10 steps per epoch, 4 epochs, 1 epoch of warmup
    values = [scheduling.lr_factor("none", step, 10, 4, 1) for step in range(40)]
    assert values[0] == pytest.approx(scheduling.WARMUP_START) and values[5] == pytest.approx(0.5, abs=0.01)
    assert values[10:] == [1.0] * 30
    cosine = [scheduling.lr_factor("cosine", step, 10, 4, 1) for step in range(40)]
    assert cosine[10] == pytest.approx(1.0) and cosine[25] == pytest.approx(0.5, abs=0.05)
    assert cosine[39] < 0.01 and cosine == sorted(cosine[:10]) + sorted(cosine[10:], reverse=True)
    assert scheduling.lr_factor("cosine", 0, 10, 4, 0) == 1.0  # no warmup


def test_step_onecycle_and_plateau_factors(scheduling):
    assert [scheduling.lr_factor("step", e * 10, 10, 9, 0) for e in (0, 2, 3, 6)] == pytest.approx(
        [1, 1, 0.1, 0.01]
    )
    cycle = [
        scheduling.lr_factor("onecycle", step, 10, 10, 5) for step in range(100)
    ]  # the warmup is ignored
    assert cycle[0] == pytest.approx(scheduling.ONECYCLE_LOW) and max(cycle) == pytest.approx(1.0)
    assert cycle.index(max(cycle)) == 30 and cycle[-1] < 0.001
    assert scheduling.lr_factor("plateau", 50, 10, 10, 0, plateau=0.01) == 0.01
    with pytest.raises(ValueError, match="Unknown learning rate schedule"):
        scheduling.lr_factor("linear", 0, 10, 10, 0)


def test_schedule_sets_every_group_and_plateau_waits(scheduling):
    opt = _Optimizer()
    schedule = scheduling.LrSchedule(opt, "plateau", epochs=5, steps_per_epoch=2, warmup_epochs=1)
    schedule.advance()
    assert opt.param_groups[0]["lr"] == pytest.approx(
        0.1 * scheduling.WARMUP_START
    ) and schedule.lr() == pytest.approx(scheduling.WARMUP_START)
    for _ in range(3):
        schedule.advance()
    assert schedule.lr() == 1.0
    for score in (0.5, 0.6, 0.6):
        schedule.end_epoch(score)
    assert schedule.plateau == 1.0
    schedule.end_epoch(0.4)  # second epoch without improvement
    schedule.advance()
    assert schedule.plateau == pytest.approx(scheduling.PLATEAU_FACTOR) and schedule.lr() == pytest.approx(
        0.1
    )
    other = scheduling.LrSchedule(_Optimizer(), "cosine", 5, 2)
    other.end_epoch(0.1)
    assert other.plateau == 1.0
    with pytest.raises(ValueError):
        scheduling.LrSchedule(_Optimizer(), "bogus", 5, 2)


def test_amp_only_on_cuda(scheduling):
    assert scheduling.amp_enabled("auto", "cuda") == (True, "") and scheduling.amp_enabled(
        "on", "cuda:1"
    ) == (True, "")
    assert scheduling.amp_enabled("auto", "cpu") == (False, "") and scheduling.amp_enabled("off", "cuda") == (
        False,
        "",
    )
    used, note = scheduling.amp_enabled("on", "mps")
    assert not used and "CUDA" in note
    with pytest.raises(ValueError, match="Unknown amp"):
        scheduling.amp_enabled("half", "cpu")


def test_full_precision_step_and_non_finite_loss(scheduling, torch):
    layer = torch.nn.Linear(2, 1)
    optimizer = torch.optim.SGD(layer.parameters(), lr=0.1)
    before = layer.weight.detach().clone()
    plain = scheduling.Precision(False)
    step = scheduling.Stepper(optimizer, plain)
    with plain.autocast():
        loss = layer(torch.ones(1, 2)).sum()
    assert step(loss, 1, 1)
    assert not torch.equal(before, layer.weight)
    with pytest.raises(RuntimeError, match="not finite: try a lower"):
        step(torch.tensor(float("nan")), 1, 1)
    mixed = scheduling.Precision(False)
    mixed.enabled = True  # the message names mixed precision (no CUDA needed to check it)
    with pytest.raises(RuntimeError, match="mixed precision"):
        scheduling.Stepper(optimizer, mixed)(torch.tensor(float("inf")), 1, 1)


def test_updates_per_epoch_counts_a_short_last_group(scheduling):
    assert scheduling.updates_per_epoch(7, 1) == 7
    assert scheduling.updates_per_epoch(7, 3) == 3
    assert scheduling.updates_per_epoch(6, 3) == 2
    assert scheduling.updates_per_epoch(2, 8) == 1


def test_the_optimizer_steps_every_accumulate_batches_and_the_schedule_counts_updates(scheduling, torch):
    layer = torch.nn.Linear(2, 1)
    optimizer = _CountingSgd(torch, layer.parameters())
    schedule = scheduling.LrSchedule(
        optimizer, "cosine", epochs=1, steps_per_epoch=scheduling.updates_per_epoch(7, 3)
    )
    step = scheduling.Stepper(optimizer, scheduling.Precision(False), schedule, accumulate=3)
    moved = [step(layer(torch.ones(1, 2)).sum(), k, 7) for k in range(1, 8)]
    assert moved == [False, False, True, False, False, True, True]
    assert optimizer.steps == 3 and step.updates == 3 and schedule.step_index == 3
    with pytest.raises(ValueError, match="at least 1"):
        scheduling.Stepper(optimizer, scheduling.Precision(False), accumulate=0)


def test_ema_decay_starts_low_and_reaches_the_highest(scheduling):
    """#330: the first updates follow the weights; later ones keep the average."""
    assert scheduling.ema_decay(1) == 2 / 11
    assert scheduling.ema_decay(90) == 91 / 100
    assert scheduling.ema_decay(100_000) == scheduling.EMA_DECAY
    assert scheduling.ema_decay(100_000, 0.9) == 0.9


def test_ema_update_averages_floats_and_copies_counters(scheduling, torch):
    average = {"w": torch.tensor([1.0, 3.0]), "n": torch.tensor(2)}
    current = {"w": torch.tensor([3.0, 5.0]), "n": torch.tensor(7)}
    scheduling.ema_update(average, current, 0.75)
    assert average["w"].tolist() == [1.5, 3.5] and int(average["n"]) == 7
    assert current["w"].tolist() == [3.0, 5.0]  # the training weights are not touched


def test_the_ema_model_follows_the_steps_and_resumes(scheduling, torch):
    torch.manual_seed(0)
    layer = torch.nn.Linear(2, 1)
    ema = scheduling.Ema(layer)
    assert not any(p.requires_grad for p in ema.module.parameters()) and not ema.module.training
    optimizer = torch.optim.SGD(layer.parameters(), lr=0.5)
    step = scheduling.Stepper(optimizer, scheduling.Precision(False), ema=ema)
    start = ema.module.weight.detach().clone()
    for k in range(1, 4):
        step(layer(torch.ones(1, 2)).sum(), k, 3)
    assert ema.updates == 3
    trained = layer.weight.detach()
    assert not torch.equal(ema.module.weight, start) and not torch.equal(ema.module.weight, trained)
    again = scheduling.Ema(torch.nn.Linear(2, 1))
    again.load_state_dict(ema.state_dict())
    assert again.updates == 3 and torch.equal(again.module.weight, ema.module.weight)


def test_gradients_are_clipped_to_the_highest_norm(scheduling, torch):
    layer = torch.nn.Linear(3, 1, bias=False)
    optimizer = torch.optim.SGD(layer.parameters(), lr=1.0)
    (layer(torch.full((1, 3), 100.0)).sum()).backward()
    before = scheduling.clip_gradients(optimizer, 0.5)
    assert before > 0.5 and float(layer.weight.grad.norm()) == pytest.approx(0.5, rel=1e-4)
    assert scheduling.clip_gradients(torch.optim.SGD([torch.nn.Parameter(torch.ones(1))], lr=1.0), 1.0) == 0.0
    weight = layer.weight.detach().clone()
    step = scheduling.Stepper(optimizer, scheduling.Precision(False), grad_clip=0.5)
    step(layer(torch.full((1, 3), 100.0)).sum(), 1, 1)
    assert float((layer.weight.detach() - weight).norm()) == pytest.approx(
        0.5, rel=1e-4
    )  # lr 1: step = gradient
    with pytest.raises(ValueError, match="negative"):
        scheduling.Stepper(optimizer, scheduling.Precision(False), grad_clip=-1.0)


def test_accumulated_batches_update_like_one_larger_batch(scheduling, torch):
    """Two batches of two images accumulated give the update of one batch of four (mean losses)."""
    torch.manual_seed(0)
    data, target = torch.randn(4, 3), torch.randn(4, 1)
    one, two = torch.nn.Linear(3, 1), torch.nn.Linear(3, 1)
    two.load_state_dict(one.state_dict())
    loss_fn = torch.nn.MSELoss()
    big = scheduling.Stepper(torch.optim.SGD(one.parameters(), lr=0.1), scheduling.Precision(False))
    big(loss_fn(one(data), target), 1, 1)
    small = scheduling.Stepper(
        torch.optim.SGD(two.parameters(), lr=0.1), scheduling.Precision(False), accumulate=2
    )
    for k, part in enumerate((slice(0, 2), slice(2, 4)), start=1):
        small(loss_fn(two(data[part]), target[part]), k, 2)
    assert torch.allclose(one.weight, two.weight, atol=1e-6) and torch.allclose(one.bias, two.bias, atol=1e-6)


def test_improves_follows_the_direction_of_the_metric(scheduling):
    """#619: an error metric (RMSE, MAE) is better lower."""
    assert scheduling.improves(0.5, None) and scheduling.improves(0.5, None, lower=True)
    assert (
        scheduling.improves(0.6, 0.5)
        and not scheduling.improves(0.4, 0.5)
        and not scheduling.improves(0.5, 0.5)
    )
    assert scheduling.improves(0.4, 0.5, lower=True) and not scheduling.improves(0.6, 0.5, lower=True)


def test_a_value_that_is_not_a_number_never_blocks_the_best_epoch(scheduling):
    """#4526: NaN or an undefined metric (None) in the first epoch must not become the best for good."""
    nan = float("nan")
    assert scheduling.improves(nan, None) and scheduling.improves(None, None)  # the first epoch is kept
    assert scheduling.improves(0.3, nan) and scheduling.improves(0.3, nan, lower=True)
    assert scheduling.improves(0.3, None) and not scheduling.improves(nan, 0.3)
    assert not scheduling.improves(None, 0.3) and not scheduling.improves(nan, 0.3, lower=True)
    assert not scheduling.improves(nan, nan), "all epochs NaN: the first stays, early stopping can come"
    assert not scheduling.improves_by_tie(nan, nan, False, 0.2, 0.1)
    assert scheduling.keeps(0.2, nan, True, {})


def test_plateau_is_not_fooled_by_a_nan_first_epoch(scheduling):
    schedule = scheduling.LrSchedule(_Optimizer(), "plateau", epochs=10, steps_per_epoch=1, lower=True)
    schedule.end_epoch(float("nan"))
    schedule.end_epoch(0.5)  # a real value replaces the NaN best
    assert schedule.best == 0.5 and schedule.waited == 0


def test_keeps_the_best_epoch_or_every_one_with_fold_epoch_last(scheduling):
    """#980: ``last`` keeps every epoch (the last is the result); an older run keeps the best one."""
    best, last = {"fold_epoch": "best"}, {"fold_epoch": "last"}
    assert scheduling.keeps(0.6, 0.5, False, {}) and not scheduling.keeps(0.4, 0.5, False, best)
    assert scheduling.keeps(0.4, 0.5, False, last)
    assert scheduling.keeps(0.6, 0.5, True, last) and not scheduling.keeps(0.6, 0.5, True, {})


def test_plateau_waits_on_an_error_metric_that_stops_falling(scheduling):
    schedule = scheduling.LrSchedule(_Optimizer(), "plateau", epochs=10, steps_per_epoch=1, lower=True)
    schedule.end_epoch(1.0)
    schedule.end_epoch(0.5)  # lower error: a new best
    assert schedule.best == 0.5 and schedule.waited == 0
    for _ in range(scheduling.PLATEAU_PATIENCE):
        schedule.end_epoch(0.6)  # higher error: no improvement
    assert schedule.plateau == scheduling.PLATEAU_FACTOR


def test_a_tie_of_the_selection_metric_is_broken_by_the_second_one(scheduling):
    """#2233: a kp mAP of 0 in every epoch still picks the epoch with the higher PCK."""
    assert scheduling.improves_by_tie(0.0, 0.0, False, 0.092, 0.046)
    assert not scheduling.improves_by_tie(0.0, 0.0, False, 0.046, 0.092)
    assert not scheduling.improves_by_tie(0.0, 0.0, False, 0.05, 0.05)  # still tied: the first epoch stays
    assert not scheduling.improves_by_tie(0.0, 0.0, False, None, None)  # a task without a second metric
    assert not scheduling.improves_by_tie(0.1, 0.2, False, 0.9, 0.1)  # a worse first metric never wins
    assert scheduling.improves_by_tie(0.2, 0.3, True, 0.0, None)  # the first metric decides before the tie
    assert scheduling.keeps(0.0, 0.0, False, {}, (0.092, 0.046))
    assert not scheduling.keeps(0.0, 0.0, False, {}, (0.01, 0.046))
