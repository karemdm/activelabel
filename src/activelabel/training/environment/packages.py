"""The training packages: tested versions, the PyTorch build for the GPU, disk space and pip commands.

The training packages are installed at the tested versions of ``PINNED_VERSIONS`` (docs/TRAINING.md, "Pinned
package versions" says how to update them), PyTorch with the CUDA build (``CUDA_TAGS``) that the NVIDIA driver
reported by ``nvidia-smi`` (``GpuInfo``) supports, or the CPU build. ``pip_commands`` builds the install
commands, ``space_needed_mb`` the disk space they need, and ``python_floor_problem`` tells a package that
needs a newer Python.
"""

from __future__ import annotations

import re
import sys
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

#: PyTorch CUDA builds that have the pinned torch and torchvision, newest first. A driver older than the
#: oldest of them gets the CPU build. Update together with ``PINNED_VERSIONS``.
CUDA_TAGS = ("cu130", "cu126")
TORCH_PACKAGES = ("torch", "torchvision")
#: What a job that reads images with PyTorch needs (embeddings, click-to-segment, augmentation preview).
IMAGE_PACKAGES = (*TORCH_PACKAGES, "pillow", "numpy")
#: What a Hugging Face model needs; scipy: the Hungarian matcher of the DETR, RT-DETR and Mask2Former losses
#: (#1778).
HF_PACKAGES = (*TORCH_PACKAGES, "transformers", "scipy")
TORCH_INDEX = "https://download.pytorch.org/whl/"
#: Tested versions of the training packages (issue #160): a new release of PyTorch or timm must not change
#: results or break a first install. Keys are normalized distribution names. The CI job "training workers"
#: installs these same versions. How to update them: docs/TRAINING.md, "Pinned package versions".
PINNED_VERSIONS: dict[str, str] = {
    "torch": "2.14.1",
    "torchvision": "0.29.1",
    "timm": "1.0.31",
    "onnx": "1.23.2",
    "onnxruntime": "1.32.0",
    "segmentation-models-pytorch": "0.5.0",
    "transformers": "5.23.0",
    "scipy": "1.18.1",  # the Hungarian matcher of DETR, RT-DETR and Mask2Former (#1778)
    "ultralytics": "8.4.218",
}


@dataclass
class GpuInfo:
    """An NVIDIA GPU found with ``nvidia-smi``."""

    name: str
    driver: str
    cuda: str | None  # "12.4"; None when the output does not say
    memory_mb: int | None = None  # total memory in MiB; None when the output does not say

    def as_dict(self) -> dict[str, Any]:
        """Plain data for the API and run.json.

        Returns:
            ``name``, ``driver``, ``cuda`` and ``memory_mb`` as a dict.
        """
        return {"name": self.name, "driver": self.driver, "cuda": self.cuda, "memory_mb": self.memory_mb}


def normalize(name: str) -> str:
    """Distribution name as pip compares it (case and ``-_.`` are the same).

    Args:
        name: distribution name.

    Returns:
        The lower-case name with each run of ``-``, ``_`` or ``.`` replaced by ``-``.
    """
    return re.sub(r"[-_.]+", "-", name).lower()


def requirement_name(requirement: str) -> str:
    """Name part of a requirement such as ``timm>=1.0`` or ``torch[extra]==2``.

    Args:
        requirement: a pip requirement string.

    Returns:
        The distribution name (the stripped text when no name is found).
    """
    match = re.match(r"\s*([A-Za-z0-9][A-Za-z0-9._-]*)", requirement)
    return match.group(1) if match else requirement.strip()


def pinned_version(requirement: str) -> str | None:
    """The pinned version a requirement must have: only a bare name (no specifier) of ``PINNED_VERSIONS``.

    Args:
        requirement: a pip requirement string.

    Returns:
        The version, or ``None`` when the requirement has its own specifier or its package is not pinned.
    """
    name = requirement_name(requirement)
    if requirement.strip() != name:
        return None
    return PINNED_VERSIONS.get(normalize(name))


def pin(requirement: str) -> str:
    """The requirement to install: a bare pinned name gets its version (``torch`` -> ``torch==2.14.1``).

    Args:
        requirement: a pip requirement string.

    Returns:
        ``name==version`` for a pinned bare name, otherwise the requirement unchanged.
    """
    version = pinned_version(requirement)
    return f"{requirement.strip()}=={version}" if version else requirement


def is_torch(requirement: str) -> bool:
    """Whether a requirement is one of the PyTorch packages (``TORCH_PACKAGES``).

    Args:
        requirement: a pip requirement string.

    Returns:
        ``True`` for torch or torchvision.
    """
    return normalize(requirement_name(requirement)) in TORCH_PACKAGES


def parse_nvidia_smi(query_output: str, plain_output: str = "") -> GpuInfo | None:
    """Parse the CSV query (``name, driver[, memory]``) and, when given, the CUDA version of the plain output.

    Args:
        query_output: output of ``nvidia-smi --query-gpu=name,driver_version,memory.total``
            ``--format=csv,noheader`` (``memory.total`` as ``12288 MiB``; an output without it is read too).
        plain_output: output of a plain ``nvidia-smi`` (where ``CUDA Version`` appears).

    Returns:
        The first GPU found, or ``None`` when no line has a name and a driver.
    """
    for line in query_output.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 2 and parts[0]:
            match = re.search(r"CUDA Version:\s*(\d+\.\d+)", plain_output)
            memory = re.match(r"(\d+)", parts[2]) if len(parts) > 2 else None
            return GpuInfo(
                name=parts[0],
                driver=parts[1],
                cuda=match.group(1) if match else None,
                memory_mb=int(memory.group(1)) if memory else None,
            )
    return None


