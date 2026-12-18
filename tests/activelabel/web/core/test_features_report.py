"""Tests of the installed-features report (``activelabel.web.core.features_report``)."""

import os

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


def test_the_environment_state_is_computed_once_until_it_changes(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    env = tmp_path / "env"
    (env / "Lib" / "site-packages").mkdir(parents=True)
    calls = []
    monkeypatch.setattr(features_report_module, "folder_size", lambda path: calls.append(path) or 7)
    monkeypatch.setattr(TrainingEnvironment, "path", property(lambda self: env))
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: True)
    monkeypatch.setattr(TrainingEnvironment, "installed", lambda self: {"torch": "2"})
    features_report_module.forget_environment(env)
    assert features_report(state)["training_environment"]["bytes"] == 7
    assert features_report(state)["training_environment"]["packages"] == {"torch": "2"}
    assert len(calls) == 1
    (env / "Lib" / "site-packages" / "new").mkdir()  # an install adds a folder: the size is computed again
    os.utime(env / "Lib" / "site-packages", ns=(1, 2**40))
    features_report(state)
    assert len(calls) == 2
    features_report_module.forget_environment(env)
    features_report(state)
    assert len(calls) == 3
