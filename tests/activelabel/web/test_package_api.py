"""HTTP API of the export of a whole project (#896)."""

import zipfile

from api_client import make_client
from training_fakes import wait_for

from activelabel.web import package_api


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
