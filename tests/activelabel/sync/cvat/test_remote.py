"""remote"""

from typing import Any

import pytest
import requests
from cvat_remote_cases import (
    SETTINGS,
    Down,
    FakeCvat,
    Resp,
    broken_stream,
    cancelled_stream,
    cvat,  # noqa: F401  (pytest fixtures)
    frame_ann,
    kf,
    make_images,
    named_task,
    project,
    read,
    rect,
    seeded,
    tracked,
    video_task,
)

from activelabel.annotate.base import ToolError, ToolSettings
from activelabel.importing import cvat_import
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync import links
from activelabel.sync.cvat import attributes
from activelabel.sync.cvat.remote import CvatRemote


def test_find_exact_name_and_get(cvat: FakeCvat) -> None:
    pid, _ = seeded(cvat)
    cvat.add_project("ActiveLabel 7 - Pets 2", [])
    info = CvatRemote().find(SETTINGS, "ActiveLabel 7 - Pets")
    assert info is not None and info.id == str(pid) and info.images == 2
    assert info.url == f"https://cvat.test/projects/{pid}"
    assert CvatRemote().find(SETTINGS, "nothing") is None
    assert CvatRemote().get(SETTINGS, str(pid)).name == "ActiveLabel 7 - Pets"
    assert cvat.auth == ("ana", "s3cret-pw")


def test_check_logs_in_and_names_the_user(cvat: FakeCvat) -> None:
    assert CvatRemote().check(SETTINGS) == "Connected to https://cvat.test as ana"
    cvat.fail[("GET", "/api/users/self")] = 401
    with pytest.raises(ToolError, match="username and password"):
        CvatRemote().check(SETTINGS)


def test_audit_lists_tasks_per_project_and_groups_the_loose_ones(cvat: FakeCvat) -> None:
    a = cvat.add_project("ActiveLabel 7 - Pets", ["cat"])["id"]
    b = cvat.add_project("Empty", [])["id"]
    t1 = named_task(cvat, a, "first", 2)
    for n in (1, 2, 12):
        named_task(cvat, None, f"pets_round_{n}")
    named_task(cvat, None, "ActiveLabel 7 added 1 (2026-11-20)")
    named_task(cvat, None, "ActiveLabel 7 added 2 (2026-11-21)")
    named_task(cvat, None, "something else")
    cvat.calls.clear()
    found = CvatRemote().audit(SETTINGS)
    assert [p["name"] for p in found["projects"]] == ["ActiveLabel 7 - Pets", "Empty"]
    pets = found["projects"][0]
    assert pets["tasks"] == [
        {"id": str(t1), "name": "first", "size": 2, "url": f"https://cvat.test/tasks/{t1}"}
    ]
    assert pets["url"] == f"https://cvat.test/projects/{a}" and found["projects"][1]["tasks"] == [] and b
    loose = {g["pattern"]: [t["name"] for t in g["tasks"]] for g in found["loose"]}
    assert loose == {
        "pets_round_#": ["pets_round_1", "pets_round_2", "pets_round_12"],
        "ActiveLabel # added # (#-#-#)": [
            "ActiveLabel 7 added 1 (2026-11-20)",
            "ActiveLabel 7 added 2 (2026-11-21)",
        ],
        "something else": ["something else"],
    }
    assert found["loose"][0]["pattern"] == "pets_round_#"  # the biggest group first
    assert {c[0] for c in cvat.calls} == {"GET"}  # read-only: nothing was created, changed or deleted
    assert found["missing"] == []


def test_audit_shows_the_tasks_of_a_project_the_account_cannot_list(cvat: FakeCvat) -> None:
    named_task(cvat, 999, "hidden project task")
    (only,) = CvatRemote().audit(SETTINGS)["projects"]
    assert only["id"] == "999" and only["name"] == "" and only["tasks"][0]["name"] == "hidden project task"


