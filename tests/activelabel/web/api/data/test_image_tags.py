from api_client import make_client, upload
from sample_images import make_image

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
