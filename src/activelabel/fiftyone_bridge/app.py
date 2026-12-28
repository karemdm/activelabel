"""The FiftyOne App process: launch, port, session and switching views."""

from __future__ import annotations

import contextvars
import os
import socket
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from functools import partial, partialmethod
from typing import Any

from activelabel.core.optional import ActiveFields, SidebarGroupDocument, fo, fo_service
from activelabel.fiftyone_bridge import plugin as fiftyone_plugin
from activelabel.fiftyone_bridge.datasets import log
from activelabel.fiftyone_bridge.fields import (
    INTERNAL_FIELDS,
    INTERNAL_GROUP,
    LABEL_FIELDS,
    closed_and_filled,
    with_attributes,
    without_noise,
)
from activelabel.fiftyone_bridge.views import resolve_view, task_view, task_view_name, view_slug
from activelabel.fiftyone_bridge.workspace import save_workspace
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project

#: First port of the App: 5161 (not 5151: another FiftyOne program on the machine may own the default port),
#: or the one in ``ACTIVELABEL_FIFTYONE_PORT``.
APP_PORT = int(os.environ.get("ACTIVELABEL_FIFTYONE_PORT") or 5161)
PORT_TRIES = 11  # APP_PORT and the next 10 ports
#: Seconds to wait for the App to start (its server listens within ``SERVER_LISTEN_TIMEOUT``, plus the first
#: event),
#: counted over every port tried together (#3223): ports that fail slowly never add up to minutes.
LAUNCH_TIMEOUT = 150.0
#: Seconds FiftyOne waits for its server process to listen. FiftyOne fixes 60 s, but the server imports
#: scikit-learn, plotly and the like, which takes 30-50 s on a slow disk or a busy machine (#3282): the wait
#: is raised to just under ``LAUNCH_TIMEOUT``, so a server that never listens still fails with its reason.
SERVER_LISTEN_TIMEOUT = LAUNCH_TIMEOUT - 10.0
#: Seconds the App gets to answer on its port once FiftyOne returned the session (0: not checked): a link to a
#: port that nobody listens on shows "connection refused" while the job says Done (#3333).
LISTEN_CHECK = 15.0
#: Who is told which port is being tried (set by the job that starts the App, see :func:`port_notice`).
_port_notice: contextvars.ContextVar[Callable[[int], None] | None] = contextvars.ContextVar(
    "fiftyone_port_notice", default=None
)
#: Seconds to wait for a running App to switch dataset or view.
SWITCH_TIMEOUT = 30.0
_launched: set[int] = set()  # ports where this process started the App (its own App may be rejoined)
_session: Any = None
_session_lock = threading.Lock()  # one launch or switch of the App at a time (light jobs run side by side)


def enable_editing(dataset: fo.Dataset, project: Project) -> bool:
    """Let the App's *Annotate* mode edit ``ground_truth`` and ``predictions``, with the project's classes.

    Both fields get the same label schema, so a pre-annotation is edited with the mouse like a reviewed label
    (#701).

    The FiftyOne App (1.22) only edits a field that has an active *label schema*; without one its Annotate
    tab only offers to "Add schema". For polygons the schema also makes a new polyline closed and filled
    (the App's own default is an open, unfilled line). The project's label attributes are offered for every
    class (:func:`attribute_schema`; the App has no attributes per class). The App can edit classifications,
    boxes and polygons of images, not keypoints: a keypoints project gets no schema (its labels are shown,
    not edited, in FiftyOne), and nor does a regression project (its values are edited in ActiveLabel; the
    float fields only show them).

    Args:
        dataset: the project's dataset (with its samples, so its media type is known).
        project: the project (task and classes).

    Returns:
        Whether ``ground_truth`` can be edited in the App.
    """
    if project.task in (Task.KEYPOINTS, Task.REGRESSION) or dataset.media_type != "image":
        return False
    try:
        for name in LABEL_FIELDS:
            schema = dict(dataset.generate_label_schemas(name, scan_samples=False))
            if project.classes:
                schema.update(classes=list(project.classes), component="dropdown")
            schema["attributes"] = without_noise(schema.get("attributes", []))
            if project.task is Task.SEGMENTATION:
                schema["attributes"] = closed_and_filled(schema.get("attributes", []))
            schema["attributes"] = with_attributes(schema["attributes"], project.attribute_specs())
            dataset.update_label_schema(name, schema)
        missing = [name for name in LABEL_FIELDS if name not in dataset.active_label_schemas]
        if missing:
            dataset.active_label_schemas = [*dataset.active_label_schemas, *missing]
    except Exception:  # noqa: BLE001 - FiftyOne refused the schema: the labels can still be seen
        log.warning("Could not enable editing of the labels in the FiftyOne App", exc_info=True)
        return False
    return True


