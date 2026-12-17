"""Tests of the scope of the similarity map (``activelabel.web.core.map_scope``)."""

import pytest
from api_client import make_client

from activelabel.web.core.errors import ApiError
from activelabel.web.core.map_scope import Scope, scope_image_ids


def test_a_scope_without_cluster_group_or_selection_is_refused(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    with pytest.raises(ApiError) as error:
        scope_image_ids(state, 1, Scope())
    assert error.value.code == "scope_missing"


def test_a_scope_with_no_image_is_empty(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    with pytest.raises(ApiError) as error:
        scope_image_ids(state, 1, Scope(group=0))
    assert (error.value.status_code, error.value.code) == (409, "scope_empty")
