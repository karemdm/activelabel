import json
import threading
import uuid
from functools import partial

import fiftyone as fo
import numpy as np
import pytest
from api_client import cancel_by_job, make_client, upload
from sample_images import make_image
from training_fakes import FAKE_EMBED, FakeEnv
from training_fakes import wait_for as poll

from activelabel.curation.similarity import clustering_job, embedding_models, parts
from activelabel.curation.similarity import fiftyone as similarity_fiftyone
from activelabel.curation.similarity import job as similarity_job
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge import push
from activelabel.images import similarity_index as similarity
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.runs.runner import TrainingRunner
from activelabel.web.api.curation import similarity as similarity_api
from activelabel.web.core.api_common import OFFSET_MAX

URL = "/api/projects/1/curation/similarity"
FINISHED = ("done", "failed", "cancelled")
#: Seconds a queued job may take to reach a state: generous, because the suite also runs in parallel
#: (pytest-xdist) on a loaded machine; the state is polled, so a fast job does not wait for it.
DEADLINE = 240


def wait_for(predicate, timeout=DEADLINE):
    """Poll ``predicate`` until it is truthy, for up to ``timeout`` seconds (``DEADLINE`` by default).

    Args:
        predicate: called every few milliseconds.
        timeout: the longest wait, in seconds.

    Returns:
        The first truthy value of ``predicate``.
    """
    return poll(predicate, timeout)


@pytest.fixture
def client(tmp_path):
    """A project with 6 images, served with a runner whose embeddings worker is the fake one (no torch)."""
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    (tmp_path / "embed.py").write_text(FAKE_EMBED)
    state.runner = TrainingRunner(
        tmp_path / "ws",
        state.store.dir,
        lambda: [1],
        environment=FakeEnv(tmp_path / "ws"),
        scripts=lambda kind: tmp_path / "train.py",
        poll=0.05,
    )
    yield test_client, tmp_path
    state.runner.shutdown()


def add_images(test_client, tmp_path, count=6):
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(count)]
    assert upload(test_client, 1, paths).status_code == 200


def finished(test_client):
    return lambda: (s := test_client.get(URL).json()).get("status") in FINISHED and s


def keep_device(choice, workspace):
    return choice


def fake_devices(monkeypatch):
    """Accept the fake worker's devices (``slow``...), which no computer has."""
    monkeypatch.setattr(similarity_api.devices, "check_here", keep_device)


def test_no_map_yet_and_no_images(client):
    test_client, _ = client
    assert test_client.get(URL).json() == {}
    response = test_client.post(URL, json={})
    assert response.status_code == 400 and response.json()["code"] == "no_images"
    assert test_client.get("/api/projects/9/curation/similarity").status_code == 404


def test_one_computation_at_a_time_and_cancel(client, monkeypatch):
    test_client, tmp_path = client
    fake_devices(monkeypatch)
    add_images(test_client, tmp_path)
    assert test_client.post(URL, json={"device": "slow"}).json()["status"] == "queued"
    second = test_client.post(URL, json={})
    assert second.status_code == 409 and second.json()["code"] == "similarity_running"
    wait_for(lambda: test_client.get(URL).json().get("phase") == "embedding")
    cancel_by_job(test_client, URL)
    assert wait_for(finished(test_client))["status"] == "cancelled"


@pytest.mark.integration
def test_the_map_reaches_the_interface_and_fiftyone(client, monkeypatch):
    test_client, tmp_path = client
    name = f"test-similarity-api-{uuid.uuid4().hex[:8]}"
    monkeypatch.setattr(bridge_datasets, "dataset_name", lambda project_dir, pid: name)
    monkeypatch.setattr(push, "dataset_name", lambda project_dir, pid: name)
    add_images(test_client, tmp_path)
    test_client.post(URL)
    try:
        done = wait_for(finished(test_client))
        assert done["status"] == "done" and done["fiftyone_error"] == "", done
        assert sum(g["size"] for g in done["groups"]) == 6 and done["outdated"] is False
        dataset = fo.load_dataset(name)
        assert similarity_fiftyone.BRAIN_KEY in dataset.list_brain_runs()
        assert set(dataset.values(similarity_fiftyone.GROUP_FIELD)) <= {1, 2, 3}
        extra = make_image(tmp_path / "more" / "new.png", seed=99, fmt="PNG")
        assert upload(test_client, 1, [extra]).status_code == 200  # a new image: the map is outdated
        shown = test_client.get(URL).json()
        assert shown["outdated"] is True and not shown.get("provisional")  # the finished map stays (#3969)
        assert shown["points_version"] == done["points_version"] and shown["method"] == done["method"]
        assert len(shown["points"]["ids"]) == 6  # the mapped images; the new one has no embedding yet
    finally:
        if fo.dataset_exists(name):
            fo.delete_dataset(name)


