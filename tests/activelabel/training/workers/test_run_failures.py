"""Tests of ``workers/run_failures.py``."""

import socket
import urllib.error

import pytest
from worker_loader import load_worker

run_failures = pytest.importorskip("activelabel.training.workers.run_failures")


@pytest.fixture(scope="module")
def options():
    return load_worker("options")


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
        self.cuda = _Cuda(gpus)
        self.backends = type("Backends", (), {"mps": _Backend(mps)})()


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


def _broken(batch):
    raise ValueError("not memory")


class ConnectTimeout(OSError):  # named like the requests error, which the workers do not import
    pass


def _windows_error(code, filename=""):
    error = OSError(2, "refused", filename)
    error.winerror = code
    return error


@pytest.mark.parametrize(
    ("fake", "choice", "message"),
    [
        (_Torch(gpus=1), "cuda:1", "GPU 1 does not exist"),
        (_Torch(), "cuda:0", "No CUDA GPU"),
        (_Torch(), "mps", "Apple GPU"),
        (_Torch(gpus=1), "gpu", "Unknown device"),
    ],
)
def test_pick_device_refuses_what_is_not_there(options, fake, choice, message):
    with pytest.raises(run_failures.DeviceError, match=message):
        options.pick_device(fake, choice)


def test_no_batch_fits_or_another_error(options):
    with pytest.raises(run_failures.OutOfMemory, match="Not even a batch of 2"):
        options.fit_batch(_Gpu(fits=1).step, 8, _Events(), smallest=2)
    with pytest.raises(ValueError, match="not memory"):
        options.fit_batch(_broken, 8, _Events())
    assert run_failures.is_out_of_memory(
        RuntimeError("CUDA out of memory")
    ) and not run_failures.is_out_of_memory(ValueError("x"))


_STICKY = RuntimeError("CUDA error: out of memory. Sticky error detected")


def _sticky_step(_batch):
    """Fail the way a lost CUDA context does.

    Args:
        _batch: Batch (unused).
    """
    raise _STICKY


def _failing_clear():
    """Fail to empty the cache, as it does after the context is lost."""
    raise RuntimeError("CUDA error: out of memory (empty_cache)")


def test_a_lost_cuda_context_ends_with_the_gpu_memory_code(options):
    sticky = _STICKY
    with pytest.raises(RuntimeError) as caught:
        options.fit_batch(_sticky_step, 8, _Events(), clear=_failing_clear)
    assert caught.value is sticky
    assert run_failures.coded(caught.value) == {"code": "gpu_out_of_memory", "params": {}}
    assert run_failures.coded(ValueError("out of memory")) == {}


def test_failures_carry_a_code_and_params(options):
    with pytest.raises(run_failures.OutOfMemory) as caught:
        options.fit_batch(_Gpu(fits=0).step, 2, _Events())
    assert run_failures.coded(caught.value) == {"code": "out_of_memory", "params": {"smallest": 1}}
    with pytest.raises(run_failures.DeviceError) as missing:
        options.pick_device(_Torch(gpus=1), "cuda:3")
    assert run_failures.coded(missing.value) == {"code": "device_unavailable", "params": {"device": "cuda:3"}}
    with pytest.raises(run_failures.DeviceError) as bad:
        options.pick_device(_Torch(), "gpu")
    assert run_failures.coded(bad.value)["code"] == "device_invalid"
    assert run_failures.coded(ValueError("plain")) == {}
    assert run_failures.CodedFailure("x").code == "training_failed"


def test_a_download_without_network_has_its_own_code():
    """#732: a grid stops on it, since every child would fail the same way."""
    download = {"code": "weights_download_failed", "params": {}}
    assert run_failures.coded(urllib.error.URLError("no route")) == download
    assert run_failures.coded(ConnectTimeout("slow")) == download
    try:
        try:
            raise socket.gaierror("name")
        except OSError as inner:
            raise RuntimeError("Could not load the weights") from inner
    except RuntimeError as outer:
        assert run_failures.coded(outer) == download
    assert run_failures.coded(FileNotFoundError("data")) == {}
    model = run_failures.coded(urllib.error.URLError("no route"), run_failures.MODEL_DOWNLOAD_FAILED)
    assert model == {"code": "model_download_failed", "params": {}}  # a worker that does not train


