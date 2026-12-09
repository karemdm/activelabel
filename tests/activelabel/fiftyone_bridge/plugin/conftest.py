"""The plugin tests run ``use_plugins`` itself, so the bridge fixture that replaces it does not apply here."""

import pytest


@pytest.fixture(autouse=True)
def plugins() -> None:
    """Leave ``use_plugins`` as it is (the parent conftest replaces it for the bridge tests)."""
