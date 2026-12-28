"""The adapter against the strict fake CVAT: what the fake refuses, and the push and pull of each type."""

from pathlib import Path

import pytest
from cvat_roundtrip_cases import (  # noqa: F401  (pytest fixtures)
    RING_A,
    RING_B,
    RING_C,
    TOL,
    Env,
    H,
    W,
    apply,
    decorate,
    detection,
    first_push,
    flat,
    frame_of,
    local,
    make_env,
    plan,
    poly,
    px,
    rect,
    rel_box,
    rel_poly,
    rel_ring,
    rotated_box,
    rows,
    same_without_ids,
    set_local,
    shapes,
    sync,
    two_part_env,
)

from activelabel.core.constants import ACTIVE, EXCLUDED
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task


# -- the fake itself: it must be as strict as CVAT, or the tests below prove nothing --------------------
def test_fake_refuses_what_cvat_refuses(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(tmp_path, monkeypatch)
    first_push(env)
    server, cat = env.server, env.label_id("cat")
    good = rect(0, cat, [1, 2, 3, 4])
    bad_bodies = {
        "unknown label": {"shapes": [{**good, "label_id": 99999}]},
        "unknown field": {"shapes": [{**good, "color": "red"}]},
        "3 numbers": {"shapes": [{**good, "points": [1, 2, 3]}]},
        "frame outside": {"shapes": [{**good, "frame": 3}]},
        "negative frame": {"shapes": [{**good, "frame": -1}]},
        "id in a PUT": {"shapes": [{**good, "id": 7}]},
        "polygon with 2 points": {"shapes": [{**good, "type": "polygon", "points": [1, 2, 3, 4]}]},
        "rotated polygon": {
            "shapes": [{**good, "type": "polygon", "points": [1, 2, 3, 4, 5, 6], "rotation": 5}]
        },
        "attribute of another label": {"shapes": [{**good, "attributes": [{"spec_id": 1, "value": "x"}]}]},
        "unknown top key": {"shapes": [], "extra": []},
        "skeleton without parts": {"shapes": [{**good, "type": "skeleton", "points": []}]},
        "track on a bad frame": {
            "tracks": [
                {
                    "frame": 9,
                    "label_id": cat,
                    "shapes": [{"type": "rectangle", "frame": 9, "points": [1, 2, 3, 4]}],
                }
            ]
        },
    }
    for why, body in bad_bodies.items():
        before = server.annotations(env.tid)
        answer = server.request("PUT", f"https://cvat.test/api/tasks/{env.tid}/annotations", json=body)
        assert answer.status_code == 400, why
        assert server.annotations(env.tid) == before, why  # nothing half written
    assert server.request("PUT", "https://cvat.test/api/tasks/99999/annotations", json={}).status_code == 404


def test_fake_put_replaces_and_assigns_new_ids(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(tmp_path, monkeypatch)
    first_push(env)
    server, cat = env.server, env.label_id("cat")
    body = {"shapes": [rect(0, cat, [1, 2, 3, 4])]}
    url = f"https://cvat.test/api/tasks/{env.tid}/annotations"
    assert server.request("PUT", url, json=body).status_code == 200
    first = server.annotations(env.tid)["shapes"][0]
    assert first["rotation"] == 0 and first["occluded"] is False and first["source"] == "manual"
    server.request("PUT", url, json=body)
    second = server.annotations(env.tid)["shapes"][0]
    assert second["id"] != first["id"] and len(server.annotations(env.tid)["shapes"]) == 1
    # PATCH create / update / delete
    made = server.request(
        "PATCH", url, params={"action": "create"}, json={"shapes": [rect(1, cat, [5, 6, 7, 8])]}
    )
    new_id = made.json()["shapes"][0]["id"]
    upd = {"shapes": [{**rect(1, cat, [9, 9, 9, 9]), "id": new_id}]}
    assert server.request("PATCH", url, params={"action": "update"}, json=upd).status_code == 200
    assert server.shape(env.tid, new_id)["points"] == [9, 9, 9, 9]
    ghost = {"shapes": [{**rect(1, cat, [9, 9, 9, 9]), "id": 424242}]}
    assert server.request("PATCH", url, params={"action": "update"}, json=ghost).status_code == 400
    assert server.request("PATCH", url, params={"action": "delete"}, json=upd).status_code == 200
    assert [s["frame"] for s in shapes(env)] == [0]


def test_fake_job_endpoints_use_task_frames(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(tmp_path, monkeypatch, count=7, job_size=3)
    first_push(env)
    server, cat = env.server, env.label_id("cat")
    jobs = server.jobs_of(env.tid)
    assert [(j["start_frame"], j["stop_frame"]) for j in jobs] == [(0, 2), (3, 5), (6, 6)]
    server.put(env.tid, {"shapes": [rect(1, cat, [1, 1, 2, 2]), rect(4, cat, [3, 3, 4, 4])]})
    second = f"https://cvat.test/api/jobs/{jobs[1]['id']}/annotations"
    assert [s["frame"] for s in server.request("GET", second).json()["shapes"]] == [4]  # task frame, not 1
    wrong = server.request(
        "PATCH", second, params={"action": "create"}, json={"shapes": [rect(1, cat, [1, 1, 2, 2])]}
    )
    assert wrong.status_code == 400  # frame 1 is not in the second job
    server.request("PUT", second, json={"shapes": [rect(5, cat, [7, 7, 8, 8])]})
    assert sorted(s["frame"] for s in shapes(env)) == [1, 5]  # the other jobs are untouched


# -- push: local labels -> CVAT payloads ----------------------------------------------------------------
def test_push_detection_payload(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(
        tmp_path,
        monkeypatch,
        labels={
            0: [rel_box("cat", 20, 20, 80, 60)],
            1: [rel_box("dog", 100, 10, 140, 40), rel_box("cat", 0, 0, 200, 100)],
        },
    )
    result = first_push(env)
    assert result["tasks_created"] == 1 and env.server.label_names(env.pid) == ["cat", "dog"]
    assert all(x["type"] == "any" for x in env.server.labels.values())
    put = env.server.calls("PUT", f"/api/tasks/{env.tid}/annotations")[-1].body
    assert set(put) == {"version", "tags", "shapes", "tracks"} and put["tags"] == [] and put["tracks"] == []
    got = sorted((s["frame"], s["label_id"], tuple(round(v, 6) for v in s["points"])) for s in put["shapes"])
    cat, dog = env.label_id("cat"), env.label_id("dog")
    assert got == [(0, cat, (20, 20, 80, 60)), (1, cat, (0, 0, 200, 100)), (1, dog, (100, 10, 140, 40))]
    for s in put["shapes"]:  # the defaults CVAT needs, and no ids
        assert s["type"] == "rectangle" and s["rotation"] == 0 and s["occluded"] is False and "id" not in s
        assert s["source"] == "manual" and s["attributes"] == [] and s["z_order"] == 0 and s["group"] == 0
    assert [f["name"] for f in env.server.tasks[env.tid].frames] == ["img0.png", "img1.png", "img2.png"]
    assert [frame_of(env, i) for i in range(3)] == [0, 1, 2]


def test_push_segmentation_payload(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ring_a = [(20, 10), (100, 10), (60, 80)]
    ring_b = [(120, 20), (180, 20), (180, 60), (120, 60)]
    two = Label(
        "dog",
        bbox=px(20, 10, 180, 80),
        polygons=[[[x / W, y / H] for x, y in ring_a], [[x / W, y / H] for x, y in ring_b]],
    )
    env = make_env(tmp_path, monkeypatch, Task.SEGMENTATION, labels={0: [rel_poly("cat", ring_a)], 1: [two]})
    first_push(env)
    cat, dog = env.label_id("cat"), env.label_id("dog")
    assert rows(env) == [
        (0, cat, "polygon", (20, 10, 100, 10, 60, 80)),
        (1, dog, "polygon", (20, 10, 100, 10, 60, 80)),
        (1, dog, "polygon", (120, 20, 180, 20, 180, 60, 120, 60)),
    ]


def test_two_part_polygon_object_stays_one_object_after_a_roundtrip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ring_a = [(20, 10), (100, 10), (60, 80)]
    ring_b = [(120, 20), (180, 20), (180, 60), (120, 60)]
    two = Label(
        "dog",
        bbox=px(20, 10, 180, 80),
        polygons=[[[x / W, y / H] for x, y in ring_a], [[x / W, y / H] for x, y in ring_b]],
    )
    env = make_env(tmp_path, monkeypatch, Task.SEGMENTATION, labels={0: [rel_poly("cat", ring_a)], 1: [two]})
    first_push(env)
    groups = [s["group"] for s in shapes(env, 1)]
    assert len(groups) == 2 and groups[0] == groups[1] > 0  # the parts share a CVAT group
    assert [s["group"] for s in shapes(env, 0)] == [0]  # a single-part object is not grouped
    plan, _ = sync(env)
    assert (plan["pull"], plan["push"]) == (0, 0)
    (back,) = local(env, 1)
    assert back.label == "dog" and len(back.polygons) == 2
    assert back.bbox == pytest.approx(px(20, 10, 180, 80), abs=TOL)


def test_parts_sent_before_grouping_are_grouped_by_the_next_sync(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Parts CVAT has as loose objects (an older version) are one object here: sync groups them (#649)."""
    env = two_part_env(tmp_path, monkeypatch)
    for s in shapes(env, 1):
        env.server.edit_shape(env.tid, s["id"], group=0)  # as an older ActiveLabel sent them
    p = plan(env)
    assert (p["pull"], p["push"], p["conflicts"]) == (0, 1, [])
    apply(env, p["plan_id"])
    groups = [s["group"] for s in shapes(env, 1)]
    assert len(groups) == 2 and groups[0] == groups[1] > 0
    assert len(local(env, 1)) == 1 and len(local(env, 1)[0].polygons or []) == 2
    p2 = plan(env)
    assert (p2["pull"], p2["push"], p2["conflicts"]) == (0, 0, [])


def test_a_loose_part_moved_in_cvat_before_grouping_stays_in_the_object(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Loose parts (an older version) and one moved in CVAT: taken as the object, grouped by the next sync."""
    env = two_part_env(tmp_path, monkeypatch)
    for s in shapes(env, 1):
        env.server.edit_shape(env.tid, s["id"], group=0)
    moved = shapes(env, 1)[1]
    env.server.edit_shape(env.tid, moved["id"], points=[130, 20, 190, 20, 190, 60, 130, 60])
    p, _ = sync(env)
    assert (p["pull"], p["push"], p["conflicts"]) == (1, 0, [])
    (dog,) = local(env, 1)
    assert len(dog.polygons or []) == 2 and dog.bbox == pytest.approx(px(20, 10, 190, 80), abs=TOL)
    p2, _ = sync(env)
    assert (p2["pull"], p2["push"]) == (0, 1)
    groups = [s["group"] for s in shapes(env, 1)]
    assert len(groups) == 2 and groups[0] == groups[1] > 0
    p3 = plan(env)
    assert (p3["pull"], p3["push"]) == (0, 0)


def test_a_loose_part_moved_far_in_cvat_is_an_object_of_its_own(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = two_part_env(tmp_path, monkeypatch)
    for s in shapes(env, 1):
        env.server.edit_shape(env.tid, s["id"], group=0)
    far = shapes(env, 1)[1]
    env.server.edit_shape(env.tid, far["id"], points=[10, 60, 40, 60, 40, 90])  # no overlap with where it was
    sync(env)
    assert sorted(len(lb.polygons or []) for lb in local(env, 1)) == [1, 1]


def test_one_part_moved_in_cvat_stays_in_the_object(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = two_part_env(tmp_path, monkeypatch)
    moved = shapes(env, 1)[1]
    env.server.edit_shape(env.tid, moved["id"], points=[130, 20, 190, 20, 190, 60, 130, 60])
    p, _ = sync(env)
    assert p["pull"] == 1
    (dog,) = local(env, 1)
    assert len(dog.polygons or []) == 2 and dog.bbox == pytest.approx(px(20, 10, 190, 80), abs=TOL)
    assert len({s["group"] for s in shapes(env, 1)}) == 1
    p2 = plan(env)
    assert (p2["pull"], p2["push"]) == (0, 0)


def test_one_part_deleted_in_cvat_leaves_a_one_part_object(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = two_part_env(tmp_path, monkeypatch)
    env.server.delete_shape(env.tid, shapes(env, 1)[1]["id"])
    sync(env)
    (dog,) = local(env, 1)
    assert len(dog.polygons or []) == 1
    assert plan(env)["push"] == 0


def test_part_added_in_cvat_joins_its_group_or_stays_apart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = two_part_env(tmp_path, monkeypatch)
    group = shapes(env, 1)[0]["group"]
    dog = env.label_id("dog")
    ring = [5, 60, 40, 60, 40, 95]
    env.server.add_shape(env.tid, {**poly(1, dog, ring), "group": group})  # a third part, same group
    env.server.add_shape(env.tid, poly(1, dog, [60, 60, 90, 60, 90, 90]))  # a loose dog, no group
    sync(env)
    found = sorted(len(lb.polygons or []) for lb in local(env, 1))
    assert found == [1, 3]
    assert plan(env)["push"] == 0
    set_local(env, 1, local(env, 1))  # an edit here keeps both groupings in CVAT
    sync(env)
    assert sorted(s["group"] for s in shapes(env, 1)).count(group) == 3


def test_a_group_made_in_cvat_keeps_its_other_shapes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Dog polygons grouped by hand with a cat: one dog; a part added here joins the group."""
    env = make_env(tmp_path, monkeypatch, Task.SEGMENTATION, labels={0: [rel_poly("cat", RING_A)]})
    first_push(env)
    dog, cat = env.label_id("dog"), env.label_id("cat")
    for ring in (RING_A, RING_B):
        env.server.add_shape(env.tid, {**poly(1, dog, [v for p in ring for v in p]), "group": 7})
    env.server.add_shape(env.tid, {**poly(1, cat, [60, 60, 90, 60, 90, 90]), "group": 7})
    sync(env)
    by_class = {lb.label: lb for lb in local(env, 1)}
    assert len(by_class["dog"].polygons or []) == 2 and len(by_class["cat"].polygons or []) == 1
    by_class["dog"].polygons = [*(by_class["dog"].polygons or []), rel_ring(RING_C)]
    by_class["dog"].bbox = px(5, 10, 180, 95)
    set_local(env, 1, list(by_class.values()))
    sync(env)
    assert [s["group"] for s in shapes(env, 1)] == [7, 7, 7, 7]
    (back,) = [lb for lb in local(env, 1) if lb.label == "dog"]
    assert len(back.polygons or []) == 3


def test_push_keypoints_payload_with_missing_points(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    kps = [[0.1, 0.2, 2.0], [0.0, 0.0, 0.0], [0.5, 0.5, 2.0]]
    label = Label("cat", bbox=px(20, 20, 100, 50), keypoints=kps)
    env = make_env(tmp_path, monkeypatch, Task.KEYPOINTS, labels={0: [label]})
    first_push(env)
    (shape,) = shapes(env)
    assert shape["type"] == "points" and shape["frame"] == 0 and shape["label_id"] == env.label_id("cat")
    assert shape["points"] == pytest.approx([20, 20, 0, 0, 100, 50])  # missing point: the top-left corner
    assert shape["occluded"] is False


def test_push_classification_payload_is_tags_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(tmp_path, monkeypatch, Task.CLASSIFICATION, labels={0: [Label("cat")], 2: [Label("dog")]})
    first_push(env)
    ann = env.server.annotations(env.tid)
    assert ann["shapes"] == [] and ann["tracks"] == []
    assert sorted((t["frame"], t["label_id"]) for t in ann["tags"]) == [
        (0, env.label_id("cat")),
        (2, env.label_id("dog")),
    ]


# -- pull: edits made in CVAT -> local store ------------------------------------------------------------
def test_pull_detection_edits_from_cvat(detection: Env) -> None:
    env, srv = detection, detection.server
    a, b = shapes(env, 0)
    (c,) = shapes(env, 1)
    srv.edit_shape(env.tid, a["id"], points=[30, 25, 90, 70])  # moved and resized
    srv.edit_shape(env.tid, b["id"], label_id=env.label_id("cat"))  # class changed
    srv.delete_shape(env.tid, c["id"])
    srv.add_shape(env.tid, rect(2, env.label_id("dog"), [40, 10, 100, 50]))
    p, result = sync(env)
    assert (p["pull"], p["push"], p["conflicts"]) == (3, 0, []) and result["pulled"] == 3
    assert [(lb.label, flat(lb.bbox)) for lb in local(env, 0)] == [
        ("cat", pytest.approx(px(30, 25, 90, 70), abs=TOL)),
        ("cat", pytest.approx(px(100, 10, 140, 40), abs=TOL)),
    ]
    assert local(env, 1) == []
    assert [(lb.label, flat(lb.bbox)) for lb in local(env, 2)] == [
        ("dog", pytest.approx(px(40, 10, 100, 50), abs=TOL))
    ]
    p2 = plan(env)  # and now both sides agree
    assert (p2["pull"], p2["push"], p2["conflicts"]) == (0, 0, [])


def test_pull_occluded_z_order_and_group_are_not_changes(detection: Env) -> None:
    env, srv = detection, detection.server
    for s in shapes(env, 0):
        srv.edit_shape(env.tid, s["id"], occluded=True, z_order=4, group=2, source="auto")
    assert plan(env)["pull"] == 0
    assert [lb.label for lb in local(env, 0)] == ["cat", "dog"]  # still there, untouched


def test_defect_rotated_rectangle_is_read_as_unrotated(detection: Env) -> None:
    """A rectangle rotated by 30 degrees in CVAT must reach the project as the box that encloses it."""
    env, srv = detection, detection.server
    cat_shape = shapes(env, 1)[0]  # [50, 25, 150, 75]
    srv.edit_shape(env.tid, cat_shape["id"], rotation=30)
    sync(env)
    (label,) = local(env, 1)
    x0, y0, x1, y1 = rotated_box([50, 25, 150, 75], 30)
    assert flat(label.bbox) == pytest.approx(px(x0, y0, x1, y1), abs=1e-4)


def test_rotated_rectangle_survives_a_push_of_its_frame(detection: Env) -> None:
    """The project keeps the enclosing box; a push of another box of the frame keeps the rotated one."""
    env, srv = detection, detection.server
    a, _ = shapes(env, 0)
    srv.edit_shape(env.tid, a["id"], rotation=30, z_order=2)
    sync(env)  # whatever the project reads, a local edit of another box of the frame follows
    set_local(env, 0, [*local(env, 0)[:1], rel_box("dog", 110, 15, 150, 45)])
    sync(env)
    kept = [s for s in shapes(env, 0) if s["rotation"] == 30]
    assert len(kept) == 1 and kept[0]["z_order"] == 2


def test_pull_ignores_shapes_of_unknown_label_ids_and_deleted_frames(detection: Env) -> None:
    env, srv = detection, detection.server
    srv.delete_frames(env.tid, [1])
    p, _ = sync(env)
    assert p["remove_local"] == 1
    manifest = {r.id: r for r in Manifest(env.dir).all()}
    assert [manifest[i].status for i in env.ids] == [ACTIVE, EXCLUDED, ACTIVE]
    assert shapes(env, 1)  # CVAT keeps the annotations of a deleted frame
    srv.tasks[env.tid].deleted = []  # restored in CVAT
    p2, _ = sync(env)
    assert p2["restore_local"] == 1
    assert {r.id: r.status for r in Manifest(env.dir).all()}[env.ids[1]] == ACTIVE


def test_pull_segmentation_edits_from_cvat(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tri = [(20, 10), (100, 10), (60, 80)]
    env = make_env(
        tmp_path,
        monkeypatch,
        Task.SEGMENTATION,
        labels={0: [rel_poly("cat", tri)], 1: [rel_poly("dog", tri)]},
    )
    first_push(env)
    srv = env.server
    (p0,) = shapes(env, 0)
    (p1,) = shapes(env, 1)
    srv.edit_shape(env.tid, p0["id"], points=[20, 10, 100, 10, 80, 90])  # one vertex moved
    srv.delete_shape(env.tid, p1["id"])
    srv.add_shape(
        env.tid,
        {
            "type": "polygon",
            "frame": 2,
            "label_id": env.label_id("dog"),
            "points": [10, 10, 50, 10, 50, 50, 10, 50],
        },
    )
    p, _ = sync(env)
    assert p["pull"] == 3
    (moved,) = local(env, 0)
    assert flat(moved.polygons) == pytest.approx([0.1, 0.1, 0.5, 0.1, 0.4, 0.9], abs=TOL)
    assert flat(moved.bbox) == pytest.approx(px(20, 10, 100, 90), abs=TOL)
    assert local(env, 1) == []
    (added,) = local(env, 2)
    assert (
        added.label == "dog"
        and len(added.polygons[0]) == 4
        and flat(added.bbox) == pytest.approx(px(10, 10, 50, 50), abs=TOL)
    )
    assert plan(env)["pull"] == 0


def test_pull_keypoints_edits_from_cvat(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    label = Label(
        "cat", bbox=px(20, 20, 100, 50), keypoints=[[0.1, 0.2, 2.0], [0.5, 0.25, 2.0], [0.25, 0.5, 2.0]]
    )
    env = make_env(tmp_path, monkeypatch, Task.KEYPOINTS, labels={0: [label], 1: [label]})
    first_push(env)
    (s0,) = shapes(env, 0)
    (s1,) = shapes(env, 1)
    env.server.edit_shape(env.tid, s0["id"], points=[20, 20, 120, 30, 50, 50])  # the second point moved
    env.server.edit_shape(
        env.tid, s1["id"], points=[20, 20, 0, 0, 50, 50]
    )  # the second point is "not labeled"
    p, _ = sync(env)
    assert p["pull"] == 2
    assert flat(local(env, 0)[0].keypoints) == pytest.approx(
        [0.1, 0.2, 2, 0.6, 0.3, 2, 0.25, 0.5, 2], abs=TOL
    )
    assert flat(local(env, 1)[0].keypoints) == pytest.approx([0.1, 0.2, 2, 0, 0, 0, 0.25, 0.5, 2], abs=TOL)
    env.server.edit_shape(env.tid, s0["id"], occluded=True)  # occluded: labeled but not visible
    sync(env)
    assert [k[2] for k in local(env, 0)[0].keypoints] == [1.0, 1.0, 1.0]


def test_pull_classification_tags_from_cvat(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(tmp_path, monkeypatch, Task.CLASSIFICATION, labels={0: [Label("cat")], 1: [Label("dog")]})
    first_push(env)
    tags = env.server.annotations(env.tid)["tags"]
    t0 = next(t for t in tags if t["frame"] == 0)
    env.server.anns[env.tid]["tags"] = [t for t in tags if t["frame"] != 1]  # tag of img1 deleted
    env.server.anns[env.tid]["tags"][0] = {**t0, "label_id": env.label_id("dog")}  # img0 cat -> dog
    env.server.add_tag(env.tid, 2, env.label_id("cat"))
    p, _ = sync(env)
    assert p["pull"] == 3
    assert (
        [lb.label for lb in local(env, 0)] == ["dog"]
        and local(env, 1) == []
        and [lb.label for lb in local(env, 2)] == ["cat"]
    )


def test_push_keeps_untouched_shapes_exactly(detection: Env) -> None:
    env = detection
    cat, dog = env.label_id("cat"), env.label_id("dog")
    before = decorate(env)
    # the same image gets a third box locally; the other two boxes are not edited
    sync(env)  # the decorations change nothing the project sees (the rotation gives the enclosing box)
    set_local(env, 0, [*local(env, 0), rel_box("cat", 150, 60, 190, 90)])
    p, _ = sync(env)
    assert p["push"] == 1
    after = {(s["label_id"], tuple(round(v, 6) for v in s["points"])): s for s in shapes(env, 0)}
    assert same_without_ids(after[(cat, (20, 20, 80, 60))], before[cat])
    assert same_without_ids(after[(dog, (100, 10, 140, 40))], before[dog])
    new = after[(cat, (150, 60, 190, 90))]
    assert (
        new["rotation"] == 0 and new["occluded"] is False and new["attributes"] == [] and new["z_order"] == 0
    )


def test_defect_push_renumbers_the_ids_of_untouched_shapes(detection: Env) -> None:
    """A push is a PUT of the whole task: every shape gets a new id, also the ones nobody touched."""
    env = detection
    ids_before = {s["id"] for s in shapes(env)}
    set_local(env, 2, [rel_box("dog", 40, 10, 100, 50)])
    sync(env)
    assert ids_before <= {s["id"] for s in shapes(env)}


def test_defect_edited_box_loses_its_attributes_in_cvat(detection: Env) -> None:
    """Moving a box locally replaces the CVAT shape by a fresh one: attributes, occluded, z_order are lost."""
    env = detection
    before = decorate(env)
    cat = env.label_id("cat")
    sync(env)  # the dog turned in CVAT comes as its enclosing box (#359)
    set_local(env, 0, [rel_box("cat", 25, 22, 85, 62), local(env, 0)[1]])  # the cat moved a little
    p, _ = sync(env)
    assert p["push"] == 1
    moved = next(s for s in shapes(env, 0) if s["label_id"] == cat)
    assert moved["points"] == pytest.approx([25, 22, 85, 62])
    assert (
        moved["attributes"] == before[cat]["attributes"]
        and moved["occluded"] is True
        and moved["z_order"] == 3
    )


def test_push_local_edits_detection(detection: Env) -> None:
    env = detection
    set_local(
        env, 0, [rel_box("cat", 30, 25, 90, 70), rel_box("cat", 100, 10, 140, 40)]
    )  # moved, class changed
    set_local(env, 1, [])
    set_local(env, 2, [rel_box("dog", 40, 10, 100, 50)])
    p, result = sync(env)
    assert (p["push"], p["pull"]) == (3, 0) and result["pushed"] == 3
    cat, dog = env.label_id("cat"), env.label_id("dog")
    assert rows(env) == [
        (0, cat, "rectangle", (30, 25, 90, 70)),
        (0, cat, "rectangle", (100, 10, 140, 40)),
        (2, dog, "rectangle", (40, 10, 100, 50)),
    ]
    assert plan(env)["push"] == 0


def test_push_local_edits_segmentation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tri = [(20, 10), (100, 10), (60, 80)]
    env = make_env(tmp_path, monkeypatch, Task.SEGMENTATION, labels={0: [rel_poly("cat", tri)]})
    first_push(env)
    set_local(env, 0, [rel_poly("cat", [(20, 10), (100, 10), (70, 90)])])
    set_local(env, 1, [rel_poly("dog", [(10, 10), (50, 10), (50, 50), (10, 50)])])
    p, _ = sync(env)
    assert p["push"] == 2
    cat, dog = env.label_id("cat"), env.label_id("dog")
    assert rows(env) == [
        (0, cat, "polygon", (20, 10, 100, 10, 70, 90)),
        (1, dog, "polygon", (10, 10, 50, 10, 50, 50, 10, 50)),
    ]
    assert plan(env)["pull"] == 0


def test_push_local_edits_keypoints(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    label = Label(
        "cat", bbox=px(20, 20, 100, 50), keypoints=[[0.1, 0.2, 2.0], [0.5, 0.25, 2.0], [0.25, 0.5, 2.0]]
    )
    env = make_env(tmp_path, monkeypatch, Task.KEYPOINTS, labels={0: [label]})
    first_push(env)
    moved = Label(
        "cat", bbox=px(20, 20, 50, 50), keypoints=[[0.1, 0.2, 2.0], [0.0, 0.0, 0.0], [0.25, 0.5, 2.0]]
    )
    set_local(env, 0, [moved])
    p, _ = sync(env)
    assert p["push"] == 1
    (shape,) = shapes(env)
    assert shape["points"] == pytest.approx([20, 20, 0, 0, 50, 50])
    assert plan(env)["pull"] == 0


def test_defect_keypoint_visibility_one_is_lost_in_the_round_trip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A point 'labeled but not visible' (visibility 1) is sent as a plain point and comes back as visible."""
    pts = [[0.1, 0.2, 2.0], [0.5, 0.25, 1.0], [0.25, 0.5, 2.0]]
    label = Label("cat", bbox=px(20, 20, 100, 50), keypoints=pts)
    env = make_env(tmp_path, monkeypatch, Task.KEYPOINTS, labels={0: [label]})
    first_push(env)
    sync(env)
    assert [k[2] for k in local(env, 0)[0].keypoints] == [2.0, 1.0, 2.0]


def test_defect_keypoint_bbox_of_the_project_is_replaced_by_the_points_box(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A pose object has its own box (COCO); CVAT has none: the next sync replaces it by the points' box."""
    label = Label(
        "cat", bbox=px(10, 10, 190, 90), keypoints=[[0.1, 0.2, 2.0], [0.5, 0.25, 2.0], [0.25, 0.5, 2.0]]
    )
    env = make_env(tmp_path, monkeypatch, Task.KEYPOINTS, labels={0: [label]})
    first_push(env)
    p, _ = sync(env)
    assert (p["pull"], p["push"]) == (0, 0)
    assert flat(local(env, 0)[0].bbox) == pytest.approx(px(10, 10, 190, 90), abs=TOL)


def test_a_pose_without_a_box_comes_back_without_one_and_counts_as_unchanged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#3385: a pose saved with no box (a model's suggestion) is not a pull on the next sync."""
    label = Label("cat", keypoints=[[0.2, 0.3, 2.0], [0.4, 0.6, 2.0], [0.0, 0.0, 0.0]])
    env = make_env(tmp_path, monkeypatch, Task.KEYPOINTS, labels={0: [label]})
    first_push(env)
    p, _ = sync(env)
    assert (p["pull"], p["push"]) == (0, 0)
    assert local(env, 0)[0].bbox is None
    (shape,) = shapes(env, 0)
    env.server.edit_shape(env.tid, shape["id"], points=[40, 30, 100, 60, 0, 0])  # the second point moved
    p, _ = sync(env)
    assert p["pull"] == 1
    assert local(env, 0)[0].bbox == pytest.approx(
        [0.17, 0.27, 0.36, 0.36]
    )  # the points' box + 10%, as poseBox


def test_push_local_edits_classification(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(tmp_path, monkeypatch, Task.CLASSIFICATION, labels={0: [Label("cat")], 1: [Label("dog")]})
    first_push(env)
    set_local(env, 0, [Label("dog")])
    set_local(env, 1, [])
    set_local(env, 2, [Label("cat")])
    p, _ = sync(env)
    assert p["push"] == 3
    tags = sorted((t["frame"], t["label_id"]) for t in env.server.annotations(env.tid)["tags"])
    assert tags == [(0, env.label_id("dog")), (2, env.label_id("cat"))]
    assert plan(env)["push"] == 0


def test_second_sync_is_a_no_op_for_every_type(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tri = [(20, 10), (100, 10), (60, 80)]
    kps = [[0.1, 0.2, 2.0], [0.5, 0.25, 2.0], [0.25, 0.5, 2.0]]
    cases = {
        Task.DETECTION: [rel_box("cat", 20, 20, 80, 60)],
        Task.SEGMENTATION: [rel_poly("cat", tri)],
        Task.KEYPOINTS: [Label("cat", bbox=px(20, 20, 100, 50), keypoints=kps)],
        Task.CLASSIFICATION: [Label("cat")],
    }
    for task, labels in cases.items():
        env = make_env(tmp_path / task.value, monkeypatch, task, labels={0: labels})
        first_push(env)
        before = [r.body for r in env.server.calls("PUT", "/api/tasks")]
        p, _ = sync(env)
        assert (p["pull"], p["push"], p["add"], p["conflicts"]) == (0, 0, 0, []), task
        assert [r.body for r in env.server.calls("PUT", "/api/tasks")] == before, task  # no second PUT
