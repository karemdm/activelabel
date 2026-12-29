"""The error handlers: every API error has a detail, a stable code and params."""

from __future__ import annotations

import asyncio
import json

import pytest
from api_client import make_projects
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from activelabel.core import optional
from activelabel.core.errors import CodedError, ConflictError, NotFoundError
from activelabel.core.storage import DamagedFile
from activelabel.fiftyone_bridge.database import DatabaseNotStarted
from activelabel.jobs.tool_job import JobRunning
from activelabel.sync.contract import ToolConflict, ToolError
from activelabel.sync.cvat.http import RemoteNotFound
from activelabel.training.environment.processes import RunConflict, RunnerError
from activelabel.training.environment.setup import TrainingEnvError
from activelabel.web.core.errors import (
    ApiError,
    api_error,
    bad_request,
    coded,
    coded_error,
    damaged_file,
    install_error_handlers,
    need_fiftyone,
    status_of,
)


def _raise_coded() -> None:
    raise ApiError(409, "busy", "Wait.", name="x")


def _raise_running() -> None:
    raise JobRunning("x_running", "Already queued.")


def _raise_damaged() -> None:
    raise DamagedFile("broken", "projects.json")


def _numbers(body: dict[str, int]) -> None:
    return None


def _query(page: int) -> None:
    return None


def _app() -> TestClient:
    app = FastAPI()
    install_error_handlers(app)
    app.get("/coded")(_raise_coded)
    app.get("/running")(_raise_running)
    app.get("/damaged")(_raise_damaged)
    return TestClient(app, raise_server_exceptions=False)


def test_api_error_answers_with_code_and_params() -> None:
    response = _app().get("/coded")
    assert response.status_code == 409
    assert response.json() == {"detail": "Wait.", "code": "busy", "params": {"name": "x"}}


def test_damaged_file_answers_409_with_the_file_name() -> None:
    response = _app().get("/damaged")
    assert response.status_code == 409
    assert response.json()["code"] == "file_damaged"
    assert response.json()["params"] == {"file": "projects.json"}


def test_handlers_are_plain_functions_of_the_module() -> None:
    answer = asyncio.run(api_error(None, ApiError(404, "gone", "Gone.")))  # type: ignore[arg-type]
    assert answer.status_code == 404
    assert json.loads(answer.body)["code"] == "gone"
    assert asyncio.run(damaged_file(None, DamagedFile("x", "a.json"))).status_code == 409  # type: ignore[arg-type]


def test_a_job_already_running_answers_409_with_its_code() -> None:
    response = _app().get("/running")
    assert response.status_code == 409 and response.json()["code"] == "x_running"
    refused = bad_request(JobRunning("x_running", "Already queued."))
    assert isinstance(refused, ApiError) and refused.status_code == 409 and refused.code == "x_running"


def test_bad_request_keeps_the_code_of_a_coded_error() -> None:
    coded = bad_request(CodedError("some_code", "Readable.", n=1))
    assert isinstance(coded, ApiError) and coded.code == "some_code" and coded.params == {"n": 1}
    plain = bad_request(ValueError("nope"))
    assert type(plain) is HTTPException and plain.status_code == 400


def test_a_request_with_wrong_types_answers_422_with_a_code_and_the_problems() -> None:
    app = FastAPI()
    install_error_handlers(app)

    app.post("/n")(_numbers)
    app.get("/q")(_query)
    client = TestClient(app, raise_server_exceptions=False)
    body = client.post("/n", json={"a": "x"}).json()
    assert body["code"] == "validation_error" and isinstance(body["detail"], str)
    assert body["params"]["errors"][0]["type"] == "int_parsing"
    assert body["params"]["errors"][0]["loc"] == ["body", "a"]
    assert "a" in body["detail"]
    missing = client.get("/q").json()
    assert missing["code"] == "validation_error" and missing["params"]["errors"][0]["type"] == "missing"
    assert client.post("/n", content=b"{bad", headers={"content-type": "application/json"}).status_code == 422


def test_unknown_address_and_method_answer_json_with_a_code() -> None:
    client = _app()
    gone = client.get("/nowhere")
    assert gone.status_code == 404
    assert gone.json() == {"detail": "Not Found", "code": "not_found", "params": {}}
    wrong = client.post("/coded")
    assert wrong.status_code == 405 and wrong.json()["code"] == "method_not_allowed"


class ServiceListenTimeout(Exception):
    """Same name as FiftyOne's error when its database service cannot start."""


def _boom() -> None:
    raise RuntimeError("a bug")


