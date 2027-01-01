import collections
import json
import threading
import time
from functools import partial, partialmethod
from io import BytesIO

import pytest
from api_client import make_client, upload
from make_video import make_still_video, make_video
from PIL import Image
from sample_images import make_image

import activelabel.images.video as video_module
from activelabel.images import ingest
from activelabel.labels.model import load_annotations
from activelabel.web.api.data import video as video_api
from activelabel.workspace.tasks_store import TaskStore


def _setup(tmp_path, **kw):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    path = make_video(tmp_path / "clip.mp4", **kw)
    return client, state, path


def _upload(client, path):
    return client.post("/api/projects/1/videos", files={"file": (path.name, path.read_bytes())})


def _wait(client, job):
    for _ in range(300):
        current = next(j for j in client.get("/api/projects/1/jobs").json() if j["id"] == job["id"])
        if current["status"] in ("done", "failed", "cancelled"):
            return current
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def _make_task(client, **body):
    response = client.post("/api/projects/1/tasks/from-video", json=body)
    assert response.status_code == 200, response.text
    return _wait(client, response.json())


def _delete_task(client, task_id, **body):
    return client.request("DELETE", f"/api/projects/1/tasks/{task_id}", json={"confirm": True, **body})


def test_upload_probe_and_same_video_twice(tmp_path):
    client, state, path = _setup(tmp_path)
    first = _upload(client, path)
    assert first.status_code == 200
    info = first.json()
    assert (round(info["fps"]), info["frames"], info["width"], info["height"]) == (30, 60, 64, 48)
    assert info["name"] == path.name and info["size_bytes"] == path.stat().st_size
    assert abs(info["duration"] - 2.0) < 0.1 and len(info["id"]) == 16
    assert _upload(client, path).json() == info
    assert client.get("/api/projects/1/videos").json() == {"videos": [info]}
    files = [p for p in (state.store.dir(1) / "videos").iterdir() if not p.name.startswith(".")]
    assert len(files) == 1 and files[0].stem == info["id"]


def test_invalid_files(tmp_path):
    client, state, _ = _setup(tmp_path)
    bad = client.post("/api/projects/1/videos", files={"file": ("a.mp4", b"not a video at all")})
    assert bad.status_code == 400 and bad.json()["detail"]
    wrong = client.post("/api/projects/1/videos", files={"file": ("a.txt", b"hello")})
    assert wrong.status_code == 400
    assert client.get("/api/projects/1/videos").json() == {"videos": []}
    assert list((state.store.dir(1) / "videos").iterdir()) == []


def test_plan(tmp_path):
    client, _, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    url = f"/api/projects/1/videos/{vid}/plan"
    assert client.post(url, json={"step": 7}).json() == {"frames": 9, "step": 7, "first": 0, "last": 56}
    got = client.post(url, json={"every_seconds": 0.5, "start": 10, "stop": 50}).json()
    assert got == {"frames": 3, "step": 15, "first": 10, "last": 40}
    for bad in [{"start": 60}, {"start": 5, "stop": 4}, {"step": 0}, {"every_seconds": 0}]:
        assert client.post(url, json=bad).status_code == 400
    assert client.post("/api/projects/1/videos/nope/plan", json={}).status_code == 404


def test_step_and_every_seconds_together_are_refused(tmp_path):
    client, _, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    both = {"step": 7, "every_seconds": 0.5}
    got = client.post(f"/api/projects/1/videos/{vid}/plan", json=both)
    assert got.status_code == 422 and got.json()["code"] == "video_step_and_seconds"
    got = client.post("/api/projects/1/tasks/from-video", json={"video": vid, **both})
    assert got.status_code == 422 and got.json()["code"] == "video_step_and_seconds"
    plan = f"/api/projects/1/videos/{vid}/plan"
    assert client.post(plan, json={"step": 1, "every_seconds": 1}).status_code == 422
    assert client.post(plan, json={"every_seconds": 1}).status_code == 200


