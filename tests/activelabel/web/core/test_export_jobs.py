from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from api_client import make_client

from activelabel.exporting.version import exports_dir
from activelabel.web.api.workspace import storage as storage_api
from activelabel.web.core.errors import ApiError
from activelabel.web.core.export_jobs import (
    download_url,
    export_zip,
    project_zips,
    zip_path,
    zips_size,
)


def _job(kind: str = "project_export", status: str = "done", **over: Any) -> dict[str, Any]:
    result = {"file": "a.zip", "filename": "My-P.zip"}
    job = {"id": "j1", "kind": kind, "status": status, "project_id": 1, "params": {}, "result": result}
    return {**job, **over}


def _zip(workspace: Path, name: str = "a.zip") -> Path:
    path = exports_dir(workspace) / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"PK")
    return path


def test_the_zip_of_a_finished_export_is_found_while_it_exists(tmp_path: Path) -> None:
    assert zip_path(tmp_path, _job()) is None
    path = _zip(tmp_path)
    assert zip_path(tmp_path, _job()) == path
    assert zip_path(tmp_path, _job(status="failed")) is None
    assert zip_path(tmp_path, _job(result={"file": "../a.zip"})) == path  # only a name inside the folder
    assert zip_path(tmp_path, _job(result={})) is None


def test_the_download_again_address_by_kind_of_export(tmp_path: Path) -> None:
    _zip(tmp_path)
    assert download_url(tmp_path, _job()) == "/api/projects/1/package/j1"
    dataset = _job("dataset_export", params={"number": 2})
    assert download_url(tmp_path, dataset) == "/api/projects/1/datasets/2/export/j1"
    assert download_url(tmp_path, _job("dataset_export")) == ""
    assert download_url(tmp_path, _job("similarity")) == ""
    exports_dir(tmp_path).joinpath("a.zip").unlink()
    assert download_url(tmp_path, _job()) == ""


def test_the_download_route_reads_the_job_from_the_history_after_a_restart(tmp_path: Path) -> None:
    _, state = make_client(tmp_path)
    state.history.record(_RecordedJob(_job()))
    path = _zip(state.settings.workspace)
    assert export_zip(state, 1, "j1", "project_export") == (path, "My-P.zip")
    for project_id, job_id, kind, code in (
        (2, "j1", "project_export", "export_not_found"),
        (1, "nope", "project_export", "export_not_found"),
        (1, "j1", "dataset_export", "export_not_found"),
    ):
        with pytest.raises(ApiError) as caught:
            export_zip(state, project_id, job_id, kind)
        assert caught.value.code == code
    path.unlink()
    with pytest.raises(ApiError) as caught:
        export_zip(state, 1, "j1", "project_export")
    assert caught.value.code == "export_gone"


def test_deleting_a_project_removes_the_zips_of_its_exports_and_storage_counts_them(tmp_path: Path) -> None:
    """#1828: the zips of a deleted project go; another project's stay; Storage counts a project's zips."""
    client, state = make_client(tmp_path)
    client.app.include_router(storage_api.router)
    mine = state.store.create("P", "", "detection", ["a"]).id
    other = state.store.create("Q", "", "detection", ["a"]).id
    state.history.record(_RecordedJob(_job(id="j1", project_id=mine)))
    state.history.record(
        _RecordedJob(_job("dataset_export", id="j2", project_id=mine, result={"file": "b.zip"}))
    )
    state.history.record(_RecordedJob(_job(id="j3", project_id=other, result={"file": "c.zip"})))
    zips = [_zip(state.settings.workspace, name) for name in ("a.zip", "b.zip", "c.zip")]
    assert zips_size(state, mine) == 4
    answer = client.get(f"/api/projects/{mine}/storage")
    body = answer.json()
    assert body["categories"]["downloads"] == 4 and body["categories"]["exports"] == 0, answer.text
    assert body["export_zips"] == {"files": 2, "bytes": 4}
    assert body["total"] == sum(body["categories"].values())
    impact = client.get(f"/api/projects/{mine}/delete-impact").json()  # the zips are not kept in the trash
    assert impact["exports"] == 2 and impact["bytes"] == body["total"] - body["categories"]["downloads"]
    deleted = client.request("DELETE", f"/api/projects/{mine}", json={"confirm_name": "P"})
    assert deleted.status_code == 200, deleted.text
    assert [path.exists() for path in zips] == [False, False, True]
    assert project_zips(state, other) == [zips[2]]


def test_remove_export_zips_frees_the_project_zips_and_storage_stops_counting_them(tmp_path: Path) -> None:
    """#2193: "Remove export zips" deletes the zips of this project only and says what it freed."""
    client, state = make_client(tmp_path)
    client.app.include_router(storage_api.router)
    mine = state.store.create("P", "", "detection", ["a"]).id
    other = state.store.create("Q", "", "detection", ["a"]).id
    state.history.record(_RecordedJob(_job(id="j1", project_id=mine)))
    state.history.record(_RecordedJob(_job(id="j3", project_id=other, result={"file": "c.zip"})))
    mine_zip, other_zip = (_zip(state.settings.workspace, name) for name in ("a.zip", "c.zip"))
    done = client.post(f"/api/projects/{mine}/storage/remove-export-zips")
    assert done.json() == {"files": 1, "bytes": 2}, done.text
    assert not mine_zip.exists() and other_zip.exists()
    after = client.get(f"/api/projects/{mine}/storage").json()
    assert after["categories"]["downloads"] == 0 and after["export_zips"] == {"files": 0, "bytes": 0}
    assert client.post(f"/api/projects/{mine}/storage/remove-export-zips").json() == {"files": 0, "bytes": 0}


class _RecordedJob:
    """A finished job as the history records it."""

    def __init__(self, data: dict[str, Any]) -> None:
        self.id = str(data["id"])
        self.data = data

    def as_dict(self) -> dict[str, Any]:
        return dict(self.data)
