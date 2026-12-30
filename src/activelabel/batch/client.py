"""The client of the batch commands: calls the HTTP API of a running server and waits for its jobs (#3578)."""

from __future__ import annotations

import os
import sys
import time
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any

import httpx

from activelabel.core.constants import FINISHED, SERVER_URL_ENV, TOKEN_COOKIE

DEFAULT_SERVER = "http://127.0.0.1:8090"
TOKEN_ENV = "ACTIVELABEL_TOKEN"
POLL_SECONDS = 2.0
UNCODED = ""  # the code of a failure the server answered without one
UNREACHABLE = "batch_unreachable"  # the code of a call that did not reach the server
LOST_READS = 5  # readings in a row that may miss the server while a command waits


class BatchError(Exception):
    """What a batch command cannot go on after: the server is not reachable, or it refuses a call (#3751).

    Attributes:
        code: The stable code of the failure: the terminal says ``error.<code>`` in the language of the
            settings, as the screens do. Empty (:data:`UNCODED`) when the server answered without one.
        detail: The English text, for logs and as the text of a failure without a code.
        params: The values of the text.
    """

    def __init__(self, code: str, detail: str, /, **params: Any) -> None:
        """Keep the code, the English text and the values.

        Args:
            code: The stable code (:data:`UNCODED` when there is none).
            detail: The English text.
            **params: The values of the text.
        """
        super().__init__(detail)
        self.code = code
        self.detail = detail
        self.params = params


def server_url(given: str | None) -> str:
    """The address of the server a command talks to.

    Args:
        given: ``--server`` (None when not given).

    Returns:
        The address without a closing slash: ``--server``, else ``ACTIVELABEL_SERVER_URL``, else the default
        port on this computer.
    """
    return (given or os.environ.get(SERVER_URL_ENV) or DEFAULT_SERVER).rstrip("/")


def refusal(method: str, path: str, reply: httpx.Response) -> BatchError:
    """The failure of a call the server refused, with the code and the values it answered.

    Args:
        method: The method of the call.
        path: The route after ``/api``.
        reply: The answer (status 400 or more; its body already read).

    Returns:
        The failure: the code and params of a coded answer (``{detail, code, params}``), else no code and the
        status with the text of the answer.
    """
    try:
        data = reply.json()
    except ValueError:
        data = None
    if not isinstance(data, dict):
        return BatchError(UNCODED, f"{method} {path}: {reply.status_code} {reply.text}")
    text = str(data.get("detail") or data.get("message") or reply.text)
    given = data.get("params")
    params: dict[str, Any] = given if isinstance(given, dict) else {}
    return BatchError(
        str(data.get("code") or UNCODED), f"{method} {path}: {reply.status_code} {text}", **params
    )


def progress_line(item: dict[str, Any]) -> str:
    """The line that tells the progress of a job or a run.

    Args:
        item: What was read: ``status`` and, when known, ``done``/``total`` (a job, a pre-annotation run) or
            ``epoch``/``epochs`` (a training run), and ``message``.

    Returns:
        ``status``, then ``done/total`` when the total is known, then the message.
    """
    done, total = item.get("done", item.get("epoch")), item.get("total", item.get("epochs"))
    return (
        f"{item['status']}"
        + (f" {done}/{total}" if total else "")
        + (f" {item['message']}" if item.get("message") else "")
    )


