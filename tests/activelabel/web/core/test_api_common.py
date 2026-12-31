"""Tests of the dependencies shared by the feature routers (``activelabel.web.core.api_common``)."""

import math
from typing import get_args

import pytest
from api_client import make_client
from fastapi import FastAPI, UploadFile
from fastapi.params import Depends, File
from fastapi.testclient import TestClient
from pydantic import ValidationError

from activelabel.preannotate.run import PreannotationStore
from activelabel.web.core.api_common import OFFSET_MAX, STATE, UPLOADS, Body, OffsetQuery
from activelabel.web.core.state import get_state


def paged(offset: OffsetQuery = 0) -> dict[str, int]:
    return {"offset": offset}


PAGED = FastAPI()
PAGED.get("/page")(paged)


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


LISTS = (
    "/api/projects",
    "/api/projects/1/images",
    "/api/projects/1/tasks",
    "/api/projects/1/tasks/remote",
    "/api/projects/1/runs",
    "/api/projects/1/datasets",
    "/api/projects/1/models",
    "/api/projects/1/preannotations",
    "/api/projects/1/active-learning",
    "/api/projects/1/curation/mistakenness/suspects",
    "/api/activity/history",
    "/api/trash",
)


@pytest.fixture
def lists_client(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection", "classes": ["a"]})
    return client


@pytest.mark.parametrize("path", LISTS)
def test_every_list_refuses_a_query_parameter_it_does_not_know(lists_client, path):
    """#3857: ``?foo=1`` is a 422 that names the parameter on every list, never a silent 200."""
    answer = lists_client.get(path, params={"foo": "1"})
    assert (answer.status_code, answer.json()["code"]) == (422, "validation_error"), path
    assert "foo" in answer.json()["detail"]


@pytest.mark.parametrize(
    "path",
    ["/api/projects/1/datasets", "/api/projects/1/preannotations", "/api/projects/1/active-learning"],
)
def test_the_lists_that_page_refuse_a_limit_of_zero_or_past_their_ceiling(lists_client, path):
    """#3857: ``limit`` is at least 1 and has a ceiling on every list that pages."""
    for bad in ("0", "999999"):
        answer = lists_client.get(path, params={"limit": bad})
        assert answer.status_code == 422, (path, bad)
    assert lists_client.get(path, params={"limit": "5", "offset": "0"}).status_code == 200


def test_the_older_paging_names_are_refused(lists_client):
    """#3857: the names ``runs``, ``runs_offset``, ``rounds_limit`` and ``rounds_offset`` are gone."""
    state = lists_client.app.state.activelabel
    runs = PreannotationStore(state.store.dir(1))
    for _ in range(4):
        runs.create(model=1, task=1, scope="unlabeled")
    url = "/api/projects/1/preannotations?runs_only=true"
    assert [r["number"] for r in lists_client.get(url + "&limit=2").json()["runs"]] == [4, 3]
    assert [r["number"] for r in lists_client.get(url + "&limit=2&offset=2").json()["runs"]] == [2, 1]
    assert lists_client.get(url + "&runs=2&runs_offset=2").status_code == 422
    assert lists_client.get("/api/projects/1/active-learning?limit=1&offset=0").json()["rounds"] == []
    assert lists_client.get("/api/projects/1/active-learning?rounds_limit=1").status_code == 422


@pytest.mark.parametrize("query", ["sort=x", "progress=bogus", "ids=abc", "ids=1;2"])
def test_a_bad_filter_of_the_tasks_is_a_422_that_names_the_field(lists_client, query):
    """#3857: a filter the list does not know is ``validation_error`` with the field, never ``http_error``."""
    answer = lists_client.get(f"/api/projects/1/tasks?{query}")
    assert (answer.status_code, answer.json()["code"]) == (422, "validation_error")
    assert query.split("=")[0] in answer.json()["detail"]


def test_the_numbers_of_the_models_are_checked_like_those_of_the_runs(lists_client):
    """#3857: ``numbers=abc`` is a 422 on the models, as it is on the runs."""
    assert lists_client.get("/api/projects/1/models?numbers=abc").status_code == 422
    assert lists_client.get("/api/projects/1/runs?numbers=abc").status_code == 422
    assert lists_client.get("/api/projects/1/models?numbers=1,2").status_code == 200


def test_offset_query_accepts_zero_to_the_bound_and_refuses_the_rest_with_422():
    client = TestClient(PAGED)
    assert OFFSET_MAX == 2**31 - 1
    assert client.get("/page").json() == {"offset": 0}
    assert client.get("/page", params={"offset": OFFSET_MAX}).json() == {"offset": OFFSET_MAX}
    for bad in (-1, OFFSET_MAX + 1, 99999999999):
        assert client.get("/page", params={"offset": bad}).status_code == 422
