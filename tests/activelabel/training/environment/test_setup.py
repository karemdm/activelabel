import hashlib
import json
from functools import partial
from pathlib import Path
from types import SimpleNamespace

import pytest

from activelabel.training.environment import setup as envmod
from activelabel.training.environment.licences import LicenceNotAccepted, LicenceStore
from activelabel.training.environment.packages import (
    PINNED_VERSIONS,
    GpuInfo,
)
from activelabel.training.environment.setup import TrainingEnvError, TrainingEnvironment

PLAIN = """\
+-----------------------------------------------------------------------------------------+
| NVIDIA-SMI 551.61                 Driver Version: 551.61         CUDA Version: 12.4     |
+-----------------------------------------------------------------------------------------+
"""
QUERY = "NVIDIA GeForce RTX 3060, 551.61\n"


def nothing():
    pass


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(envmod, "IS_WINDOWS", False)
    monkeypatch.setattr(envmod, "capture", lambda cmd, timeout=30: (0, "{}"))  # pip works
    return TrainingEnvironment(tmp_path)


def test_default_location(env, tmp_path):
    assert env.path == tmp_path / "training" / "env"
    assert not env.record.exists()
    assert env.python() == env.path / "bin" / "python"
    assert not env.exists()


def test_long_windows_path_uses_localappdata_and_is_recorded(tmp_path, monkeypatch):
    monkeypatch.setattr(envmod, "IS_WINDOWS", True)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "local"))
    workspace = tmp_path / ("x" * 80) / "ws"
    workspace.mkdir(parents=True)
    env = TrainingEnvironment(workspace)
    digest = hashlib.sha256(str(workspace.resolve()).encode()).hexdigest()[:8]
    expected = tmp_path / "local" / "activelabel" / f"train-{digest}"
    monkeypatch.setattr(envmod, "MAX_PATH_LENGTH", len(str(expected)))  # the fallback fits, the workspace not
    assert env.path == expected
    assert not env.record.exists()  # reading the location does not write to the disk
    monkeypatch.setattr(envmod, "capture", lambda cmd, timeout=30: (0, "{}"))
    monkeypatch.setattr(envmod, "run_logged", Recorder(env))
    env.create(nothing, lambda step: None)
    assert json.loads(env.record.read_text())["path"] == str(
        expected
    )  # it is recorded when the environment is made
    assert env.python() == expected / "Scripts" / "python.exe"
    # stable: the record wins even if the default rule would change
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "other"))
    assert TrainingEnvironment(workspace).path == expected


def test_short_windows_path_stays_in_workspace(tmp_path, monkeypatch):
    monkeypatch.setattr(envmod, "IS_WINDOWS", True)
    monkeypatch.setattr(envmod, "MAX_PATH_LENGTH", 10_000)
    env = TrainingEnvironment(tmp_path)
    assert env.path == tmp_path / "training" / "env"
    assert not env.record.exists()


def _capture_gpu(cmd, timeout=30):
    """``capture`` of nvidia-smi: the query gives the name and driver, the plain call the table."""
    return (0, QUERY) if len(cmd) > 1 else (0, PLAIN)


def _capture_noting(seen, out, cmd, timeout=30):
    """``capture`` that notes each command and answers ``out``."""
    seen.append(cmd)
    return 0, out


def test_gpu_with_without_and_failing(env, monkeypatch):
    monkeypatch.setattr(envmod, "capture", _capture_gpu)
    gpu = env.gpu()
    assert gpu is not None and gpu.name.endswith("3060") and gpu.cuda == "12.4"
    assert gpu.as_dict()["driver"] == "551.61"

    monkeypatch.setattr(envmod, "capture", lambda cmd, timeout=30: (-1, ""))
    assert env.gpu() is None
    monkeypatch.setattr(envmod, "capture", lambda cmd, timeout=30: (9, "boom"))
    assert env.gpu() is None
    monkeypatch.setattr(envmod, "capture", lambda cmd, timeout=30: (0, ""))
    assert env.gpu() is None


