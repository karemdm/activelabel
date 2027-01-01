from api_client import make_client, upload
from sample_images import make_image


def setup(tmp_path):
    client, state = make_client(tmp_path)
    state.store.create("P", "", "classification", ["cat", "dog"])
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    ids = [item["id"] for item in client.get("/api/projects/1/images").json()["items"]]
    return client, ids


def put(client, image_id, name):
    url = f"/api/projects/1/images/{image_id}/labels"
    revision = client.get(url).json()["revision"]
    answer = client.put(url, json={"labels": [{"label": name}], "revision": revision})
    assert answer.status_code == 200
    return answer.json()


def items(client):
    return {item["id"]: item for item in client.get("/api/projects/1/images").json()["items"]}


def test_check_labels_marks_the_image_the_list_says_so_and_a_new_class_takes_it_off(tmp_path):
    client, (a, b) = setup(tmp_path)
    put(client, a, "cat")
    assert client.get("/api/projects/1/annotations").json()["images_not_checked"] == 1
    answer = client.post("/api/projects/1/checked/add", json={"ids": [a, b]}).json()
    assert list(answer["checked"]) == [a], "the image without a label is left alone"
    assert items(client)[a]["checked_at"] == answer["checked"][a]
    assert "checked_at" not in items(client)[b]
    assert client.get("/api/projects/1/annotations").json()["images_not_checked"] == 0
    put(client, a, "dog")
    assert "checked_at" not in items(client)[a], "changing the label takes the check off"


def test_the_undo_of_a_check_takes_it_back(tmp_path):
    client, (a, _) = setup(tmp_path)
    put(client, a, "cat")
    client.post("/api/projects/1/checked/add", json={"ids": [a]})
    assert client.post("/api/projects/1/checked/remove", json={"ids": [a]}).json() == {"removed": [a]}
    assert "checked_at" not in items(client)[a]
    assert client.post("/api/projects/1/checked/add", json={"ids": []}).status_code == 422


def test_a_save_answers_whether_the_labels_are_still_checked(tmp_path):
    client, (a, _) = setup(tmp_path)
    assert put(client, a, "cat")["checked_at"] is None
    at = client.post("/api/projects/1/checked/add", json={"ids": [a]}).json()["checked"][a]
    assert put(client, a, "cat")["checked_at"] == at, "the same labels saved again stay checked"
    assert put(client, a, "dog")["checked_at"] is None


def test_flag_for_review_with_a_note_the_list_says_so_and_unflag_takes_it_off(tmp_path):
    client, (a, _) = setup(tmp_path)
    answer = client.post("/api/projects/1/flags/add", json={"ids": [a, "nope"], "note": "the class"}).json()
    assert list(answer["flagged"]) == [a], "an id that is not an image of the project is left out"
    assert items(client)[a]["flag"] == {"note": "the class", "at": answer["flagged"][a]["at"]}
    put(client, a, "dog")
    assert "flag" in items(client)[a], "a flag belongs to the image: a new label keeps it"
    assert client.post("/api/projects/1/flags/remove", json={"ids": [a]}).json() == {"removed": [a]}
    assert "flag" not in items(client)[a]


def test_4079_ignore_this_is_kept_with_the_image_and_the_undo_takes_it_back(tmp_path):
    client, (a, _) = setup(tmp_path)
    body = {"id": a, "kind": "tiny", "shape": ["cat", [0, 0, 0.001, 0.001], None, None]}
    answer = client.post("/api/projects/1/geometry-ignored", json=body).json()
    assert [(e["kind"], e["shape"]) for e in answer["ignored"]] == [
        ("tiny", ["cat", [0, 0, 0.001, 0.001], None, None])
    ]
    undo = client.post("/api/projects/1/geometry-ignored", json={**body, "on": False})
    assert undo.json() == {"ignored": []}
    assert client.post("/api/projects/1/geometry-ignored", json={**body, "id": "nope"}).status_code == 404
    assert client.post("/api/projects/1/geometry-ignored", json={**body, "kind": "other"}).status_code == 422
