"""Refuse a request body that is too large, or that would not fit on the disk, before it is written (#903).

Uploads (image zips, videos, model weights) go through Starlette's multipart reader, which spools them to a
temporary file and then the routes copy them into the workspace. Without a limit, a wrong file fills the disk
before any check of the content runs. :class:`BodyLimit` answers before the body is read:

* ``body_too_large`` (HTTP 413): a ``Content-Length`` above ``ACTIVELABEL_MAX_UPLOAD_MB``
  (:attr:`activelabel.core.config.Settings.max_upload_mb`), or a body without ``Content-Length`` (chunked)
  that goes past it while it is read;
* ``request_too_large`` (HTTP 413): a body that is not an upload of files (not ``multipart/form-data``,
  so JSON) above :data:`JSON_MAX_BYTES`; the route would read it whole into memory, so the large upload
  limit does not apply to it (#2036);
* ``not_enough_disk`` (HTTP 507): a ``Content-Length`` larger than the free space of the workspace or of the
  temporary folder, minus :data:`DISK_RESERVE_BYTES` kept free for the rest of the system.

Requests without a body (GET, HEAD, OPTIONS, DELETE without content) pass untouched.
"""

from __future__ import annotations

import tempfile
from pathlib import Path
from shutil import disk_usage

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

MB = 1024**2
DISK_RESERVE_BYTES = 512 * MB
JSON_MAX_BYTES = 96 * MB  # above the masks of one image in base64, the largest real JSON body
MULTIPART = "multipart/form-data"


class BodyTooLarge(Exception):
    """A chunked body went past the limit while it was read."""


def free_bytes(folder: Path) -> int:
    """Free space of the disk that holds a folder.

    Args:
        folder: The folder; when it does not exist yet, its nearest existing parent is measured.

    Returns:
        Free bytes for this user.
    """
    path = folder
    while not path.exists() and path.parent != path:
        path = path.parent
    return disk_usage(path).free


def too_large(max_bytes: int, code: str = "body_too_large") -> JSONResponse:
    """The coded answer for a body above the limit.

    Args:
        max_bytes: The limit.
        code: ``body_too_large`` for the upload limit, ``request_too_large`` for the JSON one.

    Returns:
        HTTP 413 with that code.
    """
    max_mb = max_bytes // MB
    what, setting = ("upload", ", ACTIVELABEL_MAX_UPLOAD_MB") if code == "body_too_large" else ("request", "")
    detail = f"The {what} is larger than the limit of this server ({max_mb} MB{setting})."
    return JSONResponse({"detail": detail, "code": code, "params": {"max_mb": max_mb}}, status_code=413)


def body_cap(headers: Headers, max_bytes: int, json_max_bytes: int) -> tuple[int, str]:
    """The limit of one request body and the code of its refusal.

    Args:
        headers: The request headers.
        max_bytes: The upload limit.
        json_max_bytes: The limit of a body that is not an upload of files.

    Returns:
        The limit in bytes, and ``body_too_large`` or ``request_too_large``.
    """
    if headers.get("content-type", "").lower().startswith(MULTIPART) or max_bytes <= json_max_bytes:
        return max_bytes, "body_too_large"
    return json_max_bytes, "request_too_large"


def no_room(needed: int, free: int) -> JSONResponse:
    """The coded answer for a body that does not fit on the disk.

    Args:
        needed: Size of the body in bytes.
        free: Bytes free beyond the reserve.

    Returns:
        HTTP 507 ``not_enough_disk``.
    """
    needed_mb, free_mb = needed // MB, max(free, 0) // MB
    detail = f"The upload needs about {needed_mb} MB of free disk space and only {free_mb} MB are free."
    return JSONResponse(
        {"detail": detail, "code": "not_enough_disk", "params": {"needed_mb": needed_mb, "free_mb": free_mb}},
        status_code=507,
    )


