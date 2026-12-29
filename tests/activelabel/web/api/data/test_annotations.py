"""Tests of the annotation import endpoints (``activelabel.web.api.data.annotations``)."""

import io
import json
import os
import time
import zipfile
from functools import partial

import pytest
from api_client import create_project, make_client, upload
from fastapi.testclient import TestClient
from sample_images import make_image

from activelabel.annotations import cleanup_staging, load_staged
from activelabel.annotations.staging import STAGING
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.core.app import create_app
from activelabel.workspace.tasks_store import TaskStore


def _save_labels(state, labels):
    ids = [r.id for r in state.manifest(1).all()]
    images = {ids[0]: labels[0], ids[1]: labels[1]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["car", "dog"], images, {}))


def setup_project(tmp_path, task="detection"):
    client, state = make_client(tmp_path)
    state.store.create("P", "", task)
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    return client, state


def coco(names, task_segmentation=False):
    images = [{"id": i + 1, "file_name": n, "width": 64, "height": 48} for i, n in enumerate(names)]
    annotation = {"id": 1, "image_id": 1, "category_id": 1, "bbox": [4, 4, 20, 10], "iscrowd": 0, "area": 200}
    if task_segmentation:
        annotation["segmentation"] = [[4, 4, 24, 4, 24, 14, 4, 14]]
    return json.dumps(
        {"images": images, "annotations": [annotation], "categories": [{"id": 1, "name": "cat"}]}
    )


def staged(state):
    folder = state.store.dir(1) / "staging"
    return sorted(p.name for p in folder.iterdir() if p.is_dir()) if folder.exists() else []


def coco_with(names, annotations):
    images = [{"id": i + 1, "file_name": n, "width": 100, "height": 100} for i, n in enumerate(names)]
    categories = [{"id": 1, "name": "cat"}]
    return json.dumps({"images": images, "annotations": annotations, "categories": categories})


def coco_all(names):
    images = [{"id": i + 1, "file_name": n, "width": 64, "height": 48} for i, n in enumerate(names)]
    annotations = [
        {"id": i + 1, "image_id": i + 1, "category_id": 1, "bbox": [4, 4, 20, 10], "iscrowd": 0, "area": 200}
        for i in range(len(names))
    ]
    categories = [{"id": 1, "name": "cat"}]
    return json.dumps({"images": images, "annotations": annotations, "categories": categories})


def new_project(tmp_path, task="classification", classes=()):
    client, state = make_client(tmp_path)
    state.store.create("P", "", task, list(classes))
    return client, state


def send_zip(client, content, name="set.zip"):
    response = client.post("/api/projects/1/images", files=[("files", (name, content))])
    assert response.status_code == 200, response.text
    return response.json()


def zip_of(tmp_path, names):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for seed, name in enumerate(names):
            archive.writestr(name, b"" if name.endswith("/") else png(tmp_path, seed))
    return buffer.getvalue()


def png(tmp_path, seed):
    """Bytes of a small image; ``seed`` makes each one different (equal images would be duplicates)."""
    path = make_image(tmp_path / f"src/{seed}.png", seed=seed)
    return path.read_bytes()


def test_the_annotations_summary_counts_the_values_of_each_attribute(tmp_path):
    """#702: ``attribute_counts`` has the defaults counted and only the labels of the attribute's classes."""
    client, state = make_client(tmp_path)
    attributes = [
        {"name": "color", "type": "choice", "options": ["red", "blue"], "classes": ["car"]},
        {"name": "parked", "type": "bool"},
    ]
    client.post(
        "/api/projects",
        json={"name": "Cars", "task": "detection", "classes": ["car", "dog"], "attributes": attributes},
    )
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    box = [0.1, 0.1, 0.3, 0.3]
    _save_labels(
        state,
        [
            [Label("car", bbox=box, attributes={"color": "blue", "parked": True}), Label("car", bbox=box)],
            [Label("dog", bbox=box, attributes={"parked": True})],
        ],
    )
    counts = client.get("/api/projects/1/annotations").json()["attribute_counts"]
    assert counts == {"color": {"red": 1, "blue": 1}, "parked": {"true": 2, "false": 1}}


