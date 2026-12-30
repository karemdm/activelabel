"""``activelabel serve``: runs the web interface on a workspace.

Imported only by that command, so the batch commands, which only talk HTTP to a running server, do not load
the app, uvicorn and the image libraries (#3750).
"""

from __future__ import annotations

import argparse
import os
import socket
import sys
import threading
import time
import webbrowser
from pathlib import Path

import uvicorn

from activelabel.core import workspace_lock
from activelabel.core.config import Settings
from activelabel.core.constants import SERVER_CERT_ENV, SERVER_URL_ENV
from activelabel.core.network import needs_token
from activelabel.i18n import translate
from activelabel.web.core.access import new_token
from activelabel.web.core.app import create_app
from activelabel.workspace import migrations


def open_when_listening(url: str, host: str, port: int, timeout: float = 120.0) -> None:
    """Wait until the server accepts connections, then open the browser on ``url``.

    The server starts after the migrations of the workspace, which can take a while; opening the page
    earlier would show "connection refused". Meant to run in a background thread. Nothing is opened when the
    server never comes up.

    Args:
        url: the address to open.
        host: the address the server listens on (reachable from this computer).
        port: the port the server listens on.
        timeout: seconds to wait for the server before giving up.
    """
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            socket.create_connection((host, port), timeout=1).close()
        except OSError:
            time.sleep(0.2)
            continue
        webbrowser.open(url)
        return


def port_in_use(host: str, port: int) -> bool:
    """Whether something already accepts connections on the port ``serve`` is asked to listen on.

    Args:
        host: the address the server would listen on.
        port: the port the server would listen on.

    Returns:
        True when a connection to that port (on this computer) succeeds.
    """
    probe = "127.0.0.1" if host in ("0.0.0.0", "") else host
    try:
        socket.create_connection((probe, port), timeout=1).close()
    except OSError:
        return False
    return True


def say_token(host: str, port: int, token: str, secure: bool = False) -> None:
    """Warn that the server is reachable from the network, and give the address with the run's token.

    Args:
        host: The address it listens on.
        port: Its port.
        token: The access token of this run (#903).
        secure: Whether the server speaks HTTPS (``--ssl-certfile``); without it a warning says that the token
            and the data cross the network unencrypted (#3740).
    """
    name = socket.gethostname() if host == "0.0.0.0" else host
    scheme = "https" if secure else "http"
    print(
        f"activelabel: listening on {host}: other machines of the network can reach it. They need the access "
        f"token of this run; open {scheme}://{name}:{port}/?token={token} (this computer needs none).",
        file=sys.stderr,
    )
    if not secure:
        print(
            "activelabel: warning: without --ssl-certfile and --ssl-keyfile the token, the images and the "
            "annotations cross the network unencrypted; use it only on a network you trust.",
            file=sys.stderr,
        )


def run(args: argparse.Namespace) -> int:
    """Run the server until it stops.

    Args:
        args: The arguments of ``serve`` (``host``, ``port``, ``open``, ``ssl_certfile``, ``ssl_keyfile``).

    Returns:
        0 when the server stopped normally, 1 when another server already uses the workspace, another program
        holds the port, or the workspace was written by a newer version.
    """
    secure = bool(args.ssl_certfile)
    where_host = "127.0.0.1" if args.host == "0.0.0.0" else args.host
    url = f"{'https' if secure else 'http'}://{where_host}:{args.port}"
    settings = Settings.from_env()
    try:
        lock = workspace_lock.acquire(settings.workspace, url)  # one server per workspace (#846)
    except workspace_lock.WorkspaceInUse as exc:
        print(translate(f"error.{exc.code}", settings.language, **exc.params), file=sys.stderr)
        return 1
    with lock:
        if port_in_use(args.host, args.port):  # before the start-up work, not after it
            print(
                translate("error.port_in_use", settings.language, port=args.port, other=args.port + 1),
                file=sys.stderr,
            )
            return 1
        try:
            migrations.refuse_newer(settings.workspace)  # its first write would drop the newer fields
        except migrations.WorkspaceNewer as exc:
            print(translate(f"error.{exc.code}", settings.language, **exc.params), file=sys.stderr)
            return 1
        print(f"activelabel: starting at {url}", file=sys.stderr)  # before the start-up work
        token = new_token() if needs_token(args.host) else None
        if token:
            say_token(args.host, args.port, token, secure)
        os.environ[SERVER_URL_ENV] = url  # the FiftyOne plugin calls back this server (#703)
        if secure:  # and trusts its certificate, often self-signed and not named 127.0.0.1 (#3802)
            os.environ[SERVER_CERT_ENV] = str(Path(args.ssl_certfile).resolve())
        else:
            os.environ.pop(SERVER_CERT_ENV, None)
        if args.open:
            where = ("127.0.0.1" if args.host == "0.0.0.0" else args.host, args.port)
            threading.Thread(target=open_when_listening, args=(url, *where), daemon=True).start()
        uvicorn.run(
            create_app(settings, access_token=token),
            host=args.host,
            port=args.port,
            log_level="info",
            ssl_certfile=args.ssl_certfile,
            ssl_keyfile=args.ssl_keyfile,
        )
    return 0
