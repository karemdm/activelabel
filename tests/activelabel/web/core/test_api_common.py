"""Tests of the dependencies shared by the feature routers (``activelabel.web.core.api_common``)."""

import math
from typing import get_args

import pytest
from fastapi import UploadFile
from fastapi.params import Depends, File
from pydantic import ValidationError

from activelabel.web.core.api_common import STATE, UPLOADS, Body
from activelabel.web.core.state import get_state


class Sample(Body):
    """A body with a number, a nested list of numbers and a dict of numbers or text."""

    score: float | None = None
    points: list[list[float]] = []
    attributes: dict[str, str | float | bool] = {}


def test_state_is_the_dependency_on_the_shared_state():
    assert isinstance(STATE, Depends) and STATE.dependency is get_state


def test_uploads_are_a_list_of_uploaded_files_read_as_form_files():
    kind, marker = get_args(UPLOADS)
    assert kind == list[UploadFile] and isinstance(marker, File)


@pytest.mark.parametrize("value", [math.nan, math.inf, -math.inf])
def test_a_body_refuses_numbers_that_are_not_finite_even_nested(value):
    with pytest.raises(ValidationError) as caught:
        Sample.model_validate({"score": value, "points": [[0.5, value]], "attributes": {"size": value}})
    finite = [e["loc"][0] for e in caught.value.errors() if e["type"] == "finite_number"]
    assert set(finite) == {"score", "points", "attributes"}


def test_a_body_still_takes_finite_numbers():
    sample = Sample.model_validate({"score": 0.5, "points": [[1, 2.5]], "attributes": {"size": 3.0}})
    assert sample.score == 0.5 and sample.points == [[1.0, 2.5]]
