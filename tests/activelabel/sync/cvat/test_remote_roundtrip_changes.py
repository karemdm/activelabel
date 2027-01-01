"""Both sides changed, labels, tasks, jobs, frames, video tracks and task names against the fake CVAT."""

from dataclasses import replace
from pathlib import Path

import pytest
from cvat_roundtrip_cases import (  # noqa: F401  (pytest fixtures)
    SETTINGS,
    TOL,
    DrawOnce,
    Env,
    add_unsupported,
    apply,
    detection,
    first_push,
    flat,
    local,
    make_env,
    plan,
    px,
    rect,
    rel_box,
    rotated_box,
    set_local,
    shapes,
    skeleton_env,
    sync,
    track_boxes,
    video,
)

from activelabel.annotations import links
from activelabel.annotations.suggestion_tracks import link_suggestions
from activelabel.annotations.tracks import CVAT_ID_MAX, next_track
from activelabel.core.constants import EXCLUDED
from activelabel.images.manifest import Manifest
from activelabel.labels.history import image_history, load_history, record_changes
from activelabel.labels.model import Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.sync.constants import RemoteChanged
from activelabel.workspace.tasks_store import TaskStore


# -- both sides changed ---------------------------------------------------------------------------------
def test_conflict_both_sides_changed_the_same_image(detection: Env) -> None:
    env, srv = detection, detection.server
    (c,) = shapes(env, 1)
    srv.edit_shape(env.tid, c["id"], points=[10, 10, 60, 60])
    set_local(env, 1, [rel_box("cat", 100, 20, 190, 90)])
    (d,) = [s for s in shapes(env, 0) if s["label_id"] == env.label_id("dog")]
    srv.edit_shape(env.tid, d["id"], points=[110, 10, 150, 40])  # img0: changed only in CVAT
    p = plan(env)
    assert [c["name"] for c in p["conflicts"]] == ["img1.png"] and p["pull"] == 1 and p["push"] == 0
    left = apply(env, p["plan_id"])  # no choice: the conflict is left as it is
    assert left["conflicts_left"] == 1 and left["pulled"] == 1
    assert flat(local(env, 1)[0].bbox) == pytest.approx(px(100, 20, 190, 90), abs=TOL)
    assert shapes(env, 1)[0]["points"] == [10, 10, 60, 60]
    # the conflict is still there, and resolving it "local" writes this project's side to CVAT
    p2 = plan(env)
    assert len(p2["conflicts"]) == 1
    apply(env, p2["plan_id"], default="local")
    assert shapes(env, 1)[0]["points"] == pytest.approx([100, 20, 190, 90])
    assert plan(env)["conflicts"] == []