def test_audit_lists_what_an_old_cvat_offers_and_names_the_missing_list(cvat: FakeCvat) -> None:
    """#566: a 404 on one list (an old CVAT) showed a raw "Not Found"; the other list is still shown."""
    named_task(cvat, None, "loose one")
    cvat.fail[("GET", "/api/projects")] = 404
    found = CvatRemote().audit(SETTINGS)
    assert found["missing"] == ["projects"] and found["projects"] == []
    assert [t["name"] for g in found["loose"] for t in g["tasks"]] == ["loose one"]


def test_audit_without_both_lists_is_a_coded_error(cvat: FakeCvat) -> None:
    cvat.fail[("GET", "/api/projects")] = 404
    cvat.fail[("GET", "/api/tasks")] = 404
    with pytest.raises(ToolError) as err:
        CvatRemote().audit(SETTINGS)
    assert err.value.code == "cvat_audit_unavailable" and err.value.params == {"url": "https://cvat.test"}


def test_get_missing_is_readable(cvat: FakeCvat) -> None:
    with pytest.raises(ToolError, match="not found"):
        CvatRemote().get(SETTINGS, "999")


def test_create_sends_name_and_labels(cvat: FakeCvat) -> None:
    info = CvatRemote().create(SETTINGS, project())
    post = next(c for c in cvat.calls if c[0] == "POST" and c[1] == "/api/projects")
    assert post[2]["json"]["name"] == "ActiveLabel 7 - Pets"
    assert [x["name"] for x in post[2]["json"]["labels"]] == ["cat", "dog"]
    assert post[2]["json"]["labels"][0]["type"] == "any"
    assert info.name == "ActiveLabel 7 - Pets" and info.images == 0