def test_task_from_video(tmp_path):
    client, state, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    job = _make_task(client, video=vid, name="Clip", job_size=4, start=10, stop=50, step=10)
    assert job["status"] == "done", job
    assert job["kind"] == "video_task"
    result = job["result"]
    assert (result["frames"], result["step"]) == (5, 10)
    task = result["task"]
    assert (task["name"], task["job_size"], task["open"], task["images"]) == ("Clip", 4, False, 5)
    assert task["source"]["video"] == vid and task["source"]["step"] == 10
    assert (task["source"]["start"], task["source"]["stop"]) == (10, 50)
    assert round(task["source"]["fps"]) == 30
    assert [j["images"] for j in task["jobs"]] == [4, 1]
    stored = TaskStore(state.store.dir(1)).get(task["id"])
    records = state.manifest(1).load()
    ordered = [records[i] for i in stored.images]
    assert [r.name for r in ordered] == [f"clip/frame_{n:06d}.jpg" for n in (10, 20, 30, 40, 50)]
    assert [r.frame for r in ordered] == [10, 20, 30, 40, 50]
    assert all(r.video == vid and abs(r.time - r.frame / 30) < 0.01 for r in ordered)
    assert all((state.store.dir(1) / r.file).exists() for r in ordered)
    assert [p for p in (state.store.dir(1) / "videos").iterdir() if p.name.startswith(".")] == []
    listed = client.get("/api/projects/1/tasks").json()["tasks"][0]
    assert listed["source"] == task["source"]


def _queue_again(client, state, params):
    """Queue a saved video task again as a restart does; returns the finished job."""
    before = {j["id"] for j in client.get("/api/projects/1/jobs").json()}
    video_api.restore_video_task(state, {"project_id": 1, "params": params})
    again = next(j for j in client.get("/api/projects/1/jobs").json() if j["id"] not in before)
    return _wait(client, again)


def test_an_extraction_queued_again_after_a_restart_does_not_bring_its_frames_in_twice(tmp_path):
    """#3436: a video task cut by a stop after it created its task, or after it stored its frames (which the
    next reading of the tasks puts in a plain task), is queued again at the next start under the same token:
    it takes what it had and makes no second task."""
    client, state, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    first = _make_task(client, video=vid, name="Clip", job_size=4, start=10, stop=50, step=10)
    params = state.jobs.get(first["id"]).params
    tasks = TaskStore(state.store.dir(1))
    frames = tasks.get(first["result"]["task"]["id"]).images
    images = len(state.manifest(1).load())
    second = _queue_again(client, state, params)  # cut after its task was made
    assert second["status"] == "done", second
    assert second["result"]["task"]["id"] == first["result"]["task"]["id"]
    assert len(tasks.load()) == 1 and len(state.manifest(1).load()) == images
    tasks.remove_images(frames)  # cut before its task was made: the frames are in no task
    assert [t.source for t in tasks.load()] == [None]  # the next reading put them in a plain task
    third = _queue_again(client, state, params)
    assert third["status"] == "done", third
    made = tasks.load()
    assert len(made) == 1 and made[0].source["video"] == vid and made[0].images == frames
    assert len(state.manifest(1).load()) == images


def test_default_name_and_every_seconds(tmp_path):
    client, _, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    job = _make_task(client, video=vid, every_seconds=1)
    assert job["result"]["step"] == 30 and job["result"]["frames"] == 2
    assert job["result"]["task"]["name"] == "clip"
    assert job["result"]["task"]["source"]["step"] == 30


def test_bad_task_requests(tmp_path):
    client, _, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    url = "/api/projects/1/tasks/from-video"
    assert client.post(url, json={"video": vid, "start": 99}).status_code == 400
    assert client.post(url, json={"video": vid, "job_size": 0}).status_code == 400
    assert client.post(url, json={"video": "nope"}).status_code == 404


def test_identical_frames_are_all_stored(tmp_path):
    client, state, path = _setup(tmp_path, frames=12, same=True)
    vid = _upload(client, path).json()["id"]
    job = _make_task(client, video=vid, step=2)
    assert job["status"] == "done", job
    assert job["result"]["frames"] == 6
    assert _make_task(client, video=vid, step=2)["status"] == "done"  # same frames, another task
    assert len(state.manifest(1).load()) == 12
    tasks = TaskStore(state.store.dir(1)).load()
    assert [len(t.images) for t in tasks] == [6, 6] and not set(tasks[0].images) & set(tasks[1].images)