#: Packages whose pinned version needs a newer Python than ActiveLabel's minimum (transformers 5: 3.11).
PYTHON_FLOORS: dict[str, tuple[int, int]] = {"transformers": (3, 11)}


def python_floor_problem(packages: Iterable[str], version: tuple[int, int]) -> str | None:
    """Why the training environment cannot install these packages with this Python, or ``None``.

    Args:
        packages: requirements to install.
        version: ``(major, minor)`` of the Python the environment is made with.

    Returns:
        A readable sentence naming the package and the Python it needs, or ``None``.
    """
    for name in packages:
        floor = PYTHON_FLOORS.get(normalize(re.split(r"[<>=!~\[ ]", name, maxsplit=1)[0]))
        if floor and version < floor:
            return (
                f"{name} needs Python {floor[0]}.{floor[1]} or newer, and ActiveLabel runs on Python "
                f"{version[0]}.{version[1]}: install ActiveLabel with a newer Python to use these models."
            )
    return None


def cuda_tag(cuda_version: str | None) -> str | None:
    """Newest PyTorch CUDA build (``cu124``...) not above the driver's CUDA version, or None.

    Args:
        cuda_version: CUDA version of the driver (``"12.4"``), or ``None``.

    Returns:
        A tag of ``CUDA_TAGS``, or ``None`` when the version is missing or older than all of them.
    """
    match = re.match(r"(\d+)\.(\d+)", cuda_version or "")
    if not match:
        return None
    limit = (int(match.group(1)), int(match.group(2)))
    for tag in CUDA_TAGS:
        digits = tag[2:]  # "126" -> 12.6
        if (int(digits[:-1]), int(digits[-1])) <= limit:
            return tag
    return None


def torch_build_mismatch(
    installed: dict[str, str], gpu: GpuInfo | None, platform_name: str | None = None
) -> bool:
    """Whether the PyTorch installed is the CPU build though an NVIDIA GPU with a supported CUDA exists.

    ``missing`` compares versions without their local part, so a ``2.14.1+cpu`` torch counts as ``2.14.1``
    and would never be replaced when the machine gets a GPU or a newer driver.

    Args:
        installed: ``{distribution name: version}`` of the environment.
        gpu: the NVIDIA GPU, or ``None``.
        platform_name: ``sys.platform`` value (PyTorch comes from PyPI on ``darwin``). Defaults to the
            current platform.

    Returns:
        ``True`` when torch is a ``+cpu`` build and ``gpu`` has a CUDA version a PyTorch build exists for.
    """
    if (platform_name or sys.platform) == "darwin" or gpu is None or cuda_tag(gpu.cuda) is None:
        return False
    version = next((v for n, v in installed.items() if normalize(n) == "torch"), "")
    return version.lower().endswith("+cpu")


#: Disk space (MB) an installed package takes, with its downloads, for the check before an install. PyTorch
#: with CUDA is several GB; the CPU build, the others and anything not listed are smaller.
SPACE_MB: dict[str, int] = {"torch": 1500, "torchvision": 100, "ultralytics": 400, "transformers": 600}
SPACE_MB_CUDA = {"torch": 6000, "torchvision": 400}
SPACE_MB_OTHER = 200
SPACE_MARGIN = 1.2  # room for the pip cache and temporary files


def space_needed_mb(packages: Iterable[str], cuda: bool) -> int:
    """Rough disk space (MB) to install ``packages``, with a margin.

    Args:
        packages: requirements to install.
        cuda: whether PyTorch comes as its CUDA build (several GB) instead of the CPU one.

    Returns:
        The estimate in MB.
    """
    table = {**SPACE_MB, **(SPACE_MB_CUDA if cuda else {})}
    total = sum(table.get(normalize(requirement_name(p)), SPACE_MB_OTHER) for p in packages)
    return int(total * SPACE_MARGIN)


def pip_commands(
    python: Path,
    packages: Iterable[str],
    gpu: GpuInfo | None,
    platform_name: str | None = None,
    reinstall_torch: bool = False,
    wheels: Path | None = None,
) -> list[list[str]]:
    """The ``pip install`` commands for ``packages``: PyTorch from its own index, the rest from PyPI.

    Args:
        python: Python executable of the environment.
        packages: requirements to install.
        gpu: the NVIDIA GPU, or ``None`` (PyTorch then comes from the CPU index).
        platform_name: ``sys.platform`` value; on ``darwin`` PyTorch comes from PyPI. Defaults to the
            current platform.
        reinstall_torch: add ``--force-reinstall`` to the PyTorch command (replace a CPU build by a CUDA one).
        wheels: the offline mode's folder of wheels (#891): every command installs only from it
            (``--no-index --find-links``), PyPI and the PyTorch index are not used.

    Returns:
        One command for the PyTorch packages (if any) and one for the others (if any).
    """
    platform_name = platform_name or sys.platform
    packages = list(packages)
    base = [str(python), "-m", "pip", "install", "--disable-pip-version-check", "--no-input"]
    if wheels is not None:
        base += ["--no-index", "--find-links", str(wheels)]
    torch_like = [p for p in packages if is_torch(p)]
    others = [p for p in packages if not is_torch(p)]
    commands: list[list[str]] = []
    if torch_like:
        if platform_name == "darwin" or wheels is not None:
            commands.append([*base, *torch_like])
        else:
            tag = cuda_tag(gpu.cuda) if gpu else None
            force = ["--force-reinstall"] if reinstall_torch else []
            commands.append([*base, *force, *torch_like, "--index-url", f"{TORCH_INDEX}{tag or 'cpu'}"])
    if others:
        commands.append([*base, *others])
    return commands
