import io
import os
import threading
import zipfile
from functools import partial

import pytest
from api_client import make_client, upload
from sample_images import make_image
from training_fakes import wait_for

from activelabel.core.storage import write_json
from activelabel.datasets.store import DatasetStore
from activelabel.jobs.jobs import Job
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore
from activelabel.web.api.data import datasets as datasets_api
from activelabel.web.core.api_common import OFFSET_MAX
from activelabel.web.core.errors import ApiError

BASE = "/api/projects/1/datasets"


def _setup(tmp_path, n=30):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(n)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    images = {i: [Label("a" if k % 3 else "b", bbox=[0, 0, 0.5, 0.5])] for k, i in enumerate(ids)}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a", "b"], images, {}))
    return client, state, ids


def _listed(client, **params):
    response = client.get("/api/projects/1/images", params={"limit": 200, **params})
    assert response.status_code == 200, response.text
    return [i["id"] for i in response.json()["items"]]


def test_preview_writes_nothing_and_create_returns_summary(tmp_path):
    client, state, _ = _setup(tmp_path)
    preview = client.post(BASE + "/preview", json={"seed": 1})
    assert preview.status_code == 200
    body = preview.json()
    assert body["sizes"] == {"train": 21, "val": 6, "test": 3} and body["type"] == "detection"
    assert set(body["stats"]) == {"train", "val", "test"} and isinstance(body["warnings"], list)
    assert not (state.store.dir(1) / "datasets").exists()
    assert client.get(BASE).json() == {"versions": [], "total": 0}

    created = client.post(BASE, json={"seed": 1, "note": "first"})
    assert created.status_code == 200
    summary = created.json()
    assert summary["version"] == 1 and summary["note"] == "first" and summary["incomplete"] is False
    assert summary["sizes"] == body["sizes"] and summary["options"]["seed"] == 1
    client.post(BASE, json={"seed": 2})
    assert [v["version"] for v in client.get(BASE).json()["versions"]] == [2, 1]
    page = client.get(BASE, params={"limit": 1, "offset": 1}).json()  # #1775: a page of the versions
    assert [v["version"] for v in page["versions"]] == [1] and page["total"] == 2
    assert client.get(BASE, params={"limit": 0}).status_code == 422  # #3857: a page has at least one version
    oldest = client.get(BASE, params={"sort": "version", "desc": False, "limit": 1}).json()  # #3763
    assert [v["version"] for v in oldest["versions"]] == [1] and oldest["total"] == 2
    assert client.get(BASE, params={"sort": "created", "desc": False}).json()["versions"][0]["version"] == 1
    assert client.get(BASE, params={"sort": "nothing"}).status_code == 422


def test_saving_the_same_split_again_gives_back_the_newest_version(tmp_path):
    client, state, ids = _setup(tmp_path)
    first = client.post(BASE, json={"seed": 1}).json()
    assert "existing" not in first
    preview = client.post(BASE + "/preview", json={"seed": 1}).json()
    assert {"code": "inherit_identical", "version": 1} in preview["warnings"]
    again = client.post(BASE, json={"seed": 1, "note": "twice"})
    assert again.status_code == 200 and again.json()["version"] == 1 and again.json()["existing"] is True
    assert client.get(BASE).json()["total"] == 1
    other = client.post(BASE, json={"seed": 2}).json()  # other options: a new version
    assert other["version"] == 2 and "existing" not in other
    labels = {i: [Label("a", bbox=[0, 0, 0.4, 0.4])] for i in ids}  # other labels: a new version
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a", "b"], labels, {}))
    assert client.post(BASE, json={"seed": 2}).json()["version"] == 3


def test_get_without_labels_and_not_found(tmp_path):
    client, _, _ = _setup(tmp_path)
    client.post(BASE, json={})
    one = client.get(f"{BASE}/1").json()
    assert "labels" not in one and one["version"] == 1 and set(one["parts"]) == {"train", "val", "test"}
    assert client.get(f"{BASE}/9").status_code == 404
    assert client.get("/api/projects/9/datasets").status_code == 404
    assert client.post("/api/projects/9/datasets/preview", json={}).status_code == 404