@pytest.mark.parametrize(
    ("out", "count"),
    [("NVIDIA A\n", 1), ("NVIDIA A\nNVIDIA B\n", 2), ("NVIDIA A\n\n  \nNVIDIA B", 2), ("", 0), ("\n", 0)],
)
def test_gpu_count_counts_the_lines(env, monkeypatch, out, count):
    seen: list = []
    monkeypatch.setattr(envmod, "capture", partial(_capture_noting, seen, out))
    assert env.gpu_count() == count
    assert seen == [["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"]]


@pytest.mark.parametrize("code", [-1, 9])
def test_gpu_count_is_zero_when_nvidia_smi_fails(env, monkeypatch, code):
    monkeypatch.setattr(envmod, "capture", lambda cmd, timeout=30: (code, "NVIDIA A\n"))
    assert env.gpu_count() == 0


PY = Path("py")


def _capture_dists(python, dists, cmd, timeout=30):
    """``capture`` where only the Python of the environment answers, with a warning line and the packages."""
    if cmd[0] == python:
        return 0, "warning line\n" + json.dumps(dists) + "\n"
    return 1, ""


def make_installed(env, monkeypatch, dists):
    py = env.python()
    py.parent.mkdir(parents=True, exist_ok=True)
    py.write_text("")

    monkeypatch.setattr(envmod, "capture", partial(_capture_dists, str(py), dists))


def test_installed_and_missing(env, monkeypatch):
    assert env.installed() == {}
    assert env.missing(["timm"]) == ["timm"]
    torch = PINNED_VERSIONS["torch"]
    make_installed(env, monkeypatch, {"PyYAML": "6.0", "torch": f"{torch}+cu126", "typing_extensions": "4"})
    assert env.installed()["torch"] == f"{torch}+cu126"
    assert env.missing(["torch", "timm>=1.0", "pyyaml", "typing-extensions", "onnx"]) == ["timm>=1.0", "onnx"]


def test_a_pinned_package_at_another_version_is_missing(env, monkeypatch):
    make_installed(env, monkeypatch, {"torch": "1.0.0", "timm": "0.1"})
    # a bare name must be at its pinned version; a requirement with its own specifier only needs the package
    assert env.missing(["torch", "timm>=0.1", "Torch"]) == ["torch", "Torch"]


def _capture_device_info(info, cmd, timeout=30):
    """``capture`` that answers the package metadata with torch only and any other query with ``info``."""
    out = {"torch": "2.5.0"} if "metadata" in cmd[2] else info
    return 0, json.dumps(out) + "\n"


def test_device_info(env, monkeypatch):
    assert env.device_info() == {}
    make_installed(env, monkeypatch, {"timm": "1"})
    assert env.device_info() == {}  # no torch

    info = {"torch": "2.5.0", "cuda": False, "device_name": None, "mps": False}

    monkeypatch.setattr(envmod, "capture", partial(_capture_device_info, info))
    assert env.device_info() == info


class Recorder:
    def __init__(self, env, code=0):
        self.env, self.code, self.cmds = env, code, []

    def __call__(self, cmd, log, check, poll=0.5):
        self.cmds.append(cmd)
        if "venv" in cmd:
            py = self.env.python()
            py.parent.mkdir(parents=True, exist_ok=True)
            py.write_text("")
        return self.code


def _run_leaving_a_folder_then_fail(env, cmd, log, check, poll=0.5):
    """``run_logged`` that leaves a python and a folder behind, then fails."""
    Recorder(env)(cmd, log, check)
    (env.path / "lib").mkdir()
    return 1


def _run_then_cancel(env, cmd, log, check, poll=0.5):
    """``run_logged`` that leaves a python behind, then is cancelled."""
    Recorder(env)(cmd, log, check)
    raise KeyboardInterrupt


