"""Tests of the project overview (``activelabel.web.core.project_overview``)."""

from types import SimpleNamespace

from api_client import make_client, upload
from sample_images import make_image

from activelabel.web.core.project_overview import notes_everywhere, project_overview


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


def test_an_informative_check_every_active_image_has_is_listed_once():
    """#2292: said once for the project, not on each card."""
    small_gray = SimpleNamespace(issues=["small", "grayscale", "blurry"])
    small = SimpleNamespace(issues=["small", "dark"])
    assert notes_everywhere([small_gray, small]) == ["small"]
    assert notes_everywhere([small_gray, SimpleNamespace(issues=[])]) == []
    assert notes_everywhere([]) == []