def test_the_note_of_a_version_is_edited_and_its_parts_stay(tmp_path):
    """#1771: the note is changed from the menu of the row; the split itself does not change."""
    client, state, _ = _setup(tmp_path)
    client.post(BASE, json={"seed": 1, "note": "first"})
    before = client.get(f"{BASE}/1").json()
    edited = client.patch(f"{BASE}/1", json={"note": "  baseline  "})
    assert edited.status_code == 200 and edited.json()["note"] == "baseline"
    after = client.get(f"{BASE}/1").json()
    assert after["note"] == "baseline" and after["parts"] == before["parts"]
    assert after["fingerprint"] == before["fingerprint"] and after["created"] == before["created"]
    assert client.patch(f"{BASE}/1", json={"note": ""}).json()["note"] == ""
    too_long = client.patch(f"{BASE}/1", json={"note": "x" * 1001})
    assert too_long.status_code == 400 and too_long.json()["code"] == "note_too_long"
    assert client.patch(f"{BASE}/9", json={"note": "x"}).status_code == 404
    assert client.patch("/api/projects/9/datasets/1", json={"note": "x"}).status_code == 404


def test_sizes_of_a_version_come_from_the_manifest_and_its_boxes(tmp_path):
    """#977: the photos are 64 x 48 and each box half of each side (32 x 24 pixels)."""
    client, _, _ = _setup(tmp_path, n=6)
    client.post(BASE, json={"allow_empty": True})
    sizes = client.get(f"{BASE}/1/sizes").json()
    assert sizes == {"images": 6, "short_side": 48, "objects": 6, "object_px": 24.0, "object_scale": 0.375}
    assert client.get(f"{BASE}/9/sizes").status_code == 404


def test_validation_errors_are_readable(tmp_path):
    client, _, _ = _setup(tmp_path)
    for body, status in (
        ({"split": {"train": 50, "val": 20, "test": 10}}, 400),
        ({"kfold": 1}, 400),
        ({"tasks": [9]}, 404),  # an unknown task is not found
        ({"split": {"train": 0, "val": 50, "test": 50}}, 400),
    ):
        for url in (BASE + "/preview", BASE):
            response = client.post(url, json=body)
            assert response.status_code == status and response.json()["detail"], body
    assert client.get(BASE).json() == {"versions": [], "total": 0}
    client.post("/api/projects", json={"name": "Empty", "task": "detection"})
    empty = client.post("/api/projects/2/datasets/preview", json={})
    assert empty.status_code == 400 and "no images" in empty.json()["detail"]


def test_delete_needs_confirm_and_numbers_are_not_reused(tmp_path):
    client, _, _ = _setup(tmp_path)
    client.post(BASE, json={"seed": 1})
    client.post(BASE, json={"seed": 2})  # the same split again would give v1 back (#2033)
    assert client.request("DELETE", f"{BASE}/2", json={}).status_code == 400
    assert client.delete(f"{BASE}/2").status_code == 400
    assert client.request("DELETE", f"{BASE}/2", json={"confirm": True}).json() == {"deleted": True}
    assert client.request("DELETE", f"{BASE}/2", json={"confirm": True}).status_code == 404
    assert client.post(BASE, json={"seed": 3}).json()["version"] == 3


def test_delete_waits_for_a_run_being_queued_on_the_project(tmp_path):
    """The check of the runs and the deletion are one step under the admission lock of the project."""
    client, state, _ = _setup(tmp_path)
    client.post(BASE, json={})
    answers = []
    with state.starting(1):  # a run is being queued: its admission lock is held
        thread = threading.Thread(
            target=lambda: answers.append(client.request("DELETE", f"{BASE}/1", json={"confirm": True}))
        )
        thread.start()
        thread.join(0.5)
        assert thread.is_alive() and not answers  # the deletion waits
        assert DatasetStore(state.store.dir(1)).read(1)["version"] == 1
    thread.join(10)
    assert answers[0].json() == {"deleted": True}


def test_incomplete_after_image_deleted(tmp_path):
    client, _, ids = _setup(tmp_path)
    client.post(BASE, json={})
    client.post("/api/projects/1/images/delete", json={"ids": [ids[0]], "confirm": True})
    assert client.get(f"{BASE}/1").json()["incomplete"] is True
    assert client.get(BASE).json()["versions"][0]["incomplete"] is True


