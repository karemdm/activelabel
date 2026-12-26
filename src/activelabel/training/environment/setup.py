"""The Python environment that holds the training packages (see docs/TRAINING.md, "Principles").

Training packages (PyTorch, timm, ultralytics...) live in their own virtual environment, so
ActiveLabel itself stays light. The environment is created and filled on demand: only the missing
packages are installed, PyTorch with GPU support when an NVIDIA GPU is found. The training packages
are installed at the tested versions of ``packages.PINNED_VERSIONS``, by the commands of
``shell``. Nothing but the location of the environment is recorded
(``<workspace>/training/env.json``).
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import shutil
import sys
from collections.abc import Callable, Iterable, Mapping
from pathlib import Path
from typing import Any, ClassVar

from activelabel.core.errors import CodedError
from activelabel.core.storage import TRAINING_DIR, write_text
from activelabel.training.environment import weights_cache
from activelabel.training.environment.licences import LicenceStore, licences_of_packages
from activelabel.training.environment.packages import (
    GpuInfo,
    cuda_tag,
    is_torch,
    normalize,
    parse_nvidia_smi,
    pin,
    pinned_version,
    pip_commands,
    python_floor_problem,
    requirement_name,
    space_needed_mb,
    torch_build_mismatch,
)
from activelabel.training.environment.shell import IS_WINDOWS, CheckFn, capture, remove_tree, run_logged

#: The troubleshooting guide, named in the errors of the environment: an address, because the wheel of a
#: release does not carry the ``docs`` folder.
TROUBLESHOOTING_GUIDE = "https://github.com/karemdm/activelabel/blob/main/docs/TROUBLESHOOTING.md"
MAX_PATH_LENGTH = 90  # longer environment paths break the 260-character limit on Windows

#: Ends with code 0 when the Python of the environment finds pip (without importing it).
_HAS_PIP_SCRIPT = "import importlib.util, sys; sys.exit(importlib.util.find_spec('pip') is None)"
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

StepFn = Callable[[str], None]


class TrainingEnvError(CodedError):
    """A readable problem with the training environment (creation, install, detection).

    Attributes:
        code: a key ``error.<code>`` of the translations ("" when the problem has none).
        params: the values the translated text names.
    """

    FALLBACK_CODE: ClassVar[str] = "training_env_failed"

    def __init__(self, message: str, code: str = "", **params: Any) -> None:
        """Keep the message and, when known, its code and parameters.

        Args:
            message: the readable (English) message.
            code: the translation code ("" when the problem has none).
            **params: the values the translated text names.
        """
        super().__init__(code, message, **params)


#: Code of a training environment whose folder is too long for Windows (#991).
PATH_TOO_LONG = "path_too_long"
#: What Windows writes when a path is longer than it accepts (``ERROR_FILENAME_EXCED_RANGE``).
LONG_PATH_MARK = "WinError 206"


# ---------------------------------------------------------------------------
# Subprocess layer (replaced in tests)


# ---------------------------------------------------------------------------
# Pure helpers


# ---------------------------------------------------------------------------


class TrainingEnvironment:
    """The training environment of a workspace."""

    def __init__(self, workspace: Path | str) -> None:
        """Locate the environment of a workspace; nothing is created yet.

        Args:
            workspace: folder of the app's data (the record and log live in ``training/`` inside it).
        """
        self.workspace = Path(workspace)
        self.training_dir = self.workspace / TRAINING_DIR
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

        Returns:
            The folder of the environment.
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
            write_text(self.record, json.dumps({"path": str(self.path)}))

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
            ``True`` when its Python runs and finds pip. Looking pip up is enough: ``pip --version`` imports
            pip and takes seconds, and a run used to ask several times (#1772).
        """
        python = self.python()
        if not python.exists():
            return False
        code, _ = capture([str(python), "-c", _HAS_PIP_SCRIPT], timeout=60)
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

    def missing(self, packages: Iterable[str], installed: Mapping[str, str] | None = None) -> list[str]:
        """The requirements whose distribution is not installed, or not at its pinned version.

        A pinned package (``PINNED_VERSIONS``) installed at another version counts as missing, so the next
        install brings it to the tested version. The local part of a version (``2.14.1+cu126``) is ignored.

        Args:
            packages: requirements to check.
            installed: what the environment has (as :meth:`installed` gives it, for example a kept answer);
                read from the environment when not given.

        Returns:
            The requirements (as given) that are not installed or not at their pinned version.
        """
        have = {normalize(n): v for n, v in (self.installed() if installed is None else installed).items()}
        todo = []
        for requirement in packages:
            found = have.get(normalize(requirement_name(requirement)))
            wanted = pinned_version(requirement)
            if found is None or (wanted is not None and found.split("+")[0] != wanted):
                todo.append(requirement)
        return todo

    # -- changes ---------------------------------------------------------

    def _fail(self, code: str, what: str, **params: Any) -> TrainingEnvError:
        """Build the error for a failed step, pointing to the install log.

        Args:
            code: ``train_env_create_failed`` or ``train_env_install_failed`` (translated by the interface).
            what: what failed, in English, for the API and the logs.
            **params: the values the translated text names (besides ``log``, the install log).

        Returns:
            The error to raise.
        """
        return TrainingEnvError(
            f"{what}. Details in {self.log}. Help: {TROUBLESHOOTING_GUIDE}", code, log=str(self.log), **params
        )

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

        A creation that is canceled or fails does not leave a half-made folder behind.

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
            raise self._fail("train_env_create_failed", "Could not create the training environment")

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

    def ensure(self, packages: Iterable[str], check: CheckFn, step: StepFn) -> dict[str, str]:
        """Create the environment if needed and install the missing packages at their pinned versions.

        What the environment has is read once and kept for every check: each read starts its Python, which
        takes seconds, and an environment already ready used to hold a run 10 to 30 s (#1772).

        Args:
            packages: requirements the environment must have.
            check: function called while commands run; it raises to cancel.
            step: function that receives the step code (``train_env_install:<packages>``).

        Returns:
            What the environment has afterwards, as :meth:`installed` gives it.

        Raises:
            TrainingEnvError: the environment could not be created, a package could not be installed, a
                package needs a newer Python (``PYTHON_FLOORS``) or the offline mode has no folder of wheels.
            LicenceNotAccepted: a package needs a license the person has not accepted (nothing is installed).
        """
        packages = list(packages)
        problem = python_floor_problem(packages, sys.version_info[:2])
        if problem:
            raise TrainingEnvError(problem)
        LicenceStore(self.workspace).require(licences_of_packages(packages))
        have = self.installed()
        self.check_space(packages, have)
        if not have:
            self.create(check, step)
            have = self.installed()
        todo = self.missing(packages, have)
        gpu = self.gpu() if any(is_torch(p) for p in packages) else None
        swap = torch_build_mismatch(have, gpu)  # a CPU build with a GPU here: replace it (#887)
        if swap:
            todo += [p for p in packages if is_torch(p) and p not in todo]
        if not todo:
            return have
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
                    else self._fail(
                        "train_env_install_failed",
                        f"Could not install {', '.join(todo)}",
                        packages=", ".join(todo),
                    )
                )
        return self.installed()

    def check_space(self, packages: Iterable[str], installed: Mapping[str, str] | None = None) -> None:
        """Refuse an install when the disk has no room for it, before the environment or pip run (#887).

        Args:
            packages: requirements the environment must have.
            installed: what the environment has (as :meth:`installed` gives it), read when not given; empty
                when there is no environment yet.

        Raises:
            TrainingEnvError: with code ``train_env_no_space`` (params ``need``, ``free`` in MB) when the free
                space where the environment goes is under the estimate for what is missing.
        """
        packages = list(packages)
        have = self.installed() if installed is None else installed
        todo = self.missing(packages, have) if have else packages
        if not todo:
            return
        gpu = self.gpu() if any(is_torch(p) for p in todo) else None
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