class BodyLimit:
    """ASGI middleware: refuse a request body above a size, or larger than the free disk space.

    Attributes:
        app: The application it protects.
        max_bytes: The largest upload of files accepted.
        folders: Folders the body will be written to (the workspace and the temporary folder).
        json_max_bytes: The largest body accepted that is not an upload of files.
    """

    def __init__(
        self, app: ASGIApp, max_bytes: int, folders: tuple[Path, ...], json_max_bytes: int = JSON_MAX_BYTES
    ) -> None:
        """Wrap the application.

        Args:
            app: The application to protect.
            max_bytes: The largest upload of files accepted.
            folders: Folders the body will be written to.
            json_max_bytes: The largest body accepted that is not an upload of files.
        """
        self.app = app
        self.max_bytes = max_bytes
        self.folders = folders
        self.json_max_bytes = json_max_bytes

    def free(self) -> int:
        """Free bytes on the fullest of the folders, minus the reserve.

        Returns:
            Bytes a body may take.
        """
        return min(free_bytes(f) for f in self.folders) - DISK_RESERVE_BYTES

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Answer 413 or 507 before reading a body that cannot be taken; count a chunked one.

        Args:
            scope: The ASGI scope.
            receive: The ASGI receive channel.
            send: The ASGI send channel.
        """
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        limit, code = body_cap(headers, self.max_bytes, self.json_max_bytes)
        length = headers.get("content-length", "")
        if length.isdigit():
            size = int(length)
            if size > limit:
                await too_large(limit, code)(scope, receive, send)
                return
            free = self.free() if size else 0
            if size > free:
                await no_room(size, free)(scope, receive, send)
                return
            await self.app(scope, receive, send)
            return
        if code == "request_too_large":
            await self.read_first(scope, receive, send, limit)
            return
        await self.counted(scope, receive, send, limit, code)

    async def read_first(self, scope: Scope, receive: Receive, send: Send, limit: int) -> None:
        """Read a JSON body without ``Content-Length`` before the route, refusing it past the limit.

        The route's own reader would turn the refusal raised while it reads into "error parsing the body"
        (HTTP 400), so the body is read here; it is small enough to hold.

        Args:
            scope: The ASGI scope.
            receive: The ASGI receive channel.
            send: The ASGI send channel.
            limit: The largest body accepted.
        """
        messages = await read_body(receive, limit)
        if messages is None:
            await too_large(limit, "request_too_large")(scope, receive, send)
            return
        await self.app(scope, Replay(messages, receive), send)

    async def counted(self, scope: Scope, receive: Receive, send: Send, limit: int, code: str) -> None:
        """Run a request without ``Content-Length``, stopping it when its body goes past the limit.

        Args:
            scope: The ASGI scope.
            receive: The ASGI receive channel.
            send: The ASGI send channel.
            limit: The largest body accepted for this request.
            code: The code of the refusal.
        """
        meter = Meter(receive, send, limit)
        try:
            await self.app(scope, meter.receive, meter.send)
        except BodyTooLarge:
            if meter.started:
                raise
            await too_large(limit, code)(scope, receive, send)


class Meter:
    """The channels of one request, counting the body read and noting when the answer starts.

    Attributes:
        seen: Body bytes read so far.
        started: Whether the application began its answer.
    """

    def __init__(self, receive: Receive, send: Send, max_bytes: int) -> None:
        """Wrap the channels.

        Args:
            receive: The ASGI receive channel.
            send: The ASGI send channel.
            max_bytes: The largest body accepted.
        """
        self._receive = receive
        self._send = send
        self.max_bytes = max_bytes
        self.seen = 0
        self.started = False

    async def receive(self) -> Message:
        """Receive a message and count its body.

        Returns:
            The message.

        Raises:
            BodyTooLarge: the body went past the limit.
        """
        message = await self._receive()
        if message["type"] == "http.request":
            self.seen += len(message.get("body", b""))
            if self.seen > self.max_bytes:
                raise BodyTooLarge
        return message

    async def send(self, message: Message) -> None:
        """Send a message, noting the start of the answer.

        Args:
            message: The ASGI message.
        """
        self.started = self.started or message["type"] == "http.response.start"
        await self._send(message)


async def read_body(receive: Receive, limit: int) -> list[Message] | None:
    """Read the whole body of a request, up to a limit.

    Args:
        receive: The ASGI receive channel.
        limit: The most bytes to read.

    Returns:
        The messages read, in order, or None as soon as the body passes ``limit``.
    """
    messages: list[Message] = []
    size = 0
    while True:
        message = await receive()
        messages.append(message)
        if message["type"] != "http.request":
            return messages
        size += len(message.get("body", b""))
        if size > limit:
            return None
        if not message.get("more_body", False):
            return messages


class Replay:
    """A receive channel that hands out the messages already read, then those of the live channel.

    Attributes:
        pending: The messages read by :func:`read_body` and not handed out yet.
        receive: The live channel (for the disconnect after the body).
    """

    def __init__(self, messages: list[Message], receive: Receive) -> None:
        """Keep the messages.

        Args:
            messages: The messages already read.
            receive: The live channel.
        """
        self.pending = list(messages)
        self.receive = receive

    async def __call__(self) -> Message:
        """Give the next message.

        Returns:
            The next message read before, else the next one of the live channel.
        """
        return self.pending.pop(0) if self.pending else await self.receive()


def upload_folders(workspace: Path) -> tuple[Path, ...]:
    """Folders an upload is written to.

    Args:
        workspace: The workspace folder.

    Returns:
        The workspace and the temporary folder of this system.
    """
    return (workspace, Path(tempfile.gettempdir()))
