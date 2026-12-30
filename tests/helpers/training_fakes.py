"""Fakes shared by the training tests: a worker script, a training environment and wait helpers."""

import sys
import textwrap
import time
from pathlib import Path

import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.runner import TrainingRunner
from activelabel.training.runs.store import RunStore

SPLIT = {"train": 50, "val": 25, "test": 25}  # version 1 of saved_model_project: val and test get 2 of 8

FAKE_WORKER = textwrap.dedent(
    """
    import json, os, pickle, sys, time, zipfile
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    out = Path(spec["output_dir"])
    fake = spec["params"].get("fake", "ok")
    gate = spec["params"].get("gate", "")
    started = time.time()
    names = ("TORCH_HOME", "HF_HOME", "XDG_CACHE_HOME", "PIP_CACHE_DIR", "TMPDIR", "TEMP", "TMP")
    (out / "env.json").write_text(json.dumps({
        "env": {k: os.environ.get(k) for k in names}, "cwd": os.getcwd(), "spec": sys.argv[1]}))
    size = int(spec["params"].get("download", 0))
    if size:  # fake pretrained weights, downloaded where the runner sends the caches (reused when there)
        hub = Path(os.environ["TORCH_HOME"]) / "hub" / "checkpoints"
        hub.mkdir(parents=True, exist_ok=True)
        for weights, byte in ((hub / "fake-backbone.pth", b"w"), (Path.cwd() / "yolo-fake.pt", b"y")):
            if not weights.exists():
                weights.write_bytes(byte * size)
    print("not json noise", flush=True)
    print(json.dumps({"event": "log", "message": "hello"}), flush=True)
    print(json.dumps({"event": "setup", "device": "cpu", "amp": False}), flush=True)
    print(json.dumps({"event": "setup", "batch_size": 4}), flush=True)
    for epoch in (1, 2):
        print(json.dumps({"event": "progress", "phase": "training", "epoch": epoch, "step": 1, "steps": 2}),
              flush=True)
        print(json.dumps({"event": "epoch", "epoch": epoch, "train_loss": 1.0 / epoch, "val_loss": 0.5,
                          "val_accuracy": 0.5 * epoch, "val_macro_f1": 0.4, "best": True}), flush=True)
        if fake == "sleep":
            time.sleep(60)
        if gate:
            while not Path(gate).exists():
                time.sleep(0.05)
    if fake == "crash":  # killed by the system, without an error event: an access violation / SIGSEGV
        os._exit(-1073741819) if os.name == "nt" else os.kill(os.getpid(), 11)
    if fake == "fail":
        code = spec["params"].get("code")
        error = {"event": "error", "message": "boom", **({"code": code} if code else {})}
        print(json.dumps(error), flush=True)
        sys.exit(1)
    (out / "times.json").write_text(json.dumps([started, time.time()]))
    # shaped like torch.save's zip: a model package import reads the names its pickle asks for (#1658)
    with zipfile.ZipFile(out / "best.pt", "w") as weights:
        weights.writestr("best/data.pkl", pickle.dumps({"state_dict": {}}, protocol=2))
    (out / "last.pt").write_text("weights")
    score = spec["params"].get("score", 1.0) + 0.01 * (spec["fold"] or 0)
    results = {"best_epoch": 2, "val": {"accuracy": score}, "test": None}
    if spec["params"].get("map_source"):
        results["map_source"] = spec["params"]["map_source"]
    print(json.dumps({"event": "done", "results": results}), flush=True)
    """
)

# the embeddings worker (workers/embed.py) without torch: three clear groups by position. The device of the
# spec drives it: "fail" reports an error, "skip" skips the first image (unreadable), "slow" waits a minute
FAKE_EMBED = textwrap.dedent(
    """
    import json, sys, time
    from pathlib import Path
    import numpy as np

    spec = json.loads(Path(sys.argv[1]).read_text())
    items, device = spec["items"], spec["device"]
    if device == "fail":
        print(json.dumps({"event": "error", "message": "boom"}), flush=True)
        sys.exit(1)
    ids, rows = [], []
    for step, item in enumerate(items, start=1):
        if device == "skip" and step == 1:
            print(json.dumps({"event": "skipped", "id": item["id"], "message": "unreadable"}), flush=True)
        else:
            centre = np.zeros(8)
            centre[step % 3] = 10.0
            rows.append(centre + np.random.default_rng(step).normal(0, 0.1, 8))
            ids.append(item["id"])
            if spec.get("parts"):  # each row is kept at once, as the real worker does every few seconds
                Path(spec["parts"]).mkdir(parents=True, exist_ok=True)
                part = Path(spec["parts"]) / f"part-{item['id']}.npz"
                np.savez(part, ids=np.array([item["id"]]), vectors=np.array([rows[-1]], dtype=np.float32))
        print(json.dumps({"event": "progress", "step": step, "steps": len(items)}), flush=True)
        if device == "slow":
            time.sleep(60)
    out = Path(spec["output"])
    out.mkdir(parents=True, exist_ok=True)
    np.save(out / "vectors.npy", np.array(rows, dtype=np.float32).reshape(len(rows), 8))
    (out / "ids.json").write_text(json.dumps(ids))
    results = {"images": len(ids), "dims": 8, "backbone": spec["backbone"]}
    print(json.dumps({"event": "done", "results": results}), flush=True)
    """
)