def test_stale_tells_that_labels_changed_after_the_version(tmp_path):
    client, state, ids = _setup(tmp_path)
    client.post(BASE, json={})
    fresh = {"changed_images": 0, "added": 0, "removed": 0, "excluded": 0, "restored": 0, "outside": 0}
    assert client.get(f"{BASE}/1").json()["stale"] == fresh
    images = {i: [Label("a", bbox=[0, 0, 0.5, 0.5])] for i in ids}
    images[ids[0]] = [Label("b", bbox=[0, 0, 1, 1])]
    del images[ids[1]]
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a", "b"], images, {}))
    changed = client.get(BASE).json()["versions"][0]["stale"]
    assert changed["removed"] == 1 and changed["added"] == 0 and changed["changed_images"] >= 1
    assert client.get(f"{BASE}/1").json()["stale"] == changed
    assert client.post(BASE, json={}).json()["stale"] == fresh


def test_images_filters_by_part(tmp_path):
    client, _, ids = _setup(tmp_path)
    client.post(BASE, json={})
    parts = {p: _listed(client, dataset=1, part=p) for p in ("train", "val", "test")}
    assert [len(v) for v in parts.values()] == [21, 6, 3]
    assert sorted(i for v in parts.values() for i in v) == sorted(ids)
    assert sorted(_listed(client, dataset=1)) == sorted(ids)
    page = client.get("/api/projects/1/images", params={"dataset": 1, "part": "val", "limit": 2}).json()
    assert page["total"] == 6 and len(page["items"]) == 2
    # existing filters keep working, and combine
    assert len(_listed(client, task=1)) == 30
    assert sorted(_listed(client, task=1, dataset=1, part="test")) == sorted(parts["test"])
    assert client.get("/api/projects/1/images", params={"dataset": 9}).status_code == 404
    assert client.get("/api/projects/1/images", params={"dataset": 1, "part": "x"}).status_code == 400
    assert client.get("/api/projects/1/images", params={"dataset": 1, "fold": 0}).status_code == 400
    assert client.get("/api/projects/1/images", params={"part": "train"}).status_code == 400
    assert client.get("/api/projects/1/images", params={"fold": 0}).status_code == 400


def test_images_filters_by_fold(tmp_path):
    client, _, ids = _setup(tmp_path)
    created = client.post(BASE, json={"kfold": 3, "split": {"train": 0, "val": 0, "test": 10}})
    assert created.json()["sizes"]["folds"] == [9, 9, 9] and created.json()["sizes"]["test"] == 3
    val = _listed(client, dataset=1, part="val", fold=1)
    train = _listed(client, dataset=1, part="train", fold=1)
    test = _listed(client, dataset=1, part="test")
    assert (len(val), len(train), len(test)) == (9, 18, 3)
    assert not set(val) & set(train) and not (set(val) | set(train)) & set(test)
    assert _listed(client, dataset=1, fold=1) == val
    assert sorted(val + train + test) == sorted(ids)
    for params in ({"part": "train"}, {"part": "val", "fold": 3}, {"part": "val", "fold": -1}):
        response = client.get("/api/projects/1/images", params={"dataset": 1, **params})
        assert response.status_code == 400, params


def test_video_options_are_passed_and_reported(tmp_path):
    client, state, ids = _setup(tmp_path, n=40)
    changes = {i: {"video": "v1", "frame": k, "time": k / 2} for k, i in enumerate(ids[:36])}
    state.manifest(1).update(changes)
    body = {"seed": 1, "videos": "auto", "gap_seconds": 0.5}
    preview = client.post(BASE + "/preview", json=body).json()
    assert preview["options"]["videos"] == "auto" and preview["options"]["gap_seconds"] == 0.5
    (video,) = preview["videos"]
    assert video["video"] == "v1" and video["frames"] == 36 and video["split"] is True
    assert preview["sizes"]["val"] > 0 and preview["sizes"]["test"] > 0
    assert any(w["code"] == "video_split" for w in preview["warnings"])
    whole = client.post(BASE + "/preview", json={**body, "videos": "whole"}).json()
    assert whole["options"]["videos"] == "whole" and whole["videos"][0]["split"] is False
    created = client.post(BASE, json={**body, "note": "x"}).json()
    assert created["videos"] == preview["videos"] and created["options"]["gap_seconds"] == 0.5
    assert client.get(f"{BASE}/1").json()["videos"] == preview["videos"]
    for bad in ({"videos": "x"}, {"gap_seconds": -1}):
        assert client.post(BASE + "/preview", json=bad).status_code == 400
    default = client.post(BASE + "/preview", json={}).json()["options"]
    assert default["videos"] == "auto" and default["gap_seconds"] == 0.5


