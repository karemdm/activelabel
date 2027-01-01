"""Tests of ``workers/resuming.py``."""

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


def test_the_ema_is_saved_for_a_resume_and_put_back(resuming, scheduling, torch):
    layer = torch.nn.Linear(2, 1)
    optimizer = torch.optim.SGD(layer.parameters(), lr=0.1)
    schedule = scheduling.LrSchedule(optimizer, "none", epochs=1, steps_per_epoch=1)
    ema = scheduling.Ema(layer)
    ema.updates = 5
    generator = torch.Generator().manual_seed(1)
    state = resuming.resume_state(
        optimizer,
        schedule,
        scheduling.Precision(False),
        generator,
        ema,
        epoch=1,
        best={},
        since_best=0,
        batch=2,
    )
    assert state["ema"]["updates"] == 5
    other = scheduling.Ema(torch.nn.Linear(2, 1))
    resuming.restore(state, optimizer, schedule, scheduling.Precision(False), generator, other)
    assert other.updates == 5 and torch.equal(other.module.weight, ema.module.weight)
    plain = resuming.resume_state(
        optimizer, schedule, scheduling.Precision(False), generator, epoch=1, best={}, since_best=0, batch=2
    )
    assert plain["ema"] is None


def test_a_resume_after_early_stopping_trains_no_more_epochs(resuming):
    assert list(resuming.epochs_left(2, 1, 5, 4)) == [3, 4]
    assert list(resuming.epochs_left(2, 7, 0, 4)) == [3, 4]  # without patience there is no early stopping
    assert list(resuming.epochs_left(20, 5, 5, 30)) == []  # it had stopped early before the restart
