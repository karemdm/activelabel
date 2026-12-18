"""Move the ``updated`` time of a project when a request really changes it (#1636).

Every change of a project's data goes through a request under ``/projects/{id}/``: images, labels, tasks,
imports, syncs, curation, versions, trainings, models. :class:`TouchProject` marks the project as changed
after such a request succeeds, in one place, so no route has to remember it.
"""

from __future__ import annotations

import re

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from activelabel.web.core.state import AppState

CHANGING = frozenset({"POST", "PUT", "PATCH", "DELETE"})
PROJECT_PATH = re.compile(r"^/api/projects/(\d+)/(.+)$")
# requests that only compute, preview or cancel something, or keep a preference: they change no data
READ_ONLY = re.compile(
    r"/(preview|plan|augmentation-preview|text-search|suggest|neighbours|prefs|thresholds|check|cancel|export|package)(/|$)"
)


def changed_project(method: str, path: str) -> int | None:
    """The project a request changes, if it changes one.

    Args:
        method: The HTTP method.
        path: The path of the request.

    Returns:
        The project id; None for a read, a preview or a request outside ``/projects/{id}/``.
    """
    match = PROJECT_PATH.match(path)
    if method not in CHANGING or not match or READ_ONLY.search(match.group(2)):
        return None
    return int(match.group(1))


class Answer:
    """The send channel of a request, remembering the status the application answered with.

    Attributes:
        send: The real send channel.
        status: The HTTP status of the answer (500 until one is sent).
    """

    def __init__(self, send: Send) -> None:
        """Wrap a send channel.

        Args:
            send: The send channel to pass the messages on to.
        """
        self.send = send
        self.status = 500

    async def __call__(self, message: Message) -> None:
        """Pass a message on, noting the status of the answer.

        Args:
            message: The ASGI message.
        """
        if message["type"] == "http.response.start":
            self.status = message["status"]
        await self.send(message)


class TouchProject:
    """ASGI middleware: after a request that changed a project's data went well, set its ``updated`` time.

    Attributes:
        app: The application it wraps.
        state: The shared state, whose store holds the projects.
    """

    def __init__(self, app: ASGIApp, state: AppState) -> None:
        """Wrap the application.

        Args:
            app: The application to wrap.
            state: The shared state of the application.
        """
        self.app = app
        self.state = state

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Pass the request on and touch the project when the answer says the change was made.

        Args:
            scope: The ASGI scope.
            receive: The receive channel.
            send: The send channel.
        """
        project_id = (
            changed_project(scope.get("method", ""), scope.get("path", ""))
            if scope["type"] == "http"
            else None
        )
        if project_id is None:
            await self.app(scope, receive, send)
            return
        answer = Answer(send)
        await self.app(scope, receive, answer)
        if answer.status < 400:
            self.state.store.touch(project_id)
