"""Tests of ``workers/options.py``."""

import numpy as np
import pytest
from worker_loader import load_worker


@pytest.fixture(scope="module")
def options():
    return load_worker("options")


@pytest.fixture(scope="module")
def scheduling():
    return load_worker("scheduling")


@pytest.fixture(scope="module")
def torch():
    return pytest.importorskip("torch")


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
        self.threads = None
        self.cuda = _Cuda(gpus)
        self.backends = type("Backends", (), {"mps": _Backend(mps)})()


def _set_threads(self, count):
    self.threads = count


def _get_threads(self):
    return 8


_Torch.set_num_threads = _set_threads
_Torch.get_num_threads = _get_threads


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


class _Loader:
    """Gives one random batch of the size asked for and remembers the sizes."""

    def __init__(self, torch):
        self.torch, self.sizes = torch, []

    def __call__(self, batch_size):
        self.sizes.append(batch_size)
        return [self.torch.randn(batch_size, 3)]


class _Images(_Loader):
    """Gives one random batch of small RGB images."""

    def __call__(self, batch_size):
        self.sizes.append(batch_size)
        return [self.torch.randn(batch_size, 3, 32, 32)]


def _loss(model, batch):
    return model(batch).sum()


def test_pick_device_caps_the_threads_of_a_cpu_worker(options, monkeypatch):
    monkeypatch.setenv("ACTIVELABEL_CPU_THREADS", "3")
    cpu, gpu = _Torch(), _Torch(gpus=1)
    options.pick_device(cpu, "cpu")
    options.pick_device(gpu, "auto")
    assert (cpu.threads, gpu.threads) == (3, None)


def test_pick_device_auto_and_explicit(options):
    assert (
        options.pick_device(_Torch(gpus=1)) == "cuda" and options.pick_device(_Torch(mps=True), "") == "mps"
    )
    assert options.pick_device(_Torch()) == "cpu" and options.pick_device(_Torch(gpus=2), "cpu") == "cpu"
    assert (
        options.pick_device(_Torch(gpus=2), "cuda:1") == "cuda:1"
        and options.pick_device(_Torch(mps=True), "mps") == "mps"
    )


def test_batch_is_halved_until_it_fits_and_each_halving_warns(options):
    gpu, events = _Gpu(fits=3), _Events()
    assert options.fit_batch(gpu.step, 16, events, clear=gpu.clear) == 2
    assert gpu.tried == [16, 8, 4, 2] and gpu.cleared == 3
    assert [f["params"] for _, f in events.seen] == [
        {"from": 16, "to": 8},
        {"from": 8, "to": 4},
        {"from": 4, "to": 2},
    ]
    assert {f["code"] for _, f in events.seen} == {"batch_halved"}
    assert events.seen[0][0] == "warning" and "batch of 16 images" in events.seen[0][1]["message"]
    assert options.fit_batch(_Gpu(fits=99).step, 8, events) == 8


def test_probe_leaves_weights_statistics_and_gradients_as_they_were(options, scheduling, torch):
    model = torch.nn.Sequential(torch.nn.Linear(3, 4), torch.nn.BatchNorm1d(4))
    optimizer = torch.optim.SGD(model.parameters(), lr=0.1)
    before = {k: v.clone() for k, v in model.state_dict().items()}
    loader_of = _Loader(torch)
    options.probe(4, model, loader_of, _loss, scheduling.Precision(False), optimizer)
    assert loader_of.sizes == [4]
    assert all(torch.equal(before[k], v) for k, v in model.state_dict().items())
    assert all(p.grad is None for p in model.parameters())


def test_probe_puts_back_a_network_that_checks_the_version_of_its_layers(options, scheduling, torch):
    """MNASNet loads weights only with the versions of its layers (``_metadata``): the probe keeps them."""
    torchvision = pytest.importorskip("torchvision")
    model = torchvision.models.mnasnet0_5(num_classes=2)
    optimizer = torch.optim.SGD(model.parameters(), lr=0.1)
    before = {k: v.clone() for k, v in model.state_dict().items()}
    options.probe(2, model, _Images(torch), _loss, scheduling.Precision(False), optimizer)
    assert all(torch.equal(before[k], v) for k, v in model.state_dict().items())


def test_deterministic_mode_is_switched_on_and_off(options, torch, monkeypatch):
    monkeypatch.delenv("CUBLAS_WORKSPACE_CONFIG", raising=False)
    try:
        options.make_deterministic(True)
        assert torch.are_deterministic_algorithms_enabled() and torch.backends.cudnn.deterministic
        assert options.os.environ["CUBLAS_WORKSPACE_CONFIG"] == ":4096:8"
    finally:
        options.make_deterministic(False)
    assert not torch.are_deterministic_algorithms_enabled() and not torch.backends.cudnn.deterministic


def test_a_loader_process_seeds_random_and_numpy_from_its_torch_seed(options, torch):
    torch.manual_seed(1234)
    options.seed_worker(0)
    first = (options.random.random(), float(np.random.rand()))
    torch.manual_seed(1234)
    options.seed_worker(0)
    assert (options.random.random(), float(np.random.rand())) == first


def test_the_reproducibility_record_names_the_seed_and_the_software(options, torch):
    record = options.reproducibility(7, True)
    assert record["seed"] == 7 and record["deterministic"] is True
    assert record["torch"] == torch.__version__ and record["numpy"] == np.__version__
    assert {"python", "platform", "cuda", "cudnn", "loader_seeds"} <= set(record)


def test_a_resumed_training_does_not_download_pretrained_weights(options):
    """#1931: ``last.pt`` replaces every weight of a resumed training, so it downloads none."""
    assert options.downloads_pretrained({"start": "transfer"})
    assert options.downloads_pretrained({"start": "finetune", "resume": False})
    assert not options.downloads_pretrained({"start": "finetune", "resume": True})
    assert not options.downloads_pretrained({"start": "scratch"})