def test_items_convert_pixels_to_relative_and_skip_tracks(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    items = CvatRemote().items(SETTINGS, str(pid), Task.DETECTION)
    assert [i.key for i in items] == [f"{tid}:0", f"{tid}:1"]
    assert [(i.file_name, i.width, i.height) for i in items] == [("a.jpg", 200, 100), ("b.jpg", 400, 200)]
    assert items[0].labels == [Label("cat", bbox=[0.1, 0.1, 0.5, 0.5])]
    assert items[1].labels == [Label("dog", bbox=[0.0, 0.0, 1.0, 1.0])]


def test_items_polygon_points_and_tags(cvat: FakeCvat) -> None:
    p = cvat.add_project("x", ["cat"])
    cat = cvat.label_id(p["id"], "cat")
    shapes = [
        {"type": "polygon", "frame": 0, "label_id": cat, "points": [20, 10, 120, 10, 70, 60]},
        {"type": "points", "frame": 0, "label_id": cat, "points": [100, 50, 0, 0, 50, 25]},
        {"type": "polyline", "frame": 0, "label_id": cat, "points": [1, 1, 2, 2]},
    ]
    ann = {"version": 0, "tags": [{"frame": 0, "label_id": cat}], "shapes": shapes, "tracks": []}
    cvat.add_task(p["id"], [("a.jpg", 200, 100)], ann)
    labels = CvatRemote().items(SETTINGS, str(p["id"]), Task.SEGMENTATION)[0].labels
    assert labels[0].polygons == [[[0.1, 0.1], [0.6, 0.1], [0.35, 0.6]]]
    assert labels[0].bbox == pytest.approx([0.1, 0.1, 0.5, 0.5])
    assert labels[1].keypoints == [[0.5, 0.5, 2.0], [0.0, 0.0, 0.0], [0.25, 0.25, 2.0]]
    assert labels[1].bbox == pytest.approx([0.25, 0.25, 0.25, 0.25])
    assert len(labels) == 2  # polyline skipped, tag ignored outside classification
    cls = CvatRemote().items(SETTINGS, str(p["id"]), Task.CLASSIFICATION)[0].labels
    assert cls == [Label("cat")]


def test_items_paginates_tasks(cvat: FakeCvat, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(cvat_import, "PAGE", 2)
    p = cvat.add_project("x", ["a", "b", "c"])
    tids = [cvat.add_task(p["id"], [(f"{n}.jpg", 10, 10)]) for n in range(5)]
    items = CvatRemote().items(SETTINGS, str(p["id"]), Task.DETECTION)
    assert [i.key for i in items] == [f"{t}:0" for t in tids]
    pages = [c[2]["params"]["page"] for c in cvat.calls if c[1] == "/api/tasks" and c[0] == "GET"]
    assert pages == [1, 2, 3]


def test_write_replaces_only_updated_frames_and_keeps_tracks(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    new = [Label("dog", bbox=[0.25, 0.5, 0.5, 0.25])]
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:0": new})
    ann = cvat.tasks[tid]["ann"]
    assert ann["version"] == 3 and len(ann["tracks"]) == 1
    by_frame = {s["frame"]: s for s in ann["shapes"]}
    assert by_frame[1]["points"] == [0, 0, 400, 200]  # untouched frame kept
    assert by_frame[0]["points"] == [50.0, 50.0, 150.0, 75.0]
    assert by_frame[0]["label_id"] == cvat.label_id(pid, "dog") and by_frame[0]["attributes"] == []
    assert len(ann["shapes"]) == 2


def test_write_polygon_keypoints_tag_and_new_class(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    labels = [
        Label("bird", bbox=[0, 0, 1, 1], polygons=[[[0.0, 0.0], [0.5, 0.0], [0.5, 0.5]]]),
        Label("cat", bbox=[0, 0, 1, 1], keypoints=[[0.5, 0.5, 2.0], [0.0, 0.0, 0.0]]),
        Label("dog"),
    ]
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:1": labels})
    ann = cvat.tasks[tid]["ann"]
    bird = cvat.label_id(pid, "bird")  # created on demand
    shapes = {s["type"]: s for s in ann["shapes"] if s["frame"] == 1}
    assert shapes["polygon"]["points"] == [0.0, 0.0, 200.0, 0.0, 200.0, 100.0]
    assert shapes["polygon"]["label_id"] == bird
    assert shapes["points"]["points"] == [200.0, 100.0, 0.0, 0.0]
    dog = cvat.label_id(pid, "dog")
    tags = [{k: v for k, v in t.items() if k != "id"} for t in ann["tags"]]
    assert tags == [{"frame": 1, "label_id": dog, "group": 0, "source": "manual", "attributes": []}]


def test_write_bad_key_and_frame(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    with pytest.raises(ToolError, match="not a CVAT item key"):
        CvatRemote().write(SETTINGS, str(pid), project(), {"abc": []})
    with pytest.raises(ToolError, match="no frame 9"):
        CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:9": []})


def test_ensure_classes_adds_only_missing(cvat: FakeCvat) -> None:
    pid, _ = seeded(cvat)
    CvatRemote().ensure_classes(SETTINGS, str(pid), ["cat", "bird", "fish"])
    patches = [c for c in cvat.calls if c[0] == "PATCH"]
    assert len(patches) == 1
    assert [x["name"] for x in patches[0][2]["json"]["labels"]] == ["bird", "fish"]
    CvatRemote().ensure_classes(SETTINGS, str(pid), ["bird"])
    assert len([c for c in cvat.calls if c[0] == "PATCH"]) == 1


def test_add_uploads_waits_and_maps_keys(cvat: FakeCvat, tmp_path: Any) -> None:
    pid, _ = seeded(cvat)
    images = make_images(tmp_path, ["x/one.jpg", "two.jpg", "three.jpg"])
    keys = CvatRemote().add(SETTINGS, str(pid), project(), images)
    tid = int(keys["id0"].split(":")[0])
    assert keys == {"id0": f"{tid}:0", "id1": f"{tid}:1", "id2": f"{tid}:2"}
    data = next(c for c in cvat.calls if c[1] == f"/api/tasks/{tid}/data")[2]
    assert data["data"] == {"image_quality": 95, "sorting_method": "predefined"}
    assert [f[0] for f in data["files"]] == ["client_files[0]", "client_files[1]", "client_files[2]"]
    assert data["files"][0][1][0] == "x/one.jpg"
    assert cvat.polls >= 2  # waited for "finished"
    shapes = cvat.tasks[tid]["ann"]["shapes"]
    assert [s["frame"] for s in shapes] == [0, 2]
    assert shapes[0]["points"] == [0.0, 0.0, 100.0, 100.0]  # 0.5 * 200, 1.0 * 100 (frame size from meta)
    assert cvat.tasks[tid]["project_id"] == pid


def test_add_uses_task_status_on_old_cvat(cvat: FakeCvat, tmp_path: Any) -> None:
    cvat.status_only = True
    pid, _ = seeded(cvat)
    keys = CvatRemote().add(SETTINGS, str(pid), project(), make_images(tmp_path, ["a.jpg"]))
    assert keys["id0"].endswith(":0")


@pytest.mark.parametrize(
    ("status", "text", "code"),
    [
        (401, "login failed", "cvat_login_failed"),
        (403, "refused", "cvat_refused"),
        (404, "not found", "cvat_not_found"),
        (429, "slow down", "cvat_rate_limited"),
        (500, "error 500", "cvat_error"),
    ],
)
def test_http_errors_are_readable_secret_free_and_carry_a_code(
    cvat: FakeCvat, status: int, text: str, code: str
) -> None:
    cvat.fail[("GET", "/api/projects")] = status
    with pytest.raises(ToolError, match=text) as err:
        CvatRemote().find(SETTINGS, "x")
    assert "s3cret-pw" not in str(err.value)
    assert err.value.code == code


def test_unreachable_server_is_readable_secret_free_and_carries_its_address(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(requests, "Session", lambda: Down())
    with pytest.raises(ToolError, match="Cannot reach CVAT") as err:
        CvatRemote().find(SETTINGS, "x")
    assert "s3cret-pw" not in str(err.value)
    assert (err.value.code, err.value.params) == ("cvat_unreachable", {"url": "https://cvat.test"})


def test_missing_credentials() -> None:
    with pytest.raises(ToolError, match="needs the server address"):
        CvatRemote().get(ToolSettings("cvat", "https://cvat.test", "", ""), "1")


def test_track_skips_deleted_frames_classification_and_skeletons(cvat: FakeCvat) -> None:
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10])], nframes=3, deleted=[1])
    items = CvatRemote().items(SETTINGS, str(pid), Task.DETECTION)
    assert [i.key for i in items] == [f"{tid}:0", f"{tid}:2"]
    assert read(pid, Task.CLASSIFICATION) == [[], []]
    cvat.tasks[tid]["ann"]["tracks"][0]["elements"] = [{"label_id": 1, "shapes": []}]
    assert read(pid) == [[], []]


def test_write_tracked_edit_on_interpolated_frame_inserts_keyframe(cvat: FakeCvat) -> None:
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10]), kf(4, [40, 0, 50, 10])], nframes=5)
    assert read(pid)[2][0].bbox[0] == pytest.approx(0.2)
    edited = [Label("cat", bbox=[0.2, 0.5, 0.1, 0.1], track=42)]
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:2": edited})
    (tr,) = cvat.tasks[tid]["ann"]["tracks"]
    assert tr["id"] == 42 and [s["frame"] for s in tr["shapes"]] == [0, 2, 4]  # updated, same id
    assert tr["shapes"][1]["points"] == pytest.approx([20.0, 50.0, 30.0, 60.0])
    assert tr["shapes"][0]["points"] == [0, 0, 10, 10] and tr["shapes"][2]["points"] == [40, 0, 50, 10]
    assert cvat.tasks[tid]["ann"]["shapes"] == []  # no plain shape was written
    labels = read(pid)
    assert labels[2][0].bbox == pytest.approx([0.2, 0.5, 0.1, 0.1])
    assert labels[1][0].bbox[1] == pytest.approx(0.25)  # CVAT interpolates towards the new keyframe


