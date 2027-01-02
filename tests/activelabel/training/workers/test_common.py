"""Helpers shared by the training workers (``training/workers/common.py``, issue #159)."""

import json
import random
from functools import partial

import pytest
from PIL import Image
from worker_loader import load_worker

run_failures = pytest.importorskip("activelabel.training.workers.run_failures")


@pytest.fixture(scope="module")
def common():
    return load_worker("common")


def raise_(exc, _arg):
    raise exc


def server_gone(on_gone=None):
    raise SystemExit(3)


def events(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines()]


def test_fill_rings_takes_the_pixels_whose_centre_is_inside(common):
    """#879: pixel-edge convention, the mask pycocotools gives for the same polygons."""
    square = [[0.5, 0.5], [0.6, 0.5], [0.6, 0.6], [0.5, 0.6]]
    mask = common.fill_rings([square], 100, 100)
    assert mask.dtype == bool and mask.sum() == 100 and mask[50:60, 50:60].all()
    # right triangle (0, 0) (4, 0) (0, 4) on 4 x 4: the centers (c + 0.5, r + 0.5) with c + r < 3 -> rows of
    # 3, 2, 1 and 0 pixels = 6, as pycocotools
    assert common.fill_rings([[[0, 0], [1, 0], [0, 1]]], 4, 4).sum() == 6
    # a ring inside another is not a hole; points outside the image are clamped; under 3 points fill nothing
    inner = [[0.52, 0.52], [0.58, 0.52], [0.58, 0.58]]
    assert common.fill_rings([square, inner], 100, 100).sum() == 100
    assert common.fill_rings([[[-1, -1], [2, -1], [2, 2], [-1, 2]]], 7, 5).all()
    assert not common.fill_rings([[[0, 0], [1, 1]]], 7, 5).any() and not common.fill_rings(None, 7, 5).any()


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


def test_an_orphan_worker_keeps_the_previous_checkpoint(common, tmp_path, monkeypatch):
    """#1931: an orphan worker never moves the checkpoint past the last epoch the server recorded."""
    torch = pytest.importorskip("torch")
    model = torch.nn.Linear(2, 1)
    common.save_checkpoint(tmp_path / "last.pt", model, {}, 2)
    monkeypatch.setattr(common.parent_watch, "stop_if_orphan", server_gone)
    with pytest.raises(SystemExit):
        common.save_checkpoint(tmp_path / "last.pt", model, {}, 3)
    assert torch.load(tmp_path / "last.pt", weights_only=False)["epoch"] == 2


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
    failure = run_failures.CodedFailure("No checkpoint.", "resume_no_checkpoint")
    assert common.run(["w.py", "spec.json"], lambda path: {}, partial(raise_, failure)) == 1
    error = events(capsys)[0]
    assert error["event"] == "error" and error["code"] == "resume_no_checkpoint"


def test_batch_fields_give_the_setup_of_the_batch(common):
    """The setup fields: effective batch, EMA, clipping, and sampling only when asked."""
    fields = common.batch_fields({"accumulate": 2, "ema": True, "grad_clip": 1.0}, 8)
    assert fields == {
        "batch_size": 8,
        "accumulate": 2,
        "effective_batch": 16,
        "ema": True,
        "grad_clip": 1.0,
        "sampling": "uniform",
    }
    assert "sampling" not in common.batch_fields({}, 4, sampling=False)


def test_save_last_writes_last_pt_with_the_resume_state(common, monkeypatch, tmp_path):
    """``last.pt`` carries the weights, the meta and the resume state (one ``save_last`` for four workers)."""
    saved = []
    monkeypatch.setattr(common.resuming, "resume_state", lambda *loop, **state: {"loop": loop, **state})
    monkeypatch.setattr(common, "save_checkpoint", lambda *args: saved.append(args))
    state = {"epoch": 3, "best": 0.5, "since_best": 1, "batch": 8}
    common.save_last(
        {"output_dir": str(tmp_path), "digest": "d"},
        "model",
        {"name": "m"},
        state,
        ("o", "s", "p", "g", None),
    )
    path, model, meta, epoch = saved[0]
    assert (path, model, epoch) == (tmp_path / "last.pt", "model", 3)
    assert (
        meta["name"] == "m"
        and meta["resume"]["digest"] == "d"
        and meta["resume"]["loop"] == ("o", "s", "p", "g", None)
    )


class _Net:
    """A network that only remembers the mode it was put in."""

    def __init__(self):
        self.mode = None

    def train(self):
        self.mode = "train"

    def eval(self):
        self.mode = "eval"