def _tick_cancelling_at_six(self, state, calls, real, message):
    """``_Ingester.tick`` that cancels the job at the sixth report."""
    calls.append(message)
    if len(calls) == 6:
        state.jobs.cancel(state.jobs.list(1)[0].id)
    real(self, message)


def _extract_cancelling(state, real, video, start, stop, step, target, progress=None, skipped=None):
    """``extract_frames`` that cancels the job first."""
    state.jobs.cancel(state.jobs.list(1)[0].id)
    return real(video, start, stop, step, target, progress, skipped)


def _extract_short(real, video, start, stop, step, target, progress=None, skipped=None):
    """``extract_frames`` that gives only three frames: the file ended early."""
    return real(video, start, stop, step, target, progress, skipped)[:3]


def test_cancel_leaves_nothing(tmp_path, monkeypatch):
    client, state, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    tick = partialmethod(_tick_cancelling_at_six, state, [], ingest._Ingester.tick)
    monkeypatch.setattr(ingest._Ingester, "tick", tick)
    job = _make_task(client, video=vid, step=2)
    assert job["status"] == "cancelled"
    assert TaskStore(state.store.dir(1)).load() == []
    assert state.manifest(1).load() == {}
    images = state.store.dir(1) / "images"
    assert not images.exists() or not list(images.iterdir())
    assert [p for p in (state.store.dir(1) / "videos").iterdir() if p.name.startswith(".frames")] == []


def test_cancel_during_extraction(tmp_path, monkeypatch):
    client, state, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    extract = partial(_extract_cancelling, state, video_module.extract_frames)
    monkeypatch.setattr("activelabel.web.api.data.video.extract_frames", extract)
    assert _make_task(client, video=vid)["status"] == "cancelled"
    assert TaskStore(state.store.dir(1)).load() == []
    assert state.manifest(1).load() == {}


def test_unused_lists_only_the_videos_without_a_task(tmp_path):
    """#3585: a video uploaded and not used is offered again; one a task was made from is not."""
    client, _, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    assert [
        v["id"] for v in client.get("/api/projects/1/videos", params={"unused": True}).json()["videos"]
    ] == [vid]
    _make_task(client, video=vid, step=20)
    assert client.get("/api/projects/1/videos", params={"unused": True}).json() == {"videos": []}
    assert [v["id"] for v in client.get("/api/projects/1/videos").json()["videos"]] == [vid]


def test_frame_preview(tmp_path):
    client, _, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    response = client.get(f"/api/projects/1/videos/{vid}/frame", params={"n": 5, "w": 32})
    assert response.status_code == 200 and response.headers["content-type"] == "image/jpeg"
    assert Image.open(BytesIO(response.content)).size == (32, 24)
    big = client.get(f"/api/projects/1/videos/{vid}/frame", params={"n": 5})
    assert Image.open(BytesIO(big.content)).size == (64, 48)  # never enlarged
    assert client.get(f"/api/projects/1/videos/{vid}/frame", params={"n": 60}).status_code == 400
    assert client.get("/api/projects/1/videos/nope/frame", params={"n": 0}).status_code == 404


def test_delete_rules(tmp_path):
    client, state, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    video_file = next((state.store.dir(1) / "videos").glob(f"{vid}.*"))
    task_a = _make_task(client, video=vid, step=20)["result"]["task"]
    task_b = _make_task(client, video=vid, step=30)["result"]["task"]
    assert client.delete(f"/api/projects/1/videos/{vid}").status_code == 409
    assert _delete_task(client, task_a["id"]).status_code == 200
    assert video_file.exists()  # task b still uses it
    assert _delete_task(client, task_b["id"], delete_video=True).status_code == 200
    assert not video_file.exists()
    assert client.get("/api/projects/1/videos").json() == {"videos": []}


