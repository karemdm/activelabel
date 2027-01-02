"""Tests of the images endpoints (``activelabel.web.api.data.images``)."""

import io
import json
import threading
import zipfile
from functools import partialmethod
from pathlib import Path

from api_client import create_project, make_client, upload, wait_job
from sample_images import make_corrupt, make_image

from activelabel.images import ingest
from activelabel.images.manifest import Manifest
from activelabel.images.tags import load_tags, set_tags
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.core.api_common import ID_LIST_MAX


def setup_project(tmp_path, task="detection"):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": task})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    return client, state


def test_missing_original_file_is_404_on_file_and_thumb(tmp_path):
    client, state = setup_project(tmp_path)
    manifest = state.manifest(1)
    record = manifest.all()[0]
    manifest.file_path(record).unlink()
    for route in ("file", "thumb"):
        r = client.get(f"/api/projects/1/images/{record.id}/{route}")
        assert r.status_code == 404
        assert r.json()["code"] == "image_file_missing" and r.json()["params"] == {"name": record.name}


def test_a_stored_file_outside_the_project_is_not_served_nor_deleted(tmp_path):
    """An image list from an old import of a package (#1657): its outside file is neither read nor removed."""
    client, state = setup_project(tmp_path)
    outside = tmp_path / "outside.txt"
    outside.write_text("SECRET")
    manifest = state.manifest(1)
    items = json.loads(manifest.path.read_text())
    items[0]["file"] = str(outside)
    manifest.path.write_text(json.dumps(items))
    image_id = items[0]["id"]
    for route in ("file", "thumb"):
        r = client.get(f"/api/projects/1/images/{image_id}/{route}")
        assert r.status_code == 404 and r.json()["code"] == "image_file_missing"
    r = client.post("/api/projects/1/images/delete", json={"ids": [image_id], "confirm": True})
    assert r.status_code == 200 and r.json()["deleted"] == 1
    assert outside.read_text() == "SECRET"


def test_unreadable_original_file_is_422_on_thumb(tmp_path):
    client, state = setup_project(tmp_path)
    manifest = state.manifest(1)
    record = manifest.all()[0]
    manifest.file_path(record).write_bytes(b"not an image")
    r = client.get(f"/api/projects/1/images/{record.id}/thumb")
    assert r.status_code == 422 and r.json()["code"] == "image_file_unreadable"


def test_images_upload_list_exclude_delete(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)]
    paths.append(make_corrupt(tmp_path / "in/bad.jpg"))
    report = upload(client, 1, paths, ["a/0.png", "a/1.png", "2.png", "bad.jpg"]).json()
    assert report["added"] == 3
    assert [r["reason"] for r in report["rejected"]] == ["corrupt"]
    assert upload(client, 1, paths[:1]).json()["duplicates"] == ["0.png"]
    page = client.get("/api/projects/1/images", params={"limit": 2}).json()
    assert page["total"] == 3 and len(page["items"]) == 2 and "file" not in page["items"][0]
    first = page["items"][0]["id"]
    assert client.get(f"/api/projects/1/images/{first}/thumb").headers["content-type"] == "image/jpeg"
    assert client.get(f"/api/projects/1/images/{first}/file").status_code == 200
    assert client.get("/api/projects/1/images/nope/thumb").status_code == 404
    assert client.post(
        "/api/projects/1/images/exclude", json={"ids": [first], "reason": "blurry"}
    ).json() == {"changed": 1, "ids": [first]}
    again = client.post("/api/projects/1/images/exclude", json={"ids": [first], "reason": "blurry"})
    assert again.json() == {"changed": 0, "ids": []}  # an undo restores only what this call excluded
    assert client.get("/api/projects/1/images", params={"status": "excluded"}).json()["total"] == 1
    assert client.get("/api/projects/1").json()["counts"]["excluded"] == 1
    assert client.post("/api/projects/1/images/restore", json={"ids": [first]}).json() == {"changed": 1}
    assert client.post("/api/projects/1/images/delete", json={"ids": [first]}).status_code == 400
    assert client.post("/api/projects/1/images/delete", json={"ids": [first], "confirm": True}).json() == {
        "deleted": 1
    }
    assert client.get("/api/projects/1").json()["counts"]["images"] == 2