def test_train_mode_freezes_the_backbone_when_only_the_head_learns(common):
    model, head = _Net(), _Net()
    common.train_mode(model, head, {"start": "scratch"})
    assert (model.mode, head.mode) == ("train", None)
    common.train_mode(model, head, {"start": "transfer"})
    assert (model.mode, head.mode) == ("eval", "train")


def test_read_image_gives_rgb_turned_as_it_is_shown(common, tmp_path):
    path = tmp_path / "grey.png"
    Image.new("L", (6, 4), 7).save(path)
    image = common.read_image(str(path))
    assert image.mode == "RGB" and image.size == (6, 4)


def test_fill_rings_takes_the_holes_out(common):
    full = common.fill_rings([[[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]], 10, 10)
    holed = common.fill_rings(
        [[[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]],
        10,
        10,
        [[[0.2, 0.2], [0.5, 0.2], [0.5, 0.5], [0.2, 0.5]]],
    )
    assert full.sum() == 100 and holed.sum() == 91 and not holed[3, 3] and holed[0, 0]
    assert (
        common.fill_rings([[[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]]], 10, 10, [])
        == common.fill_rings([[[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]]], 10, 10)
    ).all()


SPEC = {
    "task": "classification",
    "model": "m",
    "family": "timm",
    "start": "scratch",
    "params": {},
    "classes": ["a"],
    "parts": {"train": [{}], "val": [{}]},
    "output_dir": "out",
    "metric": "accuracy",
}


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"model": None}, "no 'model'"),
        ({"fold": "all"}, "all folds"),
        ({"start": "other"}, "Unknown start"),
        ({"parts": {"train": [{}], "val": []}}, "train and validation"),
    ],
)
def test_read_spec_refuses_what_no_worker_can_train(common, tmp_path, change, message):
    spec = {**SPEC, **change}
    if change == {"model": None}:
        del spec["model"]
    path = tmp_path / "spec.json"
    path.write_text(json.dumps(spec), encoding="utf-8")
    with pytest.raises(common.SpecError, match=message):
        common.read_spec(path)


def test_read_spec_gives_back_a_valid_spec(common, tmp_path):
    path = tmp_path / "spec.json"
    path.write_text(json.dumps(SPEC), encoding="utf-8")
    assert common.read_spec(path) == SPEC


def test_the_data_line_counts_the_fold_from_one_as_the_app_does(common):
    spec = {"parts": {"train": [1, 2], "val": [3], "test": []}, "fold": 0}
    assert common.parts_note(spec) == "Images: train 2, val 1, test 0, fold 1."
    assert common.parts_note({"parts": {"train": [1]}}) == "Images: train 1."


def test_every_checkpoint_records_the_same_model_fields(common):
    spec = {"model": "m", "family": "timm", "params": {"image_size": "224", "resize": "letterbox"}}
    assert common.model_meta(spec) == {
        "model": "m",
        "family": "timm",
        "image_size": 224,
        "resize": "letterbox",
    }


def _square(a: float, b: float) -> list[list[float]]:
    """A square ring from ``(a, a)`` to ``(b, b)``."""
    return [[a, a], [b, a], [b, b], [a, b]]


def test_fill_rings_leaves_an_island_painted_in_a_hole(common):
    """#4488: the training fills the same pixels as ``fill_window`` for a ring inside a hole."""
    outer, hole, island = (_square(a / 10, b / 10) for a, b in ((1, 9), (3, 7), (4, 6)))
    mask = common.fill_rings([outer, island], 10, 10, [hole])
    assert int(mask.sum()) == 52 and mask[4:6, 4:6].all() and not mask[3, 3] and mask[1, 1]
    beside = [[0.92, 0.92], [0.98, 0.92], [0.98, 0.98], [0.92, 0.98]]
    # a ring apart from the hole is not an island
    assert int(common.fill_rings([outer, beside], 10, 10, [hole]).sum()) == 48 + 1


def test_fill_rings_keeps_the_hole_inside_an_island(common):
    """#4513: the same pixels as ``fill_window`` for an island in a hole of an island in a hole."""
    rings = [_square(a / 20, b / 20) for a, b in ((0, 20), (4, 16), (8, 12))]
    holes = [_square(a / 20, b / 20) for a, b in ((2, 18), (6, 14))]
    mask = common.fill_rings(rings, 20, 20, holes)
    assert int(mask.sum()) == 400 - 256 + 144 - 64 + 16
    assert mask[9, 9] and not mask[7, 7] and mask[5, 5] and not mask[3, 3] and mask[1, 1]
