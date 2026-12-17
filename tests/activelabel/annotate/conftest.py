import pytest
from keyring.errors import PasswordDeleteError
from sync_fakes import FakeRemote

from activelabel.annotate import credentials
from activelabel.sync import registry


class FakeKeyring:
    def __init__(self):
        self.store = {}

    def get_password(self, service, key):
        return self.store.get((service, key))

    def set_password(self, service, key, secret):
        self.store[(service, key)] = secret

    def delete_password(self, service, key):
        if (service, key) not in self.store:
            raise PasswordDeleteError(key)
        del self.store[(service, key)]


@pytest.fixture(autouse=True)
def fake_keyring(monkeypatch):
    fake = FakeKeyring()
    monkeypatch.setattr(credentials, "keyring", fake)
    return fake


@pytest.fixture(autouse=True)
def remotes(monkeypatch):
    """In-memory remote projects instead of the real adapters (never reach a server)."""

    fakes = {"cvat": FakeRemote("cvat")}
    for tool, fake in fakes.items():
        monkeypatch.setitem(registry.OVERRIDES, tool, fake)
    return fakes
