"""Tests of the installed-features report (``activelabel.web.core.features_report``)."""

import os
import threading
import time
from functools import partial, partialmethod

from api_client import make_client

from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.web.core import features_report as features_report_module
from activelabel.web.core.features_report import ENVIRONMENT_KINDS, features_report


def test_the_report_names_fiftyone_and_the_training_environment(tmp_path):
    _, state = make_client(tmp_path)
    report = features_report(state)
    assert set(report) == {"fiftyone", "training_environment"}
    assert report["training_environment"]["exists"] is False
    assert ENVIRONMENT_KINDS


def _wait_for_size(state):
    """The report once its background measuring ended (the size is no longer pending)."""
    for _ in range(200):
        answer = features_report(state)["training_environment"]
        if not answer["size_pending"]:
            return answer
        time.sleep(0.01)
    raise AssertionError("the size was never measured")


def _slow_size(calls, release, path):
    """``folder_size`` that notes the folder and waits for ``release``."""
    calls.append(path)
    release.wait(5)
    return 7


def _count_gpu(self, reads):
    """``gpu`` that counts its reads."""
    reads["gpu"] += 1


def _count_packages(self, reads):
    """``installed`` that counts its reads."""
    reads["packages"] += 1
    return {"torch": "2.0"}


def test_the_size_is_measured_in_the_background_once_until_the_environment_changes(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    env = tmp_path / "env"
    (env / "Lib" / "site-packages").mkdir(parents=True)
    calls: list = []
    release = threading.Event()
    monkeypatch.setattr(features_report_module, "folder_size", partial(_slow_size, calls, release))
    monkeypatch.setattr(TrainingEnvironment, "path", property(lambda self: env))
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: True)
    monkeypatch.setattr(TrainingEnvironment, "installed", lambda self: {"torch": "2"})
    features_report_module.forget_environment(env)
    first = features_report(state)[
        "training_environment"
    ]  # answers at once, the size is still being measured
    assert first["bytes"] is None and first["size_pending"] is True and first["packages"] == {"torch": "2"}
    assert features_report(state)["training_environment"]["size_pending"] is True
    release.set()
    done = _wait_for_size(state)
    assert done["bytes"] == 7 and len(calls) == 1  # asked twice while measuring, measured once
    (env / "Lib" / "site-packages" / "new").mkdir()  # an install adds a folder: the size is measured again
    os.utime(env / "Lib" / "site-packages", ns=(1, 2**40))
    assert _wait_for_size(state)["bytes"] == 7
    assert len(calls) == 2
    features_report_module.forget_environment(env)
    _wait_for_size(state)
    assert len(calls) == 3


def test_warm_up_reads_the_gpus_and_the_packages_once_for_the_screens_that_ask_later(tmp_path, monkeypatch):
    features_report_module.forget_gpus()
    reads = {"gpu": 0, "packages": 0}

    monkeypatch.setattr(TrainingEnvironment, "gpu", partialmethod(_count_gpu, reads))
    monkeypatch.setattr(TrainingEnvironment, "gpu_count", lambda self: 0)
    monkeypatch.setattr(TrainingEnvironment, "installed", partialmethod(_count_packages, reads))
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: True)
    features_report_module.warm_up(tmp_path)
    env = TrainingEnvironment(tmp_path)
    features_report_module.machine_gpus(env)
    assert features_report_module.installed_packages(env.path, env) == {"torch": "2.0"}
    assert reads == {"gpu": 1, "packages": 1}
    features_report_module.forget_gpus()