def test_write_removing_tracked_object_adds_outside_and_restore_keyframes(cvat: FakeCvat) -> None:
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10]), kf(4, [40, 0, 50, 10])], nframes=6)
    before = read(pid)
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:2": []})
    (tr,) = cvat.tasks[tid]["ann"]["tracks"]
    assert [(s["frame"], s["outside"]) for s in tr["shapes"]] == [
        (0, False),
        (1, False),
        (2, True),
        (3, False),
        (4, False),
    ]
    assert tr["shapes"][3]["points"] == pytest.approx([30, 0, 40, 10])
    after = read(pid)
    assert after[2] == []
    for f in (0, 1, 3, 4, 5):
        assert links.same_labels(before[f], after[f])


def test_write_unknown_track_becomes_plain_shape(cvat: FakeCvat) -> None:
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10])], nframes=3)
    ghost = [Label("cat", bbox=[0, 0, 0.5, 0.5], track=999)]
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:1": ghost})
    ann = cvat.tasks[tid]["ann"]
    assert [(s["frame"], s["type"]) for s in ann["shapes"]] == [(1, "rectangle")]
    # the real track is hidden on that frame and shows again right after
    assert [(s["frame"], s["outside"]) for s in ann["tracks"][0]["shapes"]] == [
        (0, False),
        (1, True),
        (2, False),
    ]