def tidy_app(dataset: fo.Dataset) -> None:
    """Make the App show only the labels and keep the fields ActiveLabel uses itself out of the way.

    Only ``ground_truth`` and ``predictions`` are drawn on an image (the others can be turned on in the
    sidebar), and the internal
    fields (:data:`INTERNAL_FIELDS`) go to a collapsed sidebar group at the bottom. Nothing is saved when
    the dataset already looks like this.

    Args:
        dataset: the project's dataset.
    """
    try:
        visible = list(LABEL_FIELDS)
        current = dataset.app_config.active_fields
        changed = False
        if current is None or list(current.paths or []) != visible or current.exclude:
            dataset.app_config.active_fields = ActiveFields(paths=visible, exclude=False)
            changed = True
        groups = fo.DatasetAppConfig.default_sidebar_groups(dataset)
        internal: list[str] = []
        for group in groups:
            internal += [p for p in group.paths if p in INTERNAL_FIELDS]
            group.paths = [p for p in group.paths if p not in INTERNAL_FIELDS]
        if internal:
            groups.append(SidebarGroupDocument(name=INTERNAL_GROUP, paths=internal, expanded=False))
        wanted = [(g.name, list(g.paths), g.expanded) for g in groups]
        have = [(g.name, list(g.paths), g.expanded) for g in (dataset.app_config.sidebar_groups or [])]
        if wanted != have:
            dataset.app_config.sidebar_groups = groups
            changed = True
        if changed:
            dataset.save()
    except Exception:  # noqa: BLE001 - only the look of the App: the labels can still be seen and edited
        log.warning("Could not tidy the FiftyOne App for this dataset", exc_info=True)


def app_url(dataset: fo.Dataset, view: str | None, port: int) -> str:
    """URL that opens the dataset (and saved view) directly, whichever server answers on the port.

    Args:
        dataset: the project's dataset.
        view: name of the saved view to open, or None for the whole dataset.
        port: port of the App.

    Returns:
        The URL (on ``http://localhost:<port>``).
    """
    url = f"http://localhost:{port}/datasets/{dataset.name}"
    return f"{url}?view={view_slug(dataset, view)}" if view else url


def with_sample(url: str, sample_id: str) -> str:
    """The App address that opens one sample in the image window.

    Args:
        url: an address from :func:`app_url`.
        sample_id: the FiftyOne id of the sample.

    Returns:
        ``url`` with ``id=<sample_id>`` added to its query.
    """
    return f"{url}{'&' if '?' in url else '?'}id={sample_id}"


def show_sample(sample_id: str) -> bool:
    """Make the running App of ours open one sample in its image window (best effort, #807).

    The ``id`` in the address (:func:`with_sample`) is not enough when the App was just started: its first
    state, sent to the page as it connects, has no sample and the page drops the ``id``, so the person had to
    click the image in the grid. Setting the session's sample makes that state carry it.

    Args:
        sample_id: the FiftyOne id of the sample.

    Returns:
        Whether a session of ours was told to show it.
    """
    session = _session
    if session is None:
        return False
    try:
        within(SWITCH_TIMEOUT, partial(setattr, session, "sample_id", sample_id), "opening the image")
    except RuntimeError:  # no page connected yet: the state keeps the sample, sent when the page connects
        return True
    except Exception:  # noqa: BLE001 - the link still carries the id: the App opens on the grid at worst
        log.warning("The FiftyOne App could not open the image", exc_info=True)
        return False
    return True


class AppError(OSError):
    """A failure to start the FiftyOne App, with a code and values the interface translates.

    Attributes:
        code: stable identifier of the failure.
        params: values the translated text needs.
    """

    def __init__(self, code: str, message: str, /, **params: Any) -> None:
        """Build the error.

        Args:
            code: stable identifier, e.g. ``fiftyone_no_free_port``.
            message: English text for the API and the logs.
            **params: values the translated text needs.
        """
        super().__init__(message)
        self.code = code
        self.params = params