CLUSTERING = f"{URL}/clustering"


def wait_map(test_client):
    """Compute the map with the fake worker and wait for it."""
    assert test_client.post(URL, json={}).status_code == 200
    assert wait_for(finished(test_client))["status"] == "done"


def regrouped(test_client):
    return lambda: (s := test_client.get(CLUSTERING).json()).get("status") in FINISHED and s


@pytest.fixture
def mapped(client, monkeypatch):
    """The client with 9 images and a finished map (FiftyOne is not touched)."""
    test_client, tmp_path = client
    monkeypatch.setattr(similarity_job, "_publish", lambda *args: "")
    monkeypatch.setattr(clustering_job, "_record", lambda *args: None)  # no FiftyOne run either
    add_images(test_client, tmp_path, 9)
    wait_map(test_client)
    return test_client, tmp_path


def test_clustering_without_a_map(client):
    test_client, _ = client
    assert test_client.get(CLUSTERING).json() == {}
    response = test_client.post(CLUSTERING, json={"method": "kmeans", "groups": 3})
    assert response.status_code == 409 and response.json()["code"] == "similarity_map_needed"
    assert test_client.get("/api/projects/9/curation/similarity/clustering").status_code == 404
    assert test_client.post("/api/projects/9/curation/similarity/clustering", json={}).status_code == 404


def test_the_map_is_sent_to_fiftyone_again(mapped, monkeypatch):
    """#3453: after FiftyOne's database did not answer, the map is sent again without computing it again."""
    test_client, _ = mapped
    tries = iter(["fiftyone_unavailable", ""])
    monkeypatch.setattr(similarity_job, "_publish", lambda *args: next(tries))
    for expected in ("fiftyone_unavailable", ""):
        job = test_client.post(URL + "/fiftyone")
        assert job.status_code == 200 and job.json()["kind"] == "similarity_fiftyone"
        job_url = f"/api/jobs/{job.json()['id']}"
        wait_for(lambda url=job_url: test_client.get(url).json()["status"] in FINISHED)
        assert test_client.get(URL).json()["fiftyone_error"] == expected


def test_no_map_to_send_to_fiftyone(client):
    test_client, _ = client
    response = test_client.post(URL + "/fiftyone")
    assert response.status_code == 409 and response.json()["code"] == "similarity_map_needed"
    assert test_client.post("/api/projects/9/curation/similarity/fiftyone").status_code == 404


def test_the_map_is_regrouped(mapped):
    test_client, _ = mapped
    queued = test_client.post(CLUSTERING, json={"method": "kmeans", "groups": 2})
    assert queued.status_code == 200 and queued.json()["status"] == "queued"
    done = wait_for(regrouped(test_client))
    assert done["status"] == "done" and done["method"] == "kmeans", done.get("error")
    shown = test_client.get(URL).json()
    assert len(shown["groups"]) == 2 and sum(g["size"] for g in shown["groups"]) == 9
    assert shown["clustering"]["status"] == "done"


def test_the_state_can_leave_the_points_out_and_says_when_they_change(mapped):
    test_client, _ = mapped
    full = test_client.get(URL).json()
    light = test_client.get(URL, params={"points": 0}).json()
    assert len(full["points"]["ids"]) == 9 and "points" not in light
    assert "near_pairs" not in full  # the interface never used them (#1743)
    assert light["points_count"] == 9 and light["points_version"] == full["points_version"] != ""
    assert light["groups"] == full["groups"] and light["status"] == "done"
    test_client.post(CLUSTERING, json={"method": "kmeans", "groups": 2})
    wait_for(regrouped(test_client))
    assert test_client.get(URL, params={"points": 0}).json()["points_version"] != light["points_version"]


