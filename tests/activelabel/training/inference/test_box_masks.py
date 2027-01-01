import textwrap

import pytest
from api_client import make_client, upload
from sample_images import make_image
from training_fakes import FakeEnv, wait_for

from activelabel.annotations.tracks import CVAT_ID_MAX
from activelabel.core.constants import EXCLUDED
from activelabel.core.errors import CodedError
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.inference import box_masks
from activelabel.training.runs.runner import TrainingRunner
from activelabel.workspace.tasks_store import TaskStore

FINISHED = ("done", "failed", "cancelled")
BOX = [0.2, 0.2, 0.5, 0.5]
OTHER = [0.6, 0.6, 0.2, 0.2]
NEW = CVAT_ID_MAX + 1  # the first track number given here
# the worker without torch: every box gets the mask of its own rectangle on a 20 x 20 grid, score 0.8; a box
# of class "none" gets an empty mask. The device drives it: "fail" reports an error, "slow" waits after each
# image. For a video, every track prompted so far gets the mask of its last box on each frame.
FAKE_WORKER = textwrap.dedent(
    """
    import json, sys, time
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    if spec["device"] == "fail":
        print(json.dumps({"event": "error", "message": "boom"}), flush=True)
        sys.exit(1)
    followed = {}
    for item in spec.get("frames", []):
        followed.update({box["track"]: box for box in item["boxes"]})
        item["boxes"] = list(followed.values())
    items = spec.get("frames") or spec["items"]
    for step, item in enumerate(items, start=1):
        objects = []
        for box in item["boxes"]:
            x, y, w, h = (round(v * 20) for v in box["bbox"])
            cells = {(r, c) for r in range(y, y + h) for c in range(x, x + w)}
            on = set() if box["label"] == "none" else cells
            counts, current, run = [], False, 0
            for value in ((r, c) in on for r in range(20) for c in range(20)):
                if value == current:
                    run += 1
                else:
                    counts.append(run)
                    current, run = value, 1
            counts.append(run)
            mask = {"size": [20, 20], "counts": counts}
            objects.append({**box, "score": 0.8, "mask": mask})
        print(json.dumps({"event": "masks", "id": item["id"], "objects": objects}), flush=True)
        print(json.dumps({"event": "progress", "step": step, "steps": len(items)}), flush=True)
        if spec["device"] == "slow":
            time.sleep(60)
    print(json.dumps({"event": "done", "results": {"images": len(items)}}), flush=True)
    """
)


