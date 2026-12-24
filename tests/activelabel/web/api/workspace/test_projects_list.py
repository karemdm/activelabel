"""Tests of the paged list of projects (``GET /api/projects?limit=``, ``brief``; #1956)."""

from api_client import make_client, upload
from sample_images import make_image

from activelabel.core.storage import write_json


def seeded(tmp_path, count=7):
    """A client with `count` projects: alternating detection and classification, "Projeto 1".."Projeto N"."""
    client, state = make_client(tmp_path)
    for i in range(1, count + 1):
        task = "detection" if i % 2 else "classification"
        body = {"name": f"Projeto {i}", "task": task, "classes": [f"c{k}" for k in range(30)]}
        assert client.post("/api/projects", json=body).status_code == 200
    return client, state


def names(answer):
    return [item["name"] for item in answer["items"]]


def test_without_limit_the_list_stays_the_plain_array_of_every_project(tmp_path):
    client, _ = seeded(tmp_path, 3)
    listed = client.get("/api/projects").json()
    assert isinstance(listed, list) and [p["id"] for p in listed] == [3, 2, 1]
    assert len(listed[0]["classes"]) == 30  # the whole list of classes, as before


def test_a_page_has_the_totals_and_cuts_the_classes(tmp_path):
    client, _ = seeded(tmp_path)
    page = client.get(
        "/api/projects", params={"limit": 3, "offset": 0, "sort": "name", "desc": "true"}
    ).json()
    assert names(page) == ["Projeto 7", "Projeto 6", "Projeto 5"]
    assert (page["total"], page["all"]) == (7, 7)
    assert page["tasks"] == {"detection": 4, "classification": 3}
    first = page["items"][0]
    assert len(first["classes"]) == 20 and first["class_count"] == 30  # the first ones and how many there are
    assert first["counts"]["images"] == 0 and "steps" in first
    after = client.get(
        "/api/projects", params={"limit": 3, "offset": 6, "sort": "name", "desc": "true"}
    ).json()
    assert names(after) == ["Projeto 1"]


def test_search_narrows_the_type_counts_and_the_type_only_the_total(tmp_path):
    client, _ = seeded(tmp_path, 12)
    found = client.get("/api/projects", params={"limit": 50, "q": "projeto 1", "sort": "name"}).json()
    assert names(found) == [
        "Projeto 1",
        "Projeto 10",
        "Projeto 11",
        "Projeto 12",
    ]  # natural order: 2 before 10
    assert found["total"] == 4 and found["all"] == 12
    by_id = client.get("/api/projects", params={"limit": 50, "q": "#3"}).json()
    assert names(by_id) == ["Projeto 3"]
    typed = client.get("/api/projects", params={"limit": 50, "task": "classification"}).json()
    assert typed["total"] == 6 and typed["tasks"] == {"detection": 6, "classification": 6}
    both = client.get("/api/projects", params={"limit": 50, "q": "projeto 1", "task": "detection"}).json()
    assert both["total"] == 2 and sum(both["tasks"].values()) == 4 and both["all"] == 12


def test_search_ignores_case_and_accents(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Inspeção São João", "task": "detection"})
    found = client.get("/api/projects", params={"limit": 10, "q": "SAO joao"}).json()
    assert names(found) == ["Inspeção São João"]


def test_sort_by_images_reads_the_counts_and_name_goes_up_by_default(tmp_path):
    client, _ = seeded(tmp_path, 3)
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    upload(client, 2, paths)
    top = client.get("/api/projects", params={"limit": 10, "sort": "images"}).json()
    assert names(top)[0] == "Projeto 2" and top["items"][0]["counts"]["active"] == 2
    by_name = client.get("/api/projects", params={"limit": 10, "sort": "name"}).json()
    assert names(by_name) == ["Projeto 1", "Projeto 2", "Projeto 3"]
    reverse = client.get("/api/projects", params={"limit": 10, "sort": "name", "desc": "true"}).json()
    assert names(reverse) == ["Projeto 3", "Projeto 2", "Projeto 1"]


def test_a_damaged_project_is_listed_in_the_page(tmp_path):
    client, state = seeded(tmp_path, 2)
    (state.store.dir(1) / "project.json").write_text("{not json", encoding="utf-8")
    page = client.get("/api/projects", params={"limit": 10}).json()
    damaged = [item for item in page["items"] if item.get("damaged")]
    assert [item["id"] for item in damaged] == [1] and page["all"] == 2


def test_brief_has_only_the_basic_fields_and_counts_nothing(tmp_path):
    client, _ = seeded(tmp_path, 3)
    brief = client.get("/api/projects", params={"brief": "true"}).json()
    assert [p["id"] for p in brief] == [3, 2, 1] or {p["id"] for p in brief} == {1, 2, 3}
    assert set(brief[0]) == {"id", "name", "description", "task", "created", "updated"}


def test_the_limit_is_bounded(tmp_path):
    client, _ = seeded(tmp_path, 1)
    assert client.get("/api/projects", params={"limit": 0}).status_code == 422
    assert client.get("/api/projects", params={"limit": 1000}).status_code == 422
    assert client.get("/api/projects", params={"limit": 5, "sort": "nope"}).status_code == 422


def test_the_summary_is_kept_until_a_file_of_the_project_changes(tmp_path):
    client, state = seeded(tmp_path, 1)
    first = client.get("/api/projects", params={"limit": 5}).json()["items"][0]
    assert first["counts"]["images"] == 0
    upload(client, 1, [make_image(tmp_path / "in/a.png", seed=1)])
    assert client.get("/api/projects", params={"limit": 5}).json()["items"][0]["counts"]["images"] == 1
    # a rename is a change of project.json: the name is the new one
    client.patch("/api/projects/1", json={"name": "Outro"})
    assert client.get("/api/projects", params={"limit": 5}).json()["items"][0]["name"] == "Outro"
    write_json(state.store.dir(1) / "origin.json", {"kind": "example"})
    assert client.get("/api/projects", params={"limit": 5}).json()["items"][0]["origin"] == {
        "kind": "example"
    }


def test_the_paged_list_brings_the_progress_of_each_project_so_a_row_reads_nothing(tmp_path):
    """#2583: the table made 3 requests per row (versions, runs, models)."""
    client, state = seeded(tmp_path, 2)
    folder = state.store.dir(1)
    write_json(folder / "runs" / "r1" / "run.json", {"number": 1, "status": "done", "created": "2026-01-01"})
    write_json(folder / "models" / "m1" / "model.json", {"number": 1, "metric": "map50"})
    write_json(folder / "models" / "m1" / "results.json", {"val": {"map50": 0.6}})
    write_json(folder / "models" / "current.json", {"model": 1})
    items = {item["id"]: item for item in client.get("/api/projects?limit=50").json()["items"]}
    assert items[1]["progress"] == {
        "versions": 0,
        "runs_done": 1,
        "runs_active": 0,
        "models": 1,
        "model": {"number": 1, "metric": "map50", "value": 0.6},
    }
    assert items[2]["progress"]["model"] is None
    assert "progress" not in client.get("/api/projects").json()[0]  # only the paged list carries it
