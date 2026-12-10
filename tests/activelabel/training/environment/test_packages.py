"""packages"""

import re
from pathlib import Path

import pytest

from activelabel.training.environment import packages
from activelabel.training.environment.packages import (
    GpuInfo,
    cuda_tag,
    parse_nvidia_smi,
    pin,
    pinned_version,
    pip_commands,
)

PLAIN = """\
+-----------------------------------------------------------------------------------------+
| NVIDIA-SMI 551.61                 Driver Version: 551.61         CUDA Version: 12.4     |
+-----------------------------------------------------------------------------------------+
"""
QUERY = "NVIDIA GeForce RTX 3060, 551.61\n"


def test_parse_nvidia_smi():
    info = parse_nvidia_smi(QUERY, PLAIN)
    assert info == GpuInfo("NVIDIA GeForce RTX 3060", "551.61", "12.4")
    assert parse_nvidia_smi(QUERY).cuda is None  # type: ignore[union-attr]
    assert parse_nvidia_smi("") is None
    assert parse_nvidia_smi("No devices were found\n") is None


@pytest.mark.parametrize(
    ("cuda", "tag"),
    [
        ("13.2", "cu130"),
        ("13.0", "cu130"),
        ("12.8", "cu126"),
        ("12.6", "cu126"),
        ("12.5", None),  # no build of the pinned torch for this driver: CPU
        ("11.8", None),
        (None, None),
        ("abc", None),
    ],
)
def test_cuda_tag(cuda, tag):
    assert cuda_tag(cuda) == tag


PY = Path("py")


def test_pip_commands_gpu_cpu_mac_other():
    gpu = GpuInfo("RTX", "561", "12.6")
    cmds = pip_commands(PY, ["torch", "torchvision", "timm"], gpu, "win32")
    assert cmds[0][-4:] == ["torch", "torchvision", "--index-url", "https://download.pytorch.org/whl/cu126"]
    assert "--index-url" in cmds[0] and cmds[0][-1].endswith("/cu126")
    assert cmds[1][-1] == "timm" and "--index-url" not in cmds[1]
    assert cmds[0][1:4] == ["-m", "pip", "install"]

    cpu = pip_commands(PY, ["torch", "torchvision"], None, "linux")
    assert len(cpu) == 1 and cpu[0][-1].endswith("/whl/cpu")
    no_cuda = pip_commands(PY, ["Torch"], GpuInfo("RTX", "1", None), "linux")
    assert no_cuda[0][-1].endswith("/whl/cpu")

    mac = pip_commands(PY, ["torch", "torchvision"], None, "darwin")
    assert len(mac) == 1 and "--index-url" not in mac[0]

    other = pip_commands(PY, ["ultralytics", "pycocotools"], gpu, "linux")
    assert len(other) == 1 and other[0][-2:] == ["ultralytics", "pycocotools"]


def test_pin_adds_the_tested_version_to_a_bare_pinned_name():
    assert pin("torch") == f"torch=={packages.PINNED_VERSIONS['torch']}"
    assert pin("Timm") == f"Timm=={packages.PINNED_VERSIONS['timm']}"
    assert pin("timm>=1.0") == "timm>=1.0"
    assert pin("pillow") == "pillow"
    assert pinned_version("torch[extra]") is None


def test_every_cuda_tag_is_a_build_and_the_torch_packages_are_pinned():
    assert all(re.fullmatch(r"cu\d{3}", tag) for tag in packages.CUDA_TAGS)
    assert list(packages.CUDA_TAGS) == sorted(packages.CUDA_TAGS, reverse=True)
    for name in (*packages.TORCH_PACKAGES, "timm"):
        assert re.fullmatch(r"\d+(\.\d+)+", packages.PINNED_VERSIONS[name])


GPU = GpuInfo("RTX", "561", "12.6")


def test_a_cpu_build_of_torch_with_a_gpu_here_is_a_mismatch():
    """#887: ``2.14.1+cpu`` counted as ``2.14.1`` and was never replaced when the machine had a GPU."""
    cpu, cuda = {"torch": "2.14.1+cpu"}, {"torch": "2.14.1+cu126"}
    assert packages.torch_build_mismatch(cpu, GPU, "linux") is True
    assert packages.torch_build_mismatch(cuda, GPU, "linux") is False
    assert packages.torch_build_mismatch(cpu, None, "linux") is False  # no GPU: the CPU build is right
    assert packages.torch_build_mismatch(cpu, GpuInfo("old", "300", "9.0"), "linux") is False  # no build fits
    assert packages.torch_build_mismatch(cpu, GPU, "darwin") is False
    assert packages.torch_build_mismatch({}, GPU, "linux") is False


def test_parse_nvidia_smi_reads_the_memory_when_asked():
    """#632: the GPU memory picks the size the dialog proposes first."""
    info = parse_nvidia_smi("NVIDIA GeForce RTX 3060, 551.61, 12288 MiB\n")
    assert info is not None and info.memory_mb == 12288 and info.as_dict()["memory_mb"] == 12288
    assert parse_nvidia_smi(QUERY).memory_mb is None  # type: ignore[union-attr]


def test_a_package_that_needs_a_newer_python_is_refused_with_a_reason():
    """transformers 5 needs Python 3.11: an older Python gets a readable message, nothing is installed."""
    assert packages.python_floor_problem(["torch", "transformers"], (3, 11)) is None
    problem = packages.python_floor_problem(["torch", "transformers==5.23.0"], (3, 10))
    assert problem is not None and "3.11" in problem and "transformers" in problem


def test_pip_installs_only_from_the_folder_of_wheels_when_one_is_given():
    wheels = Path("w")
    cmds = pip_commands(
        PY, ["torch", "torchvision", "timm"], GpuInfo("RTX", "561", "12.6"), "linux", wheels=wheels
    )
    assert len(cmds) == 2
    for cmd in cmds:
        assert cmd[-6:-3] != ["--index-url"] and "--index-url" not in cmd
        assert cmd[cmd.index("--no-index") + 1 : cmd.index("--no-index") + 3] == ["--find-links", "w"]
    assert cmds[0][-2:] == ["torch", "torchvision"] and cmds[1][-1] == "timm"


def test_pip_installs_only_from_the_folder_of_wheels_when_one_is_given():
    gpu = GpuInfo("RTX", "561", "12.6")
    cmds = pip_commands(PY, ["torch", "torchvision", "timm"], gpu, "linux", wheels=Path("w"))
    assert len(cmds) == 2
    for cmd in cmds:
        assert "--index-url" not in cmd
        at = cmd.index("--no-index")
        assert cmd[at + 1 : at + 3] == ["--find-links", "w"]
    assert cmds[0][-2:] == ["torch", "torchvision"] and cmds[1][-1] == "timm"
