import socket
import urllib.error

import numpy as np
import pytest
from PIL import Image
from worker_loader import load_worker


@pytest.fixture(scope="module")
def o():
    return load_worker("options")


@pytest.fixture(scope="module")
def torch():
    return pytest.importorskip("torch")


# -- resize policy (#316) ------------------------------------------------------


def test_layout_of_each_policy(o):
    assert o.fit_layout(200, 100, 50, "stretch") == (50, 50, 0, 0)
    assert o.fit_layout(200, 100, 50, "letterbox") == (50, 25, 0, 12)
    assert o.fit_layout(200, 100, 50, "center_crop") == (100, 50, -25, 0)
    with pytest.raises(ValueError, match="Unknown resize policy"):
        o.fit_layout(10, 10, 5, "zoom")
    with pytest.raises(ValueError, match="Unknown resize policy"):
        o.Fit(5, "zoom")


def test_fit_image_bands_and_crop(o):
    photo = Image.new("RGB", (200, 100), (255, 0, 0))
    boxed = o.fit_image(photo, 50, "letterbox")
    assert boxed.size == (50, 50)
    assert boxed.getpixel((25, 2)) == o.FILL and boxed.getpixel((25, 25)) == (255, 0, 0)
    cropped = o.fit_image(photo, 50, "center_crop")
    assert cropped.size == (50, 50) and cropped.getpixel((0, 0)) == (255, 0, 0)
    assert o.fit_image(photo, 50, "stretch").size == (50, 50)
    mask = o.fit_image(Image.new("L", (200, 100), 3), 50, "letterbox", Image.Resampling.NEAREST, 0)
    assert mask.getpixel((25, 2)) == 0 and mask.getpixel((25, 25)) == 3
    assert "letterbox" in repr(o.Fit(50, "letterbox")) and o.Fit(50, "stretch")(photo).size == (50, 50)


@pytest.mark.parametrize("policy", ["stretch", "letterbox", "center_crop"])
def test_box_goes_in_and_comes_back(o, policy):
    box = np.array([[60.0, 30.0, 120.0, 70.0]])
    target = {"boxes": box.astype(np.float32), "labels": np.array([1])}
    inside = o.fit_target(target, 200, 100, 50, policy)
    assert inside["boxes"].shape == (1, 4) and (inside["boxes"] <= 50).all()
    back = o.unfit_boxes(inside["boxes"], 200, 100, 50, policy)
    assert back == pytest.approx(box, abs=1e-3)


def test_letterbox_prediction_returns_to_the_photo(o):
    # a 400 x 200 photo in a 100 px letterbox: scale 0.25, 25 px band on top
    predicted = np.array([[10.0, 35.0, 30.0, 45.0]])  # input pixels
    assert o.unfit_boxes(predicted, 400, 200, 100, "letterbox")[0] == pytest.approx([40, 40, 120, 80])
    points = np.array([[[10.0, 35.0, 2.0]]])
    assert o.unfit_points(points, 400, 200, 100, "letterbox")[0, 0] == pytest.approx([40, 40, 2])
    assert o.unfit_points(np.zeros((0, 3, 3)), 400, 200, 100, "letterbox").shape == (0, 3, 3)


def test_crop_drops_objects_cut_away_and_masks_follow(o):
    target = {
        "boxes": np.array([[0, 0, 20, 20], [90, 40, 110, 60]], dtype=np.float32),
        "labels": np.array([1, 2]),
    }
    inside = o.fit_target(target, 200, 100, 50, "center_crop")
    assert inside["labels"].tolist() == [2]
    masks = np.zeros((1, 100, 200), dtype=np.uint8)
    masks[0, 40:60, 90:110] = 1
    moved = o.fit_target({**target, "masks": masks, "labels": np.array([1])}, 200, 100, 50, "letterbox")
    assert moved["masks"].shape == (1, 50, 50) and moved["boxes"][0] == pytest.approx([22, 22, 28, 28], abs=1)