class AppTimeout(AppError):
    """The FiftyOne App did not answer in time (its server is stuck or belongs to another program)."""


class _Call:
    """A call run in a thread of its own, so the caller can stop waiting for it (see :func:`within`)."""

    def __init__(self, action: Callable[[], Any]) -> None:
        """Remember the call.

        Args:
            action: the function to call, without arguments.
        """
        self.action = action
        self.result: Any = None
        self.error: BaseException | None = None

    def __call__(self) -> None:
        """Run the call and keep its result or its exception."""
        try:
            self.result = self.action()
        except BaseException as exc:  # noqa: BLE001 - handed back to the caller by within()
            self.error = exc


def within(seconds: float, action: Callable[[], Any], what: str) -> Any:
    """Call ``action`` but wait at most ``seconds`` for it (#525).

    FiftyOne's App session sends its events with ``requests`` and no time limit: a server that accepts the
    connection and never answers blocks the caller for ever. Here the call runs in a daemon thread; when it
    is late it is left behind (it ends with the process) and :class:`AppTimeout` is raised.

    Args:
        seconds: how long to wait.
        action: the function to call, without arguments.
        what: what the call does, for the message.

    Returns:
        What ``action`` returned.

    Raises:
        AppTimeout: the call did not end in time.
        BaseException: whatever ``action`` raised.
    """
    call = _Call(action)
    thread = threading.Thread(target=call, name="activelabel-fiftyone-app", daemon=True)
    thread.start()
    thread.join(seconds)
    if thread.is_alive():
        raise AppTimeout(
            "fiftyone_app_timeout",
            f"The FiftyOne App did not answer within {seconds:.0f} s ({what}). Try again.",
            seconds=round(seconds),
        )
    if call.error is not None:
        raise call.error
    return call.result


def _switch(session: Any, dataset: Any, target: Any, change_view: bool) -> None:
    """Show another dataset (and view) in a running App session.

    Args:
        session: the FiftyOne session.
        dataset: the dataset to show.
        target: the view to show (the dataset itself for the whole dataset).
        change_view: whether to set the view too.
    """
    session.dataset = dataset
    if change_view:
        session.view = target


def _app_port(session: Any) -> int:
    """The port a FiftyOne session's App listens on.

    Args:
        session: the FiftyOne session (its port is ``server_port``; older versions called it ``port``).

    Returns:
        The port number.
    """
    return int(getattr(session, "server_port", None) or session.port)


def _drop_session(session: Any) -> None:
    """Close a session that failed or hung, without waiting for it.

    Args:
        session: the FiftyOne session.
    """
    try:
        within(5.0, session.close, "closing the App")
    except Exception:  # noqa: BLE001 - it is dropped anyway
        log.warning("The FiftyOne App session could not be closed; it is left behind")


@contextmanager
def port_notice(notice: Callable[[int], None]) -> Iterator[None]:
    """Tell ``notice`` each port :func:`launch_app` tries, inside the block (the message of the job).

    Args:
        notice: Called with the port before each try.

    Yields:
        Nothing; the notice ends with the block.
    """
    token = _port_notice.set(notice)
    try:
        yield
    finally:
        _port_notice.reset(token)


def port_free(port: int) -> bool:
    """Whether ``port`` of this computer can be taken now (nothing listens, and it is not reserved).

    A port that accepts no connection but cannot be bound (reserved by the system or held by a program that
    does not answer) made FiftyOne wait for its own start-up limit before it failed, once per port (#3223).

    Args:
        port: The port.

    Returns:
        True when a socket can bind to 127.0.0.1 on that port.
    """
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        probe.bind(("127.0.0.1", port))
    except OSError:
        return False
    finally:
        probe.close()
    return True


