"""The batch commands: each one queues a job through the API of a running server and waits for it (#3578)."""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any

from activelabel.batch.client import BatchClient, BatchError, server_url
from activelabel.core.constants import DONE


def _connection(parser: argparse.ArgumentParser) -> None:
    """Add what every batch command needs to reach the server.

    Args:
        parser: The parser of the command.
    """
    parser.add_argument(
        "--server",
        help="The address of the server (default: ACTIVELABEL_SERVER_URL, else http://127.0.0.1:8090).",
    )
    parser.add_argument(
        "--token",
        help="The access token a server open to the network prints at start (default: ACTIVELABEL_TOKEN).",
    )
    parser.add_argument(
        "--no-wait", action="store_true", help="Print the job and stop; do not wait for it to finish."
    )
    parser.add_argument("--json", action="store_true", help="Print the job as JSON.")


def finish(client: BatchClient, job: dict[str, Any], args: argparse.Namespace) -> int:
    """Wait for a queued job, print it and give the exit code.

    Args:
        client: The client.
        job: The queued job, as the API answered.
        args: The arguments of the command (``no_wait``, ``json``).

    Returns:
        0 when the job is done (or was only queued, with ``--no-wait``), 1 when it failed or was canceled.
    """
    if not args.no_wait:
        job = client.wait(job["id"])
    if args.json:
        print(json.dumps(job, indent=2, ensure_ascii=False))
    else:
        print(
            f"{job['id']} {job['status']}"
            + (f": {json.dumps(job['result'], ensure_ascii=False)}" if job.get("result") else "")
        )
    if job["status"] != DONE and not args.no_wait:
        print(job.get("error") or job["status"], file=sys.stderr)
        return 1
    return 0


def add_import(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    """Add ``activelabel import``.

    Args:
        sub: The subcommands of the program.
    """
    parser = sub.add_parser(
        "import",
        help="Import a folder of images into a project",
        description="Import a folder of this computer as a new task of a project. The server must have been "
        "started with ACTIVELABEL_IMPORT_ROOT, and the folder must be inside it.",
    )
    parser.add_argument("project", help="The number or the exact name of the project.")
    parser.add_argument("folder", help="The folder to import, as the server sees it.")
    _connection(parser)
    parser.set_defaults(handler=run_import)


def run_import(args: argparse.Namespace) -> int:
    """``activelabel import``: queue the import of a folder and wait for it.

    Args:
        args: The arguments (``project``, ``folder`` and the connection).

    Returns:
        The exit code (see :func:`finish`).
    """
    client = BatchClient.connect(server_url(args.server), args.token)
    project = client.project_id(args.project)
    job = client.call("POST", f"/projects/{project}/images/folder", {"path": args.folder})
    return finish(client, job, args)


def run(args: argparse.Namespace) -> int:
    """Run the handler of a batch command; its failures are said on standard error.

    Args:
        args: The parsed arguments (``handler`` is set by the command).

    Returns:
        The exit code of the command, or 2 when it could not run.
    """
    try:
        return int(args.handler(args))
    except BatchError as exc:
        print(f"activelabel: {exc}", file=sys.stderr)
        return 2