def test_unfit_map_back_to_the_photo_grid(o, torch):
    maps = torch.zeros(1, 1, 50, 50)
    maps[:, :, 12:37, :] = 1.0  # the photo part of a 200 x 100 letterbox
    back = o.unfit_map(maps, 200, 100, 50, "letterbox", (40, 20))
    assert back.shape == (1, 1, 20, 40) and float(back.min()) == pytest.approx(1.0, abs=0.05)
    cut = o.unfit_map(torch.ones(1, 2, 50, 50), 200, 100, 50, "center_crop", (40, 20), fill=-1.0)
    assert float(cut[0, 0, 10, 0]) == -1.0 and float(cut[0, 0, 10, 20]) == pytest.approx(1.0)
    same = o.unfit_map(torch.ones(1, 1, 50, 50), 200, 100, 50, "stretch", (40, 20))
    assert same.shape == (1, 1, 20, 40)


# -- learning rate schedule (#317) -----------------------------------------------


def test_warmup_ramps_then_the_schedule_takes_over(o):
    # 10 steps per epoch, 4 epochs, 1 epoch of warmup
    values = [o.lr_factor("none", step, 10, 4, 1) for step in range(40)]
    assert values[0] == pytest.approx(o.WARMUP_START) and values[5] == pytest.approx(0.5, abs=0.01)
    assert values[10:] == [1.0] * 30
    cosine = [o.lr_factor("cosine", step, 10, 4, 1) for step in range(40)]
    assert cosine[10] == pytest.approx(1.0) and cosine[25] == pytest.approx(0.5, abs=0.05)
    assert cosine[39] < 0.01 and cosine == sorted(cosine[:10]) + sorted(cosine[10:], reverse=True)
    assert o.lr_factor("cosine", 0, 10, 4, 0) == 1.0  # no warmup


def test_step_onecycle_and_plateau_factors(o):
    assert [o.lr_factor("step", e * 10, 10, 9, 0) for e in (0, 2, 3, 6)] == pytest.approx([1, 1, 0.1, 0.01])
    cycle = [o.lr_factor("onecycle", step, 10, 10, 5) for step in range(100)]  # the warmup is ignored
    assert cycle[0] == pytest.approx(o.ONECYCLE_LOW) and max(cycle) == pytest.approx(1.0)
    assert cycle.index(max(cycle)) == 30 and cycle[-1] < 0.001
    assert o.lr_factor("plateau", 50, 10, 10, 0, plateau=0.01) == 0.01
    with pytest.raises(ValueError, match="Unknown learning rate schedule"):
        o.lr_factor("linear", 0, 10, 10, 0)


class _Optimizer:
    def __init__(self):
        self.param_groups = [{"lr": 0.1}, {"lr": 1.0}]


def test_schedule_sets_every_group_and_plateau_waits(o):
    opt = _Optimizer()
    schedule = o.LrSchedule(opt, "plateau", epochs=5, steps_per_epoch=2, warmup_epochs=1)
    schedule.advance()
    assert opt.param_groups[0]["lr"] == pytest.approx(
        0.1 * o.WARMUP_START
    ) and schedule.lr() == pytest.approx(o.WARMUP_START)
    for _ in range(3):
        schedule.advance()
    assert schedule.lr() == 1.0
    for score in (0.5, 0.6, 0.6):
        schedule.end_epoch(score)
    assert schedule.plateau == 1.0
    schedule.end_epoch(0.4)  # second epoch without improvement
    schedule.advance()
    assert schedule.plateau == pytest.approx(o.PLATEAU_FACTOR) and schedule.lr() == pytest.approx(0.1)
    other = o.LrSchedule(_Optimizer(), "cosine", 5, 2)
    other.end_epoch(0.1)
    assert other.plateau == 1.0
    with pytest.raises(ValueError):
        o.LrSchedule(_Optimizer(), "bogus", 5, 2)


# -- mixed precision (#318) -------------------------------------------------------


def test_amp_only_on_cuda(o):
    assert o.amp_enabled("auto", "cuda") == (True, "") and o.amp_enabled("on", "cuda:1") == (True, "")
    assert o.amp_enabled("auto", "cpu") == (False, "") and o.amp_enabled("off", "cuda") == (False, "")
    used, note = o.amp_enabled("on", "mps")
    assert not used and "CUDA" in note
    with pytest.raises(ValueError, match="Unknown amp"):
        o.amp_enabled("half", "cpu")