@pytest.mark.parametrize(
    ("body", "code", "params"),
    [
        ({"method": "dbscan"}, "cluster_method_unknown", {"methods": "auto, kmeans, hdbscan"}),
        ({"method": "kmeans", "groups": 1}, "cluster_groups_range", {"min": 2, "max": 50}),
        ({"method": "hdbscan", "min_size": 1}, "cluster_min_size_small", {"min": 2}),
    ],
)
def test_an_invalid_regrouping_is_a_bad_request(mapped, body, code, params):
    test_client, _ = mapped
    response = test_client.post(CLUSTERING, json=body)
    assert response.status_code == 400 and response.json()["code"] == code
    assert response.json()["params"] == params
    assert test_client.get(CLUSTERING).json() == {}


def test_one_regrouping_at_a_time_and_cancel(mapped):
    test_client, _ = mapped
    runner = test_client.app.state.activelabel.runner
    gate: list[bool] = []
    runner.enqueue_tool(
        1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30), device="cpu"
    )
    assert test_client.post(CLUSTERING, json={"method": "kmeans", "groups": 2}).json()["status"] == "queued"
    second = test_client.post(CLUSTERING, json={"method": "kmeans", "groups": 3})
    assert second.status_code == 409 and second.json()["code"] == "clustering_running"
    new_map = test_client.post(URL, json={})  # a new map waits for the regrouping
    assert new_map.status_code == 409 and new_map.json()["code"] == "clustering_running"
    assert cancel_by_job(test_client, CLUSTERING)["status"] == "cancelled"
    gate.append(True)
    assert test_client.get(CLUSTERING).json()["status"] == "cancelled"
    assert test_client.post(URL, json={}).status_code == 200  # nothing regroups any more


def slow_start(real, inside, proceed, *args, **kwargs):
    """``clustering_job.start`` that holds for a moment first, so a second request comes in meanwhile.

    Put in place of ``start`` with ``functools.partial(slow_start, real, inside, proceed)``.

    Args:
        real: The real ``clustering_job.start``.
        inside: Set when the regrouping has passed its checks and is about to be queued.
        proceed: The regrouping goes on when this is set (or after a few seconds, so a test never hangs).
        *args: Passed to ``real``.
        **kwargs: Passed to ``real``.

    Returns:
        What ``real`` gives.
    """
    inside.set()
    proceed.wait(5)
    return real(*args, **kwargs)


def test_a_map_and_a_regrouping_asked_at_once_never_both_start(mapped, monkeypatch):
    test_client, _ = mapped
    runner = test_client.app.state.activelabel.runner
    gate: list[bool] = []
    runner.enqueue_tool(
        1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30), device="cpu"
    )
    inside, proceed = threading.Event(), threading.Event()
    monkeypatch.setattr(clustering_job, "start", partial(slow_start, clustering_job.start, inside, proceed))
    answers: list[int] = []
    regroup = threading.Thread(
        target=lambda: answers.append(test_client.post(CLUSTERING, json={"method": "auto"}).status_code)
    )
    regroup.start()
    assert inside.wait(5)  # the regrouping passed its checks and is being queued
    answers.append(test_client.post(URL, json={}).status_code)
    proceed.set()
    regroup.join()
    gate.append(True)
    assert sorted(answers) == [200, 409]


def test_no_regrouping_while_the_map_is_computed(client, monkeypatch):
    test_client, tmp_path = client
    fake_devices(monkeypatch)
    add_images(test_client, tmp_path)
    assert test_client.post(URL, json={"device": "slow"}).json()["status"] == "queued"
    response = test_client.post(CLUSTERING, json={"method": "kmeans", "groups": 2})
    assert response.status_code == 409 and response.json()["code"] == "similarity_running"
    cancel_by_job(test_client, URL)
    assert wait_for(finished(test_client))["status"] == "cancelled"


# -- what the map needs before it is asked for (#664) ---------------------------------------------