def test_empty_training_or_validation_part_is_refused_unless_allowed(tmp_path):
    client, _, _ = _setup(tmp_path, n=1)
    preview = client.post(BASE + "/preview", json={"seed": 1}).json()
    assert "val" in preview["empty_parts"] and preview["groups"] == 1
    refused = client.post(BASE, json={"seed": 1})
    assert refused.status_code == 409 and "validation" in refused.json()["detail"]
    assert client.get(BASE).json() == {"versions": [], "total": 0}
    allowed = client.post(BASE, json={"seed": 1, "allow_empty": True})
    assert allowed.status_code == 200 and allowed.json()["sizes"]["val"] == 0
    asked_for_none = client.post(BASE, json={"seed": 1, "split": {"train": 100, "val": 0, "test": 0}})
    assert asked_for_none.status_code == 200  # nothing was asked for the empty parts


def test_preview_tells_the_largest_kfold(tmp_path):
    client, _, _ = _setup(tmp_path, n=30)
    body = client.post(BASE + "/preview", json={"seed": 1}).json()
    assert body["groups"] == 30 and body["max_kfold"] == 10 and body["empty_parts"] == []
    few, _, _ = _setup(tmp_path / "few", n=4)[0], None, None
    small = few.post(BASE + "/preview", json={"seed": 1}).json()
    assert small["max_kfold"] == 3  # the test part takes its share, one image of four (#1770)
    assert few.post(BASE + "/preview", json={"kfold": 5}).status_code == 400


def test_runs_in_the_messages_are_named_like_on_the_screens(tmp_path):
    """#548: the screens call a run ``#1``, so the error text does too (#653: through the API, not the private
    helper)."""
    client, state, _ = _setup(tmp_path)
    assert client.post(BASE, json={"seed": 1}).status_code == 200
    runs = RunStore(state.store.dir(1))
    for _ in range(2):
        runs.create(RunConfig(dataset=1, model="resnet18", params={"epochs": 2}, metric="accuracy"))
    reply = client.request("DELETE", BASE + "/1", json={"confirm": True})
    assert reply.status_code == 409 and reply.json()["code"] == "dataset_in_use"
    assert "Training run(s) #1, #2 use this version" in reply.json()["detail"]
    assert reply.json()["params"]["runs"] == [1, 2] and reply.json()["params"]["count"] == 2


def test_a_version_used_by_many_runs_names_a_few_and_counts_them_all(tmp_path):
    """#1775: a version used by hundreds of runs does not list them all in the answer."""
    client, state, _ = _setup(tmp_path)
    assert client.post(BASE, json={"seed": 1}).status_code == 200
    runs = RunStore(state.store.dir(1))
    for _ in range(7):
        number = runs.create(RunConfig(dataset=1, model="resnet18", params={"epochs": 2}))["number"]
        runs.update(number, status="done")
    reply = client.request("DELETE", BASE + "/1", json={"confirm": True})
    assert reply.status_code == 409 and reply.json()["code"] == "dataset_used_by_runs"
    assert reply.json()["params"]["count"] == 7
    assert len(reply.json()["params"]["runs"]) == 5
    assert ", …" in reply.json()["detail"]
    usage = client.get(BASE + "/1/runs").json()  # what the first dialog names
    assert usage == {
        "active": {"runs": [], "count": 0},
        "finished": {"runs": [1, 2, 3, 4, 5], "count": 7},
        "models": {"models": [], "count": 0},
        "exports": {"count": 0},
    }
    assert client.get(BASE + "/9/runs").status_code == 404


def test_the_delete_question_names_the_saved_models_trained_on_the_version(tmp_path):
    """#1826: the models trained on a version stay, and the dialog says which ones."""
    client, state, _ = _setup(tmp_path)
    assert client.post(BASE, json={"seed": 1}).status_code == 200
    runs = RunStore(state.store.dir(1))
    for _ in range(2):
        number = runs.create(RunConfig(dataset=1, model="resnet18", params={"epochs": 2}))["number"]
        runs.update(number, status="done")
    models = ModelStore(state.store.dir(1))
    models.path(1).mkdir(parents=True)
    write_json(models.path(1) / "model.json", {"number": 1, "created": "t", "run": 2})
    usage = client.get(BASE + "/1/runs").json()
    assert usage["models"] == {"models": [1], "count": 1}