def test_batch_norm_on_one_image_fails_with_a_code(torch):
    norm = torch.nn.BatchNorm1d(2).train()
    with pytest.raises(ValueError) as caught:
        norm(torch.zeros(1, 2))
    assert run_failures.coded(caught.value) == {"code": "single_image_batch", "params": {}}


def test_a_path_windows_refuses_as_too_long_fails_with_a_code():
    assert run_failures.coded(_windows_error(206)) == {"code": "path_too_long", "params": {}}
    assert run_failures.coded(_windows_error(3, "C:/" + "x" * 300))["code"] == "path_too_long"
    assert run_failures.coded(_windows_error(3, "C:/missing")) == {}  # a missing folder of a normal length
    try:
        try:
            raise _windows_error(206)
        except OSError as inner:
            raise RuntimeError("download failed") from inner
    except RuntimeError as outer:
        assert run_failures.coded(outer)["code"] == "path_too_long"


def test_a_package_missing_from_the_environment_fails_with_its_name():
    matcher = ImportError(
        "HungarianMatcher requires the scipy library but it was not found in your environment. You can"
        " install it with pip: `pip install scipy`."
    )
    missing = {"code": "train_package_missing", "params": {"package": "scipy"}}
    assert run_failures.coded(matcher) == missing
    not_found = ModuleNotFoundError("No module named 'scipy.optimize'", name="scipy.optimize")
    assert run_failures.coded(not_found) == missing
    try:
        try:
            raise matcher
        except ImportError as inner:
            raise RuntimeError("the loss failed") from inner
    except RuntimeError as outer:
        assert run_failures.coded(outer) == missing
    assert run_failures.coded(ImportError("cannot import name 'x' from 'y'")) == {}


def test_the_computer_running_out_of_memory_fails_with_its_own_code():
    """The CPU allocator, numpy, MemoryError and the paging file say it; the GPU one is another failure."""
    memory = {"code": "host_out_of_memory", "params": {}}
    cpu = RuntimeError("[enforce fail at alloc_cpu.cpp:117] data. DefaultCPUAllocator: not enough memory")
    assert run_failures.coded(cpu) == memory
    assert run_failures.coded(MemoryError()) == memory
    assert run_failures.coded(_windows_error(1455)) == memory
    paging = OSError("The paging file is too small for this operation to complete")
    assert run_failures.coded(paging) == memory
    try:
        try:
            raise MemoryError("Unable to allocate 2 GiB")
        except MemoryError as inner:
            raise ValueError("could not load the batch") from inner
    except ValueError as outer:
        assert run_failures.coded(outer) == memory
    gpu = RuntimeError("CUDA out of memory. Tried to allocate 2 GiB")
    assert run_failures.coded(gpu) == {"code": "gpu_out_of_memory", "params": {}}


def test_coded_value_and_import_errors_keep_their_builtin_kind():
    """A worker error with a code is still a ``ValueError`` or ``ImportError`` for callers that catch one."""
    value = run_failures.CodedValueError("bad", "own_output_empty", shape="[1]")
    missing = run_failures.CodedImportError("no", "train_package_missing", package="onnx")
    assert isinstance(value, ValueError) and isinstance(missing, ImportError)
    assert run_failures.coded(value) == {"code": "own_output_empty", "params": {"shape": "[1]"}}
    assert run_failures.coded(missing) == {"code": "train_package_missing", "params": {"package": "onnx"}}


def test_a_loss_that_is_not_finite_is_a_runtime_error_with_a_code():
    """The loss check keeps its ``RuntimeError`` and sends the code of its text."""
    failure = run_failures.CodedRuntimeError("no", "loss_not_finite")
    assert isinstance(failure, RuntimeError)
    assert run_failures.coded(failure) == {"code": "loss_not_finite", "params": {}}
