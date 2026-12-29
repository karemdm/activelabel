"""app"""

import re
import socket
import threading
from functools import partial
from types import SimpleNamespace

import pytest
from fiftyone_cases import FakeSession, Stuck, _boom, _not_connected, build, launch_holding_the_lock
from fiftyone_isolation import free_port

from activelabel.fiftyone_bridge import app, push
from activelabel.labels.model import AnnotationSet
from activelabel.labels.tasks import Task

pytestmark = pytest.mark.integration


@pytest.fixture(autouse=True)
def _no_listen_check(monkeypatch):
    """The fake sessions listen nowhere: the check that the App answers is tested on its own."""
    monkeypatch.setattr(app, "LISTEN_CHECK", 0)


def test_an_app_that_does_not_answer_on_its_port_fails_instead_of_returning_a_dead_link(
    tmp_path, project, monkeypatch
):
    """#3333: the job said Done and the tab showed connection refused."""
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    session = FakeSession(5161)
    monkeypatch.setattr(app, "_session", None)
    monkeypatch.setattr(app, "_launched", set())
    monkeypatch.setattr(app, "LISTEN_CHECK", 0.6)
    monkeypatch.setattr(app, "port_answers", lambda port: False)
    monkeypatch.setattr(app, "port_free", lambda port: True)
    monkeypatch.setattr(app.fo, "launch_app", lambda target, port, remote: session)
    with pytest.raises(OSError, match="nothing answers there") as caught:
        app.launch_app(dataset, None, port=5161)
    assert caught.value.code == "fiftyone_server_not_started" and session.closed and app._session is None


def test_launch_app_returns_url(tmp_path, project):
    """A free port of its own (#525): a fixed one may hold the App of another test run or a leftover one."""
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    first = free_port()
    try:
        url = app.launch_app(dataset, "curation - dark", port=first)
        # the port can be taken between free_port() and the launch (another test's mongod, a leftover): the
        # App then answers on one of the next ones, and the URL names that one
        used = int(re.fullmatch(r"http://localhost:(\d+)/.*", url).group(1))
        assert first <= used < first + app.PORT_TRIES
        slug = "curation-dark"  # FiftyOne's slug of the view name
        assert url == f"http://localhost:{used}/datasets/{dataset.name}?view={slug}"
        assert dataset.has_workspace("ActiveLabel: distribuições")  # the charts workspace (#623)
        assert app.launch_app(dataset, None, port=first) == f"http://localhost:{used}/datasets/{dataset.name}"
    finally:
        if app._session is not None:
            app._drop_session(app._session)
        app._session = None


def test_the_app_server_gets_time_to_start_once(monkeypatch):
    """FiftyOne's server takes 30-50 s to import on a slow machine, more than its fixed 60 s wait (#3282)."""
    server = type("Server", (), {"_wait_for_child_port": lambda self, port=None, timeout=60: timeout})
    monkeypatch.setattr(app, "fo_service", SimpleNamespace(ServerService=server))
    app.allow_slow_server_start()
    app.allow_slow_server_start()  # the second call does not wrap the wait again
    assert server()._wait_for_child_port(port=5161) == app.SERVER_LISTEN_TIMEOUT
    assert app.SERVER_LISTEN_TIMEOUT > 60 and app.SERVER_LISTEN_TIMEOUT < app.LAUNCH_TIMEOUT


def test_within_returns_raises_and_times_out():
    assert app.within(1, lambda: 3, "x") == 3
    with pytest.raises(ValueError, match="boom"):
        app.within(1, _boom, "x")
    stuck = Stuck()
    with pytest.raises(app.AppTimeout, match="did not answer within 0 s"):
        app.within(0.1, stuck, "starting")
    stuck.release.set()


def test_a_hung_launch_fails_instead_of_waiting_for_ever(tmp_path, project, monkeypatch):
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    stuck = Stuck()
    monkeypatch.setattr(app.fo, "launch_app", stuck)
    monkeypatch.setattr(app, "_session", None)
    monkeypatch.setattr(app, "port_answers", lambda port: False)
    monkeypatch.setattr(app, "LAUNCH_TIMEOUT", 0.2)
    with pytest.raises(app.AppTimeout):
        app.launch_app(dataset)
    assert stuck.calls == 1  # the next ports are not tried: they would hang the same way
    stuck.release.set()


