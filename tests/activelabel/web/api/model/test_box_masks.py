import pytest
from api_client import cancel_by_job, make_client, upload
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.inference import box_masks
from activelabel.web.api.model import box_masks as box_masks_api
from activelabel.workspace.tasks_store import TaskStore

URL = "/api/projects/1/box-masks"


@pytest.fixture
def client(tmp_path, monkeypatch):
    """A segmentation project of 2 images (one with a box, one with a person's mask); jobs only recorded."""
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "segmentation", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(2)]
    assert upload(test_client, 1, paths).status_code == 200
    ids = sorted(r.id for r in state.manifest(1).active())
    images = {
        ids[0]: [Label("a", bbox=[0.1, 0.1, 0.5, 0.5])],
        ids[1]: [Label("a", bbox=[0.1, 0.1, 0.2, 0.2], polygons=[[[0.1, 0.1], [0.3, 0.1], [0.3, 0.3]]])],
    }
    save_annotations(state.store.dir(1), AnnotationSet(Task.SEGMENTATION, ["a"], images, {}))
    queued = []
    monkeypatch.setattr(
        box_masks_api.box_masks,
        "start",
        lambda runner, project, project_dir, images, task, model, device, video=False: (
            queued.append((images, task, model, device) + ((True,) if video else ()))
            or box_masks.store(project_dir).update(status="queued", job="j1")
        ),
    )
    monkeypatch.setattr(state.runner, "tool_job", lambda job_id: object() if job_id == "j1" else None)
    yield test_client, state, ids, queued


def test_the_overview_lists_models_tasks_and_what_to_install(client):
    test_client, _, _, _ = client
    data = test_client.get(URL).json()
    assert [m["key"] for m in data["models"]] == [m.key for m in box_masks.MODELS]
    assert data["default_model"] == box_masks.DEFAULT
    assert data["tasks"] == [
        {"id": 1, "name": "Task 1", "images": 1, "boxes": 1, "video": False, "frames": 2}
    ]
    assert data["video_frames"] == box_masks.VIDEO_FRAMES and data["max_frames"] >= data["video_frames"]
    assert data["install_needed"] is True and data["missing"] == list(box_masks.PACKAGES)  # no env yet
    assert "cpu" in data["devices"] and data["job"] == {}


def test_start_queues_the_images_with_boxes_of_the_task(client):
    test_client, _, ids, queued = client
    response = test_client.post(URL, json={"task": 1, "model": "sam2.1-base", "device": "cpu"})
    assert response.status_code == 200 and response.json()["status"] == "queued"
    assert queued == [([ids[0]], 1, "sam2.1-base", "cpu")]
    again = test_client.post(URL, json={"task": 1})
    assert again.status_code == 409 and again.json()["code"] == "box_masks_running"


def test_start_with_images_keeps_only_those_with_boxes(client):
    test_client, _, ids, queued = client
    assert test_client.post(URL, json={"images": ids}).status_code == 200
    assert queued[0][0] == [ids[0]]


@pytest.mark.parametrize(
    ("body", "status", "code"),
    [
        ({"task": 9}, 404, "task_not_found"),
        ({"images": ["nope"]}, 400, "no_boxes_to_segment"),
        ({"task": 1, "model": "sam3"}, 400, "sam_model_unknown"),
        ({"task": 1, "device": "tpu"}, 400, None),
    ],
)
def test_start_refuses_what_cannot_run(client, body, status, code):
    test_client, _, _, queued = client
    response = test_client.post(URL, json=body)
    assert response.status_code == status
    if code:
        assert response.json()["code"] == code
    assert queued == []


def test_a_project_of_another_type_is_refused(client):
    test_client, _, _, _ = client
    test_client.post("/api/projects", json={"name": "D", "task": "detection", "classes": ["a"]})
    response = test_client.get("/api/projects/2/box-masks")
    assert response.status_code == 400 and response.json()["code"] == "box_masks_needs_segmentation"
    assert test_client.post("/api/projects/2/box-masks", json={"task": 1}).status_code == 400


def test_cancel_with_nothing_running_leaves_the_state(client):
    test_client, state, _, _ = client
    assert cancel_by_job(test_client, URL, "job") == {}
    box_masks.store(state.store.dir(1)).update(status="done")
    assert cancel_by_job(test_client, URL, "job")["status"] == "done"


def test_a_video_task_queues_the_frames_of_its_range(client):
    test_client, state, ids, queued = client
    assert test_client.post(URL, json={"task": 1, "video": True}).json()["code"] == "task_not_video"
    frames = (
        TaskStore(state.store.dir(1)).set_source(1, {"video": "v", "start": 0, "stop": 2, "step": 1}).images
    )
    response = test_client.post(
        URL, json={"task": 1, "video": True, "first": 1, "frames": 5, "device": "cpu"}
    )
    assert response.status_code == 200
    assert queued == [(frames, 1, box_masks.DEFAULT, "cpu", True)]


@pytest.mark.parametrize(
    ("body", "status", "code"),
    [
        ({"video": True}, 400, "task_not_video"),
        ({"task": 9, "video": True}, 404, "task_not_found"),
        (
            {"task": 1, "video": True, "first": 3},
            400,
            "no_boxes_to_segment",
        ),  # past the box of the first frame
        ({"task": 1, "video": True, "first": 0}, 422, None),
        ({"task": 1, "video": True, "frames": 0}, 422, None),
    ],
)
def test_a_video_start_refuses_what_cannot_run(client, body, status, code):
    test_client, state, _, queued = client
    TaskStore(state.store.dir(1)).set_source(1, {"video": "v", "start": 0, "stop": 2, "step": 1})
    response = test_client.post(URL, json=body)
    assert response.status_code == status
    if code:
        assert response.json()["code"] == code
    assert queued == []
