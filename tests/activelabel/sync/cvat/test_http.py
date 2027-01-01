import time

import pytest
import requests
from raisers import Raises

from activelabel.sync.contract import ToolError, ToolSettings
from activelabel.sync.cvat import http as cvat_http
from activelabel.sync.cvat.http import Http, RemoteNotFound

SETTINGS = ToolSettings("cvat", url="http://cvat.local/", username="u", secret="pw-secret")


class Answer:
    def __init__(self, status: int, body=None) -> None:
        self.status_code = status
        self._body = body

    def json(self):
        if self._body is None:
            raise ValueError("not json")
        return self._body


class Session:
    def __init__(self, answers) -> None:
        self.answers = list(answers)
        self.calls = []

    def get(self, url, params=None, auth=None, timeout=None):
        self.calls.append((url, params))
        self.timeout = timeout
        return self.answers.pop(0)


def _client(monkeypatch: pytest.MonkeyPatch, *answers) -> tuple[Http, Session]:
    session = Session(answers)
    monkeypatch.setattr(requests, "Session", lambda: session)
    return Http(SETTINGS), session


@pytest.mark.parametrize(
    ("settings", "code"),
    [
        (ToolSettings("cvat", url="", username="u", secret="p"), "cvat_config_missing"),
        (ToolSettings("cvat", url="cvat.local", username="u", secret="p"), "cvat_url_invalid"),
    ],
)
def test_bad_settings_are_refused(settings: ToolSettings, code: str) -> None:
    with pytest.raises(ToolError) as caught:
        Http(settings)
    assert caught.value.code == code


@pytest.mark.parametrize(
    ("status", "error", "code"),
    [
        (401, ToolError, "cvat_login_failed"),
        (404, RemoteNotFound, "cvat_not_found"),
        (429, ToolError, "cvat_rate_limited"),
        (500, ToolError, "cvat_error"),
        (200, ToolError, "cvat_not_api"),
    ],
)
def test_failed_answers_become_readable_errors(monkeypatch, status, error, code) -> None:
    http, _ = _client(monkeypatch, Answer(status))
    with pytest.raises(error) as caught:
        http.get("/api/projects")
    assert caught.value.code == code


def test_a_forbidden_answer_is_a_refusal_with_the_reason_not_a_failed_login(monkeypatch) -> None:
    http, _ = _client(monkeypatch, Answer(403, {"detail": "You do not have permission"}))
    with pytest.raises(ToolError) as caught:
        http.get("/api/projects/7")
    assert caught.value.code == "cvat_refused"
    assert "You do not have permission." in str(caught.value)


def test_a_forbidden_answer_about_the_plan_is_a_plan_limit(monkeypatch) -> None:
    http, _ = _client(monkeypatch, Answer(403, {"detail": "Please upgrade your plan"}))
    with pytest.raises(ToolError) as caught:
        http.get("/api/tasks")
    assert caught.value.code == "cvat_plan_limit"


@pytest.mark.parametrize(
    ("body", "text", "reason"),
    [
        ({"message": ["a", "b"]}, "", "a b."),
        (["list", "body"], "", "list body."),
        (None, "  plain\n text ", "plain text."),
        (None, "", ""),
    ],
)
def test_forbidden_reason_reads_json_or_text(body, text, reason) -> None:
    answer = Answer(403, body)
    answer.text = text
    assert cvat_http.forbidden_reason(answer) == reason


class _Dead:
    """A session whose every request fails to connect."""

    get = Raises(requests.ConnectionError("pw-secret leaked?"))


def test_network_errors_do_not_repeat_the_exception(monkeypatch) -> None:
    monkeypatch.setattr(requests, "Session", _Dead)
    with pytest.raises(ToolError) as caught:
        Http(SETTINGS).get("/api/projects")
    assert caught.value.code == "cvat_unreachable" and "pw-secret" not in str(caught.value)


def test_paged_reads_pages_up_to_the_limit(monkeypatch) -> None:
    monkeypatch.setattr(cvat_http, "PAGE", 2)
    pages = [
        Answer(200, {"results": [{"id": 1}, {"id": 2}], "next": "x"}),
        Answer(200, {"results": [{"id": 3}]}),
    ]
    http, session = _client(monkeypatch, *pages)
    assert [i["id"] for i in http.paged("/api/tasks", {}, 10)] == [1, 2, 3]
    assert [c[1]["page"] for c in session.calls] == [1, 2]


def test_label_names_skip_sub_labels_and_repeats(monkeypatch) -> None:
    http, _ = _client(monkeypatch)
    item = {"id": 1, "labels": [{"name": "cat"}, {"name": "eye", "parent_id": 3}, {"name": "cat"}]}
    assert http.label_names(item, "project_id") == ["cat"]


def test_refused_tells_a_plan_limit_apart() -> None:
    assert cvat_http.refused("You reached the maximum number of tasks").code == "cvat_plan_limit"
    assert cvat_http.refused("{}").code == "cvat_refused"
    assert cvat_http.http_error(502, "/api/x", "  bad\n gateway ").params == {"http": 502}


def test_a_read_has_a_short_connect_timeout_and_the_long_read_one(monkeypatch) -> None:
    http, session = _client(monkeypatch, Answer(200, {"count": 0}))
    http.get("/api/projects")
    assert session.timeout == (cvat_http.CONNECT_TIMEOUT, cvat_http.TIMEOUT)
    assert cvat_http.CONNECT_TIMEOUT <= 5 < cvat_http.TIMEOUT


def test_an_address_that_does_not_answer_is_unreachable_after_the_connect_timeout(monkeypatch) -> None:
    """#3936: a server that never accepts the connection fails after the connect timeout, not the read one."""
    monkeypatch.setattr(cvat_http, "CONNECT_TIMEOUT", 0.3)
    silent = ToolSettings("cvat", url="http://10.255.255.1:9", username="u", secret="p")  # not routable
    start = time.monotonic()
    with pytest.raises(ToolError) as caught:
        Http(silent).get("/api/server/about")
    assert caught.value.code == "cvat_unreachable"
    assert time.monotonic() - start < 5