def _run_and_fix(rec, pip_ok, cmd, log, check, poll=0.5):
    """``run_logged`` after which the new venv has pip."""
    code = rec(cmd, log, check)
    pip_ok["value"] = True
    return code


def _run_venv_only(env, cmd, log, check, poll=0.5):
    """``run_logged`` where the venv is made and every pip call fails."""
    if "venv" in cmd:
        return Recorder(env)(cmd, log, check)
    return 1


def _run_refused_for_a_long_path(cmd, log, check, poll=0.5):
    """``run_logged`` whose log says Windows refused a path that is too long."""
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text("OSError: [WinError 206] The filename or extension is too long", encoding="utf-8")
    return 1


def test_create_runs_venv_once(env, monkeypatch):
    rec = Recorder(env)
    monkeypatch.setattr(envmod, "run_logged", rec)
    steps = []
    env.create(nothing, steps.append)
    env.create(nothing, steps.append)
    assert steps == ["train_env_create"]
    assert rec.cmds == [[envmod.sys.executable, "-m", "venv", str(env.path)]]


def test_create_failure_mentions_log(env, monkeypatch):
    monkeypatch.setattr(envmod, "run_logged", lambda *a, **k: 1)
    with pytest.raises(TrainingEnvError, match="install.log"):
        env.create(nothing, lambda s: None)


def test_create_failure_removes_half_made_folder(env, monkeypatch):
    monkeypatch.setattr(envmod, "run_logged", partial(_run_leaving_a_folder_then_fail, env))
    with pytest.raises(TrainingEnvError):
        env.create(nothing, lambda s: None)
    assert not env.path.exists()


def test_create_cancel_removes_half_made_folder(env, monkeypatch):
    monkeypatch.setattr(envmod, "run_logged", partial(_run_then_cancel, env))
    with pytest.raises(KeyboardInterrupt):
        env.create(nothing, lambda s: None)
    assert not env.path.exists()


def test_venv_without_pip_is_recreated(env, monkeypatch):
    rec = Recorder(env)
    monkeypatch.setattr(envmod, "run_logged", rec)
    pip_ok = {"value": False}
    monkeypatch.setattr(envmod, "capture", lambda cmd, timeout=30: (0 if pip_ok["value"] else 1, "{}"))
    env.python().parent.mkdir(parents=True)
    env.python().write_text("")
    (env.path / "stale.txt").write_text("old")
    assert not env.exists()
    pip_ok["value"] = False
    steps = []
    monkeypatch.setattr(envmod, "run_logged", partial(_run_and_fix, rec, pip_ok))
    env.create(nothing, steps.append)
    assert steps == ["train_env_create"] and not (env.path / "stale.txt").exists()
    assert env.exists() and len(rec.cmds) == 1


def test_ensure_installs_only_missing(env, monkeypatch):
    rec = Recorder(env)
    monkeypatch.setattr(envmod, "run_logged", rec)
    monkeypatch.setattr(envmod.TrainingEnvironment, "gpu", lambda self: GpuInfo("RTX", "561", "12.6"))
    # the CUDA build is chosen on Linux and Windows, never on macOS
    monkeypatch.setattr(envmod.sys, "platform", "linux")
    state = {"dists": {}}
    monkeypatch.setattr(envmod, "capture", lambda cmd, timeout=30: (0, json.dumps(state["dists"])))
    steps = []
    env.ensure(["torch", "torchvision", "timm"], nothing, steps.append)
    assert steps == ["train_env_create", "train_env_install:torch,torchvision,timm"]
    pips = [c for c in rec.cmds if "pip" in c]
    pins = PINNED_VERSIONS
    assert len(pips) == 2 and pips[0][-1].endswith("cu126")
    assert f"torch=={pins['torch']}" in pips[0] and f"torchvision=={pins['torchvision']}" in pips[0]
    assert pips[1][-1] == f"timm=={pins['timm']}"

    state["dists"] = {name: pins[name] for name in ("torch", "torchvision", "timm")}
    rec.cmds.clear()
    steps.clear()
    env.ensure(["torch", "timm"], nothing, steps.append)
    assert rec.cmds == [] and steps == []


