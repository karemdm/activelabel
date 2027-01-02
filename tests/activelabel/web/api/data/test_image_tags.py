from api_client import make_client, upload
from sample_images import make_image

from activelabel.images.saved_filters import add_view, list_views
from activelabel.images.tags import load_tags, set_tags

URL = "/api/projects/1/images/tags"


def project(tmp_path):
    """A project of three images, the first two tagged."""
    test_client, state = make_client(tmp_path)
    test_client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(3)]
    assert upload(test_client, 1, paths).status_code == 200
    ids = sorted(item["id"] for item in test_client.get("/api/projects/1/images").json()["items"])
    set_tags(state.store.dir(1), {ids[0]: ["night", "x"], ids[1]: ["night"]})
    return test_client, state, ids


def test_the_tags_of_some_images_are_listed(tmp_path):
    test_client, _, ids = project(tmp_path)
    answer = test_client.post(f"{URL}/of", json={"ids": [ids[0], ids[2]]})
    assert answer.json() == {"images": {ids[0]: ["night", "x"]}}
    assert test_client.post("/api/projects/9/images/tags/of", json={"ids": []}).status_code == 404


def test_a_tag_is_renamed_on_every_image_and_a_bad_name_is_refused(tmp_path):
    test_client, state, ids = project(tmp_path)
    assert test_client.patch(URL, json={"tag": "night", "to": " x "}).json() == {"name": "x", "images": 2}
    assert load_tags(state.store.dir(1)) == {ids[0]: ["x"], ids[1]: ["x"]}  # onto a tag that exists: joined
    refused = test_client.patch(URL, json={"tag": "x", "to": "a,b"})
    assert (refused.status_code, refused.json()["code"]) == (400, "tag_invalid")


def test_a_renamed_tag_follows_in_the_saved_filters(tmp_path):
    """A saved filter of the old name keeps finding the images (#4532)."""
    test_client, state, _ = project(tmp_path)
    add_view(state.store.dir(1), "Night", {"tags": ["night", "day"], "classes": []})
    add_view(state.store.dir(1), "Other", {"tags": ["x"]})
    assert test_client.patch(URL, json={"tag": "night", "to": "dark"}).status_code == 200
    assert [v["filter"]["tags"] for v in list_views(state.store.dir(1))] == [["dark", "day"], ["x"]]


def test_a_tag_of_a_deleted_project_is_a_404_and_does_not_make_its_folder_again(tmp_path):
    """Renaming a tag after the project is deleted writes nothing (#4533)."""
    test_client, state, _ = project(tmp_path)
    folder = state.store.dir(1)
    assert test_client.request("DELETE", "/api/projects/1", json={"confirm_name": "P"}).status_code == 200
    assert test_client.patch(URL, json={"tag": "night", "to": "dark"}).status_code == 404
    assert not folder.exists()