def test_full_precision_step_and_non_finite_loss(o, torch):
    layer = torch.nn.Linear(2, 1)
    optimizer = torch.optim.SGD(layer.parameters(), lr=0.1)
    before = layer.weight.detach().clone()
    plain = o.Precision(False)
    step = o.Stepper(optimizer, plain)
    with plain.autocast():
        loss = layer(torch.ones(1, 2)).sum()
    assert step(loss, 1, 1)
    assert not torch.equal(before, layer.weight)
    with pytest.raises(RuntimeError, match="not finite: try a lower"):
        step(torch.tensor(float("nan")), 1, 1)
    mixed = o.Precision(False)
    mixed.enabled = True  # the message names mixed precision (no CUDA needed to check it)
    with pytest.raises(RuntimeError, match="mixed precision"):
        o.Stepper(optimizer, mixed)(torch.tensor(float("inf")), 1, 1)


# -- gradient accumulation (#319) ------------------------------------------------


def test_updates_per_epoch_counts_a_short_last_group(o):
    assert o.updates_per_epoch(7, 1) == 7
    assert o.updates_per_epoch(7, 3) == 3
    assert o.updates_per_epoch(6, 3) == 2
    assert o.updates_per_epoch(2, 8) == 1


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


def test_the_optimizer_steps_every_accumulate_batches_and_the_schedule_counts_updates(o, torch):
    layer = torch.nn.Linear(2, 1)
    optimizer = _CountingSgd(torch, layer.parameters())
    schedule = o.LrSchedule(optimizer, "cosine", epochs=1, steps_per_epoch=o.updates_per_epoch(7, 3))
    step = o.Stepper(optimizer, o.Precision(False), schedule, accumulate=3)
    moved = [step(layer(torch.ones(1, 2)).sum(), k, 7) for k in range(1, 8)]
    assert moved == [False, False, True, False, False, True, True]
    assert optimizer.steps == 3 and step.updates == 3 and schedule.step_index == 3
    with pytest.raises(ValueError, match="at least 1"):
        o.Stepper(optimizer, o.Precision(False), accumulate=0)


def test_ema_decay_starts_low_and_reaches_the_highest(o):
    """#330: the first updates follow the weights; later ones keep the average."""
    assert o.ema_decay(1) == 2 / 11
    assert o.ema_decay(90) == 91 / 100
    assert o.ema_decay(100_000) == o.EMA_DECAY
    assert o.ema_decay(100_000, 0.9) == 0.9


def test_ema_update_averages_floats_and_copies_counters(o, torch):
    average = {"w": torch.tensor([1.0, 3.0]), "n": torch.tensor(2)}
    current = {"w": torch.tensor([3.0, 5.0]), "n": torch.tensor(7)}
    o.ema_update(average, current, 0.75)
    assert average["w"].tolist() == [1.5, 3.5] and int(average["n"]) == 7
    assert current["w"].tolist() == [3.0, 5.0]  # the training weights are not touched


def test_the_ema_model_follows_the_steps_and_resumes(o, torch):
    torch.manual_seed(0)
    layer = torch.nn.Linear(2, 1)
    ema = o.Ema(layer)
    assert not any(p.requires_grad for p in ema.module.parameters()) and not ema.module.training
    optimizer = torch.optim.SGD(layer.parameters(), lr=0.5)
    step = o.Stepper(optimizer, o.Precision(False), ema=ema)
    start = ema.module.weight.detach().clone()
    for k in range(1, 4):
        step(layer(torch.ones(1, 2)).sum(), k, 3)
    assert ema.updates == 3
    trained = layer.weight.detach()
    assert not torch.equal(ema.module.weight, start) and not torch.equal(ema.module.weight, trained)
    again = o.Ema(torch.nn.Linear(2, 1))
    again.load_state_dict(ema.state_dict())
    assert again.updates == 3 and torch.equal(again.module.weight, ema.module.weight)


def test_gradients_are_clipped_to_the_highest_norm(o, torch):
    layer = torch.nn.Linear(3, 1, bias=False)
    optimizer = torch.optim.SGD(layer.parameters(), lr=1.0)
    (layer(torch.full((1, 3), 100.0)).sum()).backward()
    before = o.clip_gradients(optimizer, 0.5)
    assert before > 0.5 and float(layer.weight.grad.norm()) == pytest.approx(0.5, rel=1e-4)
    assert o.clip_gradients(torch.optim.SGD([torch.nn.Parameter(torch.ones(1))], lr=1.0), 1.0) == 0.0
    weight = layer.weight.detach().clone()
    step = o.Stepper(optimizer, o.Precision(False), grad_clip=0.5)
    step(layer(torch.full((1, 3), 100.0)).sum(), 1, 1)
    assert float((layer.weight.detach() - weight).norm()) == pytest.approx(
        0.5, rel=1e-4
    )  # lr 1: step = gradient
    with pytest.raises(ValueError, match="negative"):
        o.Stepper(optimizer, o.Precision(False), grad_clip=-1.0)


