"""An access token when the server listens beyond this computer (``--host`` not loopback, #903).

The server has no accounts. On ``127.0.0.1`` only this computer reaches it; with ``--host 0.0.0.0`` (or the
address of a network card) any machine of the network could read and change everything. Then ``serve`` makes
a random token for that run and prints the address with it (``?token=...``). :class:`TokenGate`:

* lets through any request coming from this computer (a loopback client: the browser opened here, a script,
  the FiftyOne plugin calling back);
* takes a matching ``token`` in the address once, answers with a redirect to the same address without it and
  sets the cookie :data:`COOKIE` (``HttpOnly``, ``SameSite=Strict``), so the token does not stay in the
  address bar nor in the history;
* accepts a request with that cookie;
* refuses anything else with a coded HTTP 401 ``token_required`` (a WebSocket is closed with 1008).

The token lives in memory only: a new run makes a new one.
"""

from __future__ import annotations

import hmac
import secrets
from http.cookies import SimpleCookie
from urllib.parse import parse_qsl, urlencode

from starlette.datastructures import Headers
from starlette.responses import JSONResponse, RedirectResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from activelabel.web.core.guard import LOOPBACK

COOKIE = "activelabel_token"
PARAM = "token"
TOKEN_BYTES = 24


def new_token() -> str:
    """A random token for one run of the server.

    Returns:
        32 URL-safe characters.
    """
    return secrets.token_urlsafe(TOKEN_BYTES)


def needs_token(host: str) -> bool:
    """Whether a listening address reaches beyond this computer.

    Args:
        host: The ``--host`` of ``serve``.

    Returns:
        False for ``127.0.0.1``, ``localhost`` and ``::1`` (any case, with or without brackets), True for any
        other address (``0.0.0.0``, a network card, a host name).
    """
    return host.strip().strip("[]").lower() not in LOOPBACK


def matches(given: str | None, token: str) -> bool:
    """Compare a token in constant time.

    Args:
        given: The token of the request, or None.
        token: The token of the run.

    Returns:
        True when they are equal.
    """
    return given is not None and hmac.compare_digest(given.encode(), token.encode())


class TokenGate:
    """ASGI middleware: ask the run's token of requests that do not come from this computer.

    Attributes:
        app: The application it protects.
        token: The token of this run.
    """

    def __init__(self, app: ASGIApp, token: str) -> None:
        """Wrap the application.

        Args:
            app: The application to protect.
            token: The token of this run (:func:`new_token`).
        """
        self.app = app
        self.token = token

    def local(self, scope: Scope) -> bool:
        """Whether the request comes from this computer.

        Args:
            scope: The ASGI scope.

        Returns:
            True for a loopback client address.
        """
        client = scope.get("client")
        return client is not None and str(client[0]).strip("[]").lower() in LOOPBACK

    def cookie(self, scope: Scope) -> str | None:
        """The token cookie of a request.

        Args:
            scope: The ASGI scope.

        Returns:
            Its value, or None.
        """
        jar: SimpleCookie = SimpleCookie()
        try:
            jar.load(Headers(scope=scope).get("cookie", ""))
        except Exception:  # a malformed Cookie header: no token
            return None
        found = jar.get(COOKIE)
        return found.value if found is not None else None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Pass a request from this computer or with the token; redirect a first visit; refuse the rest.

        Args:
            scope: The ASGI scope.
            receive: The ASGI receive channel.
            send: The ASGI send channel.
        """
        if (
            scope["type"] not in ("http", "websocket")
            or self.local(scope)
            or matches(self.cookie(scope), self.token)
        ):
            await self.app(scope, receive, send)
            return
        query = parse_qsl(scope.get("query_string", b"").decode("latin-1"), keep_blank_values=True)
        given = next((v for k, v in query if k == PARAM), None)
        if scope["type"] == "http" and matches(given, self.token):
            rest = urlencode([(k, v) for k, v in query if k != PARAM])
            target = scope.get("path", "/") + (f"?{rest}" if rest else "")
            redirect = RedirectResponse(target, status_code=303)
            redirect.set_cookie(
                COOKIE,
                self.token,
                httponly=True,
                samesite="strict",
                path="/",
                secure=scope.get("scheme") == "https",  # the cookie never goes out over plain HTTP (#3740)
            )
            await redirect(scope, receive, send)
            return
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        detail = (
            "This server listens on the network and asks for the access token printed where it was started. "
            "Open the address shown there, with its ?token=."
        )
        response = JSONResponse({"detail": detail, "code": "token_required", "params": {}}, status_code=401)
        await response(scope, receive, send)
