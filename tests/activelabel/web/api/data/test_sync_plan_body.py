"""The body of a sync plan accepts only the numeric CVAT project id as ``remote_id``."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from activelabel.web.api.data.sync import PlanBody


@pytest.mark.parametrize("value", [None, 12, "12", "007"])
def test_a_numeric_id_or_none_is_accepted(value: str | int | None) -> None:
    assert PlanBody(remote_id=value).remote_id == value


@pytest.mark.parametrize("value", ["", "../tasks/1", "1/../../x", "12?x=1", "1 2", "-3", "\u0661\u0662"])
def test_text_that_is_not_an_id_is_refused(value: str) -> None:
    with pytest.raises(ValidationError):
        PlanBody(remote_id=value)
