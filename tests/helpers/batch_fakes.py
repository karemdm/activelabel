"""Fake transports for the tests of the batch client: no network, no HTTP library of the program."""

import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from activelabel.batch.client import Reply


@dataclass
class FakeRequest:
    """A request the client sends: the method, the path with its query, and the JSON body."""

    method: str
    path: str
    body: dict[str, Any] | None

    @property
    def route(self) -> str:
        """The path without its query."""
        return self.path.partition("?")[0]


def answer(status: int, data: Any = None, text: str | None = None) -> Reply:
    """An answer: JSON (``data``) or plain text.

    Args:
        status: The HTTP status.
        data: The JSON value of the body.
        text: The text of the body, instead of JSON.

    Returns:
        The answer.
    """
    return Reply.of(status, text.encode() if text is not None else json.dumps(data).encode())


class FakeTransport:
    """A transport whose answers come from a function; raising ``OSError`` there is a server that is down."""

    def __init__(self, handler: Callable[[FakeRequest], Reply], base_url: str = "http://fake") -> None:
        """Keep the function.

        Args:
            handler: Gets each request, gives its answer.
            base_url: The address the client says in its failures.
        """
        self.base_url = base_url
        self._handler = handler

    def open(self, method: str, path: str, body: dict[str, Any] | None = None) -> Reply:
        """Answer one request with the function.

        Args:
            method: The method.
            path: The path.
            body: The JSON body.

        Returns:
            The answer of the function.
        """
        return self._handler(FakeRequest(method, path, body))


class AppTransport:
    """A transport that sends the requests to a test client of the real app (``fastapi.testclient``)."""

    def __init__(self, http: Any) -> None:
        """Keep the test client.

        Args:
            http: The test client of the app.
        """
        self._http = http
        self.base_url = str(http.base_url).rstrip("/")

    def open(self, method: str, path: str, body: dict[str, Any] | None = None) -> Reply:
        """Send one request to the app.

        Args:
            method: The method.
            path: The path.
            body: The JSON body.

        Returns:
            The answer of the app.
        """
        reply = self._http.request(method, path, json=body)
        return Reply.of(reply.status_code, reply.content)


def connect_to_app(http: Any) -> classmethod:
    """A ``BatchClient.connect`` that reaches the app of a test client, whatever the address.

    Args:
        http: The test client of the app.

    Returns:
        The class method to put in place of ``BatchClient.connect``.
    """
    return classmethod(lambda cls, url, token=None: cls(AppTransport(http)))