class BatchClient:
    """Calls the API of a server and waits for its jobs; every failure is a :class:`BatchError`."""

    def __init__(self, http: httpx.Client) -> None:
        """Keep the HTTP client (its ``base_url`` is the address of the server).

        Args:
            http: The HTTP client; tests give the test client of the app.
        """
        self._http = http

    @classmethod
    def connect(cls, url: str, token: str | None = None) -> BatchClient:
        """A client of the server at an address.

        Args:
            url: The address of the server (``http://host:port``).
            token: The access token a server open to the network prints at start (None: the environment's
                ``ACTIVELABEL_TOKEN``, else none; a server on this computer needs none).

        Returns:
            The client.
        """
        token = token or os.environ.get(TOKEN_ENV)
        cookies = {TOKEN_COOKIE: token} if token else None
        return cls(httpx.Client(base_url=url, cookies=cookies, timeout=60.0))

    def call(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        """One call of the API.

        Args:
            method: ``GET`` or ``POST``.
            path: The route after ``/api``.
            body: The JSON body, if any.

        Returns:
            The JSON the server answered.

        Raises:
            BatchError: The server cannot be reached, or answered an error (with its code and params).
        """
        try:
            reply = self._http.request(method, f"/api{path}", json=body)
        except httpx.HTTPError as exc:
            raise self._unreachable(exc) from exc
        if reply.status_code >= 400:
            raise refusal(method, path, reply)
        return reply.json()

    def _unreachable(self, exc: Exception) -> BatchError:
        """The failure of a call that did not reach the server.

        Args:
            exc: What the HTTP library raised.

        Returns:
            The coded failure.
        """
        url = str(self._http.base_url).rstrip("/")
        return BatchError(
            "batch_unreachable", f"cannot reach the server at {url}: {exc}", url=url, reason=str(exc)
        )

    def download(self, path: str, target: Path) -> None:
        """Save a file the API serves (the zip of an export).

        Args:
            path: The route after ``/api``.
            target: The file to write (its folder must exist).

        Raises:
            BatchError: The server cannot be reached or refuses the download.
        """
        try:
            with self._http.stream("GET", f"/api{path}") as reply:
                if reply.status_code >= 400:
                    reply.read()
                    raise refusal("GET", path, reply)
                temporary = target.with_name(target.name + ".part")
                with temporary.open("wb") as out:
                    for chunk in reply.iter_bytes():
                        out.write(chunk)
                temporary.replace(target)
        except httpx.HTTPError as exc:
            raise self._unreachable(exc) from exc

    def project_id(self, reference: str) -> int:
        """The id of a project given by its number or its exact name.

        Args:
            reference: ``7`` or the name of the project.

        Returns:
            The id.

        Raises:
            BatchError: No project, or more than one, has that name.
        """
        projects = self.call("GET", "/projects?brief=true")
        if reference.isdigit() and any(p["id"] == int(reference) for p in projects):
            return int(reference)
        named = [p["id"] for p in projects if p["name"] == reference]
        if not named:
            raise BatchError("batch_no_project", f"no project {reference!r}", reference=reference)
        if len(named) > 1:
            raise BatchError(
                "batch_project_ambiguous",
                f"{len(named)} projects are named {reference!r}: use the number",
                reference=reference,
                found=len(named),
            )
        return int(named[0])

    def version_number(self, project: int, reference: str) -> int:
        """The number of a dataset version given as a number or as ``latest``.

        Args:
            project: The id of the project.
            reference: ``3`` or ``latest``.

        Returns:
            The number of the version.

        Raises:
            BatchError: The version is neither, or the project has none.
        """
        if reference.isdigit():
            return int(reference)
        if reference != "latest":
            raise BatchError(
                "batch_version_invalid",
                f"the version must be a number or 'latest', not {reference!r}",
                reference=reference,
            )
        versions = self.call("GET", f"/projects/{project}/datasets?limit=1")["versions"]
        if not versions:
            raise BatchError("batch_no_version", f"project {project} has no dataset version", project=project)
        return int(versions[0]["version"])

    def wait(
        self, route: str, say: Callable[[str], None] | None = None, poll: float | None = None
    ) -> dict[str, Any]:
        """Wait until what a route reads has ended: every command waits the same way (#3759).

        Args:
            route: The route after ``/api`` that reads it: ``/jobs/{id}`` (import, export),
                ``/projects/{p}/preannotations/{n}`` or ``/projects/{p}/runs/{n}``.
            say: Called with a line when its progress changes (default: standard error).
            poll: Seconds between two readings (default: :data:`POLL_SECONDS`).

        Returns:
            What was read last (``status`` ``done``, ``failed`` or ``cancelled``).
        """
        return self.follow(partial(self.call, "GET", route), say, poll)

    @staticmethod
    def follow(
        read: Callable[[], dict[str, Any]],
        say: Callable[[str], None] | None = None,
        poll: float | None = None,
    ) -> dict[str, Any]:
        """Read something that runs until it has a finished state, telling each change of its progress.

        A reading that does not reach the server is tried again: up to :data:`LOST_READS` in a row, so a
        short drop of the network does not end the command while the work goes on in the server.

        Args:
            read: Reads it (a dict with ``status`` and, when known, ``done`` and ``total``, or ``epoch`` and
                ``epochs`` for a training run, and ``message``).
            say: Called with a line when the progress changes (default: standard error).
            poll: Seconds between two readings (default: :data:`POLL_SECONDS`).

        Returns:
            What was read last: its ``status`` is ``done``, ``failed`` or ``cancelled``.

        Raises:
            BatchError: ``batch_lost_server`` after :data:`LOST_READS` readings in a row did not reach the
                server; any other refusal of the server as it is.
        """
        say = say or (lambda line: print(line, file=sys.stderr))
        last, lost = "", 0
        while True:
            try:
                item = read()
            except BatchError as exc:
                if exc.code != UNREACHABLE:
                    raise
                lost += 1
                if lost >= LOST_READS:
                    raise BatchError(
                        "batch_lost_server", f"lost the server while waiting: {exc.detail}", detail=exc.detail
                    ) from exc
                time.sleep(POLL_SECONDS if poll is None else poll)
                continue
            lost = 0
            line = progress_line(item)
            if line != last:
                say(line)
                last = line
            if item["status"] in FINISHED:
                return item
            time.sleep(POLL_SECONDS if poll is None else poll)
