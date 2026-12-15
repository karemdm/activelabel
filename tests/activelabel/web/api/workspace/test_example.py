from api_client import make_client


def test_example_project_has_real_images_classes_and_partial_labels(tmp_path):
    """#1457: the example is a classification project: 40 images, 4 classes, 24 already labelled."""
    client, _ = make_client(tmp_path)
    project = client.post("/api/projects/example", json={"name": "Example", "description": "d"}).json()
    assert project["name"] == "Example" and project["task"] == "classification"
    assert project["classes"] == ["pug", "siamese", "samoyed", "sphynx"]
    items = client.get(f"/api/projects/{project['id']}/images").json()["items"]
    assert len(items) == 40
    labelled = [
        i
        for i in items
        if client.get(f"/api/projects/{project['id']}/images/{i['id']}/labels").json()["labels"]
    ]
    assert len(labelled) == 24
    assert {
        client.get(f"/api/projects/{project['id']}/images/{i['id']}/labels").json()["labels"][0]["label"]
        for i in labelled
    } == set(project["classes"])


def test_example_project_name_taken_gets_a_number(tmp_path):
    client, _ = make_client(tmp_path)
    names = [client.post("/api/projects/example", json={"name": "Example"}).json()["name"] for _ in range(2)]
    assert names == ["Example", "Example 2"]