def test_deleting_a_task_keeps_its_source_video_unless_asked(tmp_path):
    """#3114: the uploaded video is never deleted silently with its task."""
    client, state, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    video_file = next((state.store.dir(1) / "videos").glob(f"{vid}.*"))
    task_a = _make_task(client, video=vid, step=20)["result"]["task"]
    task_b = _make_task(client, video=vid, step=30)["result"]["task"]
    # another task uses the video: the question has no video to offer, and asking for it deletes nothing
    shared = client.get(f"/api/projects/1/tasks/{task_a['id']}/delete-impact").json()
    assert shared["video"] is None
    assert _delete_task(client, task_a["id"], delete_video=True).status_code == 200
    assert video_file.exists()
    alone = client.get(f"/api/projects/1/tasks/{task_b['id']}/delete-impact").json()["video"]
    assert alone["id"] == vid and alone["name"] == "clip.mp4" and alone["bytes"] == video_file.stat().st_size
    assert _delete_task(client, task_b["id"]).status_code == 200
    assert video_file.exists() and [
        v["id"] for v in client.get("/api/projects/1/videos").json()["videos"]
    ] == [vid]
    task_c = _make_task(client, video=vid, step=25)["result"]["task"]  # the kept video makes another task
    assert client.get(f"/api/projects/1/tasks/{task_c['id']}/delete-impact").json()["video"]["id"] == vid
    assert _delete_task(client, task_c["id"], delete_video=True).status_code == 200
    assert not video_file.exists()


def test_delete_unused_video(tmp_path):
    client, state, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    assert client.delete(f"/api/projects/1/videos/{vid}").status_code == 200
    assert not list((state.store.dir(1) / "videos").glob(f"{vid}.*"))
    assert client.delete(f"/api/projects/1/videos/{vid}").status_code == 404


def test_early_end_stores_the_real_last_frame(tmp_path, monkeypatch):
    client, state, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    short = partial(_extract_short, video_module.extract_frames)
    monkeypatch.setattr("activelabel.web.api.data.video.extract_frames", short)
    job = _make_task(client, video=vid, start=0, stop=50, step=10)
    assert job["status"] == "done", job
    assert (job["result"]["frames"], job["result"]["planned"], job["result"]["stopped_early"]) == (3, 6, True)
    assert job["result"]["task"]["source"]["stop"] == 20


