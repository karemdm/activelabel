import pytest

from activelabel.annotate import registry
from activelabel.annotate.base import ToolError
from activelabel.annotate.fiftyone_tool import FiftyOneTool
from activelabel.core import optional


def test_known_tool_and_unknown_tool():
    assert isinstance(registry.get_tool("fiftyone"), FiftyOneTool)
    with pytest.raises(ToolError, match="not available"):
        registry.get_tool("nope")


def test_overrides_win(monkeypatch):
    fake = object()
    monkeypatch.setitem(registry.OVERRIDES, "fiftyone", fake)
    assert registry.get_tool("fiftyone") is fake


def test_fiftyone_tool_without_fiftyone_says_how_to_install_it(monkeypatch):
    monkeypatch.setattr(registry, "FIFTYONE", False)
    with pytest.raises(ToolError) as caught:
        registry.get_tool("fiftyone")
    assert caught.value.code == "fiftyone_not_installed"
    assert caught.value.params == {"install": optional.FIFTYONE_INSTALL}