def test_the_ema_is_saved_for_a_resume_and_put_back(o, torch):
    layer = torch.nn.Linear(2, 1)
    optimizer = torch.optim.SGD(layer.parameters(), lr=0.1)
    schedule = o.LrSchedule(optimizer, "none", epochs=1, steps_per_epoch=1)
    ema = o.Ema(layer)
    ema.updates = 5
    generator = torch.Generator().manual_seed(1)
    state = o.resume_state(
        optimizer, schedule, o.Precision(False), generator, ema, epoch=1, best={}, since_best=0, batch=2
    )
    assert state["ema"]["updates"] == 5
    other = o.Ema(torch.nn.Linear(2, 1))
    o.restore(state, optimizer, schedule, o.Precision(False), generator, other)
    assert other.updates == 5 and torch.equal(other.module.weight, ema.module.weight)
    plain = o.resume_state(
        optimizer, schedule, o.Precision(False), generator, epoch=1, best={}, since_best=0, batch=2
    )
    assert plain["ema"] is None


def test_accumulated_batches_update_like_one_larger_batch(o, torch):
    """Two batches of two images accumulated give the update of one batch of four (mean losses)."""
    torch.manual_seed(0)
    data, target = torch.randn(4, 3), torch.randn(4, 1)
    one, two = torch.nn.Linear(3, 1), torch.nn.Linear(3, 1)
    two.load_state_dict(one.state_dict())
    loss_fn = torch.nn.MSELoss()
    big = o.Stepper(torch.optim.SGD(one.parameters(), lr=0.1), o.Precision(False))
    big(loss_fn(one(data), target), 1, 1)
    small = o.Stepper(torch.optim.SGD(two.parameters(), lr=0.1), o.Precision(False), accumulate=2)
    for k, part in enumerate((slice(0, 2), slice(2, 4)), start=1):
        small(loss_fn(two(data[part]), target[part]), k, 2)
    assert torch.allclose(one.weight, two.weight, atol=1e-6) and torch.allclose(one.bias, two.bias, atol=1e-6)


# -- device choice (#320) -----------------------------------------------------------


class _Backend:
    def __init__(self, available):
        self.available = available

    def is_available(self):
        return self.available


class _Cuda(_Backend):
    def __init__(self, count):
        super().__init__(count > 0)
        self.count = count

    def device_count(self):
        return self.count


class _Torch:
    def __init__(self, gpus=0, mps=False):
        self.cuda = _Cuda(gpus)
        self.backends = type("Backends", (), {"mps": _Backend(mps)})()


def test_pick_device_auto_and_explicit(o):
    assert o.pick_device(_Torch(gpus=1)) == "cuda" and o.pick_device(_Torch(mps=True), "") == "mps"
    assert o.pick_device(_Torch()) == "cpu" and o.pick_device(_Torch(gpus=2), "cpu") == "cpu"
    assert (
        o.pick_device(_Torch(gpus=2), "cuda:1") == "cuda:1"
        and o.pick_device(_Torch(mps=True), "mps") == "mps"
    )


@pytest.mark.parametrize(
    ("fake", "choice", "message"),
    [
        (_Torch(gpus=1), "cuda:1", "GPU 1 does not exist"),
        (_Torch(), "cuda:0", "No CUDA GPU"),
        (_Torch(), "mps", "Apple GPU"),
        (_Torch(gpus=1), "gpu", "Unknown device"),
    ],
)
def test_pick_device_refuses_what_is_not_there(o, fake, choice, message):
    with pytest.raises(o.DeviceError, match=message):
        o.pick_device(fake, choice)


# -- out of GPU memory (#329) -------------------------------------------------------


class _Gpu:
    """A training step that runs out of memory above ``fits`` images."""

    def __init__(self, fits):
        self.fits, self.tried, self.cleared = fits, [], 0

    def step(self, batch):
        self.tried.append(batch)
        if batch > self.fits:
            raise RuntimeError("CUDA out of memory. Tried to allocate 2.00 GiB")

    def clear(self):
        self.cleared += 1