def test_4174_a_label_accepted_in_a_batch_comes_back_as_it_was_or_corrected_when_edited_in_cvat(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    batch = [replace(rel_box("cat", 20, 20, 80, 60), source="accepted_batch")]
    batch.append(replace(rel_box("dog", 100, 10, 140, 40), source="accepted_batch"))
    env = make_env(tmp_path, monkeypatch, labels={0: batch})
    first_push(env)
    (dog,) = [s for s in shapes(env, 0) if s["label_id"] == env.label_id("dog")]
    env.server.edit_shape(env.tid, dog["id"], points=[104, 12, 144, 42])
    p = plan(env)
    assert p["pull"] == 1 and p["conflicts"] == []
    apply(env, p["plan_id"])
    assert [(lb.label, lb.source) for lb in local(env, 0)] == [
        ("cat", "accepted_batch"),
        ("dog", "corrected"),
    ]


def test_4245_labels_keep_their_stamps_through_a_round_trip_and_a_class_renamed_in_cvat(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    labels = [replace(rel_box("cat", 20, 20, 80, 60), source="confirmed"), rel_box("dog", 100, 10, 140, 40)]
    env = make_env(tmp_path, monkeypatch, labels={0: labels})
    record_changes(env.dir, {env.ids[0]: ([], labels)})  # as the annotator stamps them
    stamps = list(load_history(env.dir)[env.ids[0]]["stamps"].values())
    first_push(env)
    sync(env)  # nothing changed there: the labels come back as they went
    env.server.rename_label(env.label_id("cat"), "kitten")
    sync(env)
    back = load_annotations(env.dir).images[env.ids[0]]
    assert [(lb.label, lb.source) for lb in back] == [("kitten", "confirmed"), ("dog", None)]
    assert image_history(load_history(env.dir)[env.ids[0]], back)["stamps"] == stamps


def test_conflict_resolved_with_remote_overwrites_the_project(detection: Env) -> None:
    env = detection
    (c,) = shapes(env, 1)
    env.server.edit_shape(env.tid, c["id"], points=[10, 10, 60, 60])
    set_local(env, 1, [rel_box("cat", 100, 20, 190, 90)])
    p = plan(env)
    apply(env, p["plan_id"], resolutions={env.ids[1]: "remote"})
    assert flat(local(env, 1)[0].bbox) == pytest.approx(px(10, 10, 60, 60), abs=TOL)
    assert shapes(env, 1)[0]["points"] == [10, 10, 60, 60]


def test_conflict_edited_here_deleted_frame_there(detection: Env) -> None:
    env = detection
    env.server.delete_frames(env.tid, [1])
    set_local(env, 1, [rel_box("cat", 100, 20, 190, 90)])
    p = plan(env)
    assert p["conflicts"][0]["name"] == "img1.png" and p["remove_local"] == 0
    apply(env, p["plan_id"], default="local")  # keep my edit: the frame is restored in CVAT
    assert env.server.tasks[env.tid].deleted == []
    assert shapes(env, 1)[0]["points"] == pytest.approx([100, 20, 190, 90])


def test_direction_pull_and_push_never_conflict(detection: Env) -> None:
    env = detection
    (c,) = shapes(env, 1)
    env.server.edit_shape(env.tid, c["id"], points=[10, 10, 60, 60])
    set_local(env, 1, [rel_box("cat", 100, 20, 190, 90)])
    only_push = plan(env, direction="push")
    assert only_push["conflicts"] == [] and only_push["push"] == 1
    only_pull = plan(env, direction="pull")
    assert only_pull["conflicts"] == [] and only_pull["pull"] == 1
    apply(env, only_pull["plan_id"])
    assert flat(local(env, 1)[0].bbox) == pytest.approx(px(10, 10, 60, 60), abs=TOL)


def test_apply_refuses_when_cvat_changed_after_the_plan(detection: Env) -> None:
    env = detection
    set_local(env, 2, [rel_box("dog", 40, 10, 100, 50)])
    p = plan(env)
    env.server.add_shape(env.tid, rect(2, env.label_id("cat"), [1, 1, 30, 30]))  # drawn after the comparison
    puts = len(env.server.calls("PUT", "/api/tasks"))
    with pytest.raises(RemoteChanged):
        apply(env, p["plan_id"])
    assert len(env.server.calls("PUT", "/api/tasks")) == puts


def test_defect_a_shape_drawn_in_cvat_during_a_push_is_overwritten(detection: Env) -> None:
    """The push reads the task, then PUTs all of it: whatever a person draws in between is deleted."""
    env, srv = detection, detection.server
    set_local(env, 2, [rel_box("dog", 40, 10, 100, 50)])
    p = plan(env)
    srv.after[("GET", f"/api/tasks/{env.tid}/annotations")] = DrawOnce(env, [1, 1, 30, 30])
    apply(env, p["plan_id"])
    assert any(s["points"] == [1, 1, 30, 30] for s in shapes(env, 1))


# -- labels ---------------------------------------------------------------------------------------------
def test_label_renamed_in_cvat_comes_back_with_the_new_name(detection: Env) -> None:
    env = detection
    env.server.rename_label(env.label_id("cat"), "kitten")
    p, _ = sync(env)
    assert p["pull"] == 2  # img0 and img1 show the new name
    assert [lb.label for lb in local(env, 1)] == ["kitten"]
    assert "kitten" in (load_annotations(env.dir).classes)


def test_defect_label_renamed_in_cvat_is_created_again_by_the_next_push(detection: Env) -> None:
    """The old class stays in the project, so a later push adds a 'cat' label again to the CVAT project."""
    env = detection
    env.server.rename_label(env.label_id("cat"), "kitten")
    sync(env)
    set_local(env, 2, [rel_box("dog", 40, 10, 100, 50)])
    sync(env)
    assert env.server.label_names(env.pid) == ["kitten", "dog"]


def test_defect_labels_that_differ_only_in_case_are_merged_and_the_cvat_shape_changes_class(
    detection: Env,
) -> None:
    """CVAT has 'cat' and 'Cat'; the project folds them into 'cat' and a push relabels the 'Cat' shape."""
    env, srv = detection, detection.server
    big = srv._add_label(env.pid, {"name": "Cat"})["id"]  # noqa: SLF001 - what a person does in CVAT
    srv.add_shape(env.tid, rect(0, big, [150, 60, 190, 90]))
    sync(env)  # the 'Cat' shape arrives as class 'cat'
    set_local(env, 0, [*local(env, 0), rel_box("dog", 5, 5, 20, 20)])  # unrelated edit on the same frame
    sync(env)
    assert [s["label_id"] for s in shapes(env, 0) if s["points"] == [150, 60, 190, 90]] == [big]


def test_unsupported_shapes_are_kept_when_the_frame_is_pushed(detection: Env) -> None:
    env = detection
    add_unsupported(env)
    sync(env)
    set_local(env, 0, [*local(env, 0), rel_box("dog", 5, 5, 20, 20)])
    sync(env)
    kinds = sorted(s["type"] for s in shapes(env, 0))
    assert kinds == ["ellipse", "mask", "polyline", "rectangle", "rectangle", "rectangle"]


def test_defect_unsupported_shapes_are_silently_invisible(detection: Env) -> None:
    """Ellipses, polylines, masks, cuboids and skeletons never reach the project and nothing says so."""
    env = detection
    add_unsupported(env)
    p, result = sync(env)
    text = repr((p, result)).lower()
    assert any(
        word in text
        for word in ("ellipse", "mask", "polyline", "not converted", "unsupported", "skipped shapes")
    )


def test_defect_cvat_skeletons_are_not_read_as_keypoints(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The native way to annotate a pose in CVAT is a skeleton label; its shapes never arrive."""
    env = make_env(
        tmp_path,
        monkeypatch,
        Task.KEYPOINTS,
        labels={0: [Label("cat", bbox=px(20, 20, 100, 50), keypoints=[[0.1, 0.2, 2.0]])]},
    )
    first_push(env)
    srv = env.server
    sk = srv._add_label(  # noqa: SLF001 - what a person does in CVAT
        env.pid,
        {
            "name": "body",
            "type": "skeleton",
            "sublabels": [{"name": "head", "type": "points"}, {"name": "tail", "type": "points"}],
        },
    )
    head, tail = (s["id"] for s in sk["sublabels"])
    srv.add_shape(
        env.tid,
        {
            "type": "skeleton",
            "frame": 1,
            "label_id": sk["id"],
            "points": [],
            "elements": [
                {"type": "points", "label_id": head, "points": [40, 30]},
                {"type": "points", "label_id": tail, "points": [120, 60], "occluded": True},
            ],
        },
    )
    sync(env)
    (found,) = local(env, 1)
    assert flat(found.keypoints) == pytest.approx([0.2, 0.3, 2, 0.6, 0.6, 1], abs=TOL)


def test_a_skeleton_is_written_back_as_a_skeleton(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env, body, head, tail = skeleton_env(tmp_path, monkeypatch)
    sync(env)
    (before,) = shapes(env, 1)
    set_local(env, 1, [*local(env, 1), Label("cat", bbox=px(5, 5, 20, 20), keypoints=[[0.05, 0.1, 2.0]])])
    sync(env)  # another pose on the frame: the skeleton is left as it is
    assert [s for s in shapes(env, 1) if s["type"] == "skeleton"] == [before]
    (pose,) = [lb for lb in local(env, 1) if lb.label == "body"]
    pose.keypoints = [[0.25, 0.3, 2.0], [0.6, 0.6, 2.0]]  # head moved, tail visible now
    set_local(env, 1, [lb for lb in local(env, 1) if lb.label != "body"] + [pose])
    p, _ = sync(env)
    assert p["push"] == 1
    (after,) = [s for s in shapes(env, 1) if s["type"] == "skeleton"]
    parts = {el["label_id"]: el for el in after["elements"]}
    assert after["id"] == before["id"] and parts[head]["points"] == pytest.approx([50, 30])
    assert parts[tail]["occluded"] is False and not [
        s for s in shapes(env, 1) if s["label_id"] == body and s["type"] == "points"
    ]
    set_local(env, 2, [Label("body", bbox=px(10, 10, 30, 30), keypoints=[[0.05, 0.1, 2.0], [0.0, 0.0, 0.0]])])
    sync(env)  # a new pose of the skeleton class: a new skeleton, the missing point outside
    (made,) = shapes(env, 2)
    assert made["type"] == "skeleton" and [el["outside"] for el in made["elements"]] == [False, True]
    assert plan(env)["push"] == 0 and plan(env)["pull"] == 0


def test_plan_counts_what_it_cannot_convert(detection: Env) -> None:
    env = detection
    add_unsupported(env)
    srv = env.server
    srv.edit_shape(env.tid, shapes(env, 1)[0]["id"], rotation=30)
    p = plan(env)
    assert p["not_converted"] == {"ellipse": 1, "mask": 1, "polyline": 1, "rotated_rectangle": 1}


# -- tasks, jobs, frames, pagination --------------------------------------------------------------------
def test_remote_tasks_and_jobs_use_task_frames(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(tmp_path, monkeypatch, count=7, job_size=3)
    first_push(env)
    gt = env.server.add_job(env.tid, 0, 1, kind="ground_truth")  # a validation job is not a work job
    (task,) = env.remote.tasks(SETTINGS, env.rid)
    assert (task.size, task.job_size) == (7, 3)
    assert [(j.n, j.start, j.stop) for j in task.jobs] == [(1, 0, 2), (2, 3, 5), (3, 6, 6)]
    assert str(gt) not in [j.id for j in task.jobs]
    assert [(j.state, j.stage) for j in task.jobs] == [("new", "annotation")] * 3


def test_job_scope_pulls_only_the_images_of_that_job(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cats = {i: [rel_box("cat", 20, 20, 80, 60)] for i in range(7)}
    env = make_env(tmp_path, monkeypatch, count=7, job_size=3, labels=cats)
    first_push(env)
    srv = env.server
    for frame in (1, 4, 6):
        shape = next(s for s in shapes(env, frame))
        srv.edit_shape(env.tid, shape["id"], points=[30, 30, 90, 70])
    p = plan(env, scope="job", task_id=1, job=2)
    assert p["pull"] == 1 and p["scope"]["job"] == 2
    apply(env, p["plan_id"])
    moved = [i for i in range(7) if flat(local(env, i)[0].bbox) == pytest.approx(px(30, 30, 90, 70), abs=TOL)]
    assert moved == [4]  # image 4 = task frame 4 = the middle of job 2; frames 1 and 6 are outside the scope
    whole = plan(env)
    assert whole["pull"] == 2


def test_push_of_one_job_writes_only_its_frames(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cats = {i: [rel_box("cat", 20, 20, 80, 60)] for i in range(7)}
    env = make_env(tmp_path, monkeypatch, count=7, job_size=3, labels=cats)
    first_push(env)
    for i in (1, 4):
        set_local(env, i, [rel_box("dog", 30, 30, 90, 70)])
    p, _ = sync(env, scope="job", task_id=1, job=1)
    assert p["push"] == 1
    dog = env.label_id("dog")
    assert [s["frame"] for s in shapes(env) if s["label_id"] == dog] == [1]  # image 4 (job 2) is not sent


def test_frames_of_a_video_task_follow_start_and_step(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = make_env(tmp_path, monkeypatch, count=1)
    srv = env.server
    pid = srv.add_project("P", ["cat"])["id"]
    tid = srv.add_task(
        pid, "clip", [("clip.mp4", 200, 100)], segment_size=3, video={"size": 6, "start": 10, "step": 5}
    )
    srv.delete_frames(tid, [2])
    names = env.remote.frames(SETTINGS, str(tid))
    assert [n for n, _ in names] == [f"clip_frame_{10 + 5 * i:06d}.jpg" for i in range(6)]
    assert [d for _, d in names] == [False, False, True, False, False, False]
    (task,) = env.remote.tasks(SETTINGS, str(pid))
    assert (task.size, task.job_size, [(j.start, j.stop) for j in task.jobs]) == (6, 3, [(0, 2), (3, 5)])
    meta = srv.tasks[tid]
    assert (meta.start_frame, meta.stop_frame, meta.frame_filter) == (10, 35, "step=5")


def test_pagination_of_tasks_labels_and_projects(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(tmp_path, monkeypatch, count=1)
    srv = env.server
    for n in range(120):  # more than one page of projects
        srv.add_project(f"Filler {n}", [])
    pid = srv.add_project("ActiveLabel 9 - Many", [f"c{n}" for n in range(230)])["id"]
    for n in range(205):
        srv.add_task(pid, f"t{n}", [("a.png", 20, 10)])
    found = env.remote.find(SETTINGS, "ActiveLabel 9 - Many")
    assert found is not None and found.images == 205
    assert len(env.remote.tasks(SETTINGS, str(pid))) == 205
    before = len(srv.calls("PATCH", "/api/projects"))
    env.remote.ensure_classes(SETTINGS, str(pid), ["c0", "c229"])  # both exist, on the 1st and the 3rd page
    assert len(srv.calls("PATCH", "/api/projects")) == before
    assert len(srv.label_names(pid)) == 230


def test_set_frames_and_restore_go_through_the_meta(detection: Env) -> None:
    env = detection
    env.server.delete_frames(env.tid, [0])  # someone else deleted frame 0
    set_local(env, 2, [])
    Manifest(env.dir).set_status([env.ids[2]], EXCLUDED, "test")
    p, _ = sync(env)
    assert p["remove_remote"] == 1
    assert env.server.tasks[env.tid].deleted == [0, 2]  # merged with what was there
    assert shapes(env, 1)  # annotations are kept by CVAT


def test_video_pull_track_interpolates_between_keyframes(video: Env) -> None:
    env = video
    p, _ = sync(env)
    assert p["pull"] == 6 - 2 and p["push"] == 0  # visible on frames 0..3
    got = track_boxes(env)
    assert sorted(got) == [0, 1, 2, 3]
    expected = {0: (20, 20, 60, 60), 1: (40, 20, 80, 60), 2: (60, 20, 100, 60), 3: (80, 20, 120, 60)}
    for i, box in expected.items():
        assert got[i] == pytest.approx(px(*box), abs=TOL), i
    track_id = env.server.annotations(env.tid)["tracks"][0]["id"]
    assert {local(env, i)[0].track for i in range(4)} == {track_id}
    assert (
        plan(env)["pull"] == 0
        and (links.get_link(env.dir, "cvat") or {})["items"][env.ids[3]]["key"] == f"{env.tid}:3"
    )


def test_video_keyframe_edit_in_cvat_moves_the_neighbours(video: Env) -> None:
    env, srv = video, video.server
    sync(env)
    track = srv.annotations(env.tid)["tracks"][0]
    srv.edit_track(env.tid, track["id"], 3, points=[100, 40, 140, 80])  # the second keyframe moved
    srv.edit_track(
        env.tid, track["id"], 2, points=[50, 20, 90, 60], occluded=True
    )  # a keyframe added between
    p, _ = sync(env)
    assert p["pull"] == 3 and p["push"] == 0
    got = track_boxes(env)
    expected = {0: (20, 20, 60, 60), 1: (35, 20, 75, 60), 2: (50, 20, 90, 60), 3: (100, 40, 140, 80)}
    assert sorted(got) == [0, 1, 2, 3]
    for i, box in expected.items():
        assert got[i] == pytest.approx(px(*box), abs=TOL), i


def test_video_outside_keyframe_hides_the_object(video: Env) -> None:
    env, srv = video, video.server
    track = srv.annotations(env.tid)["tracks"][0]
    srv.edit_track(env.tid, track["id"], 2, outside=True)  # gone on frame 2, back on frame 3
    sync(env)
    got = track_boxes(env)
    assert sorted(got) == [0, 1, 3]
    assert (
        got[0] == pytest.approx(px(20, 20, 60, 60), abs=TOL) and got[1] == got[0]
    )  # held until the outside frame
    assert got[3] == pytest.approx(px(80, 20, 120, 60), abs=TOL)


def test_video_local_edit_becomes_a_keyframe_and_neighbours_follow(video: Env) -> None:
    env, srv = video, video.server
    sync(env)
    (cat,) = [lb for lb in local(env, 1)]
    set_local(env, 1, [Label("cat", bbox=px(50, 25, 90, 65), track=cat.track)])
    p, _ = sync(env)
    assert p["push"] == 1
    (track,) = srv.annotations(env.tid)["tracks"]
    frames = {s["frame"]: s for s in track["shapes"]}
    assert sorted(frames) == [0, 1, 3, 4]
    assert frames[1]["points"] == pytest.approx([50, 25, 90, 65]) and frames[4]["outside"] is True
    # CVAT interpolates frame 2 again; the project takes that over, so nothing is pending
    assert track_boxes(env)[2] == pytest.approx(px(65, 22.5, 105, 62.5), abs=TOL)
    p2 = plan(env)
    assert (p2["pull"], p2["push"], p2["conflicts"]) == (0, 0, [])
    assert {local(env, i)[0].track for i in range(4)} == {track["id"]}


def test_video_deleting_a_tracked_label_adds_an_outside_keyframe(video: Env) -> None:
    env, srv = video, video.server
    sync(env)
    set_local(env, 2, [])
    p, _ = sync(env)
    assert p["push"] == 1
    got = track_boxes(env)
    assert sorted(got) == [0, 1, 3]  # hidden on frame 2 only, as before everywhere else
    assert got[3] == pytest.approx(px(80, 20, 120, 60), abs=TOL) and got[1] == pytest.approx(
        px(40, 20, 80, 60), abs=TOL
    )
    assert len(srv.annotations(env.tid)["tracks"]) == 1


def test_defect_rotated_keyframes_of_a_track_are_read_unrotated(video: Env) -> None:
    env, srv = video, video.server
    track = srv.annotations(env.tid)["tracks"][0]
    srv.edit_track(env.tid, track["id"], 0, rotation=45)
    sync(env)
    x0, y0, x1, y1 = rotated_box([20, 20, 60, 60], 45)
    assert track_boxes(env)[0] == pytest.approx(px(x0, y0, x1, y1), abs=1e-4)


def _tracked_box(track: int, x: float, interpolated: bool | None = None) -> list[Label]:
    """The box of a track made here on one frame."""
    return [Label("cat", bbox=px(x, 20, x + 40, 60), track=track, interpolated=interpolated)]


def _made_here(track: int) -> dict[int, list[Label]]:
    """Keyframes on frames 1 and 4 of a track made here, frames 2 and 3 filled by interpolation."""
    return {
        1: _tracked_box(track, 20),
        2: _tracked_box(track, 40, True),
        3: _tracked_box(track, 60, True),
        4: _tracked_box(track, 80),
    }


def test_4362_a_track_made_here_is_pushed_as_a_cvat_track_and_comes_back_with_its_id(video: Env) -> None:
    env, srv = video, video.server
    srv.put(env.tid, {"tracks": []})
    sync(env)
    for i, labels in _made_here(CVAT_ID_MAX + 1).items():
        set_local(env, i, labels)
    p, _ = sync(env)
    assert p["push"] == 4
    ann = srv.annotations(env.tid)
    assert ann["shapes"] == []  # not loose shapes
    # CVAT keeps it as one track per job (frames 0-2 and 3-5), each with an id of its own (#4424); the read
    # of the task ends the first piece on the first frame of the next job (#4447)
    first, second = sorted(ann["tracks"], key=lambda t: t["frame"])
    assert [(s["frame"], s["outside"]) for s in first["shapes"]] == [(1, False), (2, False), (3, True)]
    assert [(s["frame"], s["outside"]) for s in second["shapes"]] == [(3, False), (4, False), (5, True)]
    assert second["shapes"][1]["points"] == pytest.approx([80, 20, 120, 60])
    assert [len(local(env, i)) for i in range(6)] == [0, 1, 1, 1, 1, 0]  # a track ends with its job
    got = track_boxes(env)  # CVAT fills 2 and 3 as interpolation did here; the project takes the ids
    assert got[2] == pytest.approx(px(40, 20, 80, 60), abs=TOL)
    assert got[3] == pytest.approx(px(60, 20, 100, 60), abs=TOL)
    assert [local(env, i)[0].track for i in range(1, 5)] == [first["id"]] * 2 + [second["id"]] * 2
    p2 = plan(env)
    assert (p2["pull"], p2["push"], p2["conflicts"]) == (0, 0, [])


def test_4362_a_new_task_sends_the_track_made_here_as_a_cvat_track(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = make_env(tmp_path, monkeypatch, count=6, labels=_made_here(3))
    first_push(env)
    ann = env.server.annotations(env.tid)
    assert ann["shapes"] == []
    (track,) = ann["tracks"]
    assert [(s["frame"], s["outside"]) for s in track["shapes"]] == [(1, False), (4, False), (5, True)]
    assert {local(env, i)[0].track for i in range(1, 5)} == {track["id"]}  # read again at once
    p = plan(env)
    assert (p["pull"], p["push"], p["conflicts"]) == (0, 0, [])


def test_4424_a_track_made_here_never_takes_the_id_of_a_track_made_in_cvat_meanwhile(video: Env) -> None:
    env, srv = video, video.server
    srv.put(env.tid, {"tracks": []})
    sync(env)
    found = load_annotations(env.dir)
    number = next_track(found.images if found else {})
    for i, labels in _made_here(number).items():
        set_local(env, i, labels)
    srv.set_next_id("track", min(number, CVAT_ID_MAX))  # CVAT gives that number to its next track when it can
    box = {"type": "rectangle", "frame": 5, "points": [20, 20, 60, 60]}
    cat = {"frame": 5, "label_id": env.label_id("cat"), "group": 0, "source": "manual", "shapes": [box]}
    srv.put(env.tid, {"tracks": [cat]})
    (theirs,) = srv.annotations(env.tid)["tracks"]
    sync(env)
    kept = next(t for t in srv.annotations(env.tid)["tracks"] if t["id"] == theirs["id"])
    assert {s["frame"] for s in kept["shapes"]} == {5}  # the boxes made here went to a track of their own
    assert [lb.track for lb in local(env, 5)] == [theirs["id"]]
    mine = {lb.track for i in range(1, 5) for lb in local(env, i)}
    assert theirs["id"] not in mine and all(t is not None for t in mine)


def test_4467_linked_suggestions_of_a_video_go_to_cvat_as_a_track_and_come_back_with_its_id(
    video: Env,
) -> None:
    env, srv = video, video.server
    srv.put(env.tid, {"tracks": []})
    sync(env)
    for i in (1, 2):
        set_local(env, i, [Label("cat", bbox=px(20 + 5 * i, 20, 60 + 5 * i, 60), score=0.9, model="m1")])
    found = load_annotations(env.dir)
    assert found is not None
    records = [replace(r, video="clip", frame=n) for n, r in enumerate(Manifest(env.dir).active())]
    assert link_suggestions(found.images, records, Task.DETECTION) == [env.ids[1], env.ids[2]]
    save_annotations(env.dir, found)
    assert {local(env, i)[0].track for i in (1, 2)} == {CVAT_ID_MAX + 1}  # a track made here, no CVAT id
    sync(env)
    (track,) = srv.annotations(env.tid)["tracks"]
    assert srv.annotations(env.tid)["shapes"] == []
    assert [(s["frame"], s["outside"]) for s in track["shapes"]] == [(1, False), (2, False), (3, True)]
    assert {local(env, i)[0].track for i in (1, 2)} == {track["id"]}
    p = plan(env)
    assert (p["pull"], p["push"], p["conflicts"]) == (0, 0, [])


def test_4447_the_task_read_ends_the_piece_of_a_job_with_an_outside_keyframe_the_job_read_does_not(
    video: Env,
) -> None:
    env, srv = video, video.server
    box = {"type": "rectangle", "frame": 1, "points": [20, 20, 60, 60]}
    later = {"type": "rectangle", "frame": 4, "points": [80, 20, 120, 60]}
    cat = {"frame": 1, "label_id": env.label_id("cat"), "source": "manual", "shapes": [box, later]}
    url = f"https://cvat.test/api/tasks/{env.tid}/annotations"
    assert srv.request("PUT", url, json={"tracks": [cat]}).status_code == 200
    first_job, second_job = srv.jobs_of(env.tid)
    task_read = sorted(srv.request("GET", url).json()["tracks"], key=lambda t: t["frame"])
    assert [(s["frame"], s["outside"]) for s in task_read[0]["shapes"]] == [(1, False), (2, False), (3, True)]
    assert [(s["frame"], s["outside"]) for s in task_read[1]["shapes"]] == [(3, False), (4, False)]
    job_url = f"https://cvat.test/api/jobs/{first_job['id']}/annotations"
    (piece,) = srv.request("GET", job_url).json()["tracks"]
    assert [(s["frame"], s["outside"]) for s in piece["shapes"]] == [(1, False), (2, False)]
    second_url = f"https://cvat.test/api/jobs/{second_job['id']}/annotations"
    (last,) = srv.request("GET", second_url).json()["tracks"]
    assert [s["frame"] for s in last["shapes"]] == [3, 4], "nothing after the last job"


def _keyframes_2_and_7(track: int) -> dict[int, list[Label]]:
    """A track made here with keyframes on frames 2 and 7, frames 3 to 6 filled by interpolation."""
    return {i: _tracked_box(track, 10 + 10 * (i - 2), None if i in (2, 7) else True) for i in range(2, 8)}


def test_4448_frames_cvat_fills_between_keyframes_stay_interpolated_after_the_round_trip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = make_env(tmp_path, monkeypatch, count=10, labels=_keyframes_2_and_7(3))
    first_push(env)
    (track,) = env.server.annotations(env.tid)["tracks"]
    assert [(s["frame"], s["outside"]) for s in track["shapes"]] == [(2, False), (7, False), (8, True)]
    sync(env, direction="pull")
    assert [local(env, i)[0].interpolated for i in range(2, 8)] == [None, True, True, True, True, None]
    assert {local(env, i)[0].track for i in range(2, 8)} == {track["id"]}
    p = plan(env)
    assert (p["pull"], p["push"], p["conflicts"]) == (0, 0, [])


def test_4448_an_interpolated_box_moved_here_goes_to_cvat_as_a_keyframe(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = make_env(tmp_path, monkeypatch, count=10, labels=_keyframes_2_and_7(3))
    first_push(env)
    (moved,) = local(env, 4)
    set_local(env, 4, [replace(moved, bbox=px(90, 20, 130, 60), interpolated=None)])
    p, _ = sync(env)
    assert p["push"] == 1
    (track,) = env.server.annotations(env.tid)["tracks"]
    assert [s["frame"] for s in track["shapes"] if not s["outside"]] == [2, 4, 7]
    assert local(env, 4)[0].interpolated is None and local(env, 3)[0].interpolated is True
    p2 = plan(env)
    assert (p2["pull"], p2["push"], p2["conflicts"]) == (0, 0, [])


# -- task names (#393) ----------------------------------------------------------------------------------
def test_a_task_renamed_here_sends_exactly_the_name_to_cvat(detection: Env) -> None:
    first_push(detection)
    env = detection
    TaskStore(env.dir).rename(1, "Renamed here")
    p, result = sync(env)
    assert p["tasks_rename"] == [
        {"task": 1, "remote_task": str(env.tid), "old": "T", "new": "Renamed here", "direction": "push"}
    ]
    assert result["tasks_renamed"] == 1 and result["warnings"] == []
    (sent,) = env.server.calls("PATCH", f"/api/tasks/{env.tid}")
    assert sent.path == f"/api/tasks/{env.tid}" and sent.body == {"name": "Renamed here"}
    assert [t.name for t in env.remote.tasks(SETTINGS, env.rid)] == ["Renamed here"]
    assert plan(env)["tasks_rename"] == []


def test_a_task_renamed_in_cvat_is_renamed_here(detection: Env) -> None:
    first_push(detection)
    env = detection
    env.remote.rename_task(SETTINGS, str(env.tid), "Renamed in CVAT")
    p, result = sync(env)
    assert [r["direction"] for r in p["tasks_rename"]] == ["pull"] and result["tasks_renamed"] == 1
    assert TaskStore(env.dir).get(1).name == "Renamed in CVAT"
    assert plan(env)["tasks_rename"] == []
