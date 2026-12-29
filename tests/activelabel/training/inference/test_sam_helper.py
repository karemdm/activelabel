import sys
import time
from functools import partial
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from activelabel.core.errors import CodedError
from activelabel.training.inference import sam_helper

SCRIPT = Path(sam_helper.__file__).resolve().parents[1] / "workers" / "sam_click.py"


def make(tmp_path, spec):
    return sam_helper.SamHelper(Path(sys.executable), SCRIPT, spec, tmp_path / "tmp", tmp_path / "log.txt")


def test_the_warm_worker_answers_requests_in_turn(tmp_path):
    photo = tmp_path / "p.png"
    Image.fromarray(np.zeros((30, 40, 3), dtype=np.uint8)).save(photo)
    helper = make(tmp_path, {"model": "sam2.1-tiny", "weights": "", "device": "cpu", "fake": True})
    try:
        out = tmp_path / "e.npz"
        assert helper.request("encode", path=str(photo), out=str(out))["bytes"] > 0
        first = helper.alive() and helper.proc.pid
        answer = helper.request("decode", embedding=str(out), points=[[0.5, 0.5, 1]])
        assert answer["scores"] == [0.5, 0.7, 0.9] and helper.proc.pid == first
        assert helper.request("decode", embedding=str(out))["error"] == "bad_prompt"
    finally:
        assert helper.stop() is True
    assert not helper.alive() and helper.tmp is None and not list((tmp_path / "tmp").iterdir())


def test_warm_loads_the_worker_in_the_background(tmp_path):
    helper = make(tmp_path, {"model": "sam2.1-tiny", "weights": "", "device": "cpu", "fake": True})
    try:
        helper.warm()
        deadline = time.monotonic() + 60
        while not helper.alive() and time.monotonic() < deadline:
            time.sleep(0.05)
        with helper.lock:  # the load holds the lock until the worker is ready
            assert helper.ready()
        pid = helper.proc.pid
        helper.warm()  # already running: nothing new starts
        assert helper.proc.pid == pid
    finally:
        helper.stop()


def test_a_wait_ends_with_the_load(tmp_path):
    helper = make(tmp_path, {"model": "sam2.1-tiny", "weights": "", "device": "cpu", "fake": True})
    try:
        helper.warm()
        assert helper.loading, "#3496: the load is known to run"
        assert helper.wait_loaded(60) and not helper.loading
    finally:
        helper.stop()


def test_a_wait_without_a_load_answers_at_once(tmp_path):
    helper = make(tmp_path, {"model": "sam2.1-tiny", "weights": "", "device": "cpu", "fake": True})
    started = time.monotonic()
    assert not helper.wait_loaded(5) and time.monotonic() - started < 1


def _start_then_stopped(helper, real_start):
    """Start the helper, then stop it as the annotator closing while the network loads."""
    real_start()
    helper.stops += 1


def test_a_stop_during_a_warm_load_leaves_no_worker(tmp_path):
    helper = make(tmp_path, {"model": "sam2.1-tiny", "weights": "", "device": "cpu", "fake": True})
    helper.start = partial(_start_then_stopped, helper, helper.start)
    helper._load()
    assert not helper.ready() and helper.tmp is None


def test_a_warm_that_fails_is_left_for_the_next_request(tmp_path):
    helper = make(tmp_path, {"model": "sam9", "weights": "", "device": "cpu"})
    helper._load()
    assert not helper.alive()


def test_the_decoder_and_the_encoder_share_the_threads():
    assert sam_helper.helper_threads(sam_helper.DECODER, cores=16) == 2
    assert sam_helper.helper_threads(sam_helper.ENCODER, cores=16) == 13
    assert sam_helper.helper_threads(sam_helper.DECODER, cores=2) == 1
    assert sam_helper.helper_threads(sam_helper.ENCODER, cores=2) == 1


def test_a_worker_that_cannot_load_is_unavailable(tmp_path):
    helper = make(tmp_path, {"model": "sam9", "weights": "", "device": "cpu"})
    with pytest.raises(CodedError) as caught:
        helper.request("encode", path="x", out="y")
    assert caught.value.code == "sam_unavailable" and "sam9" in str(caught.value)
    assert not helper.alive()


class Stub:
    def __init__(self, used):
        self.used, self.stopped = used, False

    def stop(self):
        self.stopped = True
        return True


def test_helpers_are_shared_and_the_idle_ones_stop():
    helpers = sam_helper.Helpers()
    try:
        old = helpers.get(("a", "w", "cpu"), lambda: Stub(0.0))
        new = helpers.get(("b", "w", "cpu"), lambda: Stub(sam_helper.IDLE_SECONDS))
        assert helpers.get(("a", "w", "cpu"), lambda: Stub(5.0)) is old
        assert helpers.find(("a", "w", "cpu")) is old and helpers.find(("c", "w", "cpu")) is None
        assert helpers.stop_idle(now=sam_helper.IDLE_SECONDS + 1) == 1
        assert old.stopped and not new.stopped and list(helpers.helpers) == [("b", "w", "cpu")]
        assert helpers.close() == 1 and new.stopped and helpers.helpers == {}
    finally:
        helpers.close()