def test_requirements_say_what_to_install_the_devices_and_the_images(client):
    test_client, tmp_path = client
    need = test_client.get(f"{URL}/requirements").json()
    assert need["packages"] == list(similarity_job.PACKAGES) and need["missing"] == list(
        similarity_job.PACKAGES
    )
    assert need["install_needed"] is True and need["images"] == 0
    assert need["min_images"] == similarity_job.MIN_IMAGES and need["devices"][:2] == ["auto", "cpu"]
    add_images(test_client, tmp_path, 3)
    assert test_client.get(f"{URL}/requirements").json()["images"] == 3
    assert test_client.get("/api/projects/9/curation/similarity/requirements").status_code == 404


def test_the_requirements_read_the_environment_once_until_it_changes(client, monkeypatch):
    """#1736: the map asked for the installed packages on every visit, seconds each time."""
    test_client, tmp_path = client
    reads = []
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: True)
    monkeypatch.setattr(TrainingEnvironment, "installed", lambda self: reads.append(1) or {"numpy": "2"})
    first = test_client.get(f"{URL}/requirements").json()
    assert "numpy" not in first["missing"] and "torch" in first["missing"]
    test_client.get(f"{URL}/requirements")
    assert len(reads) == 1
    path = TrainingEnvironment(tmp_path / "ws").path
    path.mkdir(parents=True)  # the environment changed: read again
    test_client.get(f"{URL}/requirements")
    assert len(reads) == 2


def test_too_few_images_or_an_unknown_device_are_refused(client):
    test_client, tmp_path = client
    add_images(test_client, tmp_path, similarity_job.MIN_IMAGES - 1)
    few = test_client.post(URL, json={})
    assert few.status_code == 400 and few.json()["code"] == "similarity_too_few_images"
    assert few.json()["params"] == {"min": similarity_job.MIN_IMAGES, "images": similarity_job.MIN_IMAGES - 1}
    add_images(test_client, tmp_path / "more", similarity_job.MIN_IMAGES)
    wrong = test_client.post(URL, json={"device": "tpu"})
    assert wrong.status_code == 400 and wrong.json()["code"] == "device_invalid"


def test_the_requirements_list_the_models_and_the_packages_of_the_one_asked_for(client):
    test_client, tmp_path = client
    add_images(test_client, tmp_path)
    default = test_client.get(f"{URL}/requirements").json()
    assert default["default_model"] == "mobilenet_v3_small" and "transformers" not in default["packages"]
    models = {m["key"]: m for m in default["models"]}
    assert models["dinov2_small"]["licence"] == "Apache-2.0" and "dinov3" not in " ".join(models)
    dino = test_client.get(f"{URL}/requirements", params={"model": "dinov2_small"}).json()
    assert dino["packages"][-1] == "transformers" and "transformers" in dino["missing"]
    unknown = test_client.get(f"{URL}/requirements", params={"model": "nope"})
    assert unknown.status_code == 400 and unknown.json()["code"] == "embedding_model_unknown"


def test_the_map_is_computed_with_the_model_asked_for_and_records_it(client, monkeypatch):
    test_client, tmp_path = client
    monkeypatch.setattr(similarity_job, "_publish", lambda *args: "")  # no FiftyOne database here
    add_images(test_client, tmp_path)
    assert test_client.post(URL, json={"model": "dinov2_small"}).json()["status"] == "queued"
    assert wait_for(finished(test_client))["backbone"] == "dinov2_small"
    refused = test_client.post(URL, json={"model": "dinov3_small"})
    assert refused.status_code == 400 and refused.json()["code"] == "embedding_model_unknown"
    assert test_client.get(URL).json()["backbone"] == "dinov2_small"  # the map stays