@pytest.mark.parametrize("problem", ["stopped", "hung"])
def test_a_dead_or_hung_session_is_dropped_and_a_new_app_started(
    tmp_path, project, monkeypatch, problem, plugins
):
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    hang = threading.Event() if problem == "hung" else None
    old = FakeSession(5161, hang)
    monkeypatch.setattr(app, "_session", old)
    monkeypatch.setattr(app, "SWITCH_TIMEOUT", 0.2)
    monkeypatch.setattr(app, "port_answers", lambda port: problem == "hung" and port == 5161)
    monkeypatch.setattr(app, "_launched", {5161})
    monkeypatch.setattr(app.fo, "launch_app", lambda target, port, remote: FakeSession(port))
    url = app.launch_app(dataset)
    assert plugins == ["plugins"]  # the App it starts loads ActiveLabel's plugins
    assert old.closed and app._session is not old
    assert url.startswith(f"http://localhost:{app._session.port}/datasets/")
    if hang is not None:
        hang.set()
    app._session = None


def test_launch_app_holds_the_session_lock(monkeypatch):
    """Two light jobs may open FiftyOne at once (#813): the shared session is changed by one at a time."""
    monkeypatch.setattr(app, "_launch_app", launch_holding_the_lock)
    url = app.launch_app("dataset", None, port=5200, task=3, job=1)
    assert url == "locked=True port=5200 task=3 job=1"
    assert not app._session_lock.locked()


def test_default_port_is_dedicated():
    assert app.APP_PORT == 5161


class _FakeSession:
    """The session ``launch_app`` gives back."""

    def __init__(self, port):
        self.port = port


def _launch_unless_busy(tried, target, port, remote):
    """``fo.launch_app`` where the ports below 5163 are busy."""
    tried.append(port)
    if port < 5163:
        raise OSError("busy")
    return _FakeSession(port)


def test_launch_app_tries_next_port_when_busy(tmp_path, project, monkeypatch):
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    tried: list = []
    monkeypatch.setattr(app.fo, "launch_app", partial(_launch_unless_busy, tried))
    monkeypatch.setattr(app, "_session", None)
    monkeypatch.setattr(app, "port_answers", lambda port: False)
    monkeypatch.setattr(app, "port_free", lambda port: True)  # the real 5161 may hold another App (#3367)
    url = app.launch_app(dataset)
    assert tried == [5161, 5162, 5163] and url == f"http://localhost:5163/datasets/{dataset.name}"
    app._session = None


def test_launch_app_never_joins_the_app_of_another_program(tmp_path, project, monkeypatch):
    """#410: fo.launch_app connects to an App that already answers on the port (another database)."""
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    tried = []
    monkeypatch.setattr(
        app.fo, "launch_app", lambda target, port, remote: tried.append(port) or SimpleNamespace(port=port)
    )
    monkeypatch.setattr(app, "_session", None)
    monkeypatch.setattr(app, "port_answers", lambda port: port == 5161)  # another program's App
    monkeypatch.setattr(app, "port_free", lambda port: port != 5161)  # not the real ports (#3367)
    url = app.launch_app(dataset)
    assert tried == [5162] and url == f"http://localhost:5162/datasets/{dataset.name}"
    app._session = None


def test_port_answers_sees_a_listening_socket():
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        assert app.port_answers(server.getsockname()[1])


def test_app_url_is_localhost():
    assert app.app_url(SimpleNamespace(name="d"), None, 5161) == "http://localhost:5161/datasets/d"


