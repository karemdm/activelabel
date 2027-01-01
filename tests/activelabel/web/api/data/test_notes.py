from api_client import make_client, upload
from sample_images import make_image


def setup(tmp_path):
    client, state = make_client(tmp_path)
    state.store.create("P", "", "classification", ["cat", "dog"])
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    items = client.get("/api/projects/1/images").json()["items"]
    return client, [item["id"] for item in items], {item["id"]: item["name"] for item in items}


def test_notes_of_an_image_the_open_ones_of_the_others_and_resolve(tmp_path):
    client, (a, b), names = setup(tmp_path)
    note = client.post("/api/projects/1/notes", json={"image": a, "text": "check the class"}).json()["note"]
    client.post("/api/projects/1/notes", json={"image": b, "text": "blurry"})
    assert [n["text"] for n in client.get(f"/api/projects/1/notes?image={a}").json()["notes"]] == [
        "check the class"
    ]
    every = client.get("/api/projects/1/notes").json()["notes"]
    assert [(n["image"], n["name"]) for n in every] == [(a, names[a]), (b, names[b])]
    done = client.post(f"/api/projects/1/notes/{note['id']}/resolve", json={"resolved": True}).json()["note"]
    assert done["resolved"] is not None
    assert [n["image"] for n in client.get("/api/projects/1/notes").json()["notes"]] == [b]
    assert client.get(f"/api/projects/1/notes?image={a}").json()["notes"][0]["resolved"] is not None, (
        "kept, resolved"
    )


def test_a_note_needs_an_image_of_the_project_and_a_text(tmp_path):
    client, (a, _), _ = setup(tmp_path)
    assert client.post("/api/projects/1/notes", json={"image": "nope", "text": "x"}).status_code == 404
    assert client.post("/api/projects/1/notes", json={"image": a, "text": "   "}).status_code == 400
    assert client.post("/api/projects/1/notes/7/resolve", json={"resolved": True}).status_code == 404