class _Events:
    def __init__(self):
        self.seen = []

    def __call__(self, event, **fields):
        self.seen.append((event, fields))


def test_batch_is_halved_until_it_fits_and_each_halving_warns(o):
    gpu, events = _Gpu(fits=3), _Events()
    assert o.fit_batch(gpu.step, 16, events, clear=gpu.clear) == 2
    assert gpu.tried == [16, 8, 4, 2] and gpu.cleared == 3
    assert [f["params"] for _, f in events.seen] == [
        {"from": 16, "to": 8},
        {"from": 8, "to": 4},
        {"from": 4, "to": 2},
    ]
    assert {f["code"] for _, f in events.seen} == {"batch_halved"}
    assert events.seen[0][0] == "warning" and "batch of 16 images" in events.seen[0][1]["message"]
    assert o.fit_batch(_Gpu(fits=99).step, 8, events) == 8


def test_no_batch_fits_or_another_error(o):
    with pytest.raises(o.OutOfMemory, match="Not even a batch of 2"):
        o.fit_batch(_Gpu(fits=1).step, 8, _Events(), smallest=2)
    with pytest.raises(ValueError, match="not memory"):
        o.fit_batch(_broken, 8, _Events())
    assert o.is_out_of_memory(RuntimeError("CUDA out of memory")) and not o.is_out_of_memory(ValueError("x"))


def _broken(batch):
    raise ValueError("not memory")


class _Loader:
    """Gives one random batch of the size asked for and remembers the sizes."""

    def __init__(self, torch):
        self.torch, self.sizes = torch, []

    def __call__(self, batch_size):
        self.sizes.append(batch_size)
        return [self.torch.randn(batch_size, 3)]


def _loss(model, batch):
    return model(batch).sum()


def test_probe_leaves_weights_statistics_and_gradients_as_they_were(o, torch):
    model = torch.nn.Sequential(torch.nn.Linear(3, 4), torch.nn.BatchNorm1d(4))
    optimizer = torch.optim.SGD(model.parameters(), lr=0.1)
    before = {k: v.clone() for k, v in model.state_dict().items()}
    loader_of = _Loader(torch)
    o.probe(4, model, loader_of, _loss, o.Precision(False), optimizer)
    assert loader_of.sizes == [4]
    assert all(torch.equal(before[k], v) for k, v in model.state_dict().items())
    assert all(p.grad is None for p in model.parameters())


# -- coded failures (#552) ------------------------------------------------------------


def test_failures_carry_a_code_and_params(o):
    with pytest.raises(o.OutOfMemory) as caught:
        o.fit_batch(_Gpu(fits=0).step, 2, _Events())
    assert o.coded(caught.value) == {"code": "out_of_memory", "params": {"smallest": 1}}
    with pytest.raises(o.DeviceError) as missing:
        o.pick_device(_Torch(gpus=1), "cuda:3")
    assert o.coded(missing.value) == {"code": "device_unavailable", "params": {"device": "cuda:3"}}
    with pytest.raises(o.DeviceError) as bad:
        o.pick_device(_Torch(), "gpu")
    assert o.coded(bad.value)["code"] == "device_invalid"
    assert o.coded(ValueError("plain")) == {}
    assert o.CodedFailure("x").code == "training_failed"


class ConnectTimeout(OSError):  # named like the requests error, which the workers do not import
    pass


def test_a_download_without_network_has_its_own_code(o):
    """#732: a grid stops on it, since every child would fail the same way."""
    download = {"code": "weights_download_failed", "params": {}}
    assert o.coded(urllib.error.URLError("no route")) == download
    assert o.coded(ConnectTimeout("slow")) == download
    try:
        try:
            raise socket.gaierror("name")
        except OSError as inner:
            raise RuntimeError("Could not load the weights") from inner
    except RuntimeError as outer:
        assert o.coded(outer) == download
    assert o.coded(FileNotFoundError("data")) == {}


# -- class imbalance (#147) ----------------------------------------------------


def test_class_weights_none_and_empty_give_no_weights(o):
    assert o.class_weights([5, 1], "none") is None
    assert o.class_weights([0, 0], "inverse") is None
    with pytest.raises(ValueError, match="Unknown class weights"):
        o.class_weights([1, 1], "median")