def test_write_other_class_detaches_label_from_track(cvat: FakeCvat) -> None:
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10])], nframes=2)
    moved = [Label("dog", bbox=[0, 0, 0.5, 0.5], track=42)]
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:1": moved})
    ann = cvat.tasks[tid]["ann"]
    assert ann["shapes"][0]["label_id"] == cvat.label_id(pid, "dog")
    assert ann["tracks"][0]["shapes"][-1]["outside"] is True


def test_read_then_write_every_frame_is_idempotent(cvat: FakeCvat) -> None:
    shapes = [kf(0, [0, 0, 10, 10]), kf(2, [20, 0, 30, 10], outside=True), kf(4, [40, 0, 50, 10])]
    pid, tid = tracked(cvat, shapes)
    before = read(pid)
    items = CvatRemote().items(SETTINGS, str(pid), Task.DETECTION)
    CvatRemote().write(SETTINGS, str(pid), project(), {i.key: i.labels for i in items})
    assert [s["frame"] for s in cvat.tasks[tid]["ann"]["tracks"][0]["shapes"]] == [0, 2, 4]
    after = read(pid)
    assert all(links.same_labels(a, b) for a, b in zip(before, after, strict=True))
    assert cvat.tasks[tid]["ann"]["shapes"] == []


def test_labels_hash_and_same_labels_use_track() -> None:
    a, b, c = (Label("cat", bbox=[0, 0, 1, 1], track=t) for t in (1, 1, 2))
    assert links.label_hash([a]) == links.label_hash([b]) != links.label_hash([c])
    assert links.label_hash([Label("cat", bbox=[0, 0, 1, 1])]) != links.label_hash([a])
    assert links.same_labels([a], [b]) and not links.same_labels([a], [c])
    assert not links.same_labels([a], [Label("cat", bbox=[0, 0, 1, 1])])


def test_video_source_downloads_the_video_from_the_task_backup(cvat: FakeCvat, tmp_path: Any) -> None:
    tid = video_task(cvat, ["task.json", "annotations.json", "data/clip.mp4"])
    found = CvatRemote().video_source(SETTINGS, str(tid), tmp_path / "dl")
    assert found is not None
    path, sel = found
    assert path == tmp_path / "dl" / "clip.mp4" and path.read_bytes() == b"video-bytes"
    assert sel == {"start": 10, "stop": 50, "step": 10}
    assert not (tmp_path / "dl" / "backup.zip").exists()
    assert ("POST", f"/api/tasks/{tid}/backup/export") in [(m, p) for m, p, _ in cvat.calls]


def test_video_source_is_none_for_image_tasks_and_errors_are_readable(cvat: FakeCvat, tmp_path: Any) -> None:
    pid, tid = seeded(cvat)
    assert CvatRemote().video_source(SETTINGS, str(tid), tmp_path) is None
    assert not any("backup" in p for _, p, _ in cvat.calls)
    vid = video_task(cvat, ["task.json"])
    with pytest.raises(ToolError, match="original video"):
        CvatRemote().video_source(SETTINGS, str(vid), tmp_path / "a")
    cvat.fail[("POST", f"/api/tasks/{vid}/backup")] = 500
    with pytest.raises(ToolError, match="500"):
        CvatRemote().video_source(SETTINGS, str(vid), tmp_path / "b")