def test_deleting_an_image_removes_its_tags(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    first, second = (item["id"] for item in client.get("/api/projects/1/images").json()["items"])
    folder = state.store.dir(1)
    set_tags(folder, {first: ["check"], second: ["blurry"]})
    reply = client.post("/api/projects/1/images/delete", json={"ids": [first], "confirm": True})
    assert reply.json() == {"deleted": 1}
    assert load_tags(folder) == {second: ["blurry"]}


def test_the_delete_impact_names_the_versions_that_hold_the_images(tmp_path):
    """#1826: the question before "Delete permanently" names the versions the images leave incomplete."""
    client, state = setup_project(tmp_path, task="classification")
    ids = [item["id"] for item in client.get("/api/projects/1/images").json()["items"]]
    first, second = ids
    labels = {first: [Label("a")], second: [Label("a")]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["a"], labels, {}))
    free = client.post("/api/projects/1/images/delete-impact", json={"ids": [first]}).json()
    assert free["versions"] == [] and free["images"] == 0
    made = client.post("/api/projects/1/datasets", json={"allow_empty": True})
    assert made.status_code == 200, made.text
    held = client.post("/api/projects/1/images/delete-impact", json={"ids": [first, second]}).json()
    assert held["versions"] == [1] and held["images"] == 2
    assert held["details"] == [{"version": 1, "images": 2}]
    assert client.post("/api/projects/9/images/delete-impact", json={"ids": [first]}).status_code == 404
    assert client.get("/api/projects/1/images").json()["total"] == 2  # asking deletes nothing


def test_folder_import_is_a_job(tmp_path):
    root = tmp_path / "data"
    make_image(root / "set/a.png")
    client, _ = make_client(tmp_path, import_root=root)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    job = client.post("/api/projects/1/images/folder", json={"path": str(root / "set")}).json()
    done = wait_job(client, 1, job["id"])
    assert done["status"] == "done" and done["result"]["added"] == 1
    outside = client.post("/api/projects/1/images/folder", json={"path": str(tmp_path)})
    assert outside.status_code == 400 and "import root" in outside.json()["detail"]  # at once, no job
    missing = client.post("/api/projects/1/images/folder", json={"path": str(root / "nope")})
    assert missing.status_code == 400 and "Not a folder" in missing.json()["detail"]
    assert len(client.get("/api/projects/1/jobs").json()) == 1


def test_the_folders_to_browse_are_only_those_inside_the_root(tmp_path):
    root = tmp_path / "data"
    make_image(root / "set/a.png")
    (root / "set/inner").mkdir()
    client, _ = make_client(tmp_path, import_root=root)
    top = client.get("/api/import-folders").json()
    assert top["enabled"] and top["root"] == str(root.resolve()) and top["parent"] is None
    assert [f["name"] for f in top["folders"]] == ["set"]
    inner = client.get("/api/import-folders", params={"path": top["folders"][0]["path"]}).json()
    assert [f["name"] for f in inner["folders"]] == ["inner"] and inner["parent"] == top["path"]
    for path in (str(tmp_path), str(root / "set" / ".." / ".."), str(root / "set" / "a.png")):
        refused = client.get("/api/import-folders", params={"path": path})
        assert refused.status_code == 400 and refused.json()["code"].startswith("import_")


def test_the_folders_to_browse_say_import_by_path_is_off_without_a_root(tmp_path):
    client, _ = make_client(tmp_path)
    answer = client.get("/api/import-folders")
    assert answer.status_code == 200 and answer.json()["enabled"] is False and answer.json()["folders"] == []