def test_the_delete_question_names_a_model_whose_run_was_deleted_since(tmp_path):
    """#1826: a model trained on the version stays in the list of models that keep working without its run."""
    client, state, _ = _setup(tmp_path)
    assert client.post(BASE, json={"seed": 1}).status_code == 200
    models = ModelStore(state.store.dir(1))
    models.path(1).mkdir(parents=True)
    write_json(models.path(1) / "model.json", {"number": 1, "created": "t", "run": 7, "dataset": 1})
    assert client.get(BASE + "/1/runs").json()["models"] == {"models": [1], "count": 1}


def _export(client, number=1, **body):
    """Start an export, wait for its job and return the finished job."""
    started = client.post(f"{BASE}/{number}/export", json={"format": "yolo", **body})
    assert started.status_code == 200, started.text
    job = started.json()
    assert job["kind"] == "dataset_export" and job["params"]["number"] == number
    return wait_for(lambda: _finished(client, job["id"]))


def _finished(client, job_id):
    job = client.get(f"/api/jobs/{job_id}").json()
    return job if job["status"] in ("done", "failed", "cancelled") else None


def test_export_is_a_job_whose_zip_is_downloaded_when_done(tmp_path):
    client, _, _ = _setup(tmp_path)
    client.post(BASE, json={"seed": 1})
    check = client.get(f"{BASE}/1/export/check", params={"format": "yolo"})
    assert check.status_code == 200
    assert check.json()["groups"] == {"train": 21, "val": 6, "test": 3} and check.json()["images"] == 30

    job = _export(client)
    assert job["status"] == "done" and (job["done"], job["total"]) == (30, 30)
    assert job["result"]["images"] == 30 and job["result"]["filename"] == "P-v1-yolo.zip"
    response = client.get(f"{BASE}/1/export/{job['id']}")
    assert response.status_code == 200 and response.headers["content-type"] == "application/zip"
    assert 'filename="P-v1-yolo.zip"' in response.headers["content-disposition"]
    names = zipfile.ZipFile(io.BytesIO(response.content)).namelist()
    assert "data.yaml" in names and sum(n.startswith("images/") for n in names) == 30
    assert sum(n.startswith("labels/") for n in names) == 30
    assert client.get(f"{BASE}/1/export/{job['id']}").status_code == 200  # it can be downloaded again

    labels_only = _export(client, format="coco", images=False)
    content = client.get(f"{BASE}/1/export/{labels_only['id']}").content
    names = zipfile.ZipFile(io.BytesIO(content)).namelist()
    assert sorted(names) == [f"annotations/instances_{p}.json" for p in ("test", "train", "val")]


def test_export_refusals_are_answered_before_any_job_starts(tmp_path):
    client, state, ids = _setup(tmp_path)
    client.post(BASE, json={})
    bad = client.post(f"{BASE}/1/export", json={"format": "voc"})
    assert bad.status_code == 400 and bad.json()["code"] == "export_format_invalid"
    assert client.post(f"{BASE}/9/export", json={"format": "yolo"}).status_code == 404
    assert client.post("/api/projects/9/datasets/1/export", json={"format": "yolo"}).status_code == 404
    state.manifest(1).delete(ids[:2])  # images of the version left the project (a task was deleted, #875)
    gone = client.post(f"{BASE}/1/export", json={"format": "yolo"})
    assert gone.status_code == 400 and gone.json()["code"] == "export_images_missing"
    assert gone.json()["params"] == {"count": 2}
    assert state.jobs.list(1) == []
    assert [v["version"] for v in client.get(BASE).json()["versions"]] == [1]  # the version stays listed


def _export_after_gate(gate, real, *args, **kwargs):
    """``export_version`` that waits for ``gate`` first."""
    gate.wait(10)
    return real(*args, **kwargs)


