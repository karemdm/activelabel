"""Security headers on every response (#1659).

Without them, a page of another origin open in the same browser could load the app in an ``<iframe>`` and
lead the user to click on it: the requests would leave from the app's own page, so the Origin and Host
checks (:class:`~activelabel.web.core.guard.LocalOnly`) let them through.

The Content-Security-Policy (#2102) lets a page load scripts, styles, fonts and requests from the server only;
images also from ``data:`` and ``blob:`` URLs; no other site may frame a page, and forms post only to the
server. The pages have no inline script, event attribute or ``style`` attribute: the theme is applied by
``static/js/shell/theme_init.js``, the texts come in a JSON block the browser never runs, and
``shell/dom.js`` sets a style through the CSSOM, which the policy allows. So a name that one day escapes its
escaping still cannot run as script.
"""

from __future__ import annotations

from functools import partial

from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

CONTENT_SECURITY_POLICY = "; ".join(
    (
        "default-src 'self'",
        "img-src 'self' data: blob:",
        "style-src 'self'",
        "script-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
    )
)
SECURITY_HEADERS = (
    ("X-Frame-Options", "DENY"),
    ("Content-Security-Policy", CONTENT_SECURITY_POLICY),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "same-origin"),
)


class SecurityHeaders:
    """ASGI middleware that adds :data:`SECURITY_HEADERS` to every HTTP response, errors included."""

    def __init__(self, app: ASGIApp) -> None:
        """Wrap an application.

        Args:
            app: The application to wrap.
        """
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Pass the request on, adding the headers to the response.

        Args:
            scope: The ASGI scope.
            receive: Receives the request body.
            send: Sends the response.
        """
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        await self.app(scope, receive, partial(self._send, send))

    @staticmethod
    async def _send(send: Send, message: Message) -> None:
        """Add the headers to the start of the response.

        Args:
            send: Sends the response.
            message: The ASGI message about to be sent.
        """
        if message["type"] == "http.response.start":
            headers = MutableHeaders(scope=message)
            for name, value in SECURITY_HEADERS:
                headers[name] = value
        await send(message)