def test_a_refreshed_dataset_is_reloaded_in_the_open_app(tmp_path, project, monkeypatch):
    """#699: after a refresh the App that shows the dataset reloads it, so the person does not press F5."""
    manifest = build(tmp_path, 1)
    labels = AnnotationSet(Task.DETECTION, ["cat"], {}, {})
    dataset = push.sync_dataset(project, manifest, labels)
    calls = []
    session = SimpleNamespace(dataset=dataset, server_port=1, refresh=lambda: calls.append("refresh"))
    monkeypatch.setattr(app, "_session", session)
    monkeypatch.setattr(app, "port_answers", lambda port: True)
    push.sync_dataset(project, manifest, labels)
    assert calls == ["refresh"]
    session.dataset = SimpleNamespace(name="another dataset")  # the App shows another dataset: left alone
    assert app.refresh_app(dataset) is False and calls == ["refresh"]
    session.dataset = dataset
    monkeypatch.setattr(app, "port_answers", lambda port: False)  # the App is gone
    assert app.refresh_app(dataset) is False and calls == ["refresh"]
    monkeypatch.setattr(app, "port_answers", lambda port: True)
    session.refresh = lambda: 1 / 0  # a failing App never fails the refresh of the dataset
    assert app.refresh_app(dataset) is False
    monkeypatch.setattr(app, "_session", None)
    assert app.refresh_app(dataset) is False


def test_show_sample_opens_the_image_window_of_the_running_app(monkeypatch, caplog):
    """#807: a just started App drops the ``id`` of the address; the session's own sample opens the image."""
    session = SimpleNamespace(sample_id=None)
    monkeypatch.setattr(app, "_session", session)
    assert app.show_sample("abc") is True and session.sample_id == "abc"
    monkeypatch.setattr(app, "within", lambda seconds, action, what: action() or _not_connected())
    assert app.show_sample("ghi") is True and session.sample_id == "ghi"  # no page yet: the state keeps it
    monkeypatch.setattr(app, "within", lambda seconds, action, what: 1 / 0)
    assert app.show_sample("def") is False and "could not open the image" in caplog.text
    monkeypatch.setattr(app, "_session", None)
    assert app.show_sample("abc") is False


def test_the_port_of_a_session_is_its_server_port():
    """A FiftyOne session has ``server_port``, not ``port``: reading ``port`` dropped the App every time."""
    assert app._app_port(SimpleNamespace(server_port=5171)) == 5171
    assert app._app_port(SimpleNamespace(port="5172")) == 5172


def test_with_sample_adds_the_sample_to_the_query():
    assert (
        app.with_sample("http://localhost:5161/datasets/d", "abc")
        == "http://localhost:5161/datasets/d?id=abc"
    )
    assert app.with_sample("http://localhost:5161/datasets/d?view=v", "abc").endswith("?view=v&id=abc")


class _RefusingDataset(SimpleNamespace):
    """A dataset whose App settings FiftyOne refuses: every access to them raises."""

    media_type = "image"

    @property
    def app_config(self):
        raise RuntimeError("refused")

    def generate_label_schemas(self, *args, **kwargs):
        raise RuntimeError("refused")


def test_an_app_that_refuses_the_schema_or_the_sidebar_leaves_the_dataset_as_it_is(project, caplog):
    """The labels can still be seen: the failure is logged and neither call raises."""
    dataset = _RefusingDataset()
    with caplog.at_level("WARNING"):
        assert app.enable_editing(dataset, project) is False
        assert app.tidy_app(dataset) is None
    assert "Could not enable editing" in caplog.text and "Could not tidy" in caplog.text


def _refuse():
    raise RuntimeError("stuck")


class _ClosedSession:
    """A session whose dataset can no longer be read."""

    @property
    def dataset(self):
        raise RuntimeError("closed")


def test_a_session_that_cannot_be_closed_is_left_behind_with_a_warning(caplog):
    with caplog.at_level("WARNING"):
        app._drop_session(SimpleNamespace(close=_refuse))
    assert "could not be closed" in caplog.text


def test_the_shown_dataset_is_named_only_while_a_working_session_exists(monkeypatch):
    monkeypatch.setattr(app, "_session", None)
    assert app.has_session() is False and app.shown_dataset() is None
    for session, name in [
        (SimpleNamespace(dataset=SimpleNamespace(name="cats")), "cats"),
        (SimpleNamespace(dataset=None), None),
        (_ClosedSession(), None),
    ]:
        monkeypatch.setattr(app, "_session", session)
        assert app.has_session() is True and app.shown_dataset() == name


