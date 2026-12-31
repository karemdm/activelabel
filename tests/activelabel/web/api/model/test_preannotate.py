"""The pre-annotation API on a project with no run yet (running them is tested with the training code)."""

from __future__ import annotations

from pathlib import Path

import pytest
from api_client import make_client
from fastapi.testclient import TestClient

from activelabel.core.errors import NotFoundError
from activelabel.preannotate.run import PreannotationStore
from activelabel.training.environment import weights_cache
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.models import own_models
from activelabel.training.models.store import ModelStore
from activelabel.web.api.model import preannotate as preannotate_api
from activelabel.web.core.api_common import OFFSET_MAX


@pytest.fixture
def env(tmp_path: Path) -> tuple[TestClient, int]:
    client, state = make_client(tmp_path)
    return client, state.store.create("Cats", "", "classification", ["cat"]).id


def test_overview_of_a_new_project_is_empty(env: tuple[TestClient, int]) -> None:
    client, pid = env
    answer = client.get(f"/api/projects/{pid}/preannotations").json()
    assert answer["models"] == [] and answer["runs"] == []
    assert not answer["tasks"] or isinstance(answer["tasks"], (list, dict))


def test_the_poll_of_a_run_asks_only_the_newest_runs(env: tuple[TestClient, int]) -> None:
    """#1810: ``runs_only`` leaves out the models and the counts of every task; the history is limited."""
    client, pid = env
    runs = PreannotationStore(client.app.state.activelabel.store.dir(pid))
    for _ in range(3):
        runs.create(model=1, task=1, scope="unlabeled")
    light = client.get(f"/api/projects/{pid}/preannotations?runs_only=true&limit=2").json()
    assert set(light) == {"runs", "runs_total"}
    assert [r["number"] for r in light["runs"]] == [3, 2] and light["runs_total"] == 3
    assert len(client.get(f"/api/projects/{pid}/preannotations").json()["runs"]) == 3


def test_the_history_is_read_a_page_at_a_time(env: tuple[TestClient, int]) -> None:
    """#3688: ``offset`` skips the newest runs, the total stays the count of every run."""
    client, pid = env
    runs = PreannotationStore(client.app.state.activelabel.store.dir(pid))
    for _ in range(5):
        runs.create(model=1, task=1, scope="unlabeled")
    page = client.get(f"/api/projects/{pid}/preannotations?runs_only=true&limit=2&offset=2").json()
    assert [r["number"] for r in page["runs"]] == [3, 2] and page["runs_total"] == 5
    last = client.get(f"/api/projects/{pid}/preannotations?runs_only=true&limit=2&offset=4").json()
    assert [r["number"] for r in last["runs"]] == [1]


