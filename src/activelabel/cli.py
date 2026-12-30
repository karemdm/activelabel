"""Command line: ``activelabel serve`` and the batch commands (import, export, preannotate, train)."""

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

from activelabel import __version__
from activelabel.batch import commands as batch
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


def _port_in_use(host: str, port: int) -> bool:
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


def _say_token(host: str, port: int, token: str, secure: bool = False) -> None:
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


def main(argv: Sequence[str] | None = None) -> int:
    """Entry point.

    Args:
        argv: the arguments after the program name; None reads ``sys.argv``.

    Returns:
        The exit code: 0 when the server stopped normally, 1 when another server already uses the workspace,
        another program holds the port, or the workspace was written by a newer version; for a batch command,
        its own code (see :func:`activelabel.batch.commands.run`).
    """
    parser = argparse.ArgumentParser(prog="activelabel", description="Image datasets from curation to models")
    parser.add_argument("--version", action="version", version=f"activelabel {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)
    serve = sub.add_parser(
        "serve",
        help="Run the web interface",
        description="Run the web interface. The workspace (projects, images, models) is the folder "
        "ACTIVELABEL_WORKSPACE, by default ~/.activelabel; one server runs on a workspace at a time.",
    )
    serve.add_argument(
        "--host",
        default="127.0.0.1",
        help="Another address than 127.0.0.1 lets other machines in with the access token printed at start.",
    )
    serve.add_argument("--ssl-certfile", help="The certificate (PEM) that makes the server speak HTTPS.")
    serve.add_argument("--ssl-keyfile", help="The private key (PEM) of the certificate.")
    serve.add_argument("--port", type=int, default=8090, help="The port to listen on (default: 8090).")
    serve.add_argument("--open", action="store_true", help="Open the browser")
    batch.add_import(sub)
    batch.add_export(sub)
    batch.add_preannotate(sub)
    batch.add_train(sub)
    args = parser.parse_args(argv)
    if args.command != "serve":
        return batch.run(args)
    if args.command == "serve":
        if bool(args.ssl_certfile) != bool(args.ssl_keyfile):
            parser.error("--ssl-certfile and --ssl-keyfile go together")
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
            if _port_in_use(args.host, args.port):  # before the start-up work, not after it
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
                _say_token(args.host, args.port, token, secure)
            os.environ[SERVER_URL_ENV] = url  # the FiftyOne plugin calls back this server (#703)
            if args.open:
                where = ("127.0.0.1" if args.host == "0.0.0.0" else args.host, args.port)
                threading.Thread(target=_open_when_listening, args=(url, *where), daemon=True).start()
            uvicorn.run(
                create_app(settings, access_token=token),
                host=args.host,
                port=args.port,
                log_level="info",
                ssl_certfile=args.ssl_certfile,
                ssl_keyfile=args.ssl_keyfile,
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