@pytest.fixture
def setup(tmp_path):
    """A segmentation project of 3 images in task 1: a person's boxes, a model's box and a person's mask."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "segmentation", "classes": ["a", "none"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(3)]
    assert upload(client, 1, paths).status_code == 200
    project_dir = state.store.dir(1)
    ids = sorted(r.id for r in state.manifest(1).active())
    ring = [[0.1, 0.1], [0.3, 0.1], [0.3, 0.3]]
    images = {
        ids[0]: [Label("a", bbox=BOX, track=3, attributes={"kind": "x"}), Label("none", bbox=OTHER)],
        ids[1]: [Label("a", bbox=BOX, score=0.6, model="m1")],
        ids[2]: [Label("a", bbox=[0.1, 0.1, 0.2, 0.2], polygons=[ring])],
    }
    save_annotations(project_dir, AnnotationSet(Task.SEGMENTATION, ["a", "none"], images, {}))
    (tmp_path / "box_masks.py").write_text(FAKE_WORKER)
    runner = TrainingRunner(
        tmp_path / "ws",
        state.store.dir,
        lambda: [1],
        environment=FakeEnv(tmp_path / "ws"),
        scripts=lambda kind: tmp_path / "train.py",
        poll=0.05,
    )
    state.runner = runner
    yield state, runner, project_dir, ids
    runner.shutdown()


def finished(project_dir):
    return lambda: (s := box_masks.store(project_dir).read()).get("status") in FINISHED and s


def test_models_and_their_listing():
    assert box_masks.get_model(box_masks.DEFAULT).label == "SAM 2.1 small"
    assert [m["key"] for m in box_masks.listing()] == [m.key for m in box_masks.MODELS]
    assert all("sam2.1" in m.checkpoint and m.licence == "Apache-2.0" for m in box_masks.MODELS)
    with pytest.raises(CodedError) as caught:
        box_masks.get_model("sam3")
    assert caught.value.code == "sam_model_unknown"


def test_only_boxes_without_an_outline_are_segmented():
    assert box_masks.to_segment(Label("a", bbox=BOX))
    assert not box_masks.to_segment(Label("a", bbox=BOX, polygons=[[[0, 0], [1, 0], [1, 1]]]))
    assert not box_masks.to_segment(Label("a"))


def test_counts_and_targets_leave_out_masks_and_excluded_images(setup):
    state, _, project_dir, ids = setup
    assert box_masks.task_counts(project_dir) == [
        {"id": 1, "name": "Task 1", "images": 2, "boxes": 3, "video": False, "frames": 3}
    ]
    assert sorted(box_masks.targets(project_dir, 1)) == ids[:2]
    state.manifest(1).set_status([ids[1]], EXCLUDED)
    assert box_masks.targets(project_dir) == ids[:1]
    with pytest.raises(CodedError):
        box_masks.targets(project_dir, 9)


def test_worker_items_name_each_box_and_skip_missing_files(setup):
    state, _, project_dir, ids = setup
    items = box_masks.worker_items(project_dir, ids)
    assert [i["id"] for i in items] == ids[:2]  # in the order asked for
    assert items[0]["boxes"] == [{"label": "a", "bbox": BOX}, {"label": "none", "bbox": OTHER}]
    manifest = state.manifest(1)
    manifest.file_path(manifest.load()[ids[0]]).unlink()
    assert [i["id"] for i in box_masks.worker_items(project_dir, ids)] == ids[1:2]


def test_the_job_turns_boxes_into_suggestions_and_keeps_people_masks(setup):
    state, runner, project_dir, ids = setup
    queued = box_masks.start(runner, state.project(1), project_dir, ids[:2], 1, device="cpu")
    assert queued["status"] == "queued" and queued["job"]
    done = wait_for(finished(project_dir))
    assert done["status"] == "done", done.get("error")
    assert done["result"] == {"images": 2, "objects": 2, "empty": 1, "changed": 0, "unreadable": 0}
    assert runner.environment.ensured == [list(box_masks.PACKAGES)]
    labels = load_annotations(project_dir).images
    made = labels[ids[0]][0]
    assert made.polygons and made.score == 0.8 and made.model == box_masks.DEFAULT
    assert made.track == 3 and made.attributes == {"kind": "x"}
    assert made.bbox == BOX  # the person's box stays (#879)
    assert labels[ids[0]][1] == Label("none", bbox=OTHER)  # no mask found: left as it was
    assert labels[ids[1]][0].model == box_masks.DEFAULT
    assert labels[ids[2]][0].score is None and labels[ids[2]][0].polygons  # a person's mask stays
    assert wait_for(lambda: not list(runner.tmp_root.iterdir()), 10)


def test_the_drawn_box_stays_when_the_mask_is_smaller(setup):
    """#879: the box a person drew is kept; the worker's mask (whole cells of 1/20) has another extent."""
    state, runner, project_dir, ids = setup
    drawn = [0.21, 0.23, 0.47, 0.44]
    annotations = load_annotations(project_dir)
    annotations.images[ids[1]] = [Label("a", bbox=drawn)]
    save_annotations(project_dir, annotations)
    box_masks.start(runner, state.project(1), project_dir, [ids[1]], 1, device="cpu")
    assert wait_for(finished(project_dir))["status"] == "done"
    (made,) = load_annotations(project_dir).images[ids[1]]
    assert made.polygons and made.bbox == drawn


