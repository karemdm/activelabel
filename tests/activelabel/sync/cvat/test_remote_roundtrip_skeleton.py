"""Poses of a project with named points go to the strict fake CVAT as skeletons of those points (#4002)."""

from pathlib import Path
from typing import Any

import pytest
from cvat_roundtrip_cases import (
    SETTINGS,
    TOL,
    Env,
    apply,
    first_push,
    flat,
    local,
    make_env,
    plan,
    px,
    set_local,
    shapes,
    sync,
)

from activelabel.labels.keypoints import cvat_schema
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync.cvat.shapes import ELEMENT_FIELDS, flat_labels

NAMES = ["nose", "left_eye", "right_eye"]
POSE = {"keypoint_names": NAMES, "keypoint_skeleton": [[0, 1], [0, 2]]}
KPS = [[0.1, 0.2, 2.0], [0.0, 0.0, 0.0], [0.5, 0.5, 1.0]]  # placed, not placed, occluded


def _posed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Env:
    labels = {0: [Label("cat", bbox=px(20, 20, 100, 50), keypoints=KPS)]}
    env = make_env(tmp_path, monkeypatch, Task.KEYPOINTS, labels=labels, schema=POSE)
    first_push(env)
    return env


def _label_rows(env: Env) -> list[dict[str, Any]]:
    listed = env.server.request(
        "GET", "https://cvat.test/api/labels", params={"project_id": env.pid, "page_size": 100}
    ).json()["results"]
    assert not any(r.get("parent_id") for r in listed)  # like CVAT: the parts come nested in the skeleton
    return flat_labels(listed)


def _parts(shape: dict[str, Any], env: Env) -> dict[str, dict[str, Any]]:
    names = {r["id"]: r["name"] for r in _label_rows(env)}
    return {names[el["label_id"]]: el for el in shape["elements"]}


def test_a_new_cvat_project_gets_skeleton_labels_of_the_points(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = _posed(tmp_path, monkeypatch)
    rows = _label_rows(env)
    tops = [r for r in rows if not r.get("parent_id")]
    assert [(r["name"], r["type"]) for r in tops] == [("cat", "skeleton"), ("dog", "skeleton")]
    cat = next(r["id"] for r in tops if r["name"] == "cat")
    assert [r["name"] for r in rows if r.get("parent_id") == cat] == NAMES
    assert all(r["type"] == "points" for r in rows if r.get("parent_id"))
    assert "data-label-id" in tops[0]["svg"] and "data-label-name" not in tops[0]["svg"]  # as CVAT stores it
    assert cvat_schema(rows) == (NAMES, [[0, 1], [0, 2]])  # the drawing CVAT keeps reads back


def test_a_pose_is_a_skeleton_with_the_unplaced_point_outside(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = _posed(tmp_path, monkeypatch)
    (shape,) = shapes(env)
    assert shape["type"] == "skeleton" and shape["points"] == []
    parts = _parts(shape, env)
    assert parts["nose"]["points"] == pytest.approx([20, 20]) and parts["nose"]["outside"] is False
    assert parts["left_eye"]["outside"] is True  # hidden in CVAT, not a point in the corner
    assert parts["right_eye"]["occluded"] is True and parts["right_eye"]["points"] == pytest.approx([100, 50])
    assert plan(env)["push"] == 0 and plan(env)["pull"] == 0


def test_a_point_edited_in_cvat_comes_back(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = _posed(tmp_path, monkeypatch)
    (shape,) = shapes(env)
    parts = [{k: el[k] for k in ELEMENT_FIELDS if k in el} for el in shape["elements"]]
    elements = [{**el, "outside": False, "points": [60, 30]} if el["outside"] else el for el in parts]
    env.server.edit_shape(env.tid, shape["id"], elements=elements)  # the eye placed in CVAT
    p, _ = sync(env)
    assert p["pull"] == 1
    assert flat(local(env, 0)[0].keypoints) == pytest.approx([0.1, 0.2, 2, 0.3, 0.3, 2, 0.5, 0.5, 1], abs=TOL)


def test_a_class_added_later_is_created_as_a_skeleton(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = _posed(tmp_path, monkeypatch)
    env.project = env.store.update(env.project.id, classes=["cat", "dog", "bird"])
    set_local(env, 1, [Label("bird", bbox=px(10, 10, 60, 60), keypoints=[[0.05, 0.1, 2.0]])])
    p = plan(env)
    assert p["classes_new"] == ["bird"]  # listed in the review before it is created
    apply(env, p["plan_id"])
    bird = next(r for r in _label_rows(env) if r["name"] == "bird")
    assert bird["type"] == "skeleton"
    (shape,) = [s for s in shapes(env) if s["label_id"] == bird["id"]]
    assert [el["outside"] for el in shape["elements"]] == [False, True, True]


def test_a_skeleton_created_for_nothing_goes_with_its_points(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = _posed(tmp_path, monkeypatch)
    before = len(env.server.labels)
    created = env.remote.ensure_classes(SETTINGS, env.rid, ["cat", "bird"], env.project)
    assert list(created) == ["bird"] and len(env.server.labels) == before + 1 + len(NAMES)
    env.remote.drop_classes(SETTINGS, env.rid, created)  # the apply failed before sending (#3937)
    assert len(env.server.labels) == before


def test_a_class_cvat_has_as_any_keeps_points_both_ways(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    labels = {0: [Label("cat", bbox=px(20, 20, 100, 50), keypoints=[[0.1, 0.2, 2.0], [0.5, 0.5, 2.0]])]}
    env = make_env(tmp_path, monkeypatch, Task.KEYPOINTS, labels=labels)  # points not named: labels "any"
    first_push(env)
    env.project = env.store.update(env.project.id, keypoint_names=["a", "b"])
    (shape,) = shapes(env)
    assert shape["type"] == "points"
    env.server.edit_shape(env.tid, shape["id"], points=[20, 20, 120, 30])
    sync(env)  # the old points shape is still read
    assert flat(local(env, 0)[0].keypoints) == pytest.approx([0.1, 0.2, 2, 0.6, 0.3, 2], abs=TOL)
    assert {r["type"] for r in _label_rows(env)} == {"any"}
