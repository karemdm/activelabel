"""HTTP API of the time limit of the model processes, in App settings > General (#4057)."""

from api_client import make_client

from activelabel.jobs import time_limit
from activelabel.web.api.workspace import job_limit


def _client(tmp_path):
    client, state = make_client(tmp_path)
    client.app.include_router(job_limit.router)
    return client, state


def test_there_is_no_limit_by_default(tmp_path):
    client, state = _client(tmp_path)
    assert client.get("/api/settings/job-limit").json() == {"minutes": 0, "max": time_limit.MAX_MINUTES}


def test_a_limit_set_is_kept_and_read_by_the_queue_when_a_job_starts(tmp_path):
    client, state = _client(tmp_path)
    assert client.put("/api/settings/job-limit", json={"minutes": 30}).json()["minutes"] == 30
    assert client.get("/api/settings/job-limit").json()["minutes"] == 30
    assert state.scheduler.time_limit() == 30


def test_a_limit_out_of_range_is_refused(tmp_path):
    client, state = _client(tmp_path)
    assert client.put("/api/settings/job-limit", json={"minutes": -1}).status_code == 422
    assert (
        client.put("/api/settings/job-limit", json={"minutes": time_limit.MAX_MINUTES + 1}).status_code == 422
    )
    assert client.get("/api/settings/job-limit").json()["minutes"] == 0