def test_a_box_changed_during_the_job_is_left_as_it_is(setup):
    _, _, project_dir, ids = setup
    annotations = load_annotations(project_dir)
    moved = Label("a", bbox=[0.3, 0.3, 0.2, 0.2])
    annotations.images[ids[1]] = [moved]
    save_annotations(project_dir, annotations)
    found = {ids[1]: [{"label": "a", "bbox": BOX, "score": 0.9, "mask": {"size": [2, 2], "counts": [0, 4]}}]}
    found["gone"] = found[ids[1]]
    counts = box_masks.apply_masks(project_dir, found, box_masks.DEFAULT)
    assert counts == {"images": 0, "objects": 0, "empty": 0, "changed": 2}
    assert load_annotations(project_dir).images[ids[1]] == [moved]


def test_a_worker_error_fails_and_writes_nothing(setup):
    state, runner, project_dir, ids = setup
    before = load_annotations(project_dir)
    box_masks.start(runner, state.project(1), project_dir, ids[:2], 1, device="fail")
    failed = wait_for(finished(project_dir))
    assert failed["status"] == "failed" and "boom" in failed["error"]
    assert load_annotations(project_dir) == before


def test_no_box_left_fails_with_a_message(setup):
    state, runner, project_dir, ids = setup
    box_masks.start(runner, state.project(1), project_dir, ids[2:], None, device="cpu")
    failed = wait_for(finished(project_dir))
    assert failed["status"] == "failed" and "box to segment" in failed["error"]


def test_cancel_stops_the_worker_and_writes_nothing(setup):
    state, runner, project_dir, ids = setup
    before = load_annotations(project_dir)
    box_masks.start(runner, state.project(1), project_dir, ids[:2], 1, device="slow")
    wait_for(lambda: box_masks.store(project_dir).read().get("done") == 1)
    box_masks.cancel(runner, 1, project_dir)
    assert wait_for(finished(project_dir))["status"] == "cancelled"
    assert load_annotations(project_dir) == before


def test_cancel_while_queued_never_starts(setup):
    state, runner, project_dir, ids = setup
    gate: list[bool] = []
    blocker = runner.enqueue_tool(1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30))
    box_masks.start(runner, state.project(1), project_dir, ids[:2], 1, device="cpu")
    assert box_masks.cancel(runner, 1, project_dir)["status"] == "cancelled"
    gate.append(True)
    wait_for(lambda: runner.tool_job(blocker).status == "done")
    assert box_masks.store(project_dir).read()["status"] == "cancelled"
    assert box_masks.cancel(runner, 1, project_dir)["status"] == "cancelled"  # nothing to cancel


def test_a_job_left_by_a_previous_start_is_interrupted(setup):
    state, runner, project_dir, _ = setup
    box_masks.store(project_dir).update(status="running", job="gone")
    shown = box_masks.current(runner, project_dir)
    assert shown["status"] == "failed" and shown["error"] == "interrupted"
    assert box_masks.current(runner, state.store.dir(2)) == {}


def test_the_job_waits_in_the_cpu_lane(setup):
    state, runner, project_dir, ids = setup
    box_masks.start(runner, state.project(1), project_dir, ids[:2], 1, device="cpu")
    job = runner.tool_job(box_masks.store(project_dir).read()["job"])
    assert job.kind == box_masks.KIND and job.device == "cpu"
    wait_for(finished(project_dir))


@pytest.fixture
def video(setup):
    """Task 1 made from a video of 3 frames: two boxes on the first (track 3 and none) and a person's mask of
    track 3 on the second."""
    state, runner, project_dir, _ = setup
    frames = (
        TaskStore(project_dir)
        .set_source(1, {"video": "v", "start": 0, "stop": 3, "step": 1, "fps": 1})
        .images
    )
    ring = [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6]]
    images = {
        frames[0]: [Label("a", bbox=BOX, track=3, attributes={"kind": "x"}), Label("a", bbox=OTHER)],
        frames[1]: [Label("a", bbox=[0.2, 0.2, 0.4, 0.4], polygons=[ring], track=3)],
    }
    save_annotations(project_dir, AnnotationSet(Task.SEGMENTATION, ["a", "none"], images, {}))
    return state, runner, project_dir, frames


