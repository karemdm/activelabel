"""Every error the API sends the interface carries a stable code (see ``web/errors.py``)."""

from __future__ import annotations

import pytest
from api_client import make_client

from activelabel.sync.contract import ToolError
from activelabel.web.core import annotation_tools
from activelabel.web.core.errors import ApiError


def _code(response, status: int) -> str:
    assert response.status_code == status, response.text
    return response.json()["code"]


def test_training_and_model_errors_have_codes(tmp_path) -> None:
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    runs = "/api/projects/1/runs"
    assert _code(client.get("/api/training/catalog", params={"type": "x"}), 400) == "type_invalid"
    assert _code(client.get("/api/training/environment", params={"model": "x"}), 404) == "model_not_found"
    assert _code(client.post(runs, json={}), 400) == "config_choose"
    assert _code(client.post(runs, json={"dataset": 99}), 404) == "dataset_not_found"
    assert (
        _code(client.post(runs, json={"dataset": 99, "params": {"epochs": -1}}), 404) == "dataset_not_found"
    )
    assert _code(client.post(runs, json={"dataset": 1, "model": "x", "path": "/tmp"}), 400) == (
        "config_unknown_options"
    )
    bad_device = {"dataset": 1, "model": "x", "device": "gpu"}
    assert _code(client.post(runs, json=bad_device), 400) == "device_invalid"
    assert _code(client.post(runs, json={"dataset": 7, "model": "x"}), 404) == "dataset_not_found"
    assert _code(client.get(f"{runs}/9"), 404) == "run_not_found"
    assert _code(client.request("DELETE", f"{runs}/9"), 400) == "confirm_required"
    models = "/api/projects/1/models"
    assert _code(client.get(f"{models}/9"), 404) == "model_not_found"
    assert _code(client.post(models, json={"run": 9}), 404) == "run_not_found"
    assert _code(client.post(f"{models}/public", json={"public": "x", "mapping": {}}), 404) == (
        "public_model_not_found"
    )
    assert _code(client.get(f"{models}/9/download/zip"), 404) == "download_unknown"
    body = client.get(f"{models}/9/download/zip").json()
    assert body["params"] == {"kind": "zip"} and body["detail"]


def test_a_tool_error_keeps_its_code_or_becomes_tool_error(monkeypatch) -> None:
    def refuse(code: str):
        def get(name: str):
            raise ToolError("Cannot reach it", code, url="http://x") if code else ToolError("odd")

        return get

    monkeypatch.setattr(annotation_tools, "get_tool", refuse("cvat_unreachable"))
    with pytest.raises(ApiError) as coded:
        annotation_tools.tool_adapter("cvat")
    assert (coded.value.status_code, coded.value.code, coded.value.params) == (
        400,
        "cvat_unreachable",
        {"url": "http://x"},
    )
    monkeypatch.setattr(annotation_tools, "get_tool", refuse(""))
    with pytest.raises(ApiError) as plain:
        annotation_tools.tool_adapter("cvat")
    assert (plain.value.status_code, plain.value.code) == (400, "tool_error")
    assert plain.value.params == {"tool": "cvat", "reason": "odd"}