def test_the_download_exists_only_after_the_job_is_done_and_a_cancelled_export_leaves_no_zip(
    tmp_path, monkeypatch
):
    client, state, _ = _setup(tmp_path)
    client.post(BASE, json={})
    exports = state.settings.workspace / "tmp" / "exports"
    gate = threading.Event()
    monkeypatch.setattr(
        datasets_api, "export_version", partial(_export_after_gate, gate, datasets_api.export_version)
    )
    job = client.post(f"{BASE}/1/export", json={"format": "yolo"}).json()
    wait_for(lambda: client.get(f"/api/jobs/{job['id']}").json()["status"] == "running")
    early = client.get(f"{BASE}/1/export/{job['id']}")
    assert early.status_code == 409 and early.json()["code"] == "export_not_ready"
    client.post(f"/api/jobs/{job['id']}/cancel")
    gate.set()
    assert wait_for(lambda: _finished(client, job["id"]))["status"] == "cancelled"
    assert client.get(f"{BASE}/1/export/{job['id']}").json()["code"] == "export_not_ready"
    assert list(exports.iterdir()) == []
    assert client.get(f"{BASE}/2/export/{job['id']}").json()["code"] == "export_not_found"
    assert client.get(f"{BASE}/1/export/nope").json()["code"] == "export_not_found"


def test_a_removed_zip_is_gone_and_old_zips_are_dropped_when_an_export_starts(tmp_path):
    client, state, _ = _setup(tmp_path)
    client.post(BASE, json={})
    job = _export(client)
    zip_path = state.settings.workspace / "tmp" / "exports" / job["result"]["file"]
    os.utime(zip_path, (0, 0))  # finished long ago
    _export(client, format="coco")
    assert not zip_path.exists()
    gone = client.get(f"{BASE}/1/export/{job['id']}")
    assert gone.status_code == 404 and gone.json()["code"] == "export_gone"


def test_preview_and_version_carry_the_grouping_and_the_leak_report(tmp_path):
    client, _, _ = _setup(tmp_path)
    preview = client.post(
        BASE + "/preview", json={"group_by": "task", "split": {"train": 100, "val": 0, "test": 0}}
    )
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert body["options"]["group_by"] == "task" and body["options"]["balance_map"] is False
    assert body["leaks"]["pairs"] == 0 and "exact" in body["leaks"]["checked"] and body["map_groups"] == 0
    created = client.post(
        BASE, json={"group_by": "task", "split": {"train": 100, "val": 0, "test": 0}}
    ).json()
    assert created["leaks"] == body["leaks"] and created["options"]["group_by"] == "task"


def test_a_version_made_from_another_keeps_its_parts_and_says_where_its_images_came_from(tmp_path):
    client, _, _ = _setup(tmp_path)
    first = client.post(BASE, json={"seed": 3}).json()
    preview = client.post(BASE + "/preview", json={"seed": 5, "base_version": first["version"]})
    assert preview.status_code == 200, preview.text
    inherit = preview.json()["inherit"]
    assert inherit["version"] == first["version"] and inherit["same_test"] and inherit["test_locked"]
    created = client.post(BASE, json={"seed": 5, "base_version": first["version"]}).json()
    assert created["inherit"] == inherit and created["options"]["base_version"] == first["version"]
    kfold = client.post(BASE + "/preview", json={"base_version": first["version"], "kfold": 2})
    assert kfold.status_code == 400 and kfold.json()["code"] == "base_version_mode"
    assert client.post(BASE + "/preview", json={}).json()["inherit"] is None


def test_a_csv_of_groups_is_read_from_text_and_kept_as_pairs_in_the_version(tmp_path):
    client, state, _ = _setup(tmp_path)
    split = {"train": 50, "val": 50, "test": 0}
    body = {"group_by": "csv", "group_csv": "image;group\nghost.png;g", "split": split}
    created = client.post(BASE, json=body)
    assert created.status_code == 200, created.text
    version = created.json()
    # #1775: the summary only counts the pairs; the version file keeps them
    assert "group_csv" not in version["options"] and version["options"]["group_csv_images"] == 1
    assert DatasetStore(state.store.dir(1)).read(version["version"])["options"]["group_csv"] == {
        "ghost.png": "g"
    }
    codes = {w["code"] for w in version["warnings"]}
    assert {"group_csv_unknown", "group_csv_missing"} <= codes and version["leaks"]["groups"]["count"] == 0
    # "group_csv_images" is a summary of the version, not an option
    from_it = {k: v for k, v in version["options"].items() if k != "group_csv_images"}
    from_it["group_csv_version"] = version["version"]
    again = client.post(BASE + "/preview", json=from_it)  # a saved version's pairs are read by the server
    assert again.status_code == 200 and again.json()["options"]["group_csv_images"] == 1
    gone = client.post(BASE + "/preview", json={**from_it, "group_csv_version": 9})
    assert gone.status_code == 404 and gone.json()["code"] == "dataset_not_found"