def test_inverse_class_weights_are_capped_and_have_mean_one(o):
    weights = o.class_weights([100, 50, 1], "inverse")
    assert sum(weights) / 3 == pytest.approx(1.0)
    assert weights[0] < weights[1] < weights[2]
    assert max(weights) / min(weights) == pytest.approx(o.WEIGHT_CAP)  # 100x rarer, capped at 10x
    assert o.class_weights([10, 10], "inverse") == pytest.approx([1.0, 1.0])
    absent = o.class_weights([10, 0, 5], "inverse")
    assert absent[1] == max(absent)  # a class with no example takes the heaviest weight


def test_focal_loss_discounts_easy_examples(o, torch):
    logits = torch.tensor([[4.0, 0.0], [0.0, 0.5]])
    target = torch.tensor([0, 0])
    plain = torch.nn.functional.cross_entropy(logits, target)
    assert float(o.FocalLoss(0.0)(logits, target)) == pytest.approx(float(plain))
    assert 0 < float(o.FocalLoss(2.0)(logits, target)) < float(plain)
    weighted = o.build_loss("focal", [1.0, 3.0], 0.1, 2.0)(logits, target)
    assert float(weighted) > 0


def test_dice_loss_is_near_zero_for_a_perfect_prediction(o, torch):
    target = torch.zeros(1, 4, 4, dtype=torch.long)
    target[0, :2] = 1
    perfect = torch.nn.functional.one_hot(target, 2).permute(0, 3, 1, 2).float() * 40.0
    assert float(o.DiceLoss()(perfect, target)) < 0.05
    background_only = torch.zeros(1, 2, 4, 4)
    background_only[:, 0] = 40.0
    assert float(o.DiceLoss()(background_only, target)) > 0.3
    assert float(o.DiceLoss(torch.tensor([1.0, 3.0]))(background_only, target)) > float(
        o.DiceLoss()(background_only, target)
    )


def test_build_loss_gives_each_kind(o, torch):
    logits = torch.randn(2, 3, 4, 4)
    target = torch.randint(0, 3, (2, 4, 4))
    for name in ("cross_entropy", "focal", "dice", "cross_entropy_dice"):
        loss = o.build_loss(name, [1.0, 2.0, 0.5])(logits, target)
        assert loss.ndim == 0 and float(loss) > 0
    both = o.build_loss("cross_entropy_dice")(logits, target)
    assert float(both) > float(o.build_loss("dice")(logits, target))
    with pytest.raises(ValueError, match="Unknown loss"):
        o.build_loss("hinge")


def test_improves_follows_the_direction_of_the_metric(o):
    """#619: an error metric (RMSE, MAE) is better lower."""
    assert o.improves(0.5, None) and o.improves(0.5, None, lower=True)
    assert o.improves(0.6, 0.5) and not o.improves(0.4, 0.5) and not o.improves(0.5, 0.5)
    assert o.improves(0.4, 0.5, lower=True) and not o.improves(0.6, 0.5, lower=True)


def test_plateau_waits_on_an_error_metric_that_stops_falling(o):
    schedule = o.LrSchedule(_Optimizer(), "plateau", epochs=10, steps_per_epoch=1, lower=True)
    schedule.end_epoch(1.0)
    schedule.end_epoch(0.5)  # lower error: a new best
    assert schedule.best == 0.5 and schedule.waited == 0
    for _ in range(o.PLATEAU_PATIENCE):
        schedule.end_epoch(0.6)  # higher error: no improvement
    assert schedule.plateau == o.PLATEAU_FACTOR


# -- class-balanced sampling (#328) ------------------------------------------------


def test_balanced_sampling_draws_every_class_about_as_often(o, torch):
    groups = [[0]] * 90 + [[1]] * 9 + [[2]]  # 90 %, 9 % and 1 % of the images
    weights = o.sample_weights(groups, "balanced")
    generator = torch.Generator().manual_seed(0)
    drawn = [0, 0, 0]
    for _ in range(30):  # 30 epochs of 100 draws
        for index in o.weighted_sampler(weights, generator):
            drawn[groups[index][0]] += 1
    shares = [n / sum(drawn) for n in drawn]
    assert all(abs(share - 1 / 3) < 0.05 for share in shares), shares
    assert len(list(o.weighted_sampler(weights, generator))) == len(groups)  # the epoch keeps its length


