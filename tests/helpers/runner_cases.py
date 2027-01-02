"""Shared builders of the tests of runner."""

import copy
import json
import textwrap
import threading
from functools import partial, partialmethod
from pathlib import Path

import pytest
from training_fakes import FakeEnv, finished, wait_for

from activelabel.datasets.store import DatasetStore
from activelabel.jobs.jobs import Progress
from activelabel.jobs.scheduler import Scheduler
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.environment.licences import LicenceStore, licences_of_packages
from activelabel.training.models.own_models import effective, new_card, run_digest
from activelabel.training.models.store import ModelStore
from activelabel.training.runs import children as run_children
from activelabel.training.runs import runner as queue_runner
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.runner import TrainingRunner
from activelabel.training.runs.store import RunStore


def new_run(state, **params):
    config = RunConfig(dataset=1, model="resnet18", params=params, metric="accuracy")
    return RunStore(state.store.dir(1)).create(config)["number"]


class LicensedEnv(FakeEnv):
    """The fake environment with the license check of the real one."""

    def ensure(self, packages, check, step):
        LicenceStore(self.workspace).require(licences_of_packages(packages))
        return super().ensure(packages, check, step)


def composite(state, **kwargs):
    config = RunConfig(model="resnet18", metric="accuracy", **{"dataset": 1, **kwargs})
    return RunStore(state.store.dir(1)).create(config)["number"]


def store_status(state, n):
    return RunStore(state.store.dir(1)).get(n)["status"]


def _build_spec_noting_device(seen, real, *args, **kwargs):
    """``build_spec`` that notes the device of the spec it builds."""
    spec = real(*args, **kwargs)
    seen.append(spec["device"])
    return spec


def _update_noting_progress(self, seen, real, done=None, total=None, message=None):
    """``Progress.update`` that notes the done and total the job shows after the call's values are applied."""
    if done is not None or total is not None:
        job = self._job
        seen.append((job.done if done is None else done, job.total if total is None else total))
    real(self, done, total, message)


def record_devices(monkeypatch):
    """Make build_spec note the device it is given, single or composite run (the real one still runs)."""
    seen: list = []
    spy = partial(_build_spec_noting_device, seen, queue_runner.build_spec)
    monkeypatch.setattr(queue_runner, "build_spec", spy)
    monkeypatch.setattr(run_children, "build_spec", spy)
    return seen


FAKE_RESUMABLE = """
import json, sys, time
from pathlib import Path

spec = json.loads(Path(sys.argv[1]).read_text())
out = Path(spec["output_dir"])
start = 1
if spec.get("resume"):
    start = json.loads((out / "last.pt").read_text())["epoch"] + 1
    print(json.dumps({"event": "resumed", "epoch": start - 1}), flush=True)
for epoch in range(start, 4):
    (out / "last.pt").write_text(json.dumps({"epoch": epoch}))
    row = {"event": "epoch", "epoch": epoch, "val_accuracy": 0.1 * epoch, "best": True, "checkpoint": True}
    print(json.dumps(row), flush=True)
    if epoch == 2 and not spec.get("resume") and spec["params"].get("fake") == "crash":
        print(json.dumps({"event": "error", "message": "crashed"}), flush=True)
        sys.exit(1)
    while epoch == 1 and not spec.get("resume") and spec["params"].get("hold"):  # paused here (#3435)
        time.sleep(0.05)
(out / "best.pt").write_text("w")
results = {"best_epoch": 3, "val": {"accuracy": 0.3}, "test": None}
print(json.dumps({"event": "done", "results": results}), flush=True)
"""


@pytest.fixture
def resumable(setup, tmp_path):
    client, state, runner = setup
    script = tmp_path / "resumable_worker.py"
    script.write_text(FAKE_RESUMABLE)
    runner._scripts = lambda kind: script
    return client, state, runner


def crashed_run(state, runner):
    store = RunStore(state.store.dir(1))
    n = new_run(state, epochs=3, fake="crash")
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and run["checkpoint_epoch"] == 2 and run["digest"], run
    return store, n


class Flag:
    """Records that it was called (the owner's cancel of a tool)."""

    def __init__(self) -> None:
        self.calls = 0

    def __call__(self) -> None:
        self.calls += 1


def new_run_on(state, device, project=1, **params):
    config = RunConfig(dataset=1, model="resnet18", params=params, metric="accuracy")
    return RunStore(state.store.dir(project)).create(config, device=device)["number"]


class Hold:
    """A job function that holds its lane until released."""

    def __init__(self) -> None:
        self.started, self.release = threading.Event(), threading.Event()

    def __call__(self, progress):
        self.started.set()
        self.release.wait(10)


