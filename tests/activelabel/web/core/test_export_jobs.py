from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from api_client import make_client

from activelabel.exporting.version import exports_dir
from activelabel.web.core.errors import ApiError
from activelabel.web.core.export_jobs import download_url, export_zip, zip_path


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


class _RecordedJob:
    """A finished job as the history records it."""

    def __init__(self, data: dict[str, Any]) -> None:
        self.id = str(data["id"])
        self.data = data

    def as_dict(self) -> dict[str, Any]:
        return dict(self.data)