def test_write_keeps_unconverted_shapes_tags_and_attributes_of_unchanged_shapes(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    frame_ann(cvat, pid, tid)
    labels = [Label("cat", bbox=[0.1, 0.1, 0.5, 0.5]), Label("dog", bbox=[0.5, 0.5, 0.25, 0.25])]
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:0": labels})
    ann = cvat.tasks[tid]["ann"]
    shapes = [s for s in ann["shapes"] if s["frame"] == 0]
    assert sorted(s["type"] for s in shapes) == ["ellipse", "polyline", "rectangle", "rectangle"]
    cat = next(s for s in shapes if s["type"] == "rectangle" and s["label_id"] == cvat.label_id(pid, "cat"))
    assert (cat["group"], cat["z_order"], cat["source"], cat["occluded"]) == (5, 3, "auto", True)
    assert cat["attributes"] == [{"spec_id": 1, "value": "red"}]
    dog = next(s for s in shapes if s["label_id"] == cvat.label_id(pid, "dog"))
    assert (
        dog["source"] == "manual" and dog["attributes"] == [] and dog["points"] == [100.0, 50.0, 150.0, 75.0]
    )
    assert len(ann["tags"]) == 1  # the tag is not converted in a detection project


def test_write_replaces_only_what_changed(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    frame_ann(cvat, pid, tid)
    moved = [Label("cat", bbox=[0.5, 0.5, 0.25, 0.25])]
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:0": moved})
    shapes = [s for s in cvat.tasks[tid]["ann"]["shapes"] if s["frame"] == 0]
    rects = [s for s in shapes if s["type"] == "rectangle"]
    assert len(rects) == 1 and rects[0]["points"] == [100.0, 50.0, 150.0, 75.0]
    assert rects[0]["group"] == 0 and rects[0]["attributes"] == []  # a moved shape is a new one
    assert sorted(s["type"] for s in shapes if s["type"] != "rectangle") == ["ellipse", "polyline"]
    # one pixel of noise is the same shape
    frame_ann(cvat, pid, tid)
    CvatRemote().write(
        SETTINGS, str(pid), project(), {f"{tid}:0": [Label("cat", bbox=[0.1001, 0.1, 0.5, 0.5])]}
    )
    kept = [s for s in cvat.tasks[tid]["ann"]["shapes"] if s["type"] == "rectangle"]
    assert kept[0]["group"] == 5


def test_write_classification_keeps_shapes_and_matches_tags(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    frame_ann(cvat, pid, tid)
    cat, dog = cvat.label_id(pid, "cat"), cvat.label_id(pid, "dog")
    cvat.tasks[tid]["ann"]["tags"][0]["group"] = 9
    CvatRemote().write(SETTINGS, str(pid), project(Task.CLASSIFICATION), {f"{tid}:0": [Label("cat")]})
    ann = cvat.tasks[tid]["ann"]
    assert [t["group"] for t in ann["tags"] if t["frame"] == 0] == [9]  # same class: the old tag stays
    assert len([s for s in ann["shapes"] if s["frame"] == 0]) == 3  # no shape is converted
    CvatRemote().write(SETTINGS, str(pid), project(Task.CLASSIFICATION), {f"{tid}:0": [Label("dog")]})
    tags = [t for t in cvat.tasks[tid]["ann"]["tags"] if t["frame"] == 0]
    assert [t["label_id"] for t in tags] == [dog] and cat != dog


def test_failed_task_creation_deletes_the_new_task(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid, _ = seeded(cvat)
    monkeypatch.setattr(FakeCvat, "post_data", lambda self, kw, t: Resp(500, {}))
    before = set(cvat.tasks)
    with pytest.raises(ToolError, match="error 500"):
        CvatRemote().add_task(SETTINGS, str(pid), project(), "T", None, make_images(tmp_path, ["a.jpg"]))
    assert set(cvat.tasks) == before  # the half-made task is gone
    assert any(c[0] == "DELETE" for c in cvat.calls)


@pytest.mark.parametrize(
    "body", [{"name": "x"}, {"name": "x", "project_id": None}, {"name": "x", "project_id": 0}]
)
def test_a_task_without_project_is_refused_before_any_request(cvat: FakeCvat, body: dict[str, Any]) -> None:
    api = CvatRemote._api(SETTINGS)
    with pytest.raises(ToolError, match="outside a project"):
        api.request("POST", "/api/tasks", json=body)
    assert not cvat.calls and not cvat.tasks


def test_a_task_with_project_is_created(cvat: FakeCvat) -> None:
    pid, _ = seeded(cvat)
    answer = CvatRemote._api(SETTINGS).request("POST", "/api/tasks", json={"name": "ok", "project_id": pid})
    assert cvat.tasks[answer["id"]]["project_id"] == pid


def test_failed_cleanup_keeps_the_original_error(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid, _ = seeded(cvat)
    monkeypatch.setattr(FakeCvat, "post_data", lambda self, kw, t: Resp(500, {}))
    cvat.fail[("DELETE", "/api/tasks")] = 500
    with pytest.raises(ToolError, match="error 500 on /api/tasks/\\d+/data"):
        CvatRemote().add_task(SETTINGS, str(pid), project(), "T", None, make_images(tmp_path, ["a.jpg"]))


def test_forbidden_json_body_becomes_a_sentence(cvat: FakeCvat, monkeypatch: pytest.MonkeyPatch) -> None:
    body = {"detail": "You have reached the maximum number of tasks for the free plan"}
    monkeypatch.setattr(FakeCvat, "list_projects", lambda self, kw: Resp(403, body))
    with pytest.raises(ToolError) as err:
        CvatRemote().find(SETTINGS, "x")
    assert str(err.value) == (
        "CVAT plan limit reached. CVAT says: You have reached the maximum number of tasks for the free plan."
    )


# -- differences (PATCH) ------------------------------------------------------------------------------
def test_write_sends_differences_and_never_a_put(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    frame_ann(cvat, pid, tid)
    before = {s["id"]: s for s in CvatRemote()._api(SETTINGS).get(f"/api/tasks/{tid}/annotations")["shapes"]}
    moved = [Label("cat", bbox=[0.11, 0.1, 0.5, 0.5]), Label("dog", bbox=[0.6, 0.6, 0.2, 0.2])]
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:0": moved})
    assert not [c for c in cvat.calls if c[0] == "PUT"]
    actions = [c[2]["params"]["action"] for c in cvat.calls if c[0] == "PATCH" and "annotations" in c[1]]
    assert actions == ["update", "create"]  # nothing to delete; the cat moved, the dog is new
    after = {s["id"]: s for s in cvat.tasks[tid]["ann"]["shapes"]}
    assert set(before) <= set(after)  # every shape keeps its id
    cat = next(
        s for s in after.values() if s["type"] == "rectangle" and s["label_id"] == cvat.label_id(pid, "cat")
    )
    assert cat["points"] == pytest.approx([22.0, 10.0, 122.0, 60.0]) and cat["attributes"] == [
        {"spec_id": 1, "value": "red"}
    ]


def test_write_deletes_only_what_it_read(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:0": []})
    (delete,) = [c[2]["json"] for c in cvat.calls if c[0] == "PATCH" and "annotations" in c[1]]
    assert [s["frame"] for s in delete["shapes"]] == [0] and delete["tracks"] == [] and delete["tags"] == []
    assert [s["frame"] for s in cvat.tasks[tid]["ann"]["shapes"]] == [1]


def test_the_visibility_attribute_is_added_only_when_a_pose_needs_it(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    cvat.tasks[tid]["ann"]["tracks"] = []
    uniform = Label("cat", bbox=[0, 0, 1, 1], keypoints=[[0.1, 0.1, 2.0], [0.2, 0.2, 2.0]])
    CvatRemote().write(SETTINGS, str(pid), project(Task.KEYPOINTS), {f"{tid}:0": [uniform]})
    assert not [c for c in cvat.calls if c[0] == "PATCH" and c[1].startswith("/api/projects")]
    mixed = Label("cat", bbox=[0, 0, 1, 1], keypoints=[[0.1, 0.1, 2.0], [0.2, 0.2, 1.0]])
    CvatRemote().write(SETTINGS, str(pid), project(Task.KEYPOINTS), {f"{tid}:0": [mixed]})
    (patch,) = [c[2]["json"] for c in cvat.calls if c[0] == "PATCH" and c[1].startswith("/api/projects")]
    assert patch == {
        "labels": [
            {"id": cvat.label_id(pid, "cat"), "name": "cat", "attributes": [attributes._visibility_spec()]}
        ]
    }


def test_ensure_does_not_create_a_class_that_differs_only_in_case(cvat: FakeCvat) -> None:
    pid, _ = seeded(cvat)
    CvatRemote().ensure_classes(SETTINGS, str(pid), ["Cat", "DOG"])
    assert not [c for c in cvat.calls if c[0] == "PATCH"]


def test_classes_lists_the_labels_by_id(cvat: FakeCvat) -> None:
    pid, _ = seeded(cvat)
    found = CvatRemote().classes(SETTINGS, str(pid))
    assert found == {str(cvat.label_id(pid, "cat")): "cat", str(cvat.label_id(pid, "dog")): "dog"}


def test_a_shape_of_a_label_that_differs_in_case_keeps_its_label(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    big = cvat.new_id()
    cvat.labels.append({"id": big, "name": "Cat", "project_id": pid})
    cvat.tasks[tid]["ann"]["shapes"] = [rect(0, big, [20, 10, 120, 60])]
    moved = [Label("cat", bbox=[0.11, 0.1, 0.5, 0.5])]  # read as class cat, then moved a little
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:0": moved})
    (shape,) = cvat.tasks[tid]["ann"]["shapes"]
    assert shape["label_id"] == big and shape["points"] == pytest.approx([22, 10, 122, 60])


def test_a_server_error_carries_its_status_and_no_path_or_empty_body(
    cvat: FakeCvat, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(FakeCvat, "list_projects", lambda self, kw: Resp(500, {}))
    with pytest.raises(ToolError) as err:
        CvatRemote().find(SETTINGS, "x")
    assert (err.value.code, err.value.params) == ("cvat_error", {"http": 500})
    assert "CVAT says" not in str(err.value)


def test_the_plan_limit_has_its_own_code(cvat: FakeCvat, monkeypatch: pytest.MonkeyPatch) -> None:
    body = {"detail": "You have reached the maximum number of tasks for the free plan"}
    monkeypatch.setattr(FakeCvat, "list_projects", lambda self, kw: Resp(403, body))
    with pytest.raises(ToolError) as err:
        CvatRemote().find(SETTINGS, "x")
    assert err.value.code == "cvat_plan_limit"


def test_video_source_removes_the_temporary_file_when_the_download_breaks(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    tid = video_task(cvat, ["task.json", "data/clip.mp4"])
    monkeypatch.setattr(Resp, "iter_content", broken_stream)
    with pytest.raises(ToolError):
        CvatRemote().video_source(SETTINGS, str(tid), tmp_path / "dl")
    assert not (tmp_path / "dl" / "backup.zip").exists()
    assert cvat.last_download.closed


def test_video_source_removes_the_temporary_file_on_cancel_and_bad_archive(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    tid = video_task(cvat, ["task.json", "data/clip.mp4"])
    cvat.backup_zip = b"not a zip"
    with pytest.raises(ToolError, match="not a valid archive"):
        CvatRemote().video_source(SETTINGS, str(tid), tmp_path / "a")
    assert not (tmp_path / "a" / "backup.zip").exists()
    monkeypatch.setattr(Resp, "iter_content", cancelled_stream)
    with pytest.raises(KeyboardInterrupt):
        CvatRemote().video_source(SETTINGS, str(tid), tmp_path / "b")
    assert not (tmp_path / "b" / "backup.zip").exists()