def test_ensure_on_a_ready_environment_reads_it_once_without_pip(env, monkeypatch):
    """#1772: each start of the environment's Python takes seconds; a ready one used to be read many times."""
    pins = PINNED_VERSIONS
    have = {name: pins[name] for name in ("torch", "timm")}
    env.python().parent.mkdir(parents=True, exist_ok=True)
    env.python().write_text("")
    calls: list = []
    monkeypatch.setattr(envmod, "capture", partial(_capture_noting, calls, json.dumps(have)))
    monkeypatch.setattr(envmod.TrainingEnvironment, "gpu", lambda self: None)
    assert env.ensure(["torch", "timm"], nothing, lambda s: None) == have
    assert len(calls) == 2  # does it run (pip found), then what it has
    assert not [c for c in calls if "--version" in c]


GPU = GpuInfo("RTX", "561", "12.6")


def test_ensure_replaces_a_cpu_torch_when_a_gpu_exists(env, monkeypatch):
    rec = Recorder(env)
    monkeypatch.setattr(envmod, "run_logged", rec)
    monkeypatch.setattr(envmod.TrainingEnvironment, "gpu", lambda self: GPU)
    monkeypatch.setattr(envmod.sys, "platform", "linux")
    pins = PINNED_VERSIONS
    state = {"torch": f"{pins['torch']}+cpu", "torchvision": f"{pins['torchvision']}+cpu"}
    monkeypatch.setattr(envmod, "capture", lambda cmd, timeout=30: (0, json.dumps(state)))
    env.ensure(["torch", "torchvision"], nothing, lambda s: None)
    pips = [c for c in rec.cmds if "pip" in c]
    assert len(pips) == 1 and "--force-reinstall" in pips[0] and pips[0][-1].endswith("cu126")
    state.update({"torch": f"{pins['torch']}+cu126", "torchvision": f"{pins['torchvision']}+cu126"})
    rec.cmds.clear()
    env.ensure(["torch", "torchvision"], nothing, lambda s: None)
    assert rec.cmds == []  # the GPU build is already there


def test_ensure_fails_before_pip_when_the_disk_has_no_room(env, monkeypatch):
    """#887: PyTorch with CUDA takes several GB; the install stops with a coded error before anything runs."""
    ran = []
    monkeypatch.setattr(envmod, "run_logged", lambda *a, **k: ran.append(a) or 0)
    monkeypatch.setattr(envmod.TrainingEnvironment, "gpu", lambda self: GPU)
    monkeypatch.setattr(envmod.shutil, "disk_usage", lambda path: SimpleNamespace(free=1000 * 1024 * 1024))
    with pytest.raises(TrainingEnvError) as caught:
        env.ensure(["torch", "torchvision"], nothing, lambda s: None)
    assert caught.value.code == "train_env_no_space"
    assert caught.value.params["free"] == 1000 and caught.value.params["need"] > 7000
    assert ran == [] and not env.path.exists()  # no venv, no pip
    monkeypatch.setattr(envmod.TrainingEnvironment, "gpu", lambda self: None)
    assert envmod.space_needed_mb(["torch", "torchvision"], cuda=False) < envmod.space_needed_mb(
        ["torch", "torchvision"], cuda=True
    )


def test_ensure_install_failure(env, monkeypatch):
    monkeypatch.setattr(envmod, "run_logged", partial(_run_venv_only, env))
    monkeypatch.setattr(envmod, "capture", lambda cmd, timeout=30: (0, "{}"))
    with pytest.raises(TrainingEnvError) as err:
        env.ensure(["timm"], nothing, lambda s: None)
    assert str(env.log) in str(err.value) and "timm" in str(err.value)


