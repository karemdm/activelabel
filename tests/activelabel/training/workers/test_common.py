"""Helpers shared by the training workers (``training/workers/common.py``, issue #159)."""

import json
import random
from functools import partial

import pytest
from worker_loader import load_worker


@pytest.fixture(scope="module")
def common():
    return load_worker("common")


def raise_(exc, _arg):
    raise exc


def events(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines()]


def test_emit_prints_one_json_line(common, capsys):
    common.emit("log", message="hi")
    assert events(capsys) == [{"event": "log", "message": "hi"}]


def test_report_step_speaks_about_twenty_times_per_epoch(common, capsys):
    for step in range(1, 41):
        common.report_step(2, 5, step, 40)
    steps = [e["step"] for e in events(capsys)]
    assert steps == list(range(2, 41, 2))
    common.report_step(1, 1, 1, 41)
    assert events(capsys) == []
    common.report_step(1, 1, 41, 41)
    assert events(capsys) == [
        {"event": "progress", "phase": "training", "epoch": 1, "epochs": 1, "step": 41, "steps": 41}
    ]


def test_seed_everything_repeats_the_draws(common):
    torch = pytest.importorskip("torch")
    numpy = pytest.importorskip("numpy")
    draws = []
    for _ in range(2):
        common.seed_everything(7, torch)
        draws.append((random.random(), float(numpy.random.rand()), float(torch.rand(1))))
    assert draws[0] == draws[1]


def test_save_checkpoint_keeps_weights_meta_and_epoch(common, tmp_path):
    torch = pytest.importorskip("torch")
    model = torch.nn.Linear(2, 1)
    common.save_checkpoint(tmp_path / "best.pt", model, {"classes": ["a"]}, 4)
    saved = torch.load(tmp_path / "best.pt", weights_only=False)
    assert saved["epoch"] == 4 and saved["classes"] == ["a"]
    assert all(torch.equal(saved["state_dict"][k], v) for k, v in model.state_dict().items())


def test_run_ends_with_done_or_a_coded_error(common, capsys):
    assert (
        common.run(["w.py", "spec.json"], lambda path: {"path": path}, lambda spec: {"got": spec["path"]})
        == 0
    )
    assert events(capsys)[-1] == {"event": "done", "results": {"got": "spec.json"}}

    refuse = partial(raise_, common.SpecError("bad spec"))
    assert common.run(["w.py", "spec.json"], refuse, lambda spec: {}) == 1
    out = capsys.readouterr()
    assert json.loads(out.out) == {"event": "error", "message": "bad spec"}
    assert "SpecError" in out.err
    failure = common.options.CodedFailure("No checkpoint.", "resume_no_checkpoint")
    assert common.run(["w.py", "spec.json"], lambda path: {}, partial(raise_, failure)) == 1
    error = events(capsys)[0]
    assert error["event"] == "error" and error["code"] == "resume_no_checkpoint"
