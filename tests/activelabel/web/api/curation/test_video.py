import numpy as np
import pytest
from api_client import make_client
from make_video import make_video

from activelabel.core.constants import EXCLUDED
from activelabel.core.errors import CodedError
from activelabel.curation.similarity import index as similarity
from activelabel.curation.uniqueness import scores as uniqueness
from activelabel.curation.video.clips import THIN_REASON
from activelabel.fiftyone_bridge import app, push
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.api.curation import video as video_curation_api

BASE = "/api/projects/1/curation/video"


def video_project(tmp_path, step=5):
    """A project with one video task of 12 frames; returns (client, state, video info, frame ids in order)."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    path = make_video(tmp_path / "clip.mp4")
    info = client.post("/api/projects/1/videos", files={"file": (path.name, path.read_bytes())}).json()
    job = client.post("/api/projects/1/tasks/from-video", json={"video": info["id"], "step": step}).json()
    for _ in range(300):
        done = next(j for j in client.get("/api/projects/1/jobs").json() if j["id"] == job["id"])
        if done["status"] in ("done", "failed"):
            break
    assert done["status"] == "done"
    frames = sorted(state.manifest(1).all(), key=lambda r: r.frame)
    return client, state, info, [r.id for r in frames]


def add_scenes(state, ids, sizes=(4, 4, 4)):
    rows = []
    for scene, count in enumerate(sizes):
        for k in range(count):
            vector = np.zeros(4)
            vector[scene] = 1.0
            vector[3] = 0.001 * k
            rows.append(vector)
    similarity.SimilarityStore(state.store.dir(1)).save_vectors(ids, np.array(rows), "fake")
    scores = {i: round(1 - 0.05 * n, 3) for n, i in enumerate(ids)}
    uniqueness.UniquenessStore(state.store.dir(1)).update(status="done", scores=scores)


def test_a_project_without_videos_has_none(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    assert client.get(BASE).json() == {"videos": [], "scored": False}
    assert client.get("/api/projects/9/curation/video").status_code == 404


def test_overview_groups_the_frames_by_video_and_clip(tmp_path):
    client, state, info, ids = video_project(tmp_path)
    assert len(ids) == 12
    add_scenes(state, ids)
    data = client.get(BASE).json()
    assert data["scored"] is True
    (video,) = data["videos"]
    assert (video["id"], video["name"], video["frames"]) == (info["id"], "clip.mp4", 12)
    assert video["basis"] == "embeddings"
    assert [c["count"] for c in video["clips"]] == [4, 4, 4]
    assert video["active"] == 12 and video["excluded"] == 0 and isinstance(video["frames"], int)
    assert round(video["fps"]) == 30


def test_timeline_has_a_row_per_frame(tmp_path):
    client, state, info, ids = video_project(tmp_path)
    add_scenes(state, ids)
    data = client.get(f"{BASE}/{info['id']}").json()
    assert [r["id"] for r in data["frames"]] == ids
    assert [r["clip"] for r in data["frames"]] == [0] * 4 + [1] * 4 + [2] * 4
    assert data["frames"][0]["uniqueness"] == 1.0 and data["frames"][1]["frame"] == 5
    assert len(client.get(f"{BASE}/{info['id']}?distance=1").json()["clips"]) == 1
    assert client.get(f"{BASE}/{info['id']}?distance=0").status_code == 422
    assert client.get(f"{BASE}/nothing").json()["code"] == "video_not_found"


def exclude_as_thinned(state, ids):
    """Frames left out by the thinning of an earlier version: excluded with the reason ``video_thin``."""
    assert state.manifest(1).set_status(ids, EXCLUDED, THIN_REASON) == len(ids)


def test_thinning_is_gone_from_the_api(tmp_path):
    client, state, info, ids = video_project(tmp_path)
    add_scenes(state, ids)
    assert client.post(f"{BASE}/{info['id']}/thin", json={"every": 2, "apply": True}).status_code in (
        404,
        405,
    )
    assert len(state.manifest(1).active()) == 12


def test_frames_excluded_by_an_earlier_thinning_stay_restorable(tmp_path):
    client, state, info, ids = video_project(tmp_path)
    add_scenes(state, ids)
    exclude_as_thinned(state, [ids[1], ids[3]])
    url = f"{BASE}/{info['id']}/restore"
    assert client.post(url, json={"clip": 0}).json() == {
        "count": 2,
        "changed": 0,
    }  # a preview changes nothing
    clips = client.get(BASE).json()["videos"][0]["clips"]
    assert [(c["active"], c["excluded"]) for c in clips] == [(2, 2), (4, 0), (4, 0)]
    assert client.post(url, json={"clip": 1, "apply": True}).json() == {"count": 0, "changed": 0}
    back = client.post(url, json={"apply": True}).json()
    assert back == {"count": 2, "changed": 2}
    assert len(state.manifest(1).active()) == 12


def test_the_excluded_tab_restores_a_video_thin_frame_too(tmp_path):
    client, state, info, ids = video_project(tmp_path)
    add_scenes(state, ids)
    exclude_as_thinned(state, [ids[2]])
    assert {r.excluded_reason for r in state.manifest(1).excluded()} == {THIN_REASON}
    assert client.post("/api/projects/1/images/restore", json={"ids": [ids[2]]}).json()["changed"] == 1
    assert state.manifest(1).excluded() == []


def test_restore_leaves_frames_excluded_for_other_reasons(tmp_path):
    client, state, info, ids = video_project(tmp_path)
    add_scenes(state, ids)
    client.post("/api/projects/1/images/exclude", json={"ids": [ids[0]], "reason": "blurry"})
    answer = client.post(f"{BASE}/{info['id']}/restore", json={"apply": True}).json()
    assert answer["changed"] == 0
    assert [r.id for r in state.manifest(1).excluded()] == [ids[0]]


def test_restore_refuses_unknown_clip_and_bad_values(tmp_path):
    client, state, info, ids = video_project(tmp_path)
    add_scenes(state, ids)
    url = f"{BASE}/{info['id']}/restore"
    assert client.post(url, json={"clip": 9}).json()["code"] == "video_clip_not_found"
    assert client.post(url, json={"distance": 0}).status_code == 422
    assert client.post(f"{BASE}/nothing/restore", json={}).status_code == 404


def test_without_embeddings_the_video_still_has_clips(tmp_path):
    client, _, _, _ = video_project(tmp_path)
    video = client.get(BASE).json()["videos"][0]
    assert video["basis"] in ("hash", "none") and video["uniqueness"] is None
    assert len(video["clips"]) >= 1


class Recorder:
    """A stand-in for the progress handle of a job: keeps what it was told."""

    def __init__(self):
        self.calls = []

    def update(self, done=None, total=None, message=None):
        self.calls.append((done, total, message))

    def share(self, start, end, message=None):
        return lambda done, count: None


def test_overview_lists_the_clips_with_objects_of_each_class(tmp_path):
    client, state, info, ids = video_project(tmp_path)
    labels = {
        ids[0]: [Label("cat")],
        ids[1]: [Label("cat")],
        ids[2]: [Label("dog", score=0.6)],
        ids[5]: [Label("cat")],
    }
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["cat", "dog"], labels, {}))
    objects = client.get(BASE).json()["videos"][0]["objects"]
    assert [(o["label"], o["ids"], o["first"], o["last"]) for o in objects] == [
        ("cat", ids[:2], 0, 5),
        ("dog", [ids[2]], 10, 10),
        ("cat", [ids[5]], 25, 25),
    ]
    assert objects[1]["preannotations"] == 1 and objects[0]["count"] == 2 and objects[0]["image"] == ids[0]


def test_opening_the_videos_in_fiftyone_is_a_job(tmp_path, monkeypatch):
    client, state, _, _ = video_project(tmp_path)
    seen = []
    monkeypatch.setattr(video_curation_api, "_open_videos_job", lambda *args: seen.append(args) or {})
    job = client.post(f"{BASE}/fiftyone", json={"view": "video - frames"}).json()
    assert job["kind"] == "fiftyone"
    assert client.post(f"{BASE}/fiftyone", json={"view": "x" * 301}).status_code == 422
    assert client.post("/api/projects/9/curation/video/fiftyone", json={}).status_code == 404


def test_the_videos_job_opens_the_video_dataset(tmp_path, monkeypatch):
    _, state, _, _ = video_project(tmp_path)
    opened = []
    monkeypatch.setattr(push, "sync_dataset", lambda *args, **kwargs: "frames")
    monkeypatch.setattr(push, "publish_videos", lambda frames, manifest, annotations: "videos")
    monkeypatch.setattr(app, "launch_app", lambda dataset, view: opened.append((dataset, view)) or "url")
    run = video_curation_api._open_videos_job
    progress = Recorder()
    result = run(state.project(1), state.manifest(1), state.store.dir(1), "video - frames", progress)
    assert result == {"url": "url", "view": "video - frames", "step": "curation"}
    assert opened == [("videos", "video - frames")] and progress.calls[-1] == (100, None, None)
    monkeypatch.setattr(push, "publish_videos", lambda frames, manifest, annotations: None)
    with pytest.raises(CodedError, match="No stored video"):
        run(state.project(1), state.manifest(1), state.store.dir(1), None, Recorder())
