"""Tests of the tool helpers the routers share (``activelabel.web.core.annotation_tools``)."""

import pytest
from api_client import make_client
from raisers import Raises

from activelabel.sync.contract import ToolError
from activelabel.web.core import annotation_tools
from activelabel.web.core.errors import ApiError


def test_an_unknown_tool_is_refused_and_a_known_one_is_returned():
    assert annotation_tools.tool_name("cvat") == "cvat"
    with pytest.raises(ApiError) as error:
        annotation_tools.tool_name("nope")
    assert (error.value.status_code, error.value.code) == (404, "tool_unknown")


def test_the_settings_of_a_tool_that_is_not_configured_are_refused(tmp_path):
    _, state = make_client(tmp_path)
    with pytest.raises(ApiError) as error:
        annotation_tools.tool_settings(state, "cvat")
    assert (error.value.status_code, error.value.code) == (400, "tool_not_configured")


def test_a_tool_error_keeps_its_code_or_becomes_tool_error(monkeypatch) -> None:
    monkeypatch.setattr(
        annotation_tools, "get_tool", Raises(ToolError("Cannot reach it", "cvat_unreachable", url="http://x"))
    )
    with pytest.raises(ApiError) as coded:
        annotation_tools.tool_adapter("cvat")
    assert (coded.value.status_code, coded.value.code, coded.value.params) == (
        400,
        "cvat_unreachable",
        {"url": "http://x"},
    )
    monkeypatch.setattr(annotation_tools, "get_tool", Raises(ToolError("odd")))
    with pytest.raises(ApiError) as plain:
        annotation_tools.tool_adapter("cvat")
    assert (plain.value.status_code, plain.value.code) == (400, "tool_error")
    assert plain.value.params == {"tool": "cvat", "reason": "odd"}