def test_frames_nearly_equal_to_the_last_one_are_skipped_only_when_asked(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    vid = _upload(client, make_still_video(tmp_path / "still.avi")).json()["id"]
    kept = _make_task(client, video=vid, name="Every", step=5)
    assert (kept["result"]["frames"], kept["result"]["skipped"]) == (4, 0)
    assert "skipped" not in kept["result"]["task"]["source"]  # off unless asked: every frame is taken
    job = _make_task(client, video=vid, name="Thin", step=5, skip_similar=True)
    result = job["result"]
    got = (result["frames"], result["planned"], result["skipped"], result["stopped_early"])
    assert got == (2, 4, 2, False)
    assert result["task"]["source"]["skipped"] == [5, 15] and result["task"]["source"]["stop"] == 10
    params = state.jobs.get(job["id"]).params
    assert params["request"]["skip_similar"] is True
    again = _queue_again(client, state, params)  # queued again after a stop: the same frames, the same count
    assert again["result"]["task"]["id"] == result["task"]["id"] and again["result"]["skipped"] == 2
    request = {k: v for k, v in params["request"].items() if k != "skip_similar"}
    older = _queue_again(client, state, {**params, "request": request, "token": "older"})
    assert older["result"]["skipped"] == 0  # a request saved before the option takes every frame


def test_delete_video_refused_while_a_video_task_runs(tmp_path):
    client, state, path = _setup(tmp_path)
    vid = _upload(client, path).json()["id"]
    release = threading.Event()
    state.jobs.submit(1, "video_task", lambda progress: release.wait(5) and {})
    try:
        assert client.delete(f"/api/projects/1/videos/{vid}").status_code == 409
    finally:
        release.set()


def test_selection_too_big_or_without_disk_space_is_refused(tmp_path, monkeypatch):
    client, state, path = _setup(tmp_path)
    video = _upload(client, path).json()["id"]
    monkeypatch.setattr(video_module, "MAX_TASK_FRAMES", 10)
    big = client.post("/api/projects/1/tasks/from-video", json={"video": video, "step": 1})
    assert big.status_code == 400 and "at most 10" in big.json()["detail"]
    monkeypatch.setattr(video_module, "MAX_TASK_FRAMES", 20_000)
    usage = collections.namedtuple("usage", "total used free")
    monkeypatch.setattr(video_module.shutil, "disk_usage", lambda _: usage(10**9, 10**9 - 1000, 1000))
    full = client.post("/api/projects/1/tasks/from-video", json={"video": video, "step": 1})
    assert full.status_code == 400 and "free disk space" in full.json()["detail"]
    assert not TaskStore(state.store.dir(1)).load()


def test_video_errors_have_codes_and_one_file_per_upload(tmp_path):
    client, state, path = _setup(tmp_path)
    data = path.read_bytes()
    two = client.post("/api/projects/1/videos", files=[("file", ("a.mp4", data)), ("file", ("b.mp4", data))])
    assert two.status_code == 400 and two.json()["code"] == "one_file_only"
    assert client.get("/api/projects/1/videos").json() == {"videos": []}  # nothing was kept
    wrong = client.post("/api/projects/1/videos", files={"file": ("a.txt", b"hello")})
    assert wrong.json()["code"] == "video_type_unsupported" and ".mp4" in wrong.json()["params"]["allowed"]
    bad = client.post("/api/projects/1/videos", files={"file": ("a.mp4", b"not a video at all")})
    assert bad.json()["code"] == "video_unreadable"
    video = _upload(client, path).json()["id"]
    assert (
        client.get("/api/projects/1/videos/nope/frame", params={"n": 0}).json()["code"] == "video_not_found"
    )
    far = client.get(f"/api/projects/1/videos/{video}/frame", params={"n": 9999})
    assert far.json()["code"] == "frame_out_of_range"
    plan = client.post(f"/api/projects/1/videos/{video}/plan", json={"start": 5, "stop": 2})
    assert plan.json()["code"] == "video_range_invalid" and plan.json()["params"]["frames"] == 60


def test_two_tasks_from_one_video_get_different_names(tmp_path):
    client, state, path = _setup(tmp_path)
    video = _upload(client, path).json()["id"]
    first = _make_task(client, video=video, step=30)["result"]["task"]["name"]
    second = _make_task(client, video=video, step=30)["result"]["task"]["name"]
    assert first == "clip" and second == "clip (2)"


# video of 60 frames at 64x48; the tasks below take frames 10, 20, 30, 40, 50
MOT = "11,3,6.4,4.8,32,24,1,1,1\n21,3,12.8,4.8,32,24,1,1,1\n31,4,0,0,32,24,1,1,1\n6,9,0,0,32,24,1,1,1\n"


def _wait_for_job(client, job):
    for _ in range(300):
        current = next(j for j in client.get("/api/projects/1/jobs").json() if j["id"] == job["id"])
        if current["status"] in ("done", "failed", "cancelled"):
            return current
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def _setup_annotation_video(tmp_path, tasks=1, task="detection"):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": task})
    path = make_video(tmp_path / "clip.mp4")
    video = client.post("/api/projects/1/videos", files={"file": (path.name, path.read_bytes())}).json()["id"]
    for i in range(tasks):
        job = client.post(
            "/api/projects/1/tasks/from-video",
            json={"video": video, "name": f"T{i}", "start": 10, "stop": 50, "step": 10},
        )
        assert _wait_for_job(client, job.json())["status"] == "done"
    return client, state


def _check(client, name, content, **data):
    return client.post("/api/projects/1/annotations", files=[("files", (name, content))], data=data)


def _by_frame(state, task_id=1):
    stored = TaskStore(state.store.dir(1)).get(task_id)
    records = state.manifest(1).load()
    labels = load_annotations(state.store.dir(1)).images
    return {records[i].frame: labels.get(i) for i in stored.images}


def test_mot_default_task_and_apply(tmp_path):
    client, state = _setup_annotation_video(tmp_path)
    response = _check(client, "gt.txt", MOT)
    assert response.status_code == 200, response.text
    report = response.json()
    assert report["format"] == "mot" and report["task"] == 1 and report["task_matches"]
    assert report["counts"]["images_matched"] == 3 and report["counts"]["labels_total"] == 3
    assert report["counts"]["images_without_labels"] == 2
    problem = next(p for p in report["problems"] if p["code"] == "frames_not_in_task")
    assert problem["count"] == 1 and problem["examples"] == ["frame 6 (MOT)"]
    assert report["can_import"] and "import" in report["options"]
    done = client.post(f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import"})
    assert done.status_code == 200, done.text
    got = _by_frame(state)
    assert [(lb.label, lb.track) for lb in got[10]] == [("object", 3)]
    assert got[10][0].bbox == pytest.approx([0.1, 0.1, 0.5, 0.5])
    assert got[30][0].track == 4 and got[40] is None and got[50] is None
    assert client.get("/api/projects/1/annotations").json()["labels_total"] == 3


def test_cvat_video_with_chosen_task_and_class_name(tmp_path):
    client, state = _setup_annotation_video(tmp_path, tasks=2)
    xml = (
        "<annotations><meta><task><start_frame>10</start_frame><stop_frame>50</stop_frame>"
        "<frame_filter>step=10</frame_filter></task></meta>"
        '<track id="2" label="car">'
        '<box frame="1" outside="0" occluded="0" keyframe="1" xtl="0" ytl="0" xbr="32" ybr="24"/>'
        '<box frame="2" outside="1" occluded="0" keyframe="1" xtl="0" ytl="0" xbr="32" ybr="24"/>'
        "</track></annotations>"
    )
    assert _check(client, "v.xml", xml).status_code == 400  # two video tasks: choose one
    report = _check(client, "v.xml", xml, task="2").json()
    assert report["format"] == "cvatvideo" and report["task"] == 2
    client.post(f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import"})
    got = _by_frame(state, 2)
    assert got[20][0].track == 2 and got[20][0].label == "car"
    assert got[30] == [] and got[10] == []  # inside the range, nothing visible
    assert all(v is None for v in _by_frame(state, 1).values())


def test_yolo_frames_and_scoped_replace(tmp_path):
    client, state = _setup_annotation_video(tmp_path, tasks=2)
    files = [
        ("files", ("frame_000010.txt", "0 0.5 0.5 0.5 0.5\n")),
        ("files", ("frame_000099.txt", "0 0.5 0.5 0.5 0.5\n")),
        ("files", ("classes.txt", "car\n")),
    ]
    report = client.post("/api/projects/1/annotations", files=files, data={"task": "1"}).json()
    assert report["format"] == "yolo" and report["counts"]["labels_total"] == 1
    assert report["problems"][0]["code"] == "frames_not_in_task"
    assert (
        client.post(
            f"/api/projects/1/annotations/{report['token']}/apply", json={"action": "import"}
        ).status_code
        == 200
    )
    assert [lb.label for lb in _by_frame(state, 1)[10]] == ["car"]
    # replace for task 2 keeps the labels of task 1
    files = [("files", ("frame_20.txt", "0 0.5 0.5 0.2 0.2\n")), ("files", ("classes.txt", "car\n"))]
    report = client.post("/api/projects/1/annotations", files=files, data={"task": "2"}).json()
    body = {"action": "import", "mode": "replace"}
    assert client.post(f"/api/projects/1/annotations/{report['token']}/apply", json=body).status_code == 200
    assert len(_by_frame(state, 1)[10]) == 1 and len(_by_frame(state, 2)[20]) == 1


def test_image_formats_unchanged_without_task(tmp_path):
    client, state = _setup_annotation_video(tmp_path)
    names = [r.name for r in state.manifest(1).load().values()]
    coco = json.dumps(
        {
            "images": [{"id": 1, "file_name": names[0], "width": 64, "height": 48}],
            "annotations": [{"image_id": 1, "category_id": 1, "bbox": [0, 0, 10, 10]}],
            "categories": [{"id": 1, "name": "cat"}],
        }
    )
    report = _check(client, "c.json", coco).json()
    assert report["format"] == "coco" and report["task"] is None and report["counts"]["images_matched"] == 1


def test_errors(tmp_path):
    client, _ = _setup_annotation_video(tmp_path)
    assert _check(client, "gt.txt", MOT, task="9").status_code == 400  # no such task
    plain, _ = make_client(tmp_path / "plain")
    plain.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(plain, 1, [make_image(tmp_path / "in/a.png")])
    response = _check(plain, "gt.txt", MOT)
    assert response.status_code == 400 and "video" in response.json()["detail"]