def test_class_pairs_offer_the_map_then_list_the_confused_classes_of_the_active_images(tmp_path):
    test_client, state = make_client(tmp_path)
    project = {"name": "P", "task": "classification", "classes": ["a", "b", "c"]}
    test_client.post("/api/projects", json=project)
    add_images(test_client, tmp_path, count=5)
    url = "/api/projects/1/curation/similarity/class-pairs"
    assert test_client.get(url).json() == {"ready": False}  # the interface offers to compute the map
    ids = [item["id"] for item in test_client.get("/api/projects/1/images").json()["items"]]
    project_dir = state.store.dir(1)
    vectors = np.array([[1.0, 0.0], [1.0, 0.05], [1.0, 0.02], [0.0, 1.0], [0.1, 1.0]])
    similarity.SimilarityStore(project_dir).save_vectors(ids, vectors, "test")
    names = ["a", "a", "b", "c", "c"]
    images = {image_id: [Label(name)] for image_id, name in zip(ids, names, strict=True)}
    save_annotations(project_dir, AnnotationSet(Task.CLASSIFICATION, ["a", "b", "c"], images, {}))
    answer = test_client.get(url).json()
    assert answer["ready"] and answer["images"] == 5 and answer["classes"] == 3
    first = answer["pairs"][0]
    assert (first["a"], first["b"]) == ("a", "b") and first["border"][0] in {ids[0], ids[2]}
    test_client.post("/api/projects/1/images/exclude", json={"ids": [ids[2]], "reason": "x"})
    left = test_client.get(url).json()  # only the active images count: "b" has no image left
    assert left["images"] == 4 and left["classes"] == 2
    assert all(ids[2] not in p["border"] for p in left["pairs"])


def test_class_pairs_leave_the_pre_annotations_out(tmp_path):
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    add_images(test_client, tmp_path, count=4)
    ids = [item["id"] for item in test_client.get("/api/projects/1/images").json()["items"]]
    project_dir = state.store.dir(1)
    vectors = np.array([[1.0, 0.0], [1.0, 0.05], [0.0, 1.0], [0.1, 1.0]])
    similarity.SimilarityStore(project_dir).save_vectors(ids, vectors, "test")
    images = {
        ids[0]: [Label("a")],
        ids[1]: [Label("b", score=0.4)],  # a model's guess, not reviewed: not a label of the image yet
        ids[2]: [Label("b")],
        ids[3]: [Label("b")],
    }
    save_annotations(project_dir, AnnotationSet(Task.CLASSIFICATION, ["a", "b"], images, {}))
    answer = test_client.get("/api/projects/1/curation/similarity/class-pairs").json()
    assert answer["images"] == 3 and all(ids[1] not in p["border"] for p in answer["pairs"])


def test_class_pairs_are_for_classification_projects(tmp_path):
    test_client, _ = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    answer = test_client.get("/api/projects/1/curation/similarity/class-pairs")
    assert answer.status_code == 400 and answer.json()["code"] == "class_pairs_classification_only"
    assert test_client.get("/api/projects/9/curation/similarity/class-pairs").status_code == 404


def test_the_groups_of_similar_images_come_by_page(tmp_path):
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    add_images(test_client, tmp_path, count=5)
    url = "/api/projects/1/curation/similarity/similar-groups"
    assert test_client.get(url).json()["ready"] is False  # no map yet
    ids = [item["id"] for item in test_client.get("/api/projects/1/images").json()["items"]]
    vectors = np.array([[1.0, 0.0], [1.0, 0.3], [0.0, 1.0], [0.3, 1.0], [-1.0, 0.0]])
    similarity.SimilarityStore(state.store.dir(1)).save_vectors(ids, vectors, "test")
    answer = test_client.get(url, params={"distance": 0.1, "limit": 1}).json()
    assert answer["ready"] and answer["model"] == "test" and answer["total"] == 2
    assert len(answer["groups"]) == 1 and answer["images"] == 4
    second = test_client.get(url, params={"distance": 0.1, "limit": 1, "offset": 1}).json()
    assert second["offset"] == 1 and second["groups"] != answer["groups"]
    for bad in ({"limit": 0}, {"limit": 101}, {"offset": -1}, {"distance": "nan"}, {"distance": "inf"}):
        assert test_client.get(url, params=bad).status_code == 422, bad


