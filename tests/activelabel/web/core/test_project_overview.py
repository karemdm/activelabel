"""Tests of the project overview (``activelabel.web.core.project_overview``)."""

from api_client import make_client, upload
from sample_images import make_image

from activelabel.web.core.project_overview import project_overview


def test_the_overview_of_a_new_project_and_of_one_with_images(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    empty = project_overview(state, state.project(1))
    assert empty["counts"]["images"] == 0 and empty["steps"]["images"] == "empty"
    upload(client, 1, [make_image(tmp_path / "in/0.png", seed=0)])
    filled = project_overview(state, state.project(1))
    assert filled["counts"]["active"] == 1 and filled["steps"] == {
        "images": "done",
        "annotations": "none",
        "curation": "not_analyzed",
    }