def test_port_free_is_false_for_a_port_that_is_taken():
    taken = socket.socket()
    taken.bind(("127.0.0.1", 0))
    try:
        assert not app.port_free(taken.getsockname()[1])
    finally:
        taken.close()
    assert app.port_free(free_port())


def test_ports_that_cannot_be_bound_are_skipped_without_asking_fiftyone(tmp_path, project, monkeypatch):
    """#3223: a port that answers nothing but cannot be taken used to cost FiftyOne's whole start-up wait."""
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    tried, told = [], []
    monkeypatch.setattr(app, "_session", None)
    monkeypatch.setattr(app, "_launched", set())
    monkeypatch.setattr(app, "port_answers", lambda port: False)
    monkeypatch.setattr(app, "port_free", lambda port: port == 5163)
    monkeypatch.setattr(
        app.fo, "launch_app", lambda target, port, remote: tried.append(port) or FakeSession(port)
    )
    with app.port_notice(told.append):
        url = app.launch_app(dataset, None, port=5161)
    assert tried == [5163] and told == [5163]
    assert url.startswith("http://localhost:5163/")
    app._session = None


def test_no_free_port_fails_at_once_and_says_what_to_do(tmp_path, project, monkeypatch):
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    monkeypatch.setattr(app, "_session", None)
    monkeypatch.setattr(app, "_launched", set())
    monkeypatch.setattr(app, "port_answers", lambda port: False)
    monkeypatch.setattr(app, "port_free", lambda port: False)
    monkeypatch.setattr(app.fo, "launch_app", _boom)
    with pytest.raises(OSError, match=r"No free port.*not available.*ACTIVELABEL_FIFTYONE_PORT") as caught:
        app.launch_app(dataset, None, port=5161)
    assert (caught.value.code, caught.value.params["first"], caught.value.params["last"]) == (
        "fiftyone_no_free_port",
        5161,
        5171,
    )


def _slow_failure(waited, seconds, action, what):
    """A try on a port that fails after a fifth of a second."""
    waited.append(seconds)
    app.time.sleep(0.2)
    raise OSError("port busy")


def test_the_ports_share_one_time_limit(tmp_path, project, monkeypatch):
    """Each failing port waits for its own try, but together they never pass ``LAUNCH_TIMEOUT``."""
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    waited = []
    monkeypatch.setattr(app, "_session", None)
    monkeypatch.setattr(app, "_launched", set())
    monkeypatch.setattr(app, "port_answers", lambda port: False)
    monkeypatch.setattr(app, "port_free", lambda port: True)
    monkeypatch.setattr(app, "LAUNCH_TIMEOUT", 0.3)
    monkeypatch.setattr(app, "within", partial(_slow_failure, waited))
    with pytest.raises(OSError, match="No free port"):
        app.launch_app(dataset, None, port=5161)
    assert len(waited) == 2 and waited[1] < waited[0]  # the second try had only what was left


class ServiceListenTimeout(Exception):
    """Named as FiftyOne's, which the loop recognizes by name: its server never listened."""


def _never_listens(tried, target, port, remote):
    """A FiftyOne launch whose server never listens."""
    tried.append(port)
    raise ServiceListenTimeout("failed to bind")


def test_a_server_that_never_listens_is_not_tried_on_every_port(tmp_path, project, monkeypatch):
    """#3223: 11 ports at a minute each made 12 minutes; the second port would fail the same way."""
    manifest = build(tmp_path, 1)
    dataset = push.sync_dataset(project, manifest, None)
    tried = []
    monkeypatch.setattr(app, "_session", None)
    monkeypatch.setattr(app, "_launched", set())
    monkeypatch.setattr(app, "port_answers", lambda port: False)
    monkeypatch.setattr(app, "port_free", lambda port: True)
    monkeypatch.setattr(app.fo, "launch_app", partial(_never_listens, tried))
    with pytest.raises(OSError, match=r"did not start on port 5161.*ACTIVELABEL_FIFTYONE_PORT") as caught:
        app.launch_app(dataset, None, port=5161)
    assert (caught.value.code, caught.value.params["port"]) == (
        "fiftyone_server_not_started",
        5161,
    )  # the interface translates it (#3282)
    assert tried == [5161]