def test_the_annotate_step_asks_only_how_many_images_wait_for_review(
    env: tuple[TestClient, int], monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2583: ``unreviewed_only`` adds up the tasks without sending every task and job."""
    client, pid = env
    counts = [{"id": 1, "unreviewed": 2, "jobs": [{"n": 1}]}, {"id": 2, "unreviewed": 3}]
    monkeypatch.setattr(preannotate_api.preannotate, "task_counts", lambda _folder: counts)
    assert client.get(f"/api/projects/{pid}/preannotations?unreviewed_only=true").json() == {"unreviewed": 5}


def test_cancelling_a_missing_run_is_a_404(env: tuple[TestClient, int]) -> None:
    client, pid = env
    response = client.post(f"/api/projects/{pid}/preannotations/5/cancel")
    assert (response.status_code, response.json()["code"]) == (404, "preannotation_not_found")


def test_cancelling_a_finished_run_is_a_409_like_a_training_run(env: tuple[TestClient, int]) -> None:
    """#3861: a run that is done has nothing to cancel; the answer says so instead of a silent 200."""
    client, pid = env
    runs = PreannotationStore(client.app.state.activelabel.store.dir(pid))
    run = runs.create(model=1, task=1, scope="unlabeled")
    runs.update(run["number"], status="done")
    response = client.post(f"/api/projects/{pid}/preannotations/{run['number']}/cancel")
    assert (response.status_code, response.json()["code"]) == (409, "preannotation_not_active")
    assert runs.get(run["number"])["status"] == "done"


def test_continuing_checks_the_status_first_then_the_model_and_the_task(env: tuple[TestClient, int]) -> None:
    """#3861: a done run is not resumable even with another run on its images; a gone model is a 404."""
    client, pid = env
    runs = PreannotationStore(client.app.state.activelabel.store.dir(pid))
    done = runs.create(model=42, task=99, scope="unlabeled")
    runs.update(done["number"], status="done")
    runs.create(model=42, task=99, scope="unlabeled")  # queued on the same images
    refused = client.post(f"/api/projects/{pid}/preannotations/{done['number']}/resume")
    assert (refused.status_code, refused.json()["code"]) == (409, "preannotation_not_resumable")
    paused = runs.create(model=42, task=99, scope="unlabeled")
    runs.update(paused["number"], status="cancelled", paused=True)
    no_model = client.post(f"/api/projects/{pid}/preannotations/{paused['number']}/resume")
    assert (no_model.status_code, no_model.json()["code"]) == (404, "model_not_found")
    assert runs.get(paused["number"])["status"] == "cancelled"


def test_starting_with_a_model_that_does_not_exist_is_refused(env: tuple[TestClient, int]) -> None:
    client, pid = env
    response = client.post(f"/api/projects/{pid}/preannotations", json={"task": 1, "model": 9})
    assert response.status_code in (400, 404, 422), response.text


def test_the_fields_the_interface_never_sent_are_refused(env: tuple[TestClient, int]) -> None:
    client, pid = env
    started = client.post(
        f"/api/projects/{pid}/preannotations", json={"task": 1, "model": 1, "threshold": 0.3}
    )
    assert started.status_code == 422
    assert client.post(f"/api/projects/{pid}/review/accept", json={"min_score": 0.5}).status_code == 404


def test_accept_on_a_project_without_pre_annotations_accepts_nothing(env: tuple[TestClient, int]) -> None:
    client, pid = env
    response = client.post(f"/api/projects/{pid}/preannotations/accept", json={})
    assert response.status_code == 200, response.text
    assert response.json() == {
        "images": 0,
        "labels": 0,
        "skipped": [],
        "backup": "",
    }  # nothing changed: no safety copy


class FakeModels:
    """A model store that has model 1."""

    def __init__(self, project_dir: Path) -> None:
        pass

    def get(self, number: int) -> dict:
        return {"number": number, "model": "resnet18", "task_kind": "classification"}


@pytest.fixture
def ready(env: tuple[TestClient, int], monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, int]:
    """A project that can start a pre-annotation with model 1 (the model and the images are faked)."""
    client, pid = env
    model = {"number": 1, "missing": False, "supported": True, "label": "ResNet"}
    monkeypatch.setattr(preannotate_api, "ModelStore", FakeModels)
    monkeypatch.setattr(preannotate_api, "_models", lambda state, project_id: [model])
    monkeypatch.setattr(
        preannotate_api.preannotate, "targets", lambda project_dir, task, scope, job=None, images=None: ["x"]
    )
    monkeypatch.setattr(TrainingEnvironment, "gpu_count", lambda self: 1)
    monkeypatch.setattr(TrainingEnvironment, "mps_hint", staticmethod(lambda: False))
    return client, pid


def _start(client: TestClient, pid: int, **extra):
    return client.post(f"/api/projects/{pid}/preannotations", json={"task": 1, "model": 1, **extra})


@pytest.mark.parametrize(
    ("sent", "stored"), [({}, "auto"), ({"device": "cpu"}, "cpu"), ({"device": "cuda:0"}, "cuda:0")]
)
def test_start_stores_the_device(ready: tuple[TestClient, int], sent: dict, stored: str) -> None:
    client, pid = ready
    response = _start(client, pid, **sent)
    assert response.status_code == 200, response.text
    assert response.json()["device"] == stored
    assert client.get(f"/api/projects/{pid}/preannotations").json()["runs"][0]["device"] == stored


def test_start_refuses_a_device_this_computer_lacks(ready: tuple[TestClient, int], tmp_path: Path) -> None:
    client, pid = ready
    response = _start(client, pid, device="cuda:7")
    assert (response.status_code, response.json()["code"]) == (400, "device_unavailable"), response.text
    response = _start(client, pid, device="mps")
    assert (response.status_code, response.json()["code"]) == (400, "device_unavailable"), response.text
    assert client.get(f"/api/projects/{pid}/preannotations").json()["runs"] == []


def test_start_refuses_a_device_that_is_not_a_device(ready: tuple[TestClient, int]) -> None:
    client, pid = ready
    response = _start(client, pid, device="bogus")
    assert (response.status_code, response.json()["code"]) == (400, "device_invalid"), response.text
    assert client.get(f"/api/projects/{pid}/preannotations").json()["runs"] == []


def test_start_refuses_a_choice_the_model_already_looked_at_with_these_settings(
    ready: tuple[TestClient, int],
) -> None:
    """A run that would skip every image is refused at once, not queued to fail; other settings still run."""
    client, pid = ready
    first = _start(client, pid).json()
    folder = client.app.state.activelabel.store.dir(pid)
    PreannotationStore(folder).update(first["number"], status="done")
    preannotate_api.marks.record(
        folder, preannotate_api.marks.signature(1, first["options"], first["classes"], None), {"x": []}
    )
    response = _start(client, pid)
    assert (response.status_code, response.json()["code"]) == (400, "preannotation_already_done"), (
        response.text
    )
    assert _start(client, pid, options={"confidence": 0.05}).status_code == 200


def test_check_says_before_the_click_whether_the_model_already_looked_at_the_choice(
    ready: tuple[TestClient, int],
) -> None:
    """#2770: the check answers what Start would refuse, without queueing anything."""
    client, pid = ready
    url = f"/api/projects/{pid}/preannotations/check"
    fresh = client.post(url, json={"task": 1, "model": 1}).json()
    assert fresh["already_done"] is False and fresh["left"] > 0
    first = _start(client, pid).json()
    folder = client.app.state.activelabel.store.dir(pid)
    PreannotationStore(folder).update(first["number"], status="done")
    preannotate_api.marks.record(
        folder, preannotate_api.marks.signature(1, first["options"], first["classes"], None), {"x": []}
    )
    assert client.post(url, json={"task": 1, "model": 1}).json() == {"already_done": True, "left": 0}
    other = client.post(url, json={"task": 1, "model": 1, "options": {"confidence": 0.05}})
    assert other.json() == {"already_done": False, "left": fresh["left"]}
    assert len(client.get(f"/api/projects/{pid}/preannotations").json()["runs"]) == 1


def test_the_run_store_keeps_a_device_given_at_creation(env: tuple[TestClient, int], tmp_path: Path) -> None:
    _, pid = env
    run = PreannotationStore(tmp_path / "x").create(model=1, task=1, device="cpu")
    assert run["device"] == "cpu"


class SuggestingModels:
    """A model store with one detector whose validation suggested a confidence (#323)."""

    def __init__(self, project_dir: Path) -> None:
        pass

    def list(self) -> list[dict]:
        card = {"number": 1, "model": "fasterrcnn_resnet50_fpn", "task_kind": "detection", "classes": ["cat"]}
        return [{**card, "suggested_threshold": 0.4234}]


def test_a_model_offers_its_suggested_confidence_as_the_default(
    env: tuple[TestClient, int], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, pid = env
    monkeypatch.setattr(preannotate_api, "ModelStore", SuggestingModels)
    model = preannotate_api._models(client.app.state.activelabel, pid)[0]
    confidence = next(o for o in model["options"] if o["name"] == "confidence")
    assert model["suggested_threshold"] == 0.423
    assert (confidence["default"], confidence["suggested"]) == (0.423, True)


def test_start_uses_the_suggested_confidence_unless_one_is_sent(
    ready: tuple[TestClient, int], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, pid = ready
    model = {"number": 1, "missing": False, "supported": True, "label": "R", "suggested_threshold": 0.42}
    monkeypatch.setattr(preannotate_api, "_models", lambda state, project_id: [model])
    assert _start(client, pid).json()["options"]["confidence"] == 0.42
    sent = _start(client, pid, scope="unreviewed", options={"confidence": 0.7})
    assert sent.json()["options"]["confidence"] == 0.7, sent.text


def add_own(client: TestClient, pid: int, **changes) -> int:
    """An own ONNX classifier of the project, its kind and categories told by its files."""
    card = own_models.new_card({"format": "onnx", "file": "model.onnx"}, {"licence": "MIT"})
    card["detected"] = {"task_kind": "classification", "categories": ["cat"]}
    store = ModelStore(client.app.state.activelabel.store.dir(pid))
    return store.add_own({**card, **changes}, None)["number"]


def listed(client: TestClient, pid: int, number: int) -> dict:
    models = client.get(f"/api/projects/{pid}/preannotations").json()["models"]
    return next(m for m in models if m["number"] == number)


def test_an_own_model_that_is_not_ready_is_listed_but_not_supported(env: tuple[TestClient, int]) -> None:
    client, pid = env
    number = add_own(client, pid)
    model = listed(client, pid, number)
    assert (model["own"], model["blocker"], model["supported"], model["missing"]) == (
        True,
        "check",
        False,
        False,
    )
    assert model["task_kind"] == "classification" and model["public"] is False


def test_an_own_model_with_nothing_set_is_blocked_by_its_settings(env: tuple[TestClient, int]) -> None:
    client, pid = env
    number = add_own(client, pid, detected={})
    assert listed(client, pid, number)["blocker"] == "settings"


def test_an_own_model_that_is_ready_is_supported(env: tuple[TestClient, int]) -> None:
    client, pid = env
    number = add_own(client, pid, mapping={"cat": "cat"}, classes=["cat"])
    store = ModelStore(client.app.state.activelabel.store.dir(pid))
    full = own_models.effective(store.get(number))
    store.set_check(number, status="done", digest=own_models.run_digest(full))
    model = listed(client, pid, number)
    assert (model["own"], model["blocker"], model["supported"]) == (True, "", True)
    assert model["classes"] == [{"name": "cat", "in_project": True}]


def test_the_other_models_are_not_own(env: tuple[TestClient, int]) -> None:
    client, pid = env
    ModelStore(client.app.state.activelabel.store.dir(pid)).add_own(
        {"source": "trained", "model": "resnet18", "task_kind": "classification", "classes": ["cat"]}, None
    )
    model = listed(client, pid, 1)
    assert (model["own"], model["blocker"], model["supported"]) == (False, "", True)


@pytest.mark.parametrize("changes", [{}, {"detected": {}}])
def test_starting_with_an_own_model_that_is_not_ready_is_refused(
    env: tuple[TestClient, int], changes: dict
) -> None:
    client, pid = env
    number = add_own(client, pid, **changes)
    response = _start(client, pid, model=number)
    assert (response.status_code, response.json()["code"]) == (400, "own_model_not_ready"), response.text
    assert client.get(f"/api/projects/{pid}/preannotations").json()["runs"] == []


@pytest.fixture
def open_vocab(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, int, ModelStore]:
    """A detection project with OWL-ViT, an open-vocabulary model (#625); its images are faked."""
    client, state = make_client(tmp_path)
    pid = state.store.create("Street", "", "detection", ["cat", "traffic light"]).id
    models = ModelStore(state.store.dir(pid))
    models.add_public("owlvit_base_patch32", {}, ["cat", "traffic light"])
    monkeypatch.setattr(
        preannotate_api.preannotate, "targets", lambda project_dir, task, scope, job=None, images=None: ["x"]
    )
    return client, pid, models


def test_the_texts_of_each_class_are_checked_recorded_and_saved_for_the_next_run(
    open_vocab: tuple[TestClient, int, ModelStore],
) -> None:
    client, pid, models = open_vocab
    assert listed(client, pid, 1)["prompts"] == {}
    texts = {"traffic light": "a traffic light on a pole\ntraffic signal"}
    run = _start(client, pid, device="cpu", prompts=texts).json()
    expected = {"cat": ["cat"], "traffic light": ["a traffic light on a pole", "traffic signal"]}
    assert run["prompts"] == expected and run["classes"] == ["cat", "traffic light"]
    assert models.get(1)["prompts"] == expected and listed(client, pid, 1)["prompts"] == expected
    again = _start(client, pid, device="cpu", scope="unreviewed", classes=["traffic light"]).json()
    assert again["prompts"] == {"traffic light": expected["traffic light"]}  # the saved texts


def test_a_public_model_says_what_it_downloads_and_whether_its_weights_are_kept(
    open_vocab: tuple[TestClient, int, ModelStore], tmp_path: Path
) -> None:
    """#1809: size and packages are known before the first run; the cache says when the weights are kept."""
    client, pid, _ = open_vocab
    model = listed(client, pid, 1)
    assert model["download_mb"] > 0 and model["packages"] and model["cached"] is False
    workspace = tmp_path / "ws"
    cache = weights_cache.cache_dir(workspace) / "h" / "owl.safetensors"
    cache.parent.mkdir(parents=True)
    cache.write_bytes(b"w")
    weights_cache.remember_model(workspace, weights_cache.public_key("owlvit_base_patch32"))
    assert listed(client, pid, 1)["cached"] is True


@pytest.mark.parametrize(
    ("texts", "code"), [({"cat": " , "}, "prompt_empty"), ({"cat": "x" * 201}, "prompt_too_long")]
)
def test_wrong_texts_are_refused_and_nothing_is_saved(
    open_vocab: tuple[TestClient, int, ModelStore], texts: dict, code: str
) -> None:
    client, pid, models = open_vocab
    response = _start(client, pid, device="cpu", prompts=texts)
    assert (response.status_code, response.json()["code"]) == (400, code), response.text
    assert (
        "prompts" not in models.get(1)
        and client.get(f"/api/projects/{pid}/preannotations").json()["runs"] == []
    )


def test_a_model_that_is_not_open_vocabulary_records_no_texts(ready: tuple[TestClient, int]) -> None:
    client, pid = ready
    response = _start(client, pid, prompts={"cat": "a cat"})
    assert response.status_code == 200 and "prompts" not in response.json(), response.text


def test_a_run_of_one_job_or_of_every_task_is_stored_and_does_not_clash_with_another_job(
    ready: tuple[TestClient, int],
) -> None:
    """#1809: the run keeps its job; another job of the task and the whole task are told apart."""
    client, pid = ready
    first = _start(client, pid, job=1)
    assert first.status_code == 200, first.text
    assert (first.json()["task"], first.json()["job"]) == (1, 1)
    assert _start(client, pid, job=2).status_code == 200  # another job: other images
    assert _start(client, pid, job=1).status_code == 409  # the same job again
    assert _start(client, pid).status_code == 409  # the whole task holds job 1
    everything = client.post(f"/api/projects/{pid}/preannotations", json={"model": 1})
    assert (everything.status_code, everything.json()["code"]) == (409, "preannotation_running")


def test_a_run_of_a_selection_is_stored_with_its_images_and_listed_by_their_number(
    ready: tuple[TestClient, int],
) -> None:
    """#1809: the gallery selection is a scope of its own; the list says how many images, not which."""
    client, pid = ready
    sent = client.post(f"/api/projects/{pid}/preannotations", json={"model": 1, "images": ["a", "b", "a"]})
    assert sent.status_code == 200, sent.text
    assert sent.json()["selection"] == 2 and "images" not in sent.json()
    listed = client.get(f"/api/projects/{pid}/preannotations").json()["runs"][0]
    assert listed["selection"] == 2 and "images" not in listed
    stored = PreannotationStore(preannotate_api.Path(client.app.state.activelabel.store.dir(pid))).get(1)
    assert stored["images"] == ["a", "b"] and stored["task"] is None


def _targets(project_dir, task, scope, job=None, images=None):
    """The images a run covers: the ones named, or those of the job (or the rest, with no job)."""
    taken = {("t", 1): ["a", "b"], ("t", None): ["c"]}
    return list(images) if images is not None else taken[(("t", job) if task else ("t", None))]


def test_a_selection_overlaps_a_going_run_only_when_they_share_an_image(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(preannotate_api.preannotate, "targets", _targets)
    body = preannotate_api.StartBody(model=1, images=["b", "z"])
    task_run = {"status": "running", "scope": "unlabeled", "task": 1, "job": 1}
    selection_run = {"status": "queued", "scope": "unlabeled", "task": None, "images": ["z"]}
    other = {"status": "running", "scope": "unlabeled", "task": 1, "job": None}
    done = {**selection_run, "status": "done"}
    assert preannotate_api._overlaps(Path("."), task_run, body)  # image b is in job 1
    assert preannotate_api._overlaps(Path("."), selection_run, body)  # image z is in both
    assert not preannotate_api._overlaps(Path("."), {**selection_run, "images": ["y"]}, body)
    assert not preannotate_api._overlaps(Path("."), done, body)
    assert not preannotate_api._overlaps(Path("."), {**other, "scope": "unreviewed"}, body)


def test_the_counts_of_a_selection_and_its_refusals(env: tuple[TestClient, int]) -> None:
    client, pid = env
    url = f"/api/projects/{pid}/preannotations/selection"
    assert client.post(url, json={"images": ["nothing"]}).json() == {
        "images": 0,
        "unlabeled": 0,
        "unreviewed": 0,
    }
    assert client.post(url, json={}).status_code == 422


def test_a_model_trained_here_is_named_as_the_models_page_names_it(env: tuple[TestClient, int]) -> None:
    """The pre-annotation model list writes the network as the Models page does (architecture, variant)."""
    client, pid = env
    folder = ModelStore(client.app.state.activelabel.store.dir(pid)).path(1)
    folder.mkdir(parents=True)
    (folder / "model.json").write_text('{"number": 1, "model": "resnet18", "task_kind": "classification"}')
    assert listed(client, pid, 1)["label"] == "ResNet 18"


def test_pre_annotation_is_no_longer_refused(regression):
    """#712: a regression project pre-annotates its values; without a saved model there is nothing to run."""
    client, _ = regression
    answer = client.post("/api/projects/1/preannotations", json={"task": 1, "model": 1})
    assert (answer.status_code, answer.json()["code"]) == (404, "model_not_found")


def test_the_pre_annotation_overview_of_a_new_regression_project_is_empty(regression):
    client, _ = regression
    answer = client.get("/api/projects/1/preannotations").json()
    assert answer["models"] == [] and answer["runs"] == []
    assert answer["tasks"][0]["unlabeled"] == 1  # the image without values


def test_check_counts_only_the_images_a_run_would_really_look_at(
    ready: tuple[TestClient, int], monkeypatch: pytest.MonkeyPatch
) -> None:
    """#3141: with some images already analyzed, ``left`` is what the run will do, not the whole choice."""
    client, pid = ready
    two = lambda project_dir, task, scope, job=None, images=None: ["x", "y"]  # noqa: E731
    monkeypatch.setattr(preannotate_api.preannotate, "targets", two)
    url = f"/api/projects/{pid}/preannotations/check"
    whole = client.post(url, json={"task": 1, "model": 1}).json()["left"]
    first = _start(client, pid).json()
    folder = client.app.state.activelabel.store.dir(pid)
    PreannotationStore(folder).update(first["number"], status="done")
    sig = preannotate_api.marks.signature(1, first["options"], first["classes"], None)
    preannotate_api.marks.record(folder, sig, {"x": []})
    assert whole == 2
    assert client.post(url, json={"task": 1, "model": 1}).json() == {"already_done": False, "left": 1}


def test_a_stopped_run_is_not_continued_while_another_takes_its_images(ready: tuple[TestClient, int]) -> None:
    """#3560: Continue is refused, as a new run would be, while a run goes on the same task and scope."""
    client, pid = ready
    runs = PreannotationStore(client.app.state.activelabel.store.dir(pid))
    stopped = runs.create(model=1, task=1, scope="unlabeled", total=4)["number"]
    runs.update(stopped, status="cancelled", counts={"images": 1})
    runs.create(model=1, task=1, scope="unlabeled")  # queued
    answer = client.post(f"/api/projects/{pid}/preannotations/{stopped}/resume")
    assert answer.status_code == 409 and answer.json()["code"] == "preannotation_running"
    assert runs.get(stopped)["status"] == "cancelled"
    assert client.post(f"/api/projects/{pid}/preannotations/9/resume").status_code == 404


def _gone(project_dir, task, scope, job=None, images=None):
    raise NotFoundError("task_not_found", "This task does not exist.", task=task)


def test_continuing_a_run_whose_task_was_deleted_is_a_404(
    ready: tuple[TestClient, int], monkeypatch: pytest.MonkeyPatch
) -> None:
    """#3861: the task is checked on Continue, as on Start, instead of failing later in the worker."""
    client, pid = ready
    runs = PreannotationStore(client.app.state.activelabel.store.dir(pid))
    stopped = runs.create(model=1, task=99, scope="unlabeled")["number"]
    runs.update(stopped, status="cancelled", paused=True)

    monkeypatch.setattr(preannotate_api.preannotate, "targets", _gone)
    answer = client.post(f"/api/projects/{pid}/preannotations/{stopped}/resume")
    assert (answer.status_code, answer.json()["code"]) == (404, "task_not_found")
    assert runs.get(stopped)["status"] == "cancelled"


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/projects/1/preannotations"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422