def test_the_summary_of_a_cluster(tmp_path):
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    add_images(test_client, tmp_path, count=4)
    url = "/api/projects/1/curation/similarity/clusters"
    assert test_client.get(f"{url}/0").json() == {"ready": False}  # no map yet
    ids = [item["id"] for item in test_client.get("/api/projects/1/images").json()["items"]]
    project_dir = state.store.dir(1)
    saved = {
        "status": "done",
        "groups": [{"group": 0, "size": 3, "typical": ids[0]}],
        "points": {"ids": ids, "xy": [[0, 0], [0.1, 0], [0, 0.1], [1, 1]], "group": [0, 0, 0, -1]},
        "points_version": "v1",
    }
    similarity.SimilarityStore(project_dir).state_path.write_text(json.dumps(saved))
    images = {ids[0]: [Label("a")], ids[1]: [Label("b")]}
    save_annotations(project_dir, AnnotationSet(Task.CLASSIFICATION, ["a", "b"], images, {}))
    answer = test_client.get(f"{url}/0").json()
    assert answer["ready"] and (answer["size"], answer["share"], answer["typical"]) == (3, 3 / 4, ids[0])
    assert answer["annotated"] == 2 / 3 and [c["name"] for c in answer["mix"]["classes"]] == ["a", "b"]
    assert answer["typical_image"]["id"] == ids[0] and answer["typical_image"]["name"].endswith(".png")
    assert test_client.get(f"{url}/-1").json()["size"] == 1
    test_client.post("/api/projects/1/images/exclude", json={"ids": [ids[0]], "reason": "x"})
    left = test_client.get(f"{url}/0").json()  # only the active images count; the typical image moves on
    assert left["size"] == 2 and left["typical"] in ids[1:3]
    missing = test_client.get(f"{url}/7")
    assert missing.status_code == 404 and missing.json()["code"] == "cluster_not_found"


def test_the_coverage_of_each_cluster_comes_from_the_stored_labels(tmp_path):
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    add_images(test_client, tmp_path, count=4)
    url = "/api/projects/1/curation/similarity/clusters"
    assert test_client.get(url).json() == {"clusters": []}  # no map yet
    ids = sorted(item["id"] for item in test_client.get("/api/projects/1/images").json()["items"])
    saved = {
        "status": "done",
        "groups": [{"group": 0, "size": 2, "typical": ids[0]}, {"group": 1, "size": 2, "typical": ids[2]}],
        "points": {"ids": ids, "xy": [[0, 0], [0.1, 0], [1, 1], [1.1, 1]], "group": [0, 0, 1, 1]},
        "points_version": "v1",
    }
    similarity.SimilarityStore(state.store.dir(1)).state_path.write_text(json.dumps(saved))
    save_annotations(
        state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["a", "b"], {ids[0]: [Label("a")]}, {})
    )
    found = {c["group"]: c for c in test_client.get(url).json()["clusters"]}
    assert (found[0]["size"], found[0]["labelled"], found[0]["annotated"]) == (2, 1, 0.5)
    assert (found[1]["size"], found[1]["labelled"], found[1]["annotated"]) == (2, 0, 0.0)
    assert found[0]["bits"] == 0.0 and found[1]["bits"] is None  # one class so far; no label to mix
    test_client.post("/api/projects/1/images/exclude", json={"ids": [ids[1]], "reason": "x"})
    assert test_client.get(url).json()["clusters"][0]["annotated"] == 1.0  # only the active images count


def test_the_marks_of_the_map_tell_annotated_and_class(tmp_path):
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    add_images(test_client, tmp_path, count=4)
    url = "/api/projects/1/curation/similarity/marks"
    assert test_client.get(url).json() == {"points_version": "", "classes": [], "codes": []}  # no map yet
    ids = sorted(item["id"] for item in test_client.get("/api/projects/1/images").json()["items"])
    order = [ids[3], ids[2], ids[1], ids[0]]  # the codes follow the points, not the ids
    saved = {
        "status": "done",
        "groups": [{"group": 0, "size": 4, "typical": ids[0]}],
        "points": {"ids": order, "xy": [[k / 10, k / 10] for k in range(4)], "group": [0, 0, 0, 0]},
        "points_version": "v1",
    }
    similarity.SimilarityStore(state.store.dir(1)).state_path.write_text(json.dumps(saved))
    images = {ids[0]: [Label("a")], ids[1]: [Label("b")], ids[2]: [Label("a")]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["a", "b"], images, {}))
    found = test_client.get(url).json()
    assert found == {"points_version": "v1", "classes": ["a", "b"], "codes": [0, 2, 3, 2]}
    test_client.post("/api/projects/1/images/exclude", json={"ids": [ids[2]], "reason": "x"})
    found = test_client.get(url).json()  # the map without the excluded image (see similarity_state)
    assert found["codes"] == [0, 3, 2] and found["points_version"] != "v1"
    assert test_client.get("/api/projects/9/curation/similarity/marks").status_code == 404