def test_ensure_refuses_a_licensed_package_until_accepted(env, monkeypatch):
    ran = []
    monkeypatch.setattr(envmod, "run_logged", lambda cmd, log, check, poll=0.5: ran.append(cmd) or 0)
    with pytest.raises(LicenceNotAccepted) as caught:
        env.ensure(["ultralytics"], nothing, lambda s: None)
    assert caught.value.code == "licence_not_accepted"
    assert ran == [] and not env.path.exists()  # not even the environment is created
    LicenceStore(env.workspace).accept("ultralytics")
    monkeypatch.setattr(TrainingEnvironment, "create", lambda self, check, step: None)
    monkeypatch.setattr(TrainingEnvironment, "installed", lambda self: {})
    env.ensure(["ultralytics"], nothing, lambda s: None)
    assert any("ultralytics==" + PINNED_VERSIONS["ultralytics"] in cmd for cmd in ran)


def test_a_fallback_folder_too_long_for_windows_fails_with_a_code(tmp_path, monkeypatch):
    """#991: %LOCALAPPDATA% can be long too: the install then failed with WinError 206 and no code."""
    monkeypatch.setattr(envmod, "IS_WINDOWS", True)
    monkeypatch.setattr(envmod, "MAX_PATH_LENGTH", 20)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / ("y" * 40)))
    rec = []
    monkeypatch.setattr(envmod, "run_logged", lambda *a, **k: rec.append(a) or 0)
    env = TrainingEnvironment(tmp_path / ("x" * 40))
    with pytest.raises(TrainingEnvError) as caught:
        env.create(nothing, lambda step: None)
    assert caught.value.code == "path_too_long" and caught.value.params["max"] == 20
    assert caught.value.params["path"] == str(env.path) and rec == []  # nothing was started


CHECK_PATH = TrainingEnvironment.check_path  # the real check, which conftest.py switches off


def test_check_path_refuses_a_missing_environment_in_a_folder_too_long_for_windows(tmp_path, monkeypatch):
    """#1091: the run is refused before it is queued, with the code the install would give later."""
    monkeypatch.setattr(envmod, "IS_WINDOWS", True)
    monkeypatch.setattr(envmod, "MAX_PATH_LENGTH", 20)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / ("y" * 40)))
    env = TrainingEnvironment(tmp_path / ("x" * 40))
    monkeypatch.setattr(TrainingEnvironment, "check_path", CHECK_PATH)
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: False)
    with pytest.raises(TrainingEnvError) as caught:
        env.check_path()
    assert caught.value.code == "path_too_long"
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: True)
    env.check_path()  # an environment that already works is not in the way
    monkeypatch.setattr(envmod, "MAX_PATH_LENGTH", 10_000)
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: False)
    env.check_path()  # a short folder is fine


def test_an_install_that_windows_refused_for_a_long_path_has_a_code(env, monkeypatch):
    Recorder(env)([envmod.sys.executable, "-m", "venv", str(env.path)], env.log, nothing)

    monkeypatch.setattr(envmod, "run_logged", _run_refused_for_a_long_path)
    monkeypatch.setattr(env, "missing", lambda packages, installed=None: list(packages))
    with pytest.raises(TrainingEnvError) as caught:
        env.ensure(["numpy"], nothing, lambda step: None)
    assert caught.value.code == "path_too_long"


def test_ensure_in_offline_mode_installs_from_the_wheels_folder(env, monkeypatch, tmp_path):
    rec = Recorder(env)
    monkeypatch.setattr(envmod, "run_logged", rec)
    monkeypatch.setattr(envmod.TrainingEnvironment, "gpu", lambda self: None)
    monkeypatch.setenv("ACTIVELABEL_OFFLINE", "1")
    wheels = tmp_path / "wheels"
    wheels.mkdir()
    monkeypatch.setenv("ACTIVELABEL_WHEELS", str(wheels))
    env.ensure(["timm"], nothing, lambda step: None)
    pip = [c for c in rec.cmds if "pip" in c and "install" in c][0]
    assert "--no-index" in pip and str(wheels) in pip
    assert env.offline_wheels() == wheels