def test_folder_import_takes_the_name_and_the_images_per_job(tmp_path):
    root = tmp_path / "data"
    for index in range(3):
        make_image(root / f"set/{index}.png", seed=index)
    client, _ = make_client(tmp_path, import_root=root)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    body = {"path": str(root / "set"), "name": " Street ", "job_size": 2}
    done = wait_job(client, 1, client.post("/api/projects/1/images/folder", json=body).json()["id"])
    assert done["status"] == "done" and done["result"]["added"] == 3
    task = next(
        t for t in client.get("/api/projects/1/tasks").json()["tasks"] if t["id"] == done["result"]["task"]
    )
    assert task["name"] == "Street" and task["job_size"] == 2


def _refuse_locked_file(path, real, *args, **kwargs):
    """``Path.open`` that refuses a file called ``locked.png``, as one held by another program does."""
    if path.name == "locked.png":
        raise PermissionError(13, "in use", str(path))
    return real(path, *args, **kwargs)


def test_folder_import_with_a_file_it_cannot_open_still_makes_the_task_of_its_name(tmp_path, monkeypatch):
    """The file is refused in the report and the task holds the images read (#4377)."""
    root = tmp_path / "data"
    for seed, name in enumerate(("a", "locked", "b")):
        make_image(root / f"set/{name}.png", seed=seed)
    client, _ = make_client(tmp_path, import_root=root)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    monkeypatch.setattr(Path, "open", partialmethod(_refuse_locked_file, Path.open))
    body = {"path": str(root / "set"), "name": "Street"}
    done = wait_job(client, 1, client.post("/api/projects/1/images/folder", json=body).json()["id"])
    assert done["status"] == "done" and done["result"]["added"] == 2
    assert done["result"]["rejected"] == [{"name": "locked.png", "reason": "unreadable"}]
    tasks = client.get("/api/projects/1/tasks").json()["tasks"]
    task = next(t for t in tasks if t["id"] == done["result"]["task"])
    assert task["name"] == "Street"


def test_folder_import_refuses_a_taken_name_or_a_wrong_job_size_before_queuing(tmp_path):
    root = tmp_path / "data"
    make_image(root / "set/a.png")
    client, _ = make_client(tmp_path, import_root=root)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    taken = client.post("/api/projects/1/images/folder", json={"path": str(root / "set"), "name": "set"})
    assert taken.status_code == 200  # nothing called "set" yet
    wait_job(client, 1, taken.json()["id"])
    again = client.post("/api/projects/1/images/folder", json={"path": str(root / "set"), "name": "SET"})
    assert again.status_code == 409 and again.json()["code"] == "task_name_taken"
    wrong = client.post("/api/projects/1/images/folder", json={"path": str(root / "set"), "job_size": 0})
    assert wrong.status_code == 400 and wrong.json()["code"] == "job_size_invalid"
    assert len(client.get("/api/projects/1/jobs").json()) == 1


def test_folder_import_asked_twice_queues_one_job(tmp_path, monkeypatch):
    root = tmp_path / "data"
    make_image(root / "set/a.png")
    client, _ = make_client(tmp_path, import_root=root)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    release = threading.Event()
    real = ingest.ingest_folder
    monkeypatch.setattr(
        "activelabel.web.api.data.images.ingest_folder",
        lambda *args: release.wait(10) and real(*args),
    )
    body = {"path": str(root / "set")}
    first = client.post("/api/projects/1/images/folder", json=body).json()
    second = client.post("/api/projects/1/images/folder", json=body).json()  # a double click
    release.set()
    assert second["id"] == first["id"]
    assert wait_job(client, 1, first["id"])["result"]["added"] == 1
    assert len(client.get("/api/projects/1/jobs").json()) == 1