def launch_app(
    dataset: fo.Dataset,
    view: str | None = None,
    port: int = APP_PORT,
    task: int | None = None,
    job: int | None = None,
) -> str:
    """Start the FiftyOne App in the background (no browser opened) and return a URL for the dataset.

    A session of ours that is already running is reused: it just switches to the dataset (and
    saved view, when given). If the port is busy the next ones are tried (up to +10). The URL
    names the dataset (and view), so it opens correctly even if another FiftyOne program
    answers on that port.

    Args:
        dataset: the project's dataset.
        view: saved view (or issue name, see :func:`resolve_view`) to open; None for the whole dataset.
        port: first port to try.
        task: id of a task to open (takes the place of ``view``).
        job: with ``task``, number of the job to show.

    Returns:
        The URL of the dataset (and view) in the App.

    Raises:
        OSError: no port was free, or the App did not answer in time (:class:`AppTimeout`).
    """
    with _session_lock:  # the session is shared by every project: two jobs must not start two Apps
        return _launch_app(dataset, view, port, task, job)


def _launch_app(dataset: fo.Dataset, view: str | None, port: int, task: int | None, job: int | None) -> str:
    """The work of :func:`launch_app`; the caller holds ``_session_lock``.

    Args:
        dataset: the project's dataset.
        view: saved view (or issue name) to open; None for the whole dataset.
        port: first port to try.
        task: id of a task to open (takes the place of ``view``).
        job: with ``task``, number of the job to show.

    Returns:
        The URL of the dataset (and view) in the App.

    Raises:
        OSError: no port was free, or the App did not answer in time (:class:`AppTimeout`).
    """
    global _session
    fiftyone_plugin.use_plugins()  # the image window opens ready to edit (Annotate mode)
    fiftyone_plugin.record_server(dataset)  # the App's "Enviar ao ActiveLabel" calls this server (#703)
    save_workspace(dataset)  # the charts workspace (#623): in the workspace menu, never opened for the person
    if task is not None:
        view = task_view_name(task) if task_view_name(task) in dataset.list_saved_views() else None
    else:
        view = resolve_view(dataset, view)
    if view and len(dataset.load_saved_view(view)) == 0:
        view = None  # an empty view looks like a broken App: show the whole dataset instead
    target: Any = dataset.load_saved_view(view) if view else dataset
    if task is not None and job is not None:  # a job is not a saved view: built on demand
        built = task_view(dataset, task, job)
        if len(built):
            view, target = None, built
    if _session is not None:
        try:
            if not port_answers(_app_port(_session)):
                raise OSError("the App of the session stopped")  # do not send events to a dead server
            change_view = bool(view) or target is not dataset
            within(
                SWITCH_TIMEOUT, partial(_switch, _session, dataset, target, change_view), "switching dataset"
            )
            return app_url(dataset, view, _app_port(_session))
        except Exception:  # noqa: BLE001 - the session was closed or hung: start a new one
            _drop_session(_session)
            _session = None
    return _start_on_free_port(dataset, target, view, port)


def allow_slow_server_start() -> None:
    """Make FiftyOne wait ``SERVER_LISTEN_TIMEOUT`` (not its fixed 60 s) for the App server to listen (#3282).

    Done once: FiftyOne's ``ServerService`` calls ``_wait_for_child_port`` with its default timeout, so that
    method is wrapped to pass ours. Nothing changes for a server that starts quickly.
    """
    server = fo_service.ServerService
    if getattr(server, "_activelabel_patient", False):
        return
    server._wait_for_child_port = partialmethod(server._wait_for_child_port, timeout=SERVER_LISTEN_TIMEOUT)
    server._activelabel_patient = True


def _confirm_listening(port: int) -> None:
    """Make sure the App just started answers on ``port``, else drop it and say so (#3333).

    Args:
        port: the port the session was started on.

    Raises:
        AppError: nothing listened within ``LISTEN_CHECK`` seconds.
    """
    global _session
    if LISTEN_CHECK <= 0:
        return
    deadline = time.monotonic() + LISTEN_CHECK
    while not port_answers(port):
        if time.monotonic() >= deadline:
            if _session is not None:
                _drop_session(_session)
            _session = None
            raise AppError(
                "fiftyone_server_not_started",
                f"The FiftyOne App server did not start on port {port}: nothing answers there. "
                "Close the other FiftyOne programs, or set ACTIVELABEL_FIFTYONE_PORT to a free port.",
                port=port,
                reason="nothing answers on the port",
            )
        time.sleep(0.5)


