"""The warm worker of the texts of the text search (#3642)."""

from __future__ import annotations

from types import SimpleNamespace

import numpy as np

from activelabel.core.errors import CodedError
from activelabel.curation.text_search import warm


class _Helper:
    """A worker that answers with a fixed reply, or fails."""

    def __init__(self, reply=None, error=None):
        self.reply, self.error, self.warmed = reply, error, False

    def warm(self):
        self.warmed = True

    def ready(self):
        return True

    def request(self, command, **kwargs):
        if self.error:
            raise self.error
        return self.reply


def _runner():
    environment = SimpleNamespace(python=lambda: "python")
    return SimpleNamespace(environment=environment, worker_script=lambda name: f"{name}.py")


def _use(monkeypatch, helper):
    monkeypatch.setattr(warm, "helper", lambda runner, backbone: helper)


def test_warm_starts_the_worker_in_the_background(monkeypatch):
    helper = _Helper()
    _use(monkeypatch, helper)
    warm.warm(_runner(), "clip")
    assert helper.warmed


def test_ready_is_false_for_a_worker_never_started():
    assert warm.ready(_runner(), "never-started") is False


def test_encode_returns_the_vectors_scale_and_bias(monkeypatch):
    _use(monkeypatch, _Helper({"vectors": [[1, 2], [3, 4]], "scale": 2.0, "bias": 0.5}))
    vectors, scale, bias = warm.encode(_runner(), "clip", ["a", "b"])
    assert vectors.dtype == np.float32 and vectors.shape == (2, 2)
    assert (scale, bias) == (2.0, 0.5)


def test_encode_gives_none_when_the_worker_fails_or_refuses(monkeypatch):
    _use(monkeypatch, _Helper(error=OSError("stopped")))
    assert warm.encode(_runner(), "clip", ["a"]) is None
    _use(monkeypatch, _Helper(error=CodedError("env_missing", "no environment")))
    assert warm.encode(_runner(), "clip", ["a"]) is None
    _use(monkeypatch, _Helper({"error": "bad", "message": "no"}))
    assert warm.encode(_runner(), "clip", ["a"]) is None
