"""Names asked for by the pickle of imported weights, read without running it (#1658)."""

import collections
import pickle
import zipfile
from pathlib import Path

import pytest

from activelabel.core.checkpoint_scan import (
    UNKNOWN,
    check_weights,
    checkpoint_globals,
    is_allowed,
    pickle_globals,
)
from activelabel.core.errors import CodedError

#: A pickle that only names PyTorch's tensor rebuilder (as torch.save writes it, protocol 2), never run here.
TENSOR_GLOBAL = b"\x80\x02ctorch._utils\n_rebuild_tensor_v2\nq\x00."


class Marker:
    """Creates a file when unpickled: what a malicious best.pt does."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def __reduce__(self) -> tuple[object, tuple[str, str]]:
        return (open, (str(self.path), "w"))


def checkpoint(path: Path, pickled: bytes) -> Path:
    """A file shaped like the zip torch.save writes."""
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("best/data.pkl", pickled)
        archive.writestr("best/data/0", b"\0" * 8)
    return path


@pytest.mark.parametrize("protocol", [2, 4, 5])
def test_the_names_of_a_pickle_are_read_without_running_it(tmp_path: Path, protocol: int) -> None:
    marker = tmp_path / "ran.txt"
    data = pickle.dumps({"state_dict": collections.OrderedDict(), "x": Marker(marker)}, protocol=protocol)
    assert pickle_globals(data) == {"collections.OrderedDict", f"{open.__module__}.open"}
    assert not marker.exists()


def test_a_name_used_twice_is_read_through_the_memo() -> None:
    data = pickle.dumps([collections.OrderedDict(), collections.Counter()], protocol=4)
    assert pickle_globals(data) == {"collections.OrderedDict", "collections.Counter"}


def test_a_stack_global_whose_name_is_not_a_plain_string_is_unknown() -> None:
    # protocol 4: push "os", build a tuple, push "system", STACK_GLOBAL (the module is not pushed just before)
    data = b"\x80\x04\x8c\x02os)\x8c\x06system\x93."
    assert pickle_globals(data) == {UNKNOWN}


@pytest.mark.parametrize(
    "name",
    [
        "collections.OrderedDict",
        "torch._utils._rebuild_tensor_v2",
        "torch.FloatStorage",
        "torch.cuda.HalfStorage",
        "torch.float16",
        "torch.bfloat16",
        "torch.nn.modules.linear.Linear",
        "ultralytics.nn.tasks.DetectionModel",
        "ultralytics.nn.modules.conv.Conv",
        "ultralytics.utils.IterableSimpleNamespace",
        "numpy._core.multiarray._reconstruct",
        "numpy.dtypes.UInt32DType",
    ],
)
def test_tensors_plain_values_and_network_layers_are_allowed(name: str) -> None:
    assert is_allowed(name)


@pytest.mark.parametrize(
    "name",
    [
        "_io.open",
        "builtins.eval",
        "os.system",
        "subprocess.Popen",
        "torch.load",
        "torch.float_power",
        "torch.hub.load",
        "torch.nn.modules.module.register_module_forward_hook",
        "ultralytics.nn.tasks.torch_safe_load",
        UNKNOWN,
    ],
)
def test_functions_and_other_code_are_refused(name: str) -> None:
    assert not is_allowed(name)


def test_weights_with_tensors_only_pass(tmp_path: Path) -> None:
    path = checkpoint(tmp_path / "best.pt", TENSOR_GLOBAL)
    assert checkpoint_globals(path) == {"torch._utils._rebuild_tensor_v2"}
    check_weights(path, "best.pt")


def test_weights_that_run_code_are_refused_with_the_names(tmp_path: Path) -> None:
    pickled = pickle.dumps({"state_dict": {}, "x": Marker(tmp_path / "ran.txt")}, protocol=2)
    path = checkpoint(tmp_path / "best.pt", pickled)
    with pytest.raises(CodedError) as caught:
        check_weights(path, "models/m1/best.pt")
    assert caught.value.code == "model_weights_unsafe"
    assert caught.value.params == {"file": "models/m1/best.pt", "names": f"{open.__module__}.open"}
    assert not (tmp_path / "ran.txt").exists()


@pytest.mark.parametrize("content", [b"not a zip", None])
def test_a_file_that_is_not_a_torch_save_zip_is_refused(tmp_path: Path, content: bytes | None) -> None:
    path = tmp_path / "best.pt"
    if content is None:  # a zip without data.pkl
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("other.txt", "x")
    else:
        path.write_bytes(content)
    with pytest.raises(CodedError) as caught:
        check_weights(path, "best.pt")
    assert caught.value.code == "model_weights_unsafe"
