"""The batch commands: each one queues a job through the API of a running server and waits for it (#3578)."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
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


def settle(client: BatchClient, job: dict[str, Any], args: argparse.Namespace) -> dict[str, Any]:
    """Wait for a queued job, unless ``--no-wait`` was given.

    Args:
        client: The client.
        job: The queued job, as the API answered.
        args: The arguments of the command (``no_wait``).

    Returns:
        The job as it is now: finished, or still queued with ``--no-wait``.
    """
    return job if args.no_wait else client.wait(job["id"])


def report(job: dict[str, Any], args: argparse.Namespace) -> int:
    """Print a job and give the exit code.

    Args:
        job: The job (see :func:`settle`).
        args: The arguments of the command (``no_wait``, ``json``).

    Returns:
        0 when the job is done (or was only queued, with ``--no-wait``), 1 when it failed or was canceled.
    """
    if args.json:
        print(json.dumps(job, indent=2, ensure_ascii=False))
    else:
        result = f": {json.dumps(job['result'], ensure_ascii=False)}" if job.get("result") else ""
        print(f"{job['id']} {job['status']}{result}")
    if job["status"] != DONE and not args.no_wait:
        print(job.get("error") or job["status"], file=sys.stderr)
        return 1
    return 0


def finish(client: BatchClient, job: dict[str, Any], args: argparse.Namespace) -> int:
    """Wait for a queued job, print it and give the exit code.

    Args:
        client: The client.
        job: The queued job, as the API answered.
        args: The arguments of the command (``no_wait``, ``json``).

    Returns:
        The exit code (see :func:`report`).
    """
    return report(settle(client, job, args), args)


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


def add_export(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    """Add ``activelabel export``.

    Args:
        sub: The subcommands of the program.
    """
    parser = sub.add_parser(
        "export",
        help="Export a dataset version as a zip (COCO, YOLO or CSV)",
        description="Write a dataset version as a zip in the format of the task and download it.",
    )
    parser.add_argument("project", help="The number or the exact name of the project.")
    parser.add_argument("version", help="The number of the version, or latest.")
    parser.add_argument(
        "--format", required=True, choices=("coco", "yolo", "csv"), help="The format of the zip."
    )
    parser.add_argument(
        "--labels-only", action="store_true", help="Only the annotation files, without the images."
    )
    parser.add_argument(
        "--output", "-o", help="The file to write (default: the name the server gives it, here)."
    )
    _connection(parser)
    parser.set_defaults(handler=run_export)


def run_export(args: argparse.Namespace) -> int:
    """``activelabel export``: queue the export of a version, wait for it and save the zip.

    Args:
        args: The arguments (``project``, ``version``, ``format``, ``labels_only``, ``output``, connection).

    Returns:
        The exit code (see :func:`report`).
    """
    client = BatchClient.connect(server_url(args.server), args.token)
    project = client.project_id(args.project)
    number = client.version_number(project, args.version)
    body = {"format": args.format, "images": not args.labels_only}
    job = settle(client, client.call("POST", f"/projects/{project}/datasets/{number}/export", body), args)
    code = report(job, args)
    if code == 0 and not args.no_wait:
        target = Path(args.output or job["result"]["filename"])
        client.download(f"/projects/{project}/datasets/{number}/export/{job['id']}", target)
        print(f"saved {target}", file=sys.stderr)
    return code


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
