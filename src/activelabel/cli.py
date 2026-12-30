"""Command line: ``activelabel serve`` and the batch commands (import, export, preannotate, train).

The batch commands only talk HTTP to a running server: this module and :mod:`activelabel.batch` import neither
the app nor the image libraries, and ``serve`` loads them only when it runs (#3750).
"""

from __future__ import annotations

import argparse
import importlib
from collections.abc import Sequence

from activelabel import __version__
from activelabel.batch import commands as batch
from activelabel.batch import terminal

SERVE_MODULE = "activelabel.serve"


def _add_serve(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    """Add ``serve`` and its options.

    Args:
        sub: The subcommands of the program.
    """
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
    serve.add_argument("--open", action="store_true", help="Open the browser.")


def main(argv: Sequence[str] | None = None) -> int:
    """Entry point.

    Args:
        argv: the arguments after the program name; None reads ``sys.argv``.

    Returns:
        The exit code: for ``serve``, see :func:`activelabel.serve.run`; for a batch command, its own code
        (see :func:`activelabel.batch.commands.run`).
    """
    parser = argparse.ArgumentParser(prog="activelabel", description="Image datasets from curation to models")
    parser.add_argument("--version", action="version", version=f"activelabel {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)
    _add_serve(sub)
    batch.add_import(sub)
    batch.add_export(sub)
    batch.add_preannotate(sub)
    batch.add_train(sub)
    args = parser.parse_args(argv)
    if args.command != "serve":
        return batch.run(args)
    if bool(args.ssl_certfile) != bool(args.ssl_keyfile):
        parser.error(terminal.text("cli.ssl_pair"))
    code: int = importlib.import_module(SERVE_MODULE).run(args)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