def _start_on_free_port(dataset: fo.Dataset, target: Any, view: str | None, port: int) -> str:
    """Start the App on the first free port from ``port`` on, within ``LAUNCH_TIMEOUT`` in all.

    Args:
        dataset: the project's dataset.
        target: what the App shows (the dataset or a view).
        view: the saved view the URL names; None for the whole dataset.
        port: first port to try.

    Returns:
        The URL of the dataset (and view) in the App.

    Raises:
        OSError: no port was free, or the time was over; the message says what to do.
        AppTimeout: the App did not answer in time.
    """
    global _session
    allow_slow_server_start()
    deadline = time.monotonic() + LAUNCH_TIMEOUT
    notice = _port_notice.get()
    last: Exception | None = None
    for candidate in range(port, port + PORT_TRIES):
        if candidate not in _launched and port_answers(candidate):  # another program's App: never join it
            last = OSError(f"port {candidate} is in use")
            continue
        if candidate not in _launched and not port_free(candidate):
            last = OSError(f"port {candidate} is not available")
            continue
        left = deadline - time.monotonic()
        if left <= 0:
            last = OSError("the time to start the App is over")
            break
        if notice is not None:
            notice(candidate)
        try:
            _session = within(left, partial(fo.launch_app, target, port=candidate, remote=True), "starting")
        except AppTimeout:
            raise  # the next port would hang the same way
        except Exception as exc:  # noqa: BLE001 - port busy: try the next one
            log.warning("The FiftyOne App could not start on port %s: %s", candidate, exc, exc_info=True)
            if type(exc).__name__ == "ServiceListenTimeout":
                # FiftyOne waited (SERVER_LISTEN_TIMEOUT) for its server to listen: with busy ports skipped
                # above, the next port would wait as long and fail the same way (#3223)
                raise AppError(
                    "fiftyone_server_not_started",
                    f"The FiftyOne App server did not start on port {candidate}: {exc}. "
                    "Close the other FiftyOne programs, or set ACTIVELABEL_FIFTYONE_PORT to a free port.",
                    port=candidate,
                    reason=str(exc),
                ) from exc
            last = exc
            continue
        _confirm_listening(candidate)
        _launched.add(candidate)
        return app_url(dataset, view, candidate)
    raise AppError(
        "fiftyone_no_free_port",
        f"No free port for the FiftyOne App ({port}-{port + PORT_TRIES - 1}): {last}. "
        "Close the other FiftyOne programs, or set ACTIVELABEL_FIFTYONE_PORT to a free port.",
        first=port,
        last=port + PORT_TRIES - 1,
        reason=str(last),
    )


def has_session() -> bool:
    """Whether this server started a FiftyOne App that may still be open (cheap: FiftyOne is not called).

    Returns:
        True once an App was launched and not dropped.
    """
    return _session is not None


def shown_dataset() -> str | None:
    """The name of the dataset the App of this server shows.

    Returns:
        The name, or None without an App (or when it cannot say).
    """
    session = _session
    if session is None:
        return None
    try:
        return str(session.dataset.name) if session.dataset is not None else None
    except Exception:  # noqa: BLE001 - a closed or broken session shows nothing
        return None


def refresh_app(dataset: fo.Dataset) -> bool:
    """Make a running App that shows ``dataset`` read it again, so the page needs no F5.

    Args:
        dataset: the dataset that was just changed.

    Returns:
        Whether an App of ours was showing the dataset and was refreshed.
    """
    session = _session
    if session is None:
        return False
    try:
        if session.dataset is None or session.dataset.name != dataset.name:
            return False
        if not port_answers(_app_port(session)):
            return False
        within(SWITCH_TIMEOUT, session.refresh, "refreshing the App")
    except Exception:  # noqa: BLE001 - the App is a convenience: the dataset is already up to date
        log.warning("The FiftyOne App could not be refreshed", exc_info=True)
        return False
    return True


def port_answers(port: int) -> bool:
    """Whether something already listens on ``port`` of this computer.

    ``fo.launch_app`` does not fail on such a port: when a FiftyOne App of another program answers there
    it just connects to it, and the link would then show that program's App and database.

    Args:
        port: The port.

    Returns:
        True when a connection to 127.0.0.1 on that port succeeds.
    """
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except OSError:
        return False