# the text worker (workers/embed_text.py) without torch (#624): each text is a 4-D one-hot vector on the index
# of its first digit 0-3 (0 without one), scale 10, bias 0; a text with "fail" reports an error, "slow" waits.
# With "serve" in the spec it is the warm worker (#3642): it notes its start in served.txt beside it and
# refuses "fail" and "slow" texts, so the job runs it once for them
FAKE_EMBED_TEXT = textwrap.dedent(
    """
    import json, re, sys, time
    from pathlib import Path
    import numpy as np

    def one_hot(texts):
        rows = np.zeros((len(texts), 4), dtype=np.float32)
        for k, text in enumerate(texts):
            digit = re.search(r"[0-3]", text)
            rows[k, int(digit.group()) if digit else 0] = 1.0
        return rows

    spec = json.loads(Path(sys.argv[1]).read_text())
    if spec.get("serve"):  # the warm worker: each start is noted beside the script
        with open(Path(__file__).with_name("served.txt"), "a") as note:
            note.write(spec["backbone"] + "\\n")
        print(json.dumps({"event": "ready"}), flush=True)
        for line in sys.stdin:
            request = json.loads(line)
            if request.get("op") == "stop":
                break
            texts = request["texts"]
            if any("fail" in t or "slow" in t for t in texts):  # the job runs the worker once instead
                reply = {"error": "encode_failed", "message": "boom"}
            else:
                reply = {"vectors": one_hot(texts).tolist(), "scale": 10.0, "bias": 0.0}
            print(json.dumps({"event": "reply", "id": request.get("id"), **reply}), flush=True)
        sys.exit(0)
    texts = spec["texts"]
    if any("fail" in t for t in texts):
        print(json.dumps({"event": "error", "message": "boom"}), flush=True)
        sys.exit(1)
    if any("slow" in t for t in texts):
        print(json.dumps({"event": "progress", "step": 0, "steps": 2}), flush=True)
        time.sleep(60)
    rows = one_hot(texts)
    out = Path(spec["output"])
    out.mkdir(parents=True, exist_ok=True)
    np.save(out / "texts.npy", rows)
    results = {"texts": len(texts), "dims": 4, "backbone": spec["backbone"], "scale": 10.0, "bias": 0.0}
    print(json.dumps({"event": "done", "results": results}), flush=True)
    """
)

# the prediction worker (workers/predict.py) without torch: the first image gets no label, the others "a" at
# 0.9 (and the logits [2, 0] when the spec asks for them). A threshold above 0.95 reports an error. The device
# of the spec drives it as in FAKE_EMBED: "fail" reports an error, "skip" skips the first image, "slow" waits
FAKE_PREDICT = textwrap.dedent(
    """
    import json, sys, time
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    if "checkpoint" in spec:  # a public or ultralytics model has no checkpoint: nothing to record then
        (Path(spec["checkpoint"]).parent / "predict_spec.json").write_text(json.dumps(spec))
    if spec["threshold"] > 0.95 or spec["device"] == "fail":
        print(json.dumps({"event": "error", "message": "too strict"}), flush=True)
        sys.exit(1)
    for step, item in enumerate(spec["items"], start=1):
        if spec["device"] == "skip" and step == 1:
            print(json.dumps({"event": "skipped", "id": item["id"], "message": "unreadable"}), flush=True)
        else:
            labels = [] if step == 1 else [{"label": "a", "score": 0.9, "model": spec["model"]}]
            extra = {"logits": [2.0, 0.0]} if spec.get("logits") else {}
            event = {"event": "prediction", "id": item["id"], "labels": labels, **extra}
            print(json.dumps(event), flush=True)
        print(json.dumps({"event": "progress", "step": step, "steps": len(spec["items"])}), flush=True)
        if spec["device"] == "slow":
            time.sleep(60)
    print(json.dumps({"event": "done", "results": {"images": len(spec["items"]) - 1}}), flush=True)
    """
)


#: Stands in for workers/gradcam.py: one picture per item; slow when the model has a ``slow`` file.
FAKE_GRADCAM = textwrap.dedent(
    """
    import json, sys, time
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    (Path(spec["checkpoint"]).parent / "gradcam_spec.json").write_text(json.dumps(spec))
    if spec["layer"] != "layer4":
        print(json.dumps({"event": "error", "message": "bad layer"}), flush=True)
        sys.exit(1)
    out = Path(spec["output_dir"])
    out.mkdir(parents=True)
    images = []
    for step, item in enumerate(spec["items"], start=1):
        name = item["id"] + "_predicted.jpg"
        (out / name).write_bytes(b"jpeg")
        images.append({"id": item["id"], "predicted": "a", "score": 0.6, "truth": item["truth"],
                       "files": {"predicted": name}})
        print(json.dumps({"event": "progress", "step": step, "steps": len(spec["items"])}), flush=True)
        if (Path(spec["checkpoint"]).parent / "slow").exists():
            time.sleep(60)
    print(json.dumps({"event": "done", "results": {"images": images, "unreadable": 0}}), flush=True)
    """
)