def test_balanced_weights_follow_the_rarest_class_and_the_background(o):
    groups = [[0], [0], [0, 1], []]
    assert o.sample_weights(groups, "balanced") == [1 / 3, 1 / 3, 1.0, 1.0]
    assert o.sample_weights(groups, "uniform") is None and o.sample_weights([], "balanced") is None
    with pytest.raises(ValueError, match="Unknown sampling"):
        o.sample_weights(groups, "oversample")


def test_repeat_factor_repeats_only_the_images_of_rare_classes(o):
    groups = [[0]] * 98 + [[0, 1]] + [[]]  # class 1 is in 1 % of the images
    weights = o.sample_weights(groups, "repeat_factor", threshold=0.1)
    assert weights[0] == 1.0 and weights[-1] == 1.0
    assert weights[98] == pytest.approx((0.1 / 0.01) ** 0.5)


def test_describe_sampling(o):
    assert "uniform" in o.describe_sampling("uniform", None)
    assert "balanced" in o.describe_sampling("balanced", [1.0, 4.0]) and " 4 times" in o.describe_sampling(
        "balanced", [1.0, 4.0]
    )


# -- reproducibility (#327) --------------------------------------------------------


def test_deterministic_mode_is_switched_on_and_off(o, torch, monkeypatch):
    monkeypatch.delenv("CUBLAS_WORKSPACE_CONFIG", raising=False)
    try:
        o.make_deterministic(True)
        assert torch.are_deterministic_algorithms_enabled() and torch.backends.cudnn.deterministic
        assert o.os.environ["CUBLAS_WORKSPACE_CONFIG"] == ":4096:8"
    finally:
        o.make_deterministic(False)
    assert not torch.are_deterministic_algorithms_enabled() and not torch.backends.cudnn.deterministic


def test_a_loader_process_seeds_random_and_numpy_from_its_torch_seed(o, torch):
    torch.manual_seed(1234)
    o.seed_worker(0)
    first = (o.random.random(), float(np.random.rand()))
    torch.manual_seed(1234)
    o.seed_worker(0)
    assert (o.random.random(), float(np.random.rand())) == first


def test_the_reproducibility_record_names_the_seed_and_the_software(o, torch):
    record = o.reproducibility(7, True)
    assert record["seed"] == 7 and record["deterministic"] is True
    assert record["torch"] == torch.__version__ and record["numpy"] == np.__version__
    assert {"python", "platform", "cuda", "cudnn", "loader_seeds"} <= set(record)


# -- batch of one image (#998) ----------------------------------------------------------


@pytest.mark.parametrize(
    ("count", "batch_size", "train", "drop"),
    [
        (5, 4, True, True),  # 4 + 1: the single image is dropped
        (9, 4, True, True),
        (5, 4, False, False),  # evaluation keeps every image
        (8, 4, True, False),
        (6, 4, True, False),
        (1, 4, True, False),  # no full batch would remain
        (3, 1, True, False),
    ],
)
def test_the_training_loader_drops_a_last_batch_of_one_image(o, count, batch_size, train, drop):
    assert o.drop_last_batch(count, batch_size, train) is drop


def test_batch_norm_on_one_image_fails_with_a_code(o, torch):
    norm = torch.nn.BatchNorm1d(2).train()
    with pytest.raises(ValueError) as caught:
        norm(torch.zeros(1, 2))
    assert o.coded(caught.value) == {"code": "single_image_batch", "params": {}}


# -- paths too long for Windows (#991) ----------------------------------------------------


def _windows_error(code, filename=""):
    error = OSError(2, "refused", filename)
    error.winerror = code
    return error


def test_a_path_windows_refuses_as_too_long_fails_with_a_code(o):
    assert o.coded(_windows_error(206)) == {"code": "path_too_long", "params": {}}
    assert o.coded(_windows_error(3, "C:/" + "x" * 300))["code"] == "path_too_long"
    assert o.coded(_windows_error(3, "C:/missing")) == {}  # a missing folder of a normal length
    try:
        try:
            raise _windows_error(206)
        except OSError as inner:
            raise RuntimeError("download failed") from inner
    except RuntimeError as outer:
        assert o.coded(outer)["code"] == "path_too_long"