def test_a_project_without_attributes_has_empty_attribute_counts(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cars", "task": "detection", "classes": ["car", "dog"]})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    _save_labels(state, [[Label("car", bbox=[0.1, 0.1, 0.3, 0.3])], []])
    assert client.get("/api/projects/1/annotations").json()["attribute_counts"] == {}


def test_annotations_check_and_import(tmp_path):
    client, _ = setup_project(tmp_path)
    assert client.get("/api/projects/1/annotations").json() == {"loaded": False}
    files = [("files", ("instances.json", coco(["0.png", "1.png"]).encode()))]
    report = client.post("/api/projects/1/annotations", files=files).json()
    assert report["format"] == "coco" and report["task_matches"] and "import" in report["options"]
    summary = client.post(f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import"})
    assert summary.status_code == 200, summary.text
    loaded = client.get("/api/projects/1/annotations").json()
    assert loaded["loaded"] and loaded["labels_per_class"] == {"cat": 1} and loaded["task_matches"]
    project = client.get("/api/projects/1").json()
    assert project["steps"]["annotations"] == "loaded" and project["classes"] == ["cat"]


def test_an_import_of_annotations_is_on_the_activity_and_a_discard_is_not(tmp_path):
    client, _ = setup_project(tmp_path)
    files = [("files", ("instances.json", coco(["0.png", "1.png"]).encode()))]
    report = client.post("/api/projects/1/annotations", files=files).json()
    client.post(
        f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import", "mode": "replace"}
    )
    kept = client.post("/api/projects/1/annotations", files=files).json()
    client.post(f"/api/projects/1/annotations/{kept['token']}/apply", json={"action": "discard"})
    jobs = client.get("/api/projects/1/jobs").json()
    assert [(j["kind"], j["status"], j["params"]) for j in jobs] == [
        ("annotations_import", "done", {"format": "coco", "mode": "replace"})
    ]
    assert jobs[0]["result"]["labels_imported"] == 1 and jobs[0]["finished"]
    events = client.get("/api/activity/history?project=1&type=import").json()["items"]
    assert [e["kind"] for e in events] == ["annotations_import"]


def test_annotations_task_mismatch_offers_choices(tmp_path):
    client, _ = setup_project(tmp_path, task="classification")
    files = [("files", ("instances.json", coco(["0.png"], task_segmentation=True).encode()))]
    report = client.post("/api/projects/1/annotations", files=files).json()
    assert not report["task_matches"]
    assert "import" not in report["options"] and "change_task_and_import" in report["options"]
    bad = client.post(f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import"})
    assert bad.status_code == 400 and bad.json()["code"] == "annotation_action_not_possible"
    assert (
        bad.json()["params"]["action"] == "import"
        and "change_task_and_import" in bad.json()["params"]["options"]
    )
    ok = client.post(
        f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "change_task_and_import"}
    )
    assert ok.status_code == 200, ok.text
    assert client.get("/api/projects/1").json()["task"] == "segmentation"


def test_unknown_annotation_format(tmp_path):
    client, _ = setup_project(tmp_path)
    response = client.post("/api/projects/1/annotations", files=[("files", ("notes.txt", b"hello"))])
    assert response.status_code == 400 and "not recognized" in response.json()["detail"]


def test_files_that_cannot_be_imported_are_not_kept_aside(tmp_path):
    client, state = setup_project(tmp_path)
    nothing = [("files", ("instances.json", coco(["nope1.png", "nope2.png"]).encode()))]  # matches no image
    report = client.post("/api/projects/1/annotations", files=nothing).json()
    assert report["options"] == ["discard"] and staged(state) == []
    assert (
        client.post(
            f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "discard"}
        ).status_code
        == 200
    )
    good = [("files", ("instances.json", coco(["0.png", "1.png"]).encode()))]
    kept = client.post("/api/projects/1/annotations", files=good).json()
    assert staged(state) == [kept["token"]]


def test_the_report_is_kept_until_the_files_are_applied_or_discarded(tmp_path):
    client, state = setup_project(tmp_path)
    assert client.get("/api/projects/1/annotations/pending").json() == {"report": None}
    good = [("files", ("instances.json", coco(["0.png", "1.png"]).encode()))]
    report = client.post("/api/projects/1/annotations", files=good).json()
    assert client.get("/api/projects/1/annotations/pending").json() == {"report": report}  # as after a reload
    assert [p.name for p in load_staged(state.store.dir(1), report["token"])] == ["instances.json"]
    assert client.delete(f"/api/projects/1/annotations/{report['token']}").status_code == 200
    assert client.get("/api/projects/1/annotations/pending").json() == {"report": None}
    again = client.post("/api/projects/1/annotations", files=good).json()
    assert client.get("/api/projects/1/annotations/pending").json()["report"]["token"] == again["token"]
    done = client.post(f"/api/projects/1/annotations/{again['token']}/apply", json={"action": "import"})
    assert done.status_code == 200
    assert client.get("/api/projects/1/annotations/pending").json() == {"report": None}


def test_the_pending_report_recomputes_has_annotations_when_it_is_read(tmp_path):
    client, state = setup_project(tmp_path)
    good = [("files", ("instances.json", coco(["0.png", "1.png"]).encode()))]
    report = client.post("/api/projects/1/annotations", files=good).json()
    assert report["has_annotations"] is False
    first = state.manifest(1).all()[0].id
    labels = {first: [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]}
    saved = AnnotationSet(Task.DETECTION, ["cat"], labels, {})
    save_annotations(state.store.dir(1), saved)  # annotations arrive after the check
    pending = client.get("/api/projects/1/annotations/pending").json()["report"]
    assert pending["has_annotations"] is True and pending["token"] == report["token"]


def test_old_staging_is_cleaned_at_the_next_check_and_at_start(tmp_path):
    client, state = setup_project(tmp_path)
    good = [("files", ("instances.json", coco(["0.png", "1.png"]).encode()))]
    old = client.post("/api/projects/1/annotations", files=good).json()["token"]
    client.post("/api/projects/1/annotations", files=good)
    assert len(staged(state)) == 2
    folder = state.store.dir(1) / "staging"
    long_ago = time.time() - 25 * 3600
    os.utime(folder / old, (long_ago, long_ago))
    cleanup_staging(state.store.dir(1))
    assert old not in staged(state) and len(staged(state)) == 1


def test_ground_truth_class_names_follow_the_project_classes(tmp_path):
    client, _ = setup_project(tmp_path)
    files = [("files", ("instances.json", coco(["0.png", "1.png"]).encode()))]
    token = client.post("/api/projects/1/annotations", files=files).json()["token"]
    client.post(f"/api/projects/1/annotations/{token}/apply", json={"action": "import"})
    assert client.get("/api/projects/1/annotations").json()["class_names"] == ["cat"]
    client.patch("/api/projects/1", json={"classes": ["cat", "dog"]})
    assert client.get("/api/projects/1/annotations").json()["class_names"] == ["cat", "dog"]
    client.patch("/api/projects/1", json={"classes": ["dog"], "classes_action": "remove_annotations"})
    assert client.get("/api/projects/1/annotations").json()["class_names"] == ["dog"]


def test_a_cut_off_json_is_reported_as_unreadable_not_as_unknown_format(tmp_path):
    client, state = setup_project(tmp_path)
    cut = coco(["0.png", "1.png"])[:40].encode()
    response = client.post("/api/projects/1/annotations", files=[("files", ("instances.json", cut))])
    body = response.json()
    assert response.status_code == 400 and body["code"] == "annotation_not_json"
    assert (
        body["params"]["file"] == "instances.json"
        and body["params"]["line"] == 1
        and body["params"]["column"] > 0
    )
    assert "instances.json" in body["detail"] and staged(state) == []
    bad_xml = client.post("/api/projects/1/annotations", files=[("files", ("a.xml", b"not xml at all"))])
    assert bad_xml.json()["code"] == "annotation_not_xml" and bad_xml.json()["params"]["file"] == "a.xml"
    not_text = client.post("/api/projects/1/annotations", files=[("files", ("b.json", b"\xff\xfe\x00bad"))])
    assert not_text.json()["code"] == "annotation_not_text" and not_text.json()["params"] == {
        "file": "b.json"
    }
    mixed = client.post(
        "/api/projects/1/annotations",
        files=[
            ("files", ("instances.json", coco(["0.png"]).encode())),
            ("files", ("a.txt", b"0 0.5 0.5 0.2 0.2\n")),
        ],
    )
    assert mixed.status_code == 400 and mixed.json()["code"] == "annotation_formats_mixed"
    assert mixed.json()["params"] == {"formats": "coco, yolo"}
    other = client.post("/api/projects/1/annotations", files=[("files", ("x.json", b'{"a": 1}'))])
    assert other.json()["code"] == "annotation_format_unknown"
    old = b'[{"id": 1, "data": {"image": "/data/upload/1/a-0.png"}, "annotations": [{"result": []}]}]'
    r = client.post("/api/projects/1/annotations", files=[("files", ("export.json", old))])
    assert r.status_code == 400 and r.json()["code"] == "annotation_format_unknown"
    assert "Label Studio" not in r.json()["detail"] and staged(state) == []


def test_a_segmentation_import_keeps_boxes_without_an_outline_as_boxes_to_segment(tmp_path):
    """A box with no polygon and a compressed RLE mask stay boxes to segment for "Masks from boxes"."""
    client, state = setup_project(tmp_path, task="segmentation")
    polygon = [[0, 0, 50, 0, 50, 25, 0, 25]]
    rle = {"size": [100, 100], "counts": "0Q1"}  # compressed: not decoded
    anns = [
        {"id": 1, "image_id": 1, "category_id": 1, "bbox": [0, 0, 50, 25], "segmentation": polygon},
        {"id": 2, "image_id": 2, "category_id": 1, "bbox": [0, 0, 10, 10]},  # a box, no polygon
        {"id": 3, "image_id": 2, "category_id": 1, "bbox": [20, 20, 10, 10], "segmentation": rle},
    ]
    files = [("files", ("labels.json", coco_with(["0.png", "1.png"], anns).encode()))]
    report = client.post("/api/projects/1/annotations", files=files).json()
    codes = {p["code"] for p in report["problems"]}
    assert report["task_matches"] and "no_geometry" not in codes and "rle_bbox_only" in codes
    summary = client.post(
        f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import"}
    ).json()
    assert not summary.get("labels_dropped") and summary["labels_imported"] == 3
    stored = load_annotations(state.store.dir(1))
    assert sorted(bool(lb.polygons) for v in stored.images.values() for lb in v) == [False, False, True]
    tasks = client.get("/api/projects/1/box-masks").json()["tasks"]
    assert [(t["images"], t["boxes"]) for t in tasks] == [(1, 2)]


def test_import_drops_poses_with_another_number_of_points(tmp_path):
    client, state = setup_project(tmp_path, task="keypoints")
    three = [10, 10, 2, 20, 20, 2, 30, 30, 2]
    anns = [
        {"id": 1, "image_id": 1, "category_id": 1, "bbox": [0, 0, 50, 25], "keypoints": three},
        {"id": 2, "image_id": 2, "category_id": 1, "bbox": [0, 0, 10, 10], "keypoints": three[:3]},
    ]
    files = [("files", ("labels.json", coco_with(["0.png", "1.png"], anns).encode()))]
    report = client.post("/api/projects/1/annotations", files=files).json()
    assert "keypoints_count_mismatch" in {p["code"] for p in report["problems"]}
    summary = client.post(
        f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import"}
    ).json()
    assert sum(len(v) for v in load_annotations(state.store.dir(1)).images.values()) == 1
    assert summary["labels_dropped"] == {"keypoints_count_mismatch": 1}


def test_annotations_named_after_a_repeated_upload_reach_the_image(tmp_path):
    client, state = setup_project(tmp_path)
    first = tmp_path / "in" / "0.png"
    assert upload(client, 1, [first], names=["same-as-0.png"]).json()["duplicates"] == ["same-as-0.png"]
    files = [("files", ("instances.json", coco(["same-as-0.png"]).encode()))]
    report = client.post("/api/projects/1/annotations", files=files).json()
    summary = client.post(f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import"})
    assert summary.status_code == 200, summary.text
    assert client.get("/api/projects/1/annotations").json()["labels_per_class"] == {"cat": 1}
    assert state.manifest(1).all()[0].aliases == ["same-as-0.png"]


def _import_replace(client, files):
    """Stage the annotation ``files`` and apply them as an import; gives the staging report."""
    report = client.post("/api/projects/1/annotations", files=files).json()
    done = client.post(f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import"})
    assert done.status_code == 200, done.text
    return report


def test_replace_keeps_the_labels_of_excluded_images_and_backs_up(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(4)]
    assert upload(client, 1, paths).json()["added"] == 4
    names = [f"{i}.png" for i in range(4)]
    files = [("files", ("instances.json", coco_all(names).encode()))]

    _import_replace(client, files)
    ids = [r["id"] for r in client.get("/api/projects/1/images").json()["items"]][:2]
    assert client.post("/api/projects/1/images/exclude", json={"ids": ids}).json()["changed"] == 2
    report = client.post("/api/projects/1/annotations", files=files).json()
    codes = {p["code"] for p in report["problems"]}
    assert "excluded_image_entries" in codes and "unmatched_entries" not in codes
    done = client.post(f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import"})
    assert done.status_code == 200, done.text
    saved = load_annotations(state.store.dir(1))
    assert saved is not None and sum(len(v) for v in saved.images.values()) == 4
    assert all(saved.images[i] for i in ids)  # the excluded images keep their labels
    assert list(state.store.dir(1).glob("annotations.*.bak.json"))  # and the old file was backed up


def _staging_error_code(client, files):
    """The code of the 400 that staging ``files`` gives."""
    response = client.post("/api/projects/1/annotations", files=files)
    assert response.status_code == 400, response.text
    return response.json()["code"]


def test_upload_errors_of_the_staging_have_codes(tmp_path):
    client, state = setup_project(tmp_path)

    code = partial(_staging_error_code, client)
    assert code([("files", ("notes.docx", b"nothing useful"))]) == "annotation_files_missing"
    assert code([("files", ("data.zip", b"this is not a zip"))]) == "annotation_zip_invalid"
    assert code([("files", ("../up.json", b"{}"))]) == "annotation_path_unsafe"
    assert code([("files", ("labels/Q:probe.txt", b"cat"))]) == "annotation_path_unsafe"
    assert client.delete("/api/projects/1/annotations/not-a-token").json()["code"] == "staging_token_invalid"
    assert staged(state) == []


def test_starting_the_service_removes_old_staging_and_leaves_the_tasks_alone(tmp_path):
    client, state = setup_project(tmp_path)
    task = client.post(
        "/api/projects/1/tasks", files=[("files", ("c.png", (tmp_path / "in/0.png").read_bytes()))]
    )
    assert task.json()["task"]["open"] is True
    good = [("files", ("instances.json", coco(["0.png", "1.png"]).encode()))]
    old = client.post("/api/projects/1/annotations", files=good).json()["token"]
    recent = client.post("/api/projects/1/annotations", files=good).json()["token"]
    long_ago = time.time() - 25 * 3600
    os.utime(state.store.dir(1) / "staging" / old, (long_ago, long_ago))
    with TestClient(create_app(state=state)):  # the lifespan runs the start-up work
        pass
    assert staged(state) == [recent]
    listed = TaskStore(state.store.dir(1)).get(task.json()["task"]["id"])
    assert (listed.open, listed.incomplete) == (True, False)  # closed when the task list is read, not here


def test_a_zip_with_class_folders_is_previewed_and_imported_in_one_go(tmp_path):
    client, _ = new_project(tmp_path)
    names = [
        "pets/train/cat/1.png",
        "pets/train/cat/2.png",
        "pets/val/cat/3.png",
        "pets/train/dog/4.png",
        "pets/test/dog/5.png",
        "pets/empty/",  # an empty class folder holds no image: no class
    ]
    assert send_zip(client, zip_of(tmp_path, names))["added"] == 5
    report = client.post("/api/projects/1/images/class-folders").json()
    assert report["found"] and report["format"] == "folders" and report["can_import"]
    assert report["classes_found"] == ["cat", "dog"]
    assert report["classes_new"] == []  # the project has no classes yet: nothing is "new" next to others
    assert report["counts"]["labels_per_class"] == {"cat": 3, "dog": 2}
    assert report["split_folders"] == ["test", "train", "val"]
    summary = client.post(
        f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import", "mode": "merge"}
    ).json()
    assert summary["images_added"] == 5 and summary["classes_added"] == ["cat", "dog"]
    assert client.get("/api/projects/1").json()["classes"] == ["cat", "dog"]
    assert not (tmp_path / "ws" / "projects" / "1" / STAGING / report["token"]).exists()


def test_loose_files_with_accents_and_spaces(tmp_path):
    client, _ = new_project(tmp_path)
    files = [
        ("files", ("dataset/Gato preto/a b.png", png(tmp_path, 1))),
        ("files", ("dataset/Gato preto/c.png", png(tmp_path, 2))),
        ("files", ("dataset/cão/d.png", png(tmp_path, 3))),
    ]
    assert client.post("/api/projects/1/images", files=files).json()["added"] == 3
    report = client.post("/api/projects/1/images/class-folders").json()
    assert report["classes_found"] == ["cão", "Gato preto"]
    token = report["token"]
    client.post(f"/api/projects/1/annotations/{token}/apply", json={"action": "import", "mode": "merge"})
    annotations = load_annotations(tmp_path / "ws" / "projects" / "1")
    assert sorted(annotations.classes) == ["Gato preto", "cão"]
    assert sorted(lb.label for items in annotations.images.values() for lb in items) == [
        "Gato preto",
        "Gato preto",
        "cão",
    ]


def test_existing_classes_are_reused_ignoring_case(tmp_path):
    client, _ = new_project(tmp_path, classes=["Cat"])
    send_zip(client, zip_of(tmp_path, ["cat/1.png", "cat/2.png", "dog/3.png"]))
    report = client.post("/api/projects/1/images/class-folders").json()
    assert report["classes_new"] == ["dog"]
    client.post(
        f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import", "mode": "merge"}
    )
    assert client.get("/api/projects/1").json()["classes"] == ["Cat", "dog"]
    annotations = load_annotations(tmp_path / "ws" / "projects" / "1")
    assert {lb.label for items in annotations.images.values() for lb in items} == {"Cat", "dog"}


def test_merge_keeps_the_class_an_image_already_has(tmp_path):
    client, state = new_project(tmp_path, classes=["bird"])
    send_zip(client, zip_of(tmp_path, ["cat/1.png", "cat/2.png", "dog/3.png"]))
    first = state.manifest(1).active()[0]
    save_annotations(
        state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["bird"], {first.id: [Label("bird")]}, {})
    )
    report = client.post("/api/projects/1/images/class-folders").json()
    summary = client.post(
        f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import", "mode": "merge"}
    ).json()
    assert summary["images_added"] == 2 and summary["images_kept"] == 1
    annotations = load_annotations(state.store.dir(1))
    assert [lb.label for lb in annotations.images[first.id]] == ["bird"]


def test_images_outside_class_folders_give_nothing_to_offer(tmp_path):
    client, _ = new_project(tmp_path)
    send_zip(client, zip_of(tmp_path, ["1.png", "2.png", "train/3.png", "val/4.png"]))
    assert client.post("/api/projects/1/images/class-folders").json() == {"found": False}
    assert not list((tmp_path / "ws" / "projects" / "1" / STAGING).glob("*"))  # nothing was kept aside


@pytest.mark.parametrize("task", ["detection", "segmentation", "keypoints", "regression"])
def test_only_a_classification_project_can_use_folder_names(tmp_path, task):
    client, _ = new_project(tmp_path, task=task)
    send_zip(client, zip_of(tmp_path, ["cat/1.png", "dog/2.png"]))
    response = client.post("/api/projects/1/images/class-folders")
    assert response.status_code == 400
    assert response.json()["code"] == "class_folders_not_classification"


def test_the_check_can_be_discarded(tmp_path):
    client, _ = new_project(tmp_path)
    send_zip(client, zip_of(tmp_path, ["cat/1.png", "dog/2.png"]))
    token = client.post("/api/projects/1/images/class-folders").json()["token"]
    assert client.delete(f"/api/projects/1/annotations/{token}").json() == {"discarded": True}
    assert client.get("/api/projects/1").json()["classes"] == []
    assert client.get("/api/projects/1/annotations/pending").json()["report"] is None


def test_the_check_says_what_complete_leaves_out(tmp_path):
    """A second file for images that are already annotated: nothing enters, and the report says so first."""
    client, state = setup_project(tmp_path)
    ids = [r.id for r in state.manifest(1).active()]
    box = [0.1, 0.1, 0.3, 0.3]
    _save_labels(state, [[Label("car", bbox=box)], []])
    files = [("files", ("instances.json", coco(["0.png", "1.png"]).encode()))]
    report = client.post("/api/projects/1/annotations", files=files).json()
    assert report["completion"] == {"images_skipped": 1, "labels_skipped": 1, "labels_repeated": 0}
    summary = client.post(
        f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import", "mode": "merge"}
    ).json()
    assert summary["images_kept"] == 1 and summary["labels_imported"] == 0
    assert load_annotations(state.store.dir(1)).images[ids[0]][0].label == "car"


def test_the_previews_follow_the_targets_the_person_mapped(tmp_path):
    """A regression column is counted under the file's name; mapping it to a target changes the previews."""
    client, state = setup_project(tmp_path, task="regression")
    state.store.update(1, classes=["brilho", "verde"])
    ids = [r.id for r in state.manifest(1).active()]
    save_annotations(
        state.store.dir(1),
        AnnotationSet(Task.REGRESSION, ["brilho", "verde"], {ids[0]: [Label("brilho", value=0.5)]}, {}),
    )
    files = [("files", ("values.csv", b"image,value\n0.png,0.25\n1.png,0.75\n"))]
    report = client.post("/api/projects/1/annotations", files=files).json()
    assert report["addition"] == {"objects_added": 2, "objects_skipped": 0, "objects_repeated": 0}
    url = f"/api/projects/1/annotations/{report['token']}/previews"
    mapped = client.post(url, json={"targets": {"value": "brilho"}})
    assert mapped.status_code == 200
    assert mapped.json()["addition"] == {"objects_added": 1, "objects_skipped": 1, "objects_repeated": 0}
    assert set(mapped.json()) == {"completion", "addition", "replacement", "update"}
    assert client.post(url, json={"targets": {"value": "azul"}}).json()["code"] == "target_map_unknown"
    gone = client.post(f"/api/projects/1/annotations/{'0' * 16}/previews", json={})
    assert gone.status_code == 404 and gone.json()["code"] == "staging_not_found"


def test_the_check_of_a_project_without_annotations_leaves_nothing_out(tmp_path):
    client, _ = setup_project(tmp_path)
    files = [("files", ("instances.json", coco(["0.png", "1.png"]).encode()))]
    assert client.post("/api/projects/1/annotations", files=files).json()["completion"] == {
        "images_skipped": 0,
        "labels_skipped": 0,
        "labels_repeated": 0,
    }


def test_a_zip_of_images_and_labels_opens_step_two_on_its_report(tmp_path):
    """Annotation files inside the zip sent in "New task" are kept: no second upload of the same file."""
    client, state = new_project(tmp_path, task="detection")
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for seed, name in enumerate(["0.png", "1.png"]):
            archive.writestr(name, png(tmp_path, seed))
        archive.writestr("instances.json", coco(["0.png", "1.png"]))
    sent = send_zip(client, buffer.getvalue())
    assert sent["added"] == 2 and sent["other_files_count"] == 1
    pending = client.get("/api/projects/1/annotations/pending").json()["report"]
    assert pending["token"] == sent["annotations_token"]
    assert pending["format"] == "coco" and pending["counts"]["images_matched"] == 2
    summary = client.post(
        f"/api/projects/1/annotations/{pending['token']}/apply", json={"action": "import"}
    ).json()
    assert summary["labels_imported"] == 1
    assert len(load_annotations(state.store.dir(1)).images) == 2


def test_a_zip_of_images_only_keeps_nothing_for_step_two(tmp_path):
    client, state = new_project(tmp_path, task="detection")
    sent = send_zip(client, zip_of(tmp_path, ["0.png", "1.png"]))
    assert "annotations_token" not in sent
    assert staged(state) == []


def _yolo_zip(tmp_path):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("data.yaml", "names:\n  0: zebra\n  1: apple\n")
        for seed in range(2):
            archive.writestr(f"images/img{seed}.png", png(tmp_path, seed))
            archive.writestr(f"labels/img{seed}.txt", "1 0.5 0.5 0.2 0.2\n")
    return buffer.getvalue()


def test_the_zip_sent_by_the_new_task_dialog_opens_step_two_on_its_report(tmp_path):
    """The dialog uploads through POST /tasks (first chunk) and /tasks/{id}/images (the rest), not /images."""
    client, _ = new_project(tmp_path, task="detection")
    created = client.post(
        "/api/projects/1/tasks", files=[("files", ("set.zip", _yolo_zip(tmp_path)))], data={"open": "true"}
    ).json()
    token = created["report"]["annotations_token"]
    pending = client.get("/api/projects/1/annotations/pending").json()["report"]
    assert pending["token"] == token and pending["format"] == "yolo"
    assert pending["classes_found"] == ["zebra", "apple"] and pending["counts"]["images_matched"] == 2


def test_annotation_files_of_a_later_chunk_are_kept_for_step_two(tmp_path):
    client, _ = new_project(tmp_path, task="detection")
    created = client.post(
        "/api/projects/1/tasks",
        files=[("files", ("a.png", png(tmp_path, 0))), ("files", ("b.png", png(tmp_path, 1)))],
        data={"open": "true"},
    ).json()
    later = client.post(
        f"/api/projects/1/tasks/{created['task']['id']}/images",
        files=[("files", ("instances.json", coco(["a.png", "b.png"]).encode()))],
    ).json()
    assert later["annotations_token"]
    assert (
        client.get("/api/projects/1/annotations/pending").json()["report"]["token"]
        == later["annotations_token"]
    )


def test_the_check_says_what_add_objects_does_and_apply_adds_them(tmp_path):
    client, state = setup_project(tmp_path)
    ids = [r.id for r in state.manifest(1).active()]
    box = [4 / 64, 4 / 48, 20 / 64, 10 / 48]
    _save_labels(state, [[Label("cat", bbox=box)], []])
    files = [("files", ("instances.json", coco_all(["0.png", "1.png"]).encode()))]
    report = client.post("/api/projects/1/annotations", files=files).json()
    assert report["addition"] == {"objects_added": 1, "objects_skipped": 1, "objects_repeated": 0}
    assert report["replacement"]["labels_removed"] == 1  # #1684: Replace says what goes
    assert report["replacement"]["images_removed"] == 1
    summary = client.post(
        f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import", "mode": "add"}
    ).json()
    assert summary["labels_imported"] == 1 and summary["labels_skipped"] == 1
    final = load_annotations(state.store.dir(1)).images
    assert len(final[ids[0]]) == 1 and len(final[ids[1]]) == 1


def test_the_light_routes_copy_no_label_and_follow_a_label_save(tmp_path, monkeypatch):
    """#2142: the summary, the overview, the videos and active learning only read the shared labels."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cars", "task": "detection", "classes": ["car", "dog"]})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    _save_labels(state, [[Label("car", bbox=[0.1, 0.1, 0.3, 0.3])], []])
    old = 1_600_000_000
    for name in ("project.json", "images.json", "annotations.json"):  # old files: the summary is kept
        os.utime(state.store.dir(1) / name, (old, old))
    with monkeypatch.context() as patched:
        patched.setattr(Label, "copy", lambda self: pytest.fail("a label was copied"))
        for route in ("", "/annotations", "/curation/video", "/active-learning", "/delete-impact"):
            assert client.get(f"/api/projects/1{route}").status_code == 200, route
        assert client.get("/api/projects/1/annotations").json()["labels_per_class"] == {"car": 1}
    image_id = state.manifest(1).ids()[1]
    read = client.get(f"/api/projects/1/images/{image_id}/labels").json()
    body = {"revision": read["revision"], "labels": [{"label": "dog", "bbox": [0.2, 0.2, 0.1, 0.1]}]}
    assert client.put(f"/api/projects/1/images/{image_id}/labels", json=body).status_code == 200
    summary = client.get("/api/projects/1/annotations").json()
    assert summary["labels_per_class"] == {"car": 1, "dog": 1} and summary["images_empty"] == 0
    assert client.get("/api/projects/1").json()["counts"]["labels"] == 2


def test_the_classes_the_person_mapped_reach_the_previews_and_the_import(tmp_path):
    """#2155: ``class_0`` of YOLO labels without names can go to a class the project already has."""
    client, state = setup_project(tmp_path)
    state.store.update(1, classes=["person"])
    files = [("files", ("0.txt", b"0 0.5 0.5 0.2 0.2\n")), ("files", ("1.txt", b"1 0.5 0.5 0.2 0.2\n"))]
    report = client.post("/api/projects/1/annotations", files=files).json()
    assert sorted(report["classes_new"]) == ["class_0", "class_1"]
    url = f"/api/projects/1/annotations/{report['token']}"
    bad = client.post(f"{url}/previews", json={"classes": {"class_0": "car"}})
    assert bad.status_code == 400 and bad.json()["code"] == "class_map_unknown"
    assert client.post(f"{url}/previews", json={"classes": {"class_0": "person"}}).status_code == 200
    summary = client.post(f"{url}/apply", json={"action": "import", "classes": {"class_0": "person"}})
    assert summary.status_code == 200, summary.text
    assert summary.json()["classes_added"] == ["class_1"]
    assert client.get("/api/projects/1").json()["classes"] == ["person", "class_1"]


def test_the_annotation_summary_is_empty_until_annotations_are_loaded(tmp_path):
    """The summary the annotations step reads is ``{"loaded": false}`` until annotations are loaded."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["cat"]})
    assert upload(client, 1, [make_image(tmp_path / "in/a.png", seed=1)]).json()["added"] == 1
    assert client.get("/api/projects/1/annotations").json() == {"loaded": False}


@pytest.mark.parametrize(
    "files",
    [
        {"a.txt": "nan 0.5 0.5 0.2 0.2\n", "classes.txt": "cat\n"},
        {"a.txt": "inf 0.5 0.5 0.2 0.2\n", "classes.txt": "cat\n"},
        {"a.txt": "0 0.5 0.5 0.2 0.2 0.1 0.1\n", "data.yaml": "names: [cat]\nkpt_shape: [17, 0]\n"},
        {
            "a.xml": "<annotation><filename>a.jpg</filename><size><width>nan</width>"
            "<height>abc</height></size>"
            "<object><name>cat</name><bndbox><xmin>1</xmin><ymin>1</ymin><xmax>5</xmax><ymax>5</ymax></bndbox>"
            "</object></annotation>"
        },
        {
            "c.json": '{"images": [{"id": 1, "file_name": "a.jpg", "width": 1e999, "height": 10}],'
            ' "annotations": [], "categories": [{"id": 1, "name": "cat"}]}'
        },
        {"gt.txt": "inf,1,1,1,1,1,1,1\n"},
    ],
)
def test_malformed_numbers_in_annotation_files_are_not_a_500(tmp_path, files):
    client, _ = make_client(tmp_path)
    pid = create_project(client, "A")
    upload(client, pid, [make_image(tmp_path / "a.jpg", seed=1, fmt="JPEG")])
    payload = [("files", (name, text.encode())) for name, text in files.items()]
    response = client.post(f"/api/projects/{pid}/annotations", files=payload)
    assert response.status_code in (200, 400), response.text


def test_applying_an_unknown_staging_is_404(tmp_path):
    client, _ = make_client(tmp_path)
    pid = create_project(client, "A")
    response = client.post(
        f"/api/projects/{pid}/annotations/0123456789abcdef/apply", json={"action": "import"}
    )
    assert response.status_code == 404
