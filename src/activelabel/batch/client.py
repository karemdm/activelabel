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

from activelabel.core.constants import FAILED, FINISHED, SERVER_URL_ENV
from activelabel.web.core.access import COOKIE

DEFAULT_SERVER = "http://127.0.0.1:8090"
TOKEN_ENV = "ACTIVELABEL_TOKEN"
POLL_SECONDS = 2.0


class BatchError(Exception):
    """What a batch command cannot go on after: the server is not reachable, or it refuses a call."""


def server_url(given: str | None) -> str:
    """The address of the server a command talks to.

    Args:
        given: ``--server`` (None when not given).

    Returns:
        The address without a closing slash: ``--server``, else ``ACTIVELABEL_SERVER_URL``, else the default
        port on this computer.
    """
    return (given or os.environ.get(SERVER_URL_ENV) or DEFAULT_SERVER).rstrip("/")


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
        cookies = {COOKIE: token} if token else None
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
            BatchError: The server cannot be reached, or answered an error (its text is the message).
        """
        try:
            reply = self._http.request(method, f"/api{path}", json=body)
        except httpx.HTTPError as exc:
            raise BatchError(f"cannot reach the server at {self._http.base_url}: {exc}") from exc
        if reply.status_code >= 400:
            try:
                data = reply.json()
                text = str(data.get("detail") or data.get("message") or reply.text)
            except ValueError:
                text = reply.text
            raise BatchError(f"{method} {path}: {reply.status_code} {text}")
        return reply.json()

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
                    raise BatchError(f"GET {path}: {reply.status_code} {reply.text}")
                temporary = target.with_name(target.name + ".part")
                with temporary.open("wb") as out:
                    for chunk in reply.iter_bytes():
                        out.write(chunk)
                temporary.replace(target)
        except httpx.HTTPError as exc:
            raise BatchError(f"cannot reach the server at {self._http.base_url}: {exc}") from exc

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
        if len(named) != 1:
            raise BatchError(
                f"no project {reference!r}"
                if not named
                else f"{len(named)} projects are named {reference!r}: use the number"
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
            raise BatchError(f"the version must be a number or 'latest', not {reference!r}")
        versions = self.call("GET", f"/projects/{project}/datasets?limit=1")["versions"]
        if not versions:
            raise BatchError(f"project {project} has no dataset version")
        return int(versions[0]["version"])

    def wait(
        self, job_id: str, say: Callable[[str], None] | None = None, poll: float | None = None
    ) -> dict[str, Any]:
        """Wait until a job ends.

        Args:
            job_id: The job.
            say: Called with a line when the job's progress changes (default: standard error).
            poll: Seconds between two readings of the job (default: :data:`POLL_SECONDS`).

        Returns:
            The finished job (``status`` ``done``, ``failed`` or ``cancelled``).
        """
        return self.follow(lambda: self.call("GET", f"/jobs/{job_id}"), say, poll)

    def wait_preannotation(
        self, project: int, number: int, say: Callable[[str], None] | None = None, poll: float | None = None
    ) -> dict[str, Any]:
        """Wait until a pre-annotation run ends.

        Args:
            project: The id of the project.
            number: The number of the run.
            say: Called with a line when the run's progress changes (default: standard error).
            poll: Seconds between two readings of the run (default: :data:`POLL_SECONDS`).

        Returns:
            The finished run (``status`` ``done``, ``failed`` or ``cancelled``).
        """
        return self.follow(partial(self._preannotation, project, number), say, poll)

    def wait_run(
        self, project: int, number: int, say: Callable[[str], None] | None = None, poll: float | None = None
    ) -> dict[str, Any]:
        """Wait until a training run ends.

        Args:
            project: The id of the project.
            number: The number of the run.
            say: Called with a line when the run's progress changes (default: standard error).
            poll: Seconds between two readings of the run (default: :data:`POLL_SECONDS`).

        Returns:
            The finished run (``status`` ``done``, ``failed`` or ``cancelled``).
        """
        return self.follow(partial(self._run, project, number), say, poll)

    def _preannotation(self, project: int, number: int) -> dict[str, Any]:
        """Read a pre-annotation run.

        Args:
            project: The id of the project.
            number: The number of the run.

        Returns:
            The run, or a failed state when the server no longer lists it.
        """
        runs = self.call("GET", f"/projects/{project}/preannotations?runs_only=true")["runs"]
        return next(
            (r for r in runs if r["number"] == number),
            {"status": FAILED, "error": f"run {number} is gone"},
        )

    def _run(self, project: int, number: int) -> dict[str, Any]:
        """Read a training run, with its epochs as the progress.

        Args:
            project: The id of the project.
            number: The number of the run.

        Returns:
            The run with ``done`` and ``total`` set from its epochs.
        """
        run = self.call("GET", f"/projects/{project}/runs/{number}")
        return {**run, "done": run.get("epoch"), "total": run.get("epochs")}

    @staticmethod
    def follow(
        read: Callable[[], dict[str, Any]],
        say: Callable[[str], None] | None = None,
        poll: float | None = None,
    ) -> dict[str, Any]:
        """Read something that runs until it has a finished state, telling each change of its progress.

        Args:
            read: Reads it (a dict with ``status`` and, when known, ``done``, ``total`` and ``message``).
            say: Called with a line when the progress changes (default: standard error).
            poll: Seconds between two readings (default: :data:`POLL_SECONDS`).

        Returns:
            What was read last: its ``status`` is ``done``, ``failed`` or ``cancelled``.
        """
        say = say or (lambda line: print(line, file=sys.stderr))
        last = ""
        while True:
            item = read()
            line = (
                f"{item['status']}"
                + (f" {item['done']}/{item['total']}" if item.get("total") else "")
                + (f" {item['message']}" if item.get("message") else "")
            )
            if line != last:
                say(line)
                last = line
            if item["status"] in FINISHED:
                return item
            time.sleep(POLL_SECONDS if poll is None else poll)