def test_a_csv_of_groups_is_sent_once_and_named_by_its_token(tmp_path):
    client, _, _ = _setup(tmp_path)
    upload_ = client.post(BASE + "/group-csv", json={"text": "image,group\nghost.png,g\nother.png,h"})
    assert upload_.status_code == 200 and upload_.json()["images"] == 2
    body = {
        "group_by": "csv",
        "group_csv_upload": upload_.json()["token"],
        "split": {"train": 50, "val": 50, "test": 0},
    }
    preview = client.post(BASE + "/preview", json=body)
    assert preview.status_code == 200 and preview.json()["options"]["group_csv_images"] == 2
    expired = client.post(BASE + "/preview", json={**body, "group_csv_upload": "nope"})
    assert expired.status_code == 400 and expired.json()["code"] == "group_csv_expired"
    empty = client.post(BASE + "/group-csv", json={"text": "image,group\n"})
    assert empty.status_code == 400 and empty.json()["code"] == "group_csv_empty"


def test_grouping_errors_carry_their_codes(tmp_path):
    client, _, _ = _setup(tmp_path)
    for body, code in (
        ({"group_by": "task"}, "split_too_few_groups"),  # one task for three parts
        ({"group_by": "cluster"}, "split_no_map"),
        ({"balance_map": True}, "split_no_map"),
        ({"group_by": "x"}, "group_by_mode"),
        ({"group_by": "cluster", "balance_map": True}, "balance_map_with_cluster"),
        ({"group_by": "csv"}, "group_csv_required"),
        ({"group_by": "folder", "folder_level": 11}, "folder_level_range"),
    ):
        reply = client.post(BASE + "/preview", json=body)
        assert reply.status_code == 400 and reply.json()["code"] == code, (body, reply.text)


def _two_tasks(tmp_path):
    """A project with a version built from task 1 only, and a second task (not in the version)."""
    client, state, _ = _setup(tmp_path)
    extra = [make_image(tmp_path / "more" / f"{k}.png", seed=100 + k, fmt="PNG") for k in range(6)]
    assert upload(client, 1, extra).status_code == 200
    assert client.post(BASE, json={"seed": 1, "tasks": [1]}).status_code == 200
    return client, state


def test_deleting_a_task_used_by_a_version_is_refused_and_lists_it(tmp_path):
    """#875: the 409 names the version and its affected images, and nothing is deleted."""
    client, state = _two_tasks(tmp_path)
    reply = client.request("DELETE", "/api/projects/1/tasks/1", json={"confirm": True})
    assert reply.status_code == 409 and reply.json()["code"] == "task_used_by_versions"
    params = reply.json()["params"]
    assert (
        params["versions"] == [1]
        and params["images"] == 30
        and params["details"] == [{"version": 1, "images": 30}]
    )
    assert params["runs"] == [] and params["models"] == []
    assert len(client.get(BASE).json()["versions"]) == 1
    assert len(state.manifest(1).all()) == 36


def test_the_delete_impact_of_a_task_names_its_versions_runs_and_models_before_asking(tmp_path):
    """#1826: the question reads what the deletion takes, so the person confirms once."""
    client, state = _two_tasks(tmp_path)
    runs = RunStore(state.store.dir(1))
    runs.create(RunConfig(dataset=1, model="resnet18", params={"epochs": 2}, metric="accuracy"))
    runs.update(1, status="done")
    model = state.store.dir(1) / "models" / "m1"
    model.mkdir(parents=True)
    config = '{"number": 1, "run": 9, "dataset": 1}'  # its run is gone
    (model / "model.json").write_text(config, encoding="utf-8")
    used = client.get("/api/projects/1/tasks/1/delete-impact").json()
    assert used["versions"] == [1] and used["images"] == 30 and used["runs"] == [1] and used["models"] == [1]
    assert client.get("/api/projects/1/tasks/2/delete-impact").json()["versions"] == []
    assert client.get("/api/projects/1/tasks/9/delete-impact").status_code == 404
    assert len(state.manifest(1).all()) == 36  # asking deletes nothing


