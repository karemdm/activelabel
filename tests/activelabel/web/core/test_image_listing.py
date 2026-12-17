"""Tests of the image list query shared by the routers (``activelabel.web.core.image_listing``)."""

import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.web.core.errors import ApiError
from activelabel.web.core.image_listing import filtered_ids


def test_filtered_ids_answer_every_image_the_filter_keeps(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)])
    assert sorted(filtered_ids(state, 1, {})) == sorted(state.manifest(1).ids())
    assert filtered_ids(state, 1, {"name": "0.png"}) == [
        r.id for r in state.manifest(1).active() if r.name == "0.png"
    ]


def test_filtered_ids_refuse_an_unknown_filter_and_a_missing_task(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    with pytest.raises(ApiError) as unknown:
        filtered_ids(state, 1, {"nope": 1})
    assert unknown.value.code == "filter_invalid"
    with pytest.raises(ApiError) as task:
        filtered_ids(state, 1, {"task": 9})
    assert (task.value.status_code, task.value.code) == (404, "task_not_found")