class FakeEnv(TrainingEnvironment):
    ensured: list[list[str]]

    def ensure(self, packages, check, step):
        self.ensured = [*getattr(self, "ensured", []), list(packages)]
        step("train_env_install:torch")
        return self.installed()

    def python(self):
        return Path(sys.executable)

    def installed(self):
        return {"torch": "2.0.0", "Pillow": "10.0", "other": "1"}

    def device_info(self):
        return {"cuda": False, "torch": "2.0.0"}


def wait_for(predicate, timeout=120):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        value = predicate()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError("timeout")


def saved_model(state, runner):
    """Train a small run and save it as the next model of project 1; its number."""
    runs = RunStore(state.store.dir(1))
    run = runs.create(RunConfig(dataset=1, model="resnet18", params={"epochs": 2}, metric="accuracy"))[
        "number"
    ]
    runner.enqueue(1, run)
    wait_for(lambda: runs.get(run)["status"] == "done")
    return ModelStore(state.store.dir(1)).save_run(run)["number"]


def tmp_dirs(runner):
    return list(runner.tmp_root.iterdir()) if runner.tmp_root.exists() else []


def finished(store, n):
    return lambda: (r := store.get(n))["status"] in ("done", "failed", "cancelled") and r


def settled(store, n):
    """Finished, and the runner's last write done too: after the status, it deletes the temporary folder and
    records ``downloads`` on the run (#643). A test that edits ``run.json`` must wait for it, or that late
    write puts back what the test removed."""
    return lambda: (r := store.get(n))["status"] in ("done", "failed", "cancelled") and "downloads" in r and r


def saved_model_project(tmp_path, images=8):
    """A classification project (classes a, b; every image labeled) with a saved model m1 and fake workers.

    Args:
        tmp_path: A folder of the test.
        images: How many images the project has.

    Returns:
        ``(client, state, runner)``; the runner trains and predicts with the fake workers. Call
        ``runner.shutdown()`` at the end.
    """
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(images)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    labels = {i: [Label("a" if k % 2 else "b")] for k, i in enumerate(ids)}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["a", "b"], labels, {}))
    assert client.post("/api/projects/1/datasets", json={"split": SPLIT}).status_code == 200
    script = tmp_path / "fake_worker.py"
    script.write_text(FAKE_WORKER)
    (tmp_path / "predict.py").write_text(FAKE_PREDICT)
    runner = TrainingRunner(
        tmp_path / "ws",
        state.store.dir,
        lambda: [1],
        environment=FakeEnv(tmp_path / "ws"),
        scripts=lambda kind: script,
        poll=0.05,
    )
    state.runner = runner
    store = RunStore(state.store.dir(1))
    number = store.create(RunConfig(dataset=1, model="resnet18", params={"epochs": 2}, metric="accuracy"))[
        "number"
    ]
    runner.enqueue(1, number)
    wait_for(lambda: store.get(number)["status"] == "done")
    assert client.post("/api/projects/1/models", json={"run": number}).status_code == 200
    return client, state, runner


def save_fold_model(client, state, runner, dataset, fold):
    """Train (with the fake worker) and save a model of one fold of a K-fold version.

    Args:
        client: The test client.
        state: The app state.
        runner: The training runner of the project.
        dataset: Number of the K-fold version.
        fold: The fold left out of the training.

    Returns:
        The number of the saved model.
    """
    store = RunStore(state.store.dir(1))
    config = RunConfig(dataset=dataset, model="resnet18", params={"epochs": 2}, metric="accuracy", fold=fold)
    number = store.create(config)["number"]
    runner.enqueue(1, number)
    wait_for(lambda: store.get(number)["status"] == "done")
    response = client.post("/api/projects/1/models", json={"run": number})
    assert response.status_code == 200, response.text
    return response.json()["number"]


@pytest.fixture
def setup(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(20)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    images = {i: [Label("a" if k % 2 else "b")] for k, i in enumerate(ids)}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["a", "b"], images, {}))
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    assert client.post("/api/projects/1/datasets", json={"kfold": 2}).status_code == 200
    script = tmp_path / "fake_worker.py"
    script.write_text(FAKE_WORKER)
    runner = TrainingRunner(
        tmp_path / "ws",
        state.store.dir,
        lambda: [1],
        environment=FakeEnv(tmp_path / "ws"),
        scripts=lambda kind: script,
        poll=0.05,
    )
    state.runner = runner
    yield client, state, runner
    runner.shutdown()
