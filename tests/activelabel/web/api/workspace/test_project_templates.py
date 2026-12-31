"""HTTP API of the project templates and the New project that starts from one (#4060)."""

from api_client import make_client

from activelabel.web.api.workspace import project_templates


def _client(tmp_path):
    client, state = make_client(tmp_path)
    client.app.include_router(project_templates.router)
    client.post(
        "/api/projects",
        json={"name": "Det", "task": "keypoints", "classes": ["person"], "keypoint_names": ["head", "tail"]},
    )
    client.patch("/api/projects/1", json={"class_colors": {"person": "#00aa00"}})
    return client, state


def test_save_list_and_delete_a_template(tmp_path):
    client, state = _client(tmp_path)
    resp = client.post("/api/templates", json={"project": 1, "name": "Poses", "description": "people"})
    assert resp.status_code == 201
    body = resp.json()
    assert (body["id"], body["task"], body["classes"], body["keypoint_names"]) == (
        "t0001",
        "keypoints",
        ["person"],
        ["head", "tail"],
    )
    assert [item["name"] for item in client.get("/api/templates").json()["templates"]] == ["Poses"]
    assert (
        client.post("/api/templates", json={"project": 1, "name": "poses"}).json()["code"]
        == "template_name_taken"
    )
    assert client.delete("/api/templates/t0001").status_code == 204
    assert client.delete("/api/templates/t0001").json()["code"] == "template_not_found"
    assert client.get("/api/templates").json() == {"templates": []}


def test_the_draft_of_a_project_is_what_a_template_would_hold(tmp_path):
    client, state = _client(tmp_path)
    draft = client.get("/api/projects/1/template-draft").json()
    assert (draft["task"], draft["class_colors"]) == ("keypoints", {"person": "#00aa00"})
    assert client.get("/api/projects/9/template-draft").status_code == 404


def test_a_new_project_from_a_template_has_its_classes_colors_and_points(tmp_path):
    client, state = _client(tmp_path)
    client.post("/api/templates", json={"project": 1, "name": "Poses"})
    made = client.post("/api/projects", json={"name": "New", "task": "detection", "template": "t0001"}).json()
    project = state.store.get(made["id"])
    assert (project.task.value, project.classes, project.keypoint_names) == (
        "keypoints",
        ["person"],
        ["head", "tail"],
    )
    assert project.class_colors == {"person": "#00aa00"}
    assert (
        client.post(
            "/api/projects", json={"name": "Other", "task": "detection", "template": "t0009"}
        ).status_code
        == 404
    )


def test_a_new_project_can_take_the_classes_of_another_and_not_its_name(tmp_path):
    client, state = _client(tmp_path)
    made = client.post(
        "/api/projects", json={"name": "Copy", "description": "d", "task": "detection", "classes_from": 1}
    ).json()
    project = state.store.get(made["id"])
    assert (project.name, project.description, project.classes) == ("Copy", "d", ["person"])
    assert (
        client.post("/api/projects", json={"name": "X", "task": "detection", "classes_from": 7}).status_code
        == 404
    )