def test_offline_mode_without_a_folder_of_wheels_is_a_clear_error_before_pip_runs(env, monkeypatch, tmp_path):
    rec = Recorder(env)
    monkeypatch.setattr(envmod, "run_logged", rec)
    monkeypatch.setenv("ACTIVELABEL_OFFLINE", "1")
    monkeypatch.delenv("ACTIVELABEL_WHEELS", raising=False)
    with pytest.raises(TrainingEnvError) as caught:
        env.ensure(["timm"], nothing, lambda step: None)
    assert caught.value.code == "offline_wheels_missing" and "ACTIVELABEL_WHEELS" in str(caught.value)
    assert caught.value.params["variable"] == "ACTIVELABEL_WHEELS"
    assert not [c for c in rec.cmds if "pip" in c and "install" in c]


def test_without_the_offline_mode_pip_uses_the_network_as_before(env, monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_OFFLINE", raising=False)
    assert env.offline_wheels() is None


def test_ensure_in_offline_mode_installs_from_the_wheels_folder(env, monkeypatch, tmp_path):
    rec = Recorder(env)
    monkeypatch.setattr(envmod, "run_logged", rec)
    monkeypatch.setattr(envmod.TrainingEnvironment, "gpu", lambda self: None)
    monkeypatch.setenv("ACTIVELABEL_OFFLINE", "1")
    wheels = tmp_path / "wheels"
    wheels.mkdir()
    monkeypatch.setenv("ACTIVELABEL_WHEELS", str(wheels))
    env.ensure(["timm"], nothing, lambda step: None)
    pip = next(c for c in rec.cmds if "pip" in c and "install" in c)
    assert "--no-index" in pip and str(wheels) in pip
    assert env.offline_wheels() == wheels


def test_offline_mode_without_a_folder_of_wheels_is_a_clear_error_before_pip_runs(env, monkeypatch):
    rec = Recorder(env)
    monkeypatch.setattr(envmod, "run_logged", rec)
    monkeypatch.setenv("ACTIVELABEL_OFFLINE", "1")
    monkeypatch.delenv("ACTIVELABEL_WHEELS", raising=False)
    with pytest.raises(TrainingEnvError) as caught:
        env.ensure(["timm"], nothing, lambda step: None)
    assert caught.value.code == "offline_wheels_missing" and "ACTIVELABEL_WHEELS" in str(caught.value)
    assert caught.value.params["variable"] == "ACTIVELABEL_WHEELS"
    assert not [c for c in rec.cmds if "pip" in c and "install" in c]


def test_without_the_offline_mode_pip_uses_the_network_as_before(env, monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_OFFLINE", raising=False)
    assert env.offline_wheels() is None


def test_failure_messages_name_the_troubleshooting_guide(env, monkeypatch):
    """#895: a failed step names the log and the guide, and so do the texts of the setup errors."""
    monkeypatch.setattr(envmod, "run_logged", lambda *a, **k: 1)
    with pytest.raises(TrainingEnvError) as caught:
        env.create(nothing, lambda s: None)
    assert envmod.TROUBLESHOOTING_GUIDE in str(caught.value) and str(env.log) in str(caught.value)
    guide = Path(__file__).parents[4] / "docs" / "TROUBLESHOOTING.md"
    assert envmod.TROUBLESHOOTING_GUIDE == "docs/TROUBLESHOOTING.md" and guide.is_file()
    for lang in ("en", "pt"):
        texts = json.loads(
            (Path(envmod.__file__).parents[2] / "i18n" / f"{lang}.json").read_text(encoding="utf-8")
        )
        for key in (
            "path_too_long",
            "train_env_no_space",
            "offline_wheels_missing",
            "weights_download_failed",
        ):
            assert envmod.TROUBLESHOOTING_GUIDE in texts[f"error.{key}"]
