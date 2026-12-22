"""HTTP API of the export of a whole project (#896)."""

import zipfile

from api_client import make_client
from training_fakes import wait_for

from activelabel.web.api.data import package as package_api


def _client(tmp_path):
    client, state = make_client(tmp_path)
    client.app.include_router(package_api.router)
    return client, state


def test_the_export_is_a_job_and_its_zip_is_downloaded_when_done(tmp_path):
    client, state = _client(tmp_path)
    client.post("/api/projects", json={"name": "My P", "task": "detection", "classes": ["a"]})
    job = client.post("/api/projects/1/package", json={"models": True}).json()
    assert job["kind"] == "project_export" and job["params"] == {"models": True, "runs": False}
    wait_for(lambda: state.jobs.get(job["id"]).status == "done")
    result = state.jobs.get(job["id"]).result
    assert result["models"] is True and result["filename"] == "My-P.zip"
    response = client.get(f"/api/projects/1/package/{job['id']}")
    assert response.status_code == 200 and "My-P.zip" in response.headers["content-disposition"]
    zip_path = tmp_path / "got.zip"
    zip_path.write_bytes(response.content)
    assert "project/project.json" in zipfile.ZipFile(zip_path).namelist()
    again = client.get(f"/api/projects/1/package/{job['id']}")  # kept a few hours: it can be downloaded again
    assert again.status_code == 200 and again.content == response.content
    assert client.get(f"/api/jobs/{job['id']}").json()["download"] == f"/api/projects/1/package/{job['id']}"


def test_the_download_refuses_what_is_not_this_projects_finished_export(tmp_path):
    client, state = _client(tmp_path)
    client.post("/api/projects", json={"name": "A", "task": "detection", "classes": ["a"]})
    client.post("/api/projects", json={"name": "B", "task": "detection", "classes": ["a"]})
    assert client.get("/api/projects/1/package/nope").json()["code"] == "export_not_found"
    job = client.post("/api/projects/1/package", json={}).json()
    wait_for(lambda: state.jobs.get(job["id"]).status == "done")
    assert client.get(f"/api/projects/2/package/{job['id']}").json()["code"] == "export_not_found"
    (tmp_path / "ws" / "tmp" / "exports" / state.jobs.get(job["id"]).result["file"]).unlink()
    gone = client.get(f"/api/projects/1/package/{job['id']}")
    assert gone.status_code == 404 and gone.json()["code"] == "export_gone"


def _package(client, state, tmp_path):
    client.post("/api/projects", json={"name": "Src", "task": "detection", "classes": ["a"]})
    job = client.post("/api/projects/1/package", json={}).json()
    wait_for(lambda: state.jobs.get(job["id"]).status == "done")
    return client.get(f"/api/projects/1/package/{job['id']}").content


def test_a_package_is_imported_as_a_new_project(tmp_path):
    client, state = _client(tmp_path)
    data = _package(client, state, tmp_path)
    sent = client.post("/api/projects/import-package", files={"file": ("p.zip", data, "application/zip")})
    assert sent.status_code == 200, sent.text
    assert sent.json()["id"] == 2 and sent.json()["name"] == "Src (2)" and sent.json()["classes"] == ["a"]
    assert [p["id"] for p in client.get("/api/projects").json()] == [2, 1]
    assert not list((tmp_path / "ws" / "tmp" / "imports").iterdir())


def test_a_file_that_is_not_a_package_is_refused_with_a_code(tmp_path):
    client, _state = _client(tmp_path)
    sent = client.post("/api/projects/import-package", files={"file": ("p.zip", b"nope", "application/zip")})
    assert sent.status_code == 400 and sent.json()["code"] == "package_invalid"
    assert client.get("/api/projects").json() == []


def test_a_package_with_a_drive_in_the_middle_of_a_path_is_refused_with_a_code(tmp_path):
    """``project/images/Q:probe.txt`` would be written outside the project on Windows: 400, not 500."""
    client, state = _client(tmp_path)
    client.post("/api/projects", json={"name": "A", "task": "detection", "classes": ["a"]})
    job = client.post("/api/projects/1/package", json={}).json()
    wait_for(lambda: state.jobs.get(job["id"]).status == "done")
    package = tmp_path / "p.zip"
    package.write_bytes(client.get(f"/api/projects/1/package/{job['id']}").content)
    with zipfile.ZipFile(package, "a") as archive:
        archive.writestr("project/images/Q:probe.txt", b"x")
    sent = client.post("/api/projects/import-package", files={"file": ("p.zip", package.read_bytes())})
    assert sent.status_code == 400 and sent.json()["code"] == "package_path_unsafe"
    assert len(client.get("/api/projects").json()) == 1
