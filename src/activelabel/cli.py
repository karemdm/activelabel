"""Command line: ``activelabel serve``."""

from __future__ import annotations

import argparse
import os
import socket
import sys
import threading
import time
import webbrowser
from collections.abc import Sequence

import uvicorn

from activelabel.core import workspace_lock
from activelabel.core.config import Settings
from activelabel.core.constants import SERVER_URL_ENV
from activelabel.i18n import translate
from activelabel.web.core.access import needs_token, new_token
from activelabel.web.core.app import create_app
from activelabel.workspace import migrations


def _open_when_listening(url: str, host: str, port: int, timeout: float = 120.0) -> None:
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


def _say_token(host: str, port: int, token: str) -> None:
    """Warn that the server is reachable from the network, and give the address with the run's token.

    Args:
        host: The address it listens on.
        port: Its port.
        token: The access token of this run (#903).
    """
    name = socket.gethostname() if host == "0.0.0.0" else host
    print(
        f"activelabel: listening on {host}: other machines of the network can reach it. They need the access "
        f"token of this run; open http://{name}:{port}/?token={token} (this computer needs none).",
        file=sys.stderr,
    )


def main(argv: Sequence[str] | None = None) -> int:
    """Entry point.

    Args:
        argv: the arguments after the program name; None reads ``sys.argv``.

    Returns:
        The exit code: 0 when the server stopped normally, 1 when another server already uses the workspace
        or the workspace was written by a newer version.
    """
    parser = argparse.ArgumentParser(prog="activelabel", description="Image datasets from curation to models")
    sub = parser.add_subparsers(dest="command", required=True)
    serve = sub.add_parser("serve", help="Run the web interface")
    serve.add_argument(
        "--host",
        default="127.0.0.1",
        help="Another address than 127.0.0.1 lets other machines in with the access token printed at start.",
    )
    serve.add_argument("--port", type=int, default=8090)
    serve.add_argument("--open", action="store_true", help="Open the browser")
    args = parser.parse_args(argv)
    if args.command == "serve":
        url = f"http://{'127.0.0.1' if args.host == '0.0.0.0' else args.host}:{args.port}"
        settings = Settings.from_env()
        try:
            lock = workspace_lock.acquire(settings.workspace, url)  # one server per workspace (#846)
        except workspace_lock.WorkspaceInUse as exc:
            print(translate(f"error.{exc.code}", settings.language, **exc.params), file=sys.stderr)
            return 1
        with lock:
            try:
                migrations.refuse_newer(settings.workspace)  # its first write would drop the newer fields
            except migrations.WorkspaceNewer as exc:
                print(translate(f"error.{exc.code}", settings.language, **exc.params), file=sys.stderr)
                return 1
            print(f"activelabel: {url}", file=sys.stderr)
            token = new_token() if needs_token(args.host) else None
            if token:
                _say_token(args.host, args.port, token)
            os.environ[SERVER_URL_ENV] = url  # the FiftyOne plugin calls back this server (#703)
            if args.open:
                where = ("127.0.0.1" if args.host == "0.0.0.0" else args.host, args.port)
                threading.Thread(target=_open_when_listening, args=(url, *where), daemon=True).start()
            uvicorn.run(
                create_app(settings, access_token=token), host=args.host, port=args.port, log_level="info"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