def test_webp_is_served_with_its_own_type(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    assert upload(client, 1, [make_image(tmp_path / "in/a.webp", fmt="WEBP")]).json()["added"] == 1
    image_id = client.get("/api/projects/1/images").json()["items"][0]["id"]
    assert client.get(f"/api/projects/1/images/{image_id}/file").headers["content-type"] == "image/webp"


def test_folder_import_off_without_root(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    response = client.post("/api/projects/1/images/folder", json={"path": str(tmp_path)})
    assert response.status_code == 400 and "ACTIVELABEL_IMPORT_ROOT" in response.json()["detail"]
    assert response.json()["code"] == "import_path_off"


def _filtered_project(tmp_path):
    """Four detection images: a cat (tiny), a cat and a dog (large), a dog (large), nothing."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat", "dog", "bird"]})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(4)]
    assert upload(client, 1, paths).json()["added"] == 4
    a, b, c, d = (r.id for r in state.manifest(1).all())
    labels = {
        a: [Label("cat", bbox=[0, 0, 0.05, 0.05])],
        b: [Label("cat", bbox=[0, 0, 0.6, 0.6]), Label("dog", bbox=[0, 0, 0.7, 0.7])],
        c: [Label("dog", bbox=[0, 0, 0.8, 0.8])],
    }
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["cat", "dog", "bird"], labels, {}))
    return client, (a, b, c, d)


def _ids(client, **params):
    return {i["id"] for i in client.get("/api/projects/1/images", params=params).json()["items"]}


def _order(client, sort, field="id"):
    return [i[field] for i in client.get("/api/projects/1/images", params={"sort": sort}).json()["items"]]


def test_a_file_named_only_by_its_extension_is_rejected_with_a_code(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    path = make_image(tmp_path / "in/x.png", seed=1)
    report = upload(client, 1, [path], [".png"]).json()
    assert report["added"] == 0 and report["rejected"] == [{"name": ".png", "reason": "invalid_name"}]


def test_a_misspelled_query_parameter_is_a_422_on_the_lists(tmp_path):
    client, _ = setup_project(tmp_path)
    for path in ("images", "runs", "tasks"):
        ok = client.get(f"/api/projects/1/{path}", params={"limit": 1})
        assert ok.status_code == 200, path
        bad = client.get(f"/api/projects/1/{path}", params={"class": "a", "limit": 1})
        assert bad.status_code == 422, path
        body = bad.json()
        assert body["code"] == "validation_error" and "class" in body["detail"], path
        assert body["params"]["errors"][0]["loc"] == ["query", "class"]
    assert client.get("/api/projects/1/images", params={"classes": "a", "q": "x"}).status_code == 422
    assert client.get("/api/projects/1/images", params={"classes": "a", "name": "x"}).status_code == 200


def test_delete_ignores_ids_of_other_projects(tmp_path):
    client, state = make_client(tmp_path)
    one, two = create_project(client, "A"), create_project(client, "B")
    upload(client, two, [make_image(tmp_path / "x.jpg", seed=3, fmt="JPEG")])
    victim = Manifest(state.store.dir(two)).all()[0]
    thumb = state.store.dir(two) / "thumbs" / f"{victim.id}.jpg"
    assert client.get(f"/api/projects/{two}/images/{victim.id}/thumb").status_code == 200
    assert thumb.exists()
    sneaky = [f"../../{two}/thumbs/{victim.id}", f"../../{two}/images/{victim.id}"]
    response = client.post(f"/api/projects/{one}/images/delete", json={"ids": sneaky, "confirm": True})
    assert response.json() == {"deleted": 0}
    assert thumb.exists() and Manifest(state.store.dir(two)).file_path(victim).exists()
    too_long = client.post(f"/api/projects/{one}/images/exclude", json={"ids": [], "reason": "x" * 501})
    assert too_long.status_code == 422


def test_a_damaged_zip_entry_is_rejected_not_a_500(tmp_path):
    client, _ = make_client(tmp_path)
    pid = create_project(client, "A")
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("good.png", make_image(tmp_path / "g.png", seed=2, fmt="PNG").read_bytes())
        archive.writestr("bad.png", make_image(tmp_path / "b.png", seed=4, fmt="PNG").read_bytes() * 3)
    data = bytearray(buffer.getvalue())
    info = zipfile.ZipFile(io.BytesIO(bytes(data))).getinfo("bad.png")
    start = info.header_offset + 30 + len(info.filename) + len(info.extra)
    for k in range(start + 20, start + 60):  # scramble the compressed bytes of one entry
        data[k] ^= 0x5A
    response = client.post(f"/api/projects/{pid}/images", files=[("files", ("pics.zip", bytes(data)))])
    assert response.status_code == 200, response.text
    report = response.json()
    assert report["added"] == 1 and [r["reason"] for r in report["rejected"]] == ["corrupt"]


def test_keep_one_in_counts_then_excludes_the_other_frames_which_can_be_restored(tmp_path):
    """#4295: Keep 1 in N of the frames of a video: counted, then excluded (reversible).

    An image that is not a frame, and a frame already excluded, are left as they are.
    """
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(12)]
    assert upload(client, 1, paths).json()["added"] == 12
    manifest = state.manifest(1)
    records = manifest.load()
    ordered = sorted(records.values(), key=lambda r: r.name)
    for number, record in enumerate(ordered[:10]):
        record.video, record.frame, record.time = "v1", (9 - number) * 10, (9 - number) / 3
    manifest.save(records)
    frames = [r.id for r in ordered[:10]]
    photo, excluded = ordered[10].id, ordered[11].id
    client.post("/api/projects/1/images/exclude", json={"ids": [excluded], "reason": "manual"})
    url = "/api/projects/1/images/keep-one-in"
    body = {"ids": [*frames, photo, excluded], "every": 3}
    counted = client.post(url, json=body).json()
    assert counted == {"videos": 1, "frames": 10, "kept": 4, "left_out": 6, "changed": 0, "ids": []}
    assert len(manifest.active()) == 11  # counting changes nothing
    done = client.post(url, json={**body, "apply": True}).json()
    assert done["changed"] == 6 and len(done["ids"]) == 6
    kept = sorted(r.frame for r in manifest.active() if r.video)
    assert kept == [0, 30, 60, 90] and manifest.load()[photo].status == "active"
    assert {manifest.load()[i].excluded_reason for i in done["ids"]} == {"video_thin"}
    assert manifest.load()[excluded].excluded_reason == "manual"
    assert client.post("/api/projects/1/images/restore", json={"ids": done["ids"]}).json() == {"changed": 6}
    assert client.post(url, json={**body, "every": 1}).status_code == 422
    assert client.post(url, json={**body, "every": 101}).status_code == 422


def test_deleting_an_empty_list_deletes_nothing(tmp_path):
    """An empty list deletes no image (#4530)."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    assert upload(client, 1, [make_image(tmp_path / "a.png")]).status_code == 200
    emptied = client.post("/api/projects/1/images/delete", json={"ids": [], "confirm": True})
    assert emptied.json() == {"deleted": 0}
    assert len(state.manifest(1).active()) == 1
    assert client.post("/api/projects/9/images/delete", json={"ids": [], "confirm": True}).status_code == 404


def test_a_list_of_ids_longer_than_one_hundred_thousand_is_taken_up_to_the_shared_limit(tmp_path):
    """Over 100 000 ids (Select all of a large filter) pass; past ID_LIST_MAX is refused (#4533)."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    url = "/api/projects/1/images/delete-impact"
    many = [f"i{k}" for k in range(100_001)]
    assert client.post(url, json={"ids": many}).status_code == 200
    assert client.post(url, json={"ids": many + ["x"] * (ID_LIST_MAX - len(many) + 1)}).status_code == 422
