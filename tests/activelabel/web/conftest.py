import pytest
from api_client import make_client, upload
from import_fakes import FakeKeyring
from sample_images import make_image
from sync_fakes import FakeRemote

from activelabel.annotate import credentials
from activelabel.sync import registry
from activelabel.web.api.workspace import trash as trash_api


@pytest.fixture(autouse=True)
def remotes(monkeypatch):
    """In-memory remote projects instead of the real adapters (never reach a server)."""
    fakes = {"cvat": FakeRemote("cvat")}
    for tool, fake in fakes.items():
        monkeypatch.setitem(registry.OVERRIDES, tool, fake)
    return fakes


@pytest.fixture(autouse=True)
def no_fiftyone_cleanup(monkeypatch):
    """Deleting a project for good must not queue the FiftyOne cleanup in the tests (it has its own tests)."""
    monkeypatch.setattr(trash_api, "FIFTYONE", False)


@pytest.fixture
def fake_keyring(monkeypatch):
    fake = FakeKeyring()
    monkeypatch.setattr(credentials, "keyring", fake)
    return fake


@pytest.fixture
def regression(tmp_path):
    client, state = make_client(tmp_path)
    made = client.post("/api/projects", json={"name": "R", "task": "regression", "classes": ["age"]})
    assert made.status_code == 200, made.text
    assert upload(client, 1, [make_image(tmp_path / "src" / "a.png", seed=1, fmt="PNG")]).status_code == 200
    return client, state