def _database_down() -> None:
    raise ServiceListenTimeout("DatabaseService failed to bind to port")


def _unexpected_app() -> TestClient:
    app = FastAPI()
    install_error_handlers(app)
    app.add_api_route("/api/boom", _boom)
    app.add_api_route("/api/database", _database_down)
    app.add_api_route("/page", _boom)
    return TestClient(app, raise_server_exceptions=False)


def test_an_unexpected_error_answers_a_code_not_a_bare_text() -> None:
    """#535: the interface showed "HTTP 500" because the body was the plain text "Internal Server Error"."""
    client = _unexpected_app()
    boom = client.get("/api/boom")
    assert boom.status_code == 500
    assert boom.json() == {
        "detail": "Unexpected error on the server (see the server log).",
        "code": "internal_error",
        "params": {},
    }
    assert "a bug" not in boom.text  # the exception text stays in the log
    down = client.get("/api/database")
    assert down.status_code == 503 and down.json()["code"] == "fiftyone_unavailable"
    page = client.get("/page")
    assert page.status_code == 500 and page.text == "Internal Server Error"


def test_need_fiftyone_passes_when_installed_and_answers_501_when_not(monkeypatch) -> None:
    monkeypatch.setattr(optional, "FIFTYONE", True)
    assert need_fiftyone() is None
    monkeypatch.setattr(optional, "FIFTYONE", False)
    with pytest.raises(ApiError) as caught:
        need_fiftyone()
    assert caught.value.status_code == 501 and caught.value.code == "fiftyone_not_installed"
    assert caught.value.params == {"install": optional.FIFTYONE_INSTALL}


def test_the_status_of_a_coded_error_comes_from_its_kind_in_one_place() -> None:
    assert status_of(CodedError("some_code", "Readable.")) == 400
    assert status_of(NotFoundError("task_not_found", "Gone.")) == 404
    assert status_of(ConflictError("similarity_map_needed", "Map first.")) == 409
    assert status_of(JobRunning("x_running", "Already queued.")) == 409
    assert status_of(DatabaseNotStarted("fiftyone_db_not_started", "Restart.")) == 503
    error = coded_error(NotFoundError("task_not_found", "Gone.", task=3))
    assert (error.status_code, error.code, error.params) == (404, "task_not_found", {"task": 3})


@pytest.mark.parametrize(
    ("exc", "status"),
    [
        (CodedError("some_code", "Readable."), 400),
        (NotFoundError("task_not_found", "Gone."), 404),
        (ConflictError("similarity_map_needed", "Map first."), 409),
        (JobRunning("x_running", "Already queued."), 409),
        (optional.FeatureMissing("fiftyone_not_installed", "Install it."), 501),
        (RunnerError("The model does not fit.", "model_unusable"), 400),
        (RunConflict("Only a failed run can be resumed.", "run_not_resumable"), 409),
        (TrainingEnvError("The folder is too long.", "path_too_long"), 400),
        (ToolError("Cannot reach it", "cvat_unreachable"), 400),
        (ToolConflict("Already imported.", "cvat_already_imported"), 409),
        (RemoteNotFound("Gone.", "remote_gone"), 404),
    ],
)
def test_a_coded_error_a_route_leaves_uncaught_answers_the_status_of_its_kind(exc, status) -> None:
    answer = asyncio.run(coded(None, exc))  # type: ignore[arg-type]
    assert answer.status_code == status and json.loads(answer.body)["code"] == exc.code


def test_an_error_without_a_code_gets_the_fallback_code_of_its_class() -> None:
    assert coded_error(RunnerError("The process stopped.")).code == "run_failed"
    assert coded_error(TrainingEnvError("Install failed.")).code == "training_env_failed"
    assert coded_error(ToolError("odd")).code == "tool_failed"
    assert coded_error(RunnerError("Stopped.", "run_x")).code == "run_x"


def test_errors_carry_codes_next_to_the_english_detail(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    answer = client.post("/api/projects", json={"name": "p0", "task": "detection"})
    taken = answer.json()
    assert answer.status_code == 409 and taken["code"] == "project_name_taken"
    assert taken["detail"] == "A project named 'P0' already exists."
    missing = client.get("/api/projects/99").json()
    assert missing["code"] == "project_not_found" and "detail" in missing
    delete = client.post("/api/projects/1/images/delete", json={"ids": []})
    assert delete.json()["code"] == "confirm_required"
    gone = client.get("/api/jobs/nope").json()
    assert gone["code"] == "activity_not_found"