def test_a_task_that_no_version_uses_is_deleted_as_before(tmp_path):
    client, state = _two_tasks(tmp_path)
    reply = client.request("DELETE", "/api/projects/1/tasks/2", json={"confirm": True})
    assert reply.status_code == 200 and reply.json() == {"deleted": 6}
    assert len(client.get(BASE).json()["versions"]) == 1


def test_a_task_is_deleted_with_its_versions_and_their_runs_and_models_stay(tmp_path):
    client, state = _two_tasks(tmp_path)
    runs = RunStore(state.store.dir(1))
    runs.create(RunConfig(dataset=1, model="resnet18", params={"epochs": 2}, metric="accuracy"))
    runs.update(1, status="done")
    model = state.store.dir(1) / "models" / "m1"
    model.mkdir(parents=True)
    (model / "model.json").write_text('{"number": 1, "run": 1}', encoding="utf-8")
    refused = client.request("DELETE", "/api/projects/1/tasks/1", json={"confirm": True}).json()["params"]
    assert refused["runs"] == [1] and refused["models"] == [1]
    reply = client.request(
        "DELETE", "/api/projects/1/tasks/1", json={"confirm": True, "delete_versions": True}
    )
    assert reply.status_code == 200 and reply.json() == {"deleted": 30}
    assert client.get(BASE).json()["versions"] == []
    assert [r["number"] for r in runs.list()] == [1] and (model / "model.json").exists()


def test_a_task_whose_version_has_an_unfinished_run_cannot_be_deleted(tmp_path):
    client, state = _two_tasks(tmp_path)
    RunStore(state.store.dir(1)).create(
        RunConfig(dataset=1, model="resnet18", params={"epochs": 2}, metric="accuracy")
    )
    reply = client.request(
        "DELETE", "/api/projects/1/tasks/1", json={"confirm": True, "delete_versions": True}
    )
    assert reply.status_code == 409 and reply.json()["code"] == "dataset_in_use"
    assert len(client.get(BASE).json()["versions"]) == 1 and len(state.manifest(1).all()) == 36


def test_a_preview_given_up_by_the_screen_stops_with_its_own_code(tmp_path):
    """The split behind a preview stops when the request is gone (#1951); its answer names why."""
    client, state, _ = _setup(tmp_path, n=8)
    with pytest.raises(ApiError) as stopped:
        datasets_api._preview(state, 1, datasets_api.DatasetBody(), lambda: True)
    assert (stopped.value.status_code, stopped.value.code) == (409, "preview_stopped")
    assert datasets_api._preview(state, 1, datasets_api.DatasetBody(), lambda: False)["sizes"]


def test_data_split_needs_values(regression):
    client, _ = regression
    answer = client.post("/api/projects/1/datasets", json={})
    assert answer.status_code == 400 and answer.json()["code"] == "nothing_to_split"  # no value yet


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/projects/1/datasets"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422


def test_4534_a_version_being_exported_is_not_deleted(tmp_path, monkeypatch):
    client, state, _ = _setup(tmp_path)
    assert client.post(BASE, json={"seed": 1}).status_code == 200
    export = Job("j1", 1, datasets_api.EXPORT_KIND, status="running", params={"number": 1, "format": "yolo"})
    other = Job("j2", 1, datasets_api.EXPORT_KIND, status="running", params={"number": 2, "format": "yolo"})
    monkeypatch.setattr(state.jobs, "active", lambda project_id: [export, other])
    assert client.get(BASE + "/1/runs").json()["exports"] == {"count": 1}  # said before the dialog (#4570)
    reply = client.request("DELETE", BASE + "/1", json={"confirm": True})
    assert reply.status_code == 409 and reply.json()["code"] == "dataset_exporting"
    assert client.get(BASE + "/1").status_code == 200
    monkeypatch.setattr(state.jobs, "active", lambda project_id: [other])
    assert client.get(BASE + "/1/runs").json()["exports"] == {"count": 0}
    assert client.request("DELETE", BASE + "/1", json={"confirm": True}).status_code == 200