class Recorder:
    """Stands in for a runner method and records what it was asked to queue (and may fail after that)."""

    def __init__(self, calls: list, kind: str, fail: bool = False) -> None:
        self.calls, self.kind, self.fail = calls, kind, fail

    def __call__(self, *args):
        self.calls.append((self.kind, *args))
        if self.fail:
            raise RuntimeError("cannot queue")


class RunnerFactory:
    """Builds fresh runners on the workspace of a test and shuts them all down at the end."""

    def __init__(self, workspace: Path, project_dir, ids: list[int]) -> None:
        self.workspace, self.project_dir, self.ids, self.runners = workspace, project_dir, ids, []

    def __call__(self, scheduler: Scheduler | None = None) -> TrainingRunner:
        runner = TrainingRunner(
            self.workspace,
            self.project_dir,
            lambda: self.ids,
            environment=FakeEnv(self.workspace),
            scheduler=scheduler,
        )
        self.runners.append(runner)
        return runner


@pytest.fixture
def fresh(setup):
    _, state, runner = setup
    factory = RunnerFactory(runner.workspace, state.store.dir, [1, 2])
    yield factory
    for each in factory.runners:
        each.shutdown()


def times_of(store, n):
    return json.loads((store.path(n) / "times.json").read_text())


def finished_model(client, state, runner):
    store = RunStore(state.store.dir(1))
    n = new_run(state, epochs=2)
    runner.enqueue(1, n)
    wait_for(finished(store, n))
    assert client.post("/api/projects/1/models", json={"run": n}).status_code == 200
    return n


def _deleted_run(**_fields):
    raise KeyError("gone")


def _broken_store(**_fields):
    raise OSError("disk")


def add_own_model(state, mapping=None, **changes):
    """An own checkpoint of a catalog architecture, with the settings a person gave; returns its number."""
    card = new_card({"format": "checkpoint", "file": "weights.pt"}, {"licence": "MIT"})
    card.update(model="resnet18", task_kind="classification", categories=["a", "b"], input={"size": 160})
    card.update(mapping=mapping or {}, classes=sorted(set((mapping or {}).values())), **changes)
    return ModelStore(state.store.dir(1)).add_own(card, None)["number"]


def check_done(state, number):
    """Record a successful check of the settings the model has now."""
    store = ModelStore(state.store.dir(1))
    store.set_check(number, status="done", digest=run_digest(effective(store.get(number))))


def _pose_version(project_dir, keypoints):
    version = copy.deepcopy(DatasetStore(project_dir).read(1))
    images = [i for part in version["parts"].values() for i in part]
    pose = {
        "label": "a",
        "bbox": [0.1, 0.1, 0.5, 0.5],
        "keypoints": [[0.2, 0.2, 2], [0.4, 0.4, 2], [0.5, 0.5, 2]],
    }
    version["labels"] = {i: [dict(pose)] for i in images}
    version["keypoints"] = keypoints
    return version


def _flips(spec):
    return [e["params"]["flip_pairs"] for e in spec["augmentations"] if e["name"] == "hflip"]


def detection_version(client, state):
    """Turn project 1 into a detection project with one small box per image; returns its new version."""
    state.store.update(1, task="detection", classes=["a"])
    ids = [r.id for r in state.manifest(1).all()]
    images = {i: [Label("a", bbox=[0.1, 0.1, 0.2, 0.2])] for i in ids}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a"], images, {}))
    created = client.post("/api/projects/1/datasets", json={})
    assert created.status_code == 200, created.text
    return created.json()["version"]


def record_progress(monkeypatch):
    seen: list = []
    monkeypatch.setattr(Progress, "update", partialmethod(_update_noting_progress, seen, Progress.update))
    return seen


class Reports:
    def __init__(self):
        self.seen = []
        self.params = {}

    def update(self, done=None, total=None, message=None):
        self.seen.append((done, total))

    def tag(self, **params):
        self.params.update(params)


def child_weights(store, n):
    return sorted(p.relative_to(store.path(n)).as_posix() for p in store.path(n).glob("c*/*.pt"))


FAKE_EXPORT_PARTIAL = textwrap.dedent(
    """
    import json, sys
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    Path(spec["output"]).with_suffix(".part").write_bytes(b"half")
    print(json.dumps({"event": "error", "message": "disk full"}), flush=True)
    sys.exit(1)
    """
)


def save_model(client, state, runner, **params):
    store = RunStore(state.store.dir(1))
    n = new_run(state, epochs=2, **params)
    runner.enqueue(1, n)
    wait_for(lambda: store.get(n)["status"] == "done")
    assert client.post("/api/projects/1/models", json={"run": n}).status_code == 200
    return n
