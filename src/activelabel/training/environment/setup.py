"""The Python environment that holds the training packages (see docs/TRAINING.md, "Principles").

Training packages (PyTorch, timm, ultralytics...) live in their own virtual environment, so
ActiveLabel itself stays light. The environment is created and filled on demand: only the missing
packages are installed, PyTorch with GPU support when an NVIDIA GPU is found. The training packages
are installed at the tested versions of ``PINNED_VERSIONS`` (docs/TRAINING.md, "Pinned package versions"
says how to update them). Nothing but the location of the environment is recorded
(``<workspace>/training/env.json``).
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import psutil

from activelabel.training.environment import weights_cache
from activelabel.training.environment.licences import LicenceStore, licences_of_packages

IS_WINDOWS = sys.platform == "win32"
MAX_PATH_LENGTH = 90  # longer environment paths break the 260-character limit on Windows
#: PyTorch CUDA builds that have the pinned torch and torchvision, newest first. A driver older than the
#: oldest of them gets the CPU build. Update together with ``PINNED_VERSIONS``.
CUDA_TAGS = ("cu130", "cu126")
TORCH_PACKAGES = ("torch", "torchvision")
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
    "ultralytics": "8.4.218",
}

_DUMP_SCRIPT = (
    "import importlib.metadata as m, json;"
    "print(json.dumps({d.metadata['Name']: d.version for d in m.distributions() if d.metadata['Name']}))"
)
_DEVICE_SCRIPT = """
import json, torch
mps = getattr(getattr(torch, "backends", None), "mps", None)
cuda = torch.cuda.is_available()
print(json.dumps({
    "torch": torch.__version__,
    "cuda": cuda,
    "cuda_version": torch.version.cuda,
    "device_name": torch.cuda.get_device_name(0) if cuda else None,
    "mps": bool(mps and mps.is_available()),
}))
"""

CheckFn = Callable[[], None]
StepFn = Callable[[str], None]


class TrainingEnvError(RuntimeError):
    """A readable problem with the training environment (creation, install, detection).

    Attributes:
        code: a key ``error.<code>`` of the translations ("" when the problem has none).
        params: the values the translated text names.
    """

    def __init__(self, message: str, code: str = "", **params: Any) -> None:
        """Keep the message and, when known, its code and parameters.

        Args:
            message: the readable (English) message.
            code: the translation code ("" when the problem has none).
            **params: the values the translated text names.
        """
        super().__init__(message)
        self.code = code
        self.params = params


#: Code of a training environment whose folder is too long for Windows (#991).
PATH_TOO_LONG = "path_too_long"
#: What Windows writes when a path is longer than it accepts (``ERROR_FILENAME_EXCED_RANGE``).
LONG_PATH_MARK = "WinError 206"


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


def _is_torch(requirement: str) -> bool:
    """Whether a requirement is one of the PyTorch packages (``TORCH_PACKAGES``).

    Args:
        requirement: a pip requirement string.

    Returns:
        ``True`` for torch or torchvision.
    """
    return normalize(requirement_name(requirement)) in TORCH_PACKAGES


# ---------------------------------------------------------------------------
# Subprocess layer (replaced in tests)


def _no_window_flags() -> int:
    """Process creation flags that hide the console window on Windows (0 elsewhere).

    Returns:
        The flags for ``subprocess``.
    """
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) if IS_WINDOWS else 0


def capture(cmd: list[str], timeout: float = 30) -> tuple[int, str]:
    """Run a short command and return (exit code, stdout); (-1, "") when it cannot run.

    Args:
        cmd: command line.
        timeout: seconds before the command is given up.

    Returns:
        The exit code and the standard output (``(-1, "")`` on an OS error or a timeout).
    """
    try:
        done = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=_no_window_flags(),
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return -1, ""
    return done.returncode, done.stdout or ""


LOG = logging.getLogger(__name__)


def _clear_readonly(function: Callable[[str], Any], path: str, *_: Any) -> None:
    """``rmtree`` error handler: clear the read-only flag and retry once (never raises).

    Args:
        function: the function that failed.
        path: path it failed on.
        *_: the exception information given by ``rmtree`` (ignored).
    """
    try:
        os.chmod(path, stat.S_IWRITE)
        function(path)
    except OSError:
        pass


def remove_tree(path: Path) -> None:
    """Remove a folder or file as well as possible, retrying; never raises (a leftover is cleaned later).

    Args:
        path: folder or file to remove (a symbolic link is unlinked, not followed).
    """
    try:
        for _ in range(5):
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path, onexc=_clear_readonly)
            else:
                path.unlink(missing_ok=True)
            if not path.exists():
                return
            time.sleep(0.2)
    except OSError:
        pass
    LOG.warning("Could not remove %s", path)


def kill_tree(proc: subprocess.Popen[str]) -> None:
    """Kill a process and everything it started (pip starts build subprocesses).

    Args:
        proc: the process to kill; it is waited for.
    """
    victims: list[Any] = []
    try:
        parent = psutil.Process(proc.pid)
        victims = [*parent.children(recursive=True), parent]
    except psutil.Error:
        pass
    for p in victims:
        try:
            p.kill()
        except psutil.Error:
            pass
    try:
        proc.kill()
    except OSError:
        pass
    proc.wait()


#: Size above which ``install.log`` is moved to ``install.log.1`` (replacing it) before the next command.
INSTALL_LOG_MAX_BYTES = 2 * 1024 * 1024


def rotate_log(log: Path, max_bytes: int = INSTALL_LOG_MAX_BYTES) -> None:
    """Move a log that grew past ``max_bytes`` to ``<name>.1`` (one older part is kept), so it starts again.

    Args:
        log: the log file (it may not exist).
        max_bytes: size above which the log is moved.
    """
    try:
        if log.stat().st_size <= max_bytes:
            return
        log.replace(log.with_name(log.name + ".1"))
    except OSError:
        return  # missing, or held by another process: it is moved next time


def run_logged(cmd: list[str], log: Path, check: CheckFn, poll: float = 0.5) -> int:
    """Run ``cmd`` appending its output to ``log``; poll ``check`` and kill the process tree if it raises.

    A log that grew past :data:`INSTALL_LOG_MAX_BYTES` is moved aside first (:func:`rotate_log`).

    Args:
        cmd: command line.
        log: file that receives the command and its output.
        check: function called every ``poll`` seconds; it raises to cancel.
        poll: seconds between calls to ``check``.

    Returns:
        The exit code of the process.
    """
    log.parent.mkdir(parents=True, exist_ok=True)
    rotate_log(log, INSTALL_LOG_MAX_BYTES)
    with log.open("a", encoding="utf-8", errors="replace") as out:
        out.write(f"\n$ {' '.join(cmd)}\n")
        out.flush()
        proc = subprocess.Popen(
            cmd,
            stdout=out,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            text=True,
            creationflags=_no_window_flags(),
        )
        try:
            while True:
                try:
                    return proc.wait(timeout=poll)
                except subprocess.TimeoutExpired:
                    check()
        except BaseException:
            kill_tree(proc)
            raise


# ---------------------------------------------------------------------------
# Pure helpers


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
    torch_like = [p for p in packages if _is_torch(p)]
    others = [p for p in packages if not _is_torch(p)]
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


# ---------------------------------------------------------------------------


class TrainingEnvironment:
    """The training environment of a workspace."""

    def __init__(self, workspace: Path | str) -> None:
        """Locate the environment of a workspace; nothing is created yet.

        Args:
            workspace: folder of the app's data (the record and log live in ``training/`` inside it).
        """
        self.workspace = Path(workspace)
        self.training_dir = self.workspace / "training"
        self.record = self.training_dir / "env.json"
        self.log = self.training_dir / "install.log"

    # -- location --------------------------------------------------------

    def _default_dir(self) -> Path:
        """Folder to use when none is recorded: inside the workspace, or a short path on Windows.

        Returns:
            ``training/env`` in the workspace, or (on Windows, when that path is too long) a folder in
            ``%LOCALAPPDATA%`` named after a hash of the workspace.
        """
        preferred = self.training_dir / "env"
        if not IS_WINDOWS or len(str(preferred)) <= MAX_PATH_LENGTH:
            return preferred
        digest = hashlib.sha256(str(self.workspace.resolve()).encode("utf-8")).hexdigest()[:8]
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "activelabel" / f"train-{digest}"

    @property
    def path(self) -> Path:
        """Folder of the environment; stable once chosen (recorded in ``env.json`` when it is made).

        The record is written only for a folder that is not the default one; reading the path never writes.
        """
        try:
            recorded = json.loads(self.record.read_text(encoding="utf-8")).get("path")
            if recorded:
                return Path(recorded)
        except (OSError, ValueError, AttributeError):
            pass
        return self._default_dir()

    def _remember_location(self) -> None:
        """Record a folder that is not the default one, so it stays the same when the rule changes."""
        if self.path != self.training_dir / "env":
            self.training_dir.mkdir(parents=True, exist_ok=True)
            self.record.write_text(json.dumps({"path": str(self.path)}), encoding="utf-8")

    def python(self) -> Path:
        """Python executable of the environment (may not exist yet).

        Returns:
            The path of ``python`` inside the environment folder.
        """
        if IS_WINDOWS:
            return self.path / "Scripts" / "python.exe"
        return self.path / "bin" / "python"

    def exists(self) -> bool:
        """Whether the environment has been created and works (a venv without pip does not count).

        Returns:
            ``True`` when its Python runs ``pip --version`` successfully.
        """
        python = self.python()
        if not python.exists():
            return False
        code, _ = capture([str(python), "-m", "pip", "--version"], timeout=60)
        return code == 0

    # -- detection -------------------------------------------------------

    def gpu(self) -> GpuInfo | None:
        """The NVIDIA GPU, found with ``nvidia-smi`` (no torch needed); None when absent or failing.

        Returns:
            The GPU, or ``None``.
        """
        code, out = capture(
            ["nvidia-smi", "--query-gpu=name,driver_version,memory.total", "--format=csv,noheader"]
        )
        if code != 0 or parse_nvidia_smi(out) is None:
            return None
        code, plain = capture(["nvidia-smi"])
        return parse_nvidia_smi(out, plain if code == 0 else "")

    def gpu_count(self) -> int:
        """How many NVIDIA GPUs ``nvidia-smi`` lists (0 when it is absent or fails).

        Returns:
            The number of GPUs.
        """
        code, out = capture(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"])
        return len([line for line in out.splitlines() if line.strip()]) if code == 0 else 0

    @staticmethod
    def mps_hint() -> bool:
        """Apple silicon: PyTorch can use the GPU (MPS) with the plain PyPI build, nothing special.

        Returns:
            ``True`` on macOS with an ARM processor.
        """
        return sys.platform == "darwin" and platform.machine() == "arm64"

    def installed(self) -> dict[str, str]:
        """``{distribution name: version}`` in the environment; empty when it does not exist.

        Returns:
            Distribution name to version (empty when the environment is missing or cannot be read).
        """
        if not self.exists():
            return {}
        code, out = capture([str(self.python()), "-c", _DUMP_SCRIPT], timeout=120)
        if code != 0:
            return {}
        try:
            data = json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {}
        return {str(k): str(v) for k, v in data.items()}

    def missing(self, packages: Iterable[str]) -> list[str]:
        """The requirements whose distribution is not installed, or not at its pinned version.

        A pinned package (``PINNED_VERSIONS``) installed at another version counts as missing, so the next
        install brings it to the tested version. The local part of a version (``2.14.1+cu126``) is ignored.

        Args:
            packages: requirements to check.

        Returns:
            The requirements (as given) that are not installed or not at their pinned version.
        """
        have = {normalize(n): v for n, v in self.installed().items()}
        todo = []
        for requirement in packages:
            found = have.get(normalize(requirement_name(requirement)))
            wanted = pinned_version(requirement)
            if found is None or (wanted is not None and found.split("+")[0] != wanted):
                todo.append(requirement)
        return todo

    # -- changes ---------------------------------------------------------

    def _fail(self, what: str) -> TrainingEnvError:
        """Build the error for a failed step, pointing to the install log.

        Args:
            what: what failed.

        Returns:
            The error to raise.
        """
        return TrainingEnvError(f"{what}. Details in {self.log}")

    def _too_long(self) -> TrainingEnvError:
        """The error of an environment folder too long for Windows (#991).

        Returns:
            The error to raise, with code ``path_too_long`` and the folder and its limit as params.
        """
        return TrainingEnvError(
            f"The training environment folder is too long for Windows ({len(str(self.path))} characters, at "
            f"most {MAX_PATH_LENGTH}): {self.path}",
            PATH_TOO_LONG,
            path=str(self.path),
            max=MAX_PATH_LENGTH,
        )

    def check_path(self) -> None:
        """Refuse a missing environment whose folder is too long for Windows, before any run is made.

        Raises:
            TrainingEnvError: with code ``path_too_long`` (what :meth:`create` would raise later).
        """
        if IS_WINDOWS and len(str(self.path)) > MAX_PATH_LENGTH and not self.exists():
            raise self._too_long()

    def _long_path_in_log(self) -> bool:
        """Whether the install log ends with Windows refusing a path as too long.

        Returns:
            True when the last part of the log names ``WinError 206``.
        """
        try:
            with self.log.open("rb") as file:
                file.seek(max(0, self.log.stat().st_size - 20000))
                return LONG_PATH_MARK in file.read().decode("utf-8", "replace")
        except OSError:
            return False

    def create(self, check: CheckFn, step: StepFn) -> None:
        """Create the virtual environment when it is missing (or broken: no Python or no pip).

        A creation that is cancelled or fails does not leave a half-made folder behind.

        Args:
            check: function called while the command runs; it raises to cancel.
            step: function that receives the step code (``train_env_create``).

        Raises:
            TrainingEnvError: the environment could not be created; with code ``path_too_long`` when its
                folder is longer than Windows takes (the fallback in ``%LOCALAPPDATA%`` can be long, #991).
        """
        if self.exists():
            return
        if IS_WINDOWS and len(str(self.path)) > MAX_PATH_LENGTH:
            raise self._too_long()
        step("train_env_create")
        self._remember_location()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self.path.exists():  # left by an earlier failure, or a venv without pip
            remove_tree(self.path)
        try:
            code = run_logged([sys.executable, "-m", "venv", str(self.path)], self.log, check)
            created = code == 0 and self.exists()
        except BaseException:
            remove_tree(self.path)
            raise
        if not created:
            remove_tree(self.path)
            raise self._fail("Could not create the training environment")

    def offline_wheels(self) -> Path | None:
        """The folder pip installs from when the offline mode is on (``ACTIVELABEL_OFFLINE``, #891).

        Returns:
            The folder of wheels, or ``None`` when the offline mode is off.

        Raises:
            TrainingEnvError: ``offline_wheels_missing`` when the mode is on and the folder does not exist.
        """
        if not weights_cache.offline():
            return None
        folder = weights_cache.wheels_dir(self.workspace)
        if not folder.is_dir():
            raise TrainingEnvError(
                f"Offline mode is on and the folder of wheels does not exist: {folder}. Put the wheels of "
                f"the training packages there, or set {weights_cache.WHEELS_VAR} to their folder.",
                "offline_wheels_missing",
                folder=str(folder),
                variable=weights_cache.WHEELS_VAR,
            )
        return folder

    def ensure(self, packages: Iterable[str], check: CheckFn, step: StepFn) -> None:
        """Create the environment if needed and install the missing packages at their pinned versions.

        Args:
            packages: requirements the environment must have.
            check: function called while commands run; it raises to cancel.
            step: function that receives the step code (``train_env_install:<packages>``).

        Raises:
            TrainingEnvError: the environment could not be created, a package could not be installed, a
                package needs a newer Python (``PYTHON_FLOORS``) or the offline mode has no folder of wheels.
            LicenceNotAccepted: a package needs a licence the person has not accepted (nothing is installed).
        """
        packages = list(packages)
        problem = python_floor_problem(packages, sys.version_info[:2])
        if problem:
            raise TrainingEnvError(problem)
        LicenceStore(self.workspace).require(licences_of_packages(packages))
        self.check_space(packages)
        self.create(check, step)
        todo = self.missing(packages)
        gpu = self.gpu() if any(_is_torch(p) for p in packages) else None
        swap = torch_build_mismatch(self.installed(), gpu)  # a CPU build with a GPU here: replace it (#887)
        if swap:
            todo += [p for p in packages if _is_torch(p) and p not in todo]
        if not todo:
            return
        wheels = self.offline_wheels()
        step("train_env_install:" + ",".join(todo))
        for cmd in pip_commands(
            self.python(), [pin(p) for p in todo], gpu, reinstall_torch=swap, wheels=wheels
        ):
            check()
            if run_logged(cmd, self.log, check) != 0:
                raise (
                    self._too_long()
                    if self._long_path_in_log()
                    else self._fail(f"Could not install {', '.join(todo)}")
                )

    def check_space(self, packages: Iterable[str]) -> None:
        """Refuse an install when the disk has no room for it, before the environment or pip run (#887).

        Args:
            packages: requirements the environment must have.

        Raises:
            TrainingEnvError: with code ``train_env_no_space`` (params ``need``, ``free`` in MB) when the free
                space where the environment goes is under the estimate for what is missing.
        """
        packages = list(packages)
        todo = self.missing(packages) if self.exists() else packages
        if not todo:
            return
        gpu = self.gpu() if any(_is_torch(p) for p in todo) else None
        need = space_needed_mb(todo, cuda=gpu is not None and cuda_tag(gpu.cuda) is not None)
        place = next((p for p in (self.path, *self.path.parents) if p.exists()), Path(self.workspace))
        free = shutil.disk_usage(place).free // (1024 * 1024)
        if free < need:
            raise TrainingEnvError(
                f"Not enough free disk space to install the training packages: {need} MB needed, {free} MB "
                f"free at {place}.",
                "train_env_no_space",
                need=need,
                free=free,
            )

    def device_info(self) -> dict[str, Any]:
        """Torch version, CUDA and MPS availability and device name (for run.json); empty without torch.

        Returns:
            The device data as a dict (empty without torch or when it cannot be read).
        """
        if "torch" not in {normalize(n) for n in self.installed()}:
            return {}
        code, out = capture([str(self.python()), "-c", _DEVICE_SCRIPT], timeout=120)
        if code != 0:
            return {}
        try:
            data = json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {}
        return data if isinstance(data, dict) else {}