def test_the_map_of_a_task_keeps_the_coordinates_and_counts_its_images(tmp_path):
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    first = [make_image(tmp_path / "a" / f"{k}.png", seed=k, fmt="PNG") for k in range(3)]
    second = [make_image(tmp_path / "b" / f"{k}.png", seed=k + 10, fmt="PNG") for k in range(2)]
    assert upload(test_client, 1, first).status_code == 200
    assert upload(test_client, 1, second).status_code == 200
    tasks = [t["id"] for t in test_client.get("/api/projects/1/tasks").json()["tasks"]]
    by_task = {
        t: [i["id"] for i in test_client.get(f"/api/projects/1/images?task={t}").json()["items"]]
        for t in tasks
    }
    ids = by_task[tasks[0]] + by_task[tasks[1]]
    saved = {
        "status": "done",
        "groups": [{"group": 0, "size": 3, "typical": ids[0]}, {"group": 1, "size": 2, "typical": ids[3]}],
        "points": {"ids": ids, "xy": [[k / 10, k / 10] for k in range(5)], "group": [0, 0, 0, 1, 1]},
        "points_version": "v1",
    }
    similarity.SimilarityStore(state.store.dir(1)).state_path.write_text(json.dumps(saved))
    whole = test_client.get(URL).json()
    second_map = test_client.get(URL, params={"task": tasks[1]}).json()
    assert second_map["task"] == tasks[1] and second_map["points_count"] == 2
    assert second_map["points"] == {"ids": ids[3:], "xy": whole["points"]["xy"][3:], "group": [1, 1]}
    assert [(g["group"], g["size"]) for g in second_map["groups"]] == [(0, 0), (1, 2)]  # empty clusters stay
    assert second_map["points_version"] not in ("", whole["points_version"])
    summary = test_client.get(f"{URL}/clusters/0", params={"task": tasks[1]}).json()
    assert summary["size"] == 0 and test_client.get(f"{URL}/clusters/0").json()["size"] == 3
    missing = test_client.get(URL, params={"task": 99})
    assert missing.status_code == 404 and missing.json()["code"] == "task_not_found"


def test_a_map_cut_short_goes_on_with_resume_and_after_a_restart(client, monkeypatch):
    """#3437: Retomar asks the stopped map again with its model, device and grouping; so does a restart."""
    test_client, tmp_path = client
    fake_devices(monkeypatch)
    add_images(test_client, tmp_path)
    state = test_client.app.state.activelabel
    resume = URL + "/resume"
    assert test_client.post(resume).json()["code"] == "similarity_not_resumable"
    test_client.post(URL, json={"device": "slow", "grouping": {"method": "kmeans", "groups": 2}})
    project_dir = state.store.dir(1)
    wait_for(lambda: list(parts.folder(project_dir, embedding_models.DEFAULT).glob("part-*.npz")))
    cancel_by_job(test_client, URL)
    stopped = wait_for(finished(test_client))
    assert (stopped["status"], stopped["left"]) == ("cancelled", 5)
    store = similarity.SimilarityStore(project_dir)
    store.update(asked={**stopped["asked"], "device": "cpu"})  # the fake worker is quick on this device
    assert test_client.post(resume).json()["status"] == "queued"
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and done["grouping"]["method"] == "kmeans", done
    assert test_client.post(resume).status_code == 409  # done: nothing to go on with
    store.update(status="running", job="gone")
    similarity_api.restore_similarity(state, {"project_id": 1})  # nothing kept: it is asked again anyway
    assert wait_for(finished(test_client))["status"] == "done"
    similarity_api.restore_similarity(state, {"project_id": 1})  # done: only logged
    similarity_api.restore_similarity(state, {"project_id": 9})


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/projects/1/curation/similarity/similar-groups"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422
