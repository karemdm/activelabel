"""Compression of what compresses well: the pages, the JavaScript and CSS, and the JSON of the API (#2109).

A page of the interface loads about 230 JavaScript modules (2.1 MB) and its HTML carries every text of the
language (330 KB); the list of 500 images is 160 KB of JSON. All of that shrinks to a fifth with gzip. Images,
thumbnails, downloads and ranges of a file are left as they are: they are already compressed, and a range of
a file must stay a range. An answer under :data:`MINIMUM_BYTES` is sent as it is.
"""

from __future__ import annotations

from starlette.datastructures import Headers
from starlette.middleware.gzip import GZipMiddleware
from starlette.types import ASGIApp, Receive, Scope, Send

MINIMUM_BYTES = 1024
LEVEL = 5  # between the speed of 1 and the size of 9: a 330 KB page takes a few milliseconds
STATIC_SUFFIXES = (".js", ".css", ".json", ".svg", ".html")


def compressible(scope: Scope) -> bool:
    """Tell whether the answer to a request is one worth compressing.

    Args:
        scope: The ASGI scope of the request.

    Returns:
        True for a static text file (JavaScript, CSS, JSON, SVG), for a request under ``/api/`` that accepts
        ``application/json``, and for a page (a request that accepts ``text/html``).
    """
    path = str(scope["path"])
    accept = Headers(scope=scope).get("accept", "")
    if path.startswith("/static/"):
        return path.endswith(STATIC_SUFFIXES)
    if path.startswith("/api/"):
        return "application/json" in accept
    return "text/html" in accept


class Compress:
    """Compress the answers :func:`compressible` accepts, for a client that accepts gzip."""

    def __init__(self, app: ASGIApp) -> None:
        """Wrap an application.

        Args:
            app: The application to wrap.
        """
        self.app = app
        self.gzip = GZipMiddleware(app, minimum_size=MINIMUM_BYTES, compresslevel=LEVEL)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Pass the request through gzip when its answer compresses well, else straight to the application.

        Args:
            scope: The ASGI scope.
            receive: Receives the events of the request.
            send: Sends the events of the answer.
        """
        if scope["type"] == "http" and compressible(scope):
            await self.gzip(scope, receive, send)
        else:
            await self.app(scope, receive, send)