def test_a_video_range_takes_the_active_frames_of_a_video_task(video):
    state, _, project_dir, frames = video
    assert (
        box_masks.task_counts(project_dir)[0] | {"video": True, "frames": 3}
        == box_masks.task_counts(project_dir)[0]
    )
    assert box_masks.video_frames(project_dir, 1) == frames
    assert box_masks.video_frames(project_dir, 1, first=2, count=1) == frames[1:2]
    state.manifest(1).set_status([frames[1]], EXCLUDED)
    assert (
        box_masks.video_frames(project_dir, 1, count=2) == frames[:1]
    )  # an excluded frame counts in the range
    TaskStore(project_dir).set_source(1, None)
    with pytest.raises(CodedError) as caught:
        box_masks.video_frames(project_dir, 1)
    assert caught.value.code == "task_not_video"


def test_video_items_start_at_the_first_key_frame_and_give_new_tracks(video):
    _, _, project_dir, frames = video
    items = box_masks.video_items(project_dir, frames)
    assert [i["id"] for i in items] == frames
    assert items[0]["boxes"] == [
        {"label": "a", "bbox": BOX, "track": 3, "new": False},
        {"label": "a", "bbox": OTHER, "track": NEW, "new": True},  # above every CVAT id (#4424)
    ]
    assert items[1]["boxes"] == items[2]["boxes"] == []
    assert box_masks.video_items(project_dir, frames[1:]) == []  # no key frame


def test_the_video_job_propagates_masks_and_keeps_people_masks(video):
    state, runner, project_dir, frames = video
    box_masks.start(runner, state.project(1), project_dir, frames, 1, device="cpu", video=True)
    done = wait_for(finished(project_dir))
    assert done["status"] == "done", done.get("error")
    assert done["video"] is True
    assert done["result"] == {"images": 3, "objects": 5, "empty": 0, "changed": 0, "kept": 1, "unreadable": 0}
    labels = load_annotations(project_dir).images
    assert [(lb.track, lb.model, bool(lb.polygons)) for lb in labels[frames[0]]] == [
        (3, "sam2.1-small", True)
    ] + [(NEW, "sam2.1-small", True)]
    assert labels[frames[0]][0].attributes == {"kind": "x"}
    assert labels[frames[1]][0].score is None  # the person's mask of track 3 stays
    assert [(lb.track, lb.score) for lb in labels[frames[1]][1:]] == [(NEW, 0.8)]
    assert [lb.track for lb in labels[frames[2]]] == [3, NEW]
    assert labels[frames[2]][0].bbox == pytest.approx(BOX, abs=0.06)  # a later frame: the box of its mask
    assert labels[frames[0]][0].bbox == BOX  # the key frame keeps the person's box (#879)


def test_video_masks_leave_changed_boxes_empty_frames_and_gone_frames(video):
    _, _, project_dir, frames = video
    items = box_masks.video_items(project_dir, frames)
    annotations = load_annotations(project_dir)
    annotations.images[frames[0]][1].bbox = [0.5, 0.5, 0.1, 0.1]  # moved during the job
    annotations.images[frames[2]] = []  # reviewed: no objects
    save_annotations(project_dir, annotations)
    full = {"size": [2, 2], "counts": [0, 4]}
    found = {
        frames[0]: [{"label": "a", "track": NEW, "score": 0.9, "mask": full}],
        frames[2]: [{"label": "a", "track": 3, "score": 0.9, "mask": full}],
        "gone": [{"label": "a", "track": 3, "score": 0.9, "mask": full}],
    }
    counts = box_masks.apply_video_masks(project_dir, items, found, box_masks.DEFAULT)
    assert counts == {"images": 0, "objects": 0, "empty": 0, "changed": 2, "kept": 1}
    assert load_annotations(project_dir).images[frames[2]] == []
