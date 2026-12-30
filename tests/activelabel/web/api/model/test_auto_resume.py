"""Tests of the automatic resume setting (``activelabel.web.api.model.auto_resume``, #3436)."""

from api_client import make_client

from activelabel.training.runs import auto_resume
from activelabel.web.api.model import auto_resume as auto_resume_api


def test_auto_resume_is_on_by_default_and_can_be_turned_off(tmp_path):
    client, state = make_client(tmp_path)
    client.app.include_router(auto_resume_api.router)
    workspace = state.settings.workspace
    assert client.get("/api/training/auto-resume").json() == {"enabled": True}
    answer = client.put("/api/training/auto-resume", json={"enabled": False})
    assert answer.status_code == 200 and answer.json() == {"enabled": False}
    assert auto_resume.enabled(workspace) is False
    assert client.put("/api/training/auto-resume", json={"enabled": "maybe"}).status_code == 422
    client.put("/api/training/auto-resume", json={"enabled": True})
    assert auto_resume.enabled(workspace) is True
