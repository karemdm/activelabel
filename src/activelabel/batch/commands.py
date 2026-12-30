"""The batch commands: each one queues a job through the API of a running server and waits for it (#3578)."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from activelabel.batch.client import TOKEN_ENV, BatchClient, BatchError, server_url
from activelabel.core.constants import DONE
from activelabel.core.safe_paths import is_safe_name
from activelabel.web.core.access import needs_token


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
        "--token-file",
        help="A file with the access token a server open to the network prints at start (- reads it from "
        "the standard input). Without it the token is read from ACTIVELABEL_TOKEN.",
    )
    parser.add_argument(
        "--token",
        help="The access token itself. Other programs of this computer can see it in the list of processes: "
        "prefer ACTIVELABEL_TOKEN or --token-file.",
    )
    parser.add_argument(
        "--no-wait", action="store_true", help="Print the job and stop; do not wait for it to finish."
    )
    parser.add_argument("--json", action="store_true", help="Print the job as JSON.")


def open_client(args: argparse.Namespace) -> BatchClient:
    """The client of the server a command talks to, with the token it was given.

    Args:
        args: The arguments of the command (``server``, ``token``, ``token_file``).

    Returns:
        The client. The token comes from ``--token-file``, else ``--token`` (with a warning, it is visible
        in the process list), else ``ACTIVELABEL_TOKEN``. A warning says when a token goes to a server beyond
        this computer over plain ``http://``.

    Raises:
        BatchError: The token file cannot be read.
    """
    token = args.token
    if args.token_file:
        try:
            text = sys.stdin.read() if args.token_file == "-" else Path(args.token_file).read_text("utf-8")
        except OSError as exc:
            raise BatchError(f"cannot read the token file: {exc}") from exc
        token = text.strip() or None
    elif token:
        print(
            "warning: --token is visible in the process list; use ACTIVELABEL_TOKEN or --token-file",
            file=sys.stderr,
        )
    url = server_url(args.server)
    host = urlsplit(url).hostname or ""
    if token or os.environ.get(TOKEN_ENV):
        if url.lower().startswith("http://") and needs_token(host):
            print(
                f"warning: the access token goes unencrypted to {host}: use an https:// address",
                file=sys.stderr,
            )
    return BatchClient.connect(url, token)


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
        print(f"{job.get('id') or '#' + str(job.get('number'))} {job['status']}{result}")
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
    client = open_client(args)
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
    parser.add_argument("--force", action="store_true", help="Replace the file when it already exists.")
    _connection(parser)
    parser.set_defaults(handler=run_export)


def export_target(output: str | None, filename: object, force: bool) -> Path:
    """The file an export is saved to: ``--output``, else the server's file name in the current folder.

    Args:
        output: ``--output`` (None when not given).
        filename: The file name the server sent; used only without ``--output``.
        force: ``--force``: an existing file may be replaced.

    Returns:
        The path to write.

    Raises:
        BatchError: The server's name is not a plain file name (a path, ``..`` or a drive), or the file exists
            and ``--force`` was not given.
    """
    if output:
        target = Path(output)
    elif is_safe_name(filename):
        target = Path(str(filename))
    else:
        raise BatchError(f"the server named the file {filename!r}: not a plain file name, use --output")
    if target.exists() and not force:
        raise BatchError(f"{target} already exists: use --force to replace it or --output for another file")
    return target


def run_export(args: argparse.Namespace) -> int:
    """``activelabel export``: queue the export of a version, wait for it and save the zip.

    Args:
        args: The arguments (``project``, ``version``, ``format``, ``output``, ``force``, ...).

    Returns:
        The exit code (see :func:`report`).
    """
    client = open_client(args)
    project = client.project_id(args.project)
    number = client.version_number(project, args.version)
    body = {"format": args.format, "images": not args.labels_only}
    job = settle(client, client.call("POST", f"/projects/{project}/datasets/{number}/export", body), args)
    code = report(job, args)
    if code == 0 and not args.no_wait:
        target = export_target(args.output, job["result"]["filename"], args.force)
        client.download(f"/projects/{project}/datasets/{number}/export/{job['id']}", target)
        print(f"saved {target}", file=sys.stderr)
    return code


def add_preannotate(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    """Add ``activelabel preannotate``.

    Args:
        sub: The subcommands of the program.
    """
    parser = sub.add_parser(
        "preannotate",
        help="Pre-annotate the images of a project with a saved model",
        description="Queue a pre-annotation run with a saved model and wait for it. The suggestions "
        "wait for review in the interface; a label a person made is never changed.",
    )
    parser.add_argument("project", help="The number or the exact name of the project.")
    parser.add_argument("--model", type=int, required=True, help="The number of the saved model.")
    parser.add_argument("--task", type=int, help="Only the images of this task (default: every task).")
    parser.add_argument(
        "--scope",
        choices=("unlabeled", "unreviewed"),
        default="unlabeled",
        help="unlabeled: images without labels; unreviewed: also images whose labels are suggestions.",
    )
    parser.add_argument(
        "--confidence", type=float, help="The minimum confidence of a suggestion (default: the model's)."
    )
    parser.add_argument("--device", default="auto", help="auto, cpu, cuda:N or mps (default: auto).")
    _connection(parser)
    parser.set_defaults(handler=run_preannotate)


def run_preannotate(args: argparse.Namespace) -> int:
    """``activelabel preannotate``: queue a pre-annotation run and wait for it.

    Args:
        args: The arguments (``project``, ``model``, ``task``, ``scope``, ``confidence``, ``device``, ...).

    Returns:
        The exit code (see :func:`report`).
    """
    client = open_client(args)
    project = client.project_id(args.project)
    body: dict[str, Any] = {
        "model": args.model,
        "task": args.task,
        "scope": args.scope,
        "device": args.device,
    }
    if args.confidence is not None:
        body["options"] = {"confidence": args.confidence}
    run = client.call("POST", f"/projects/{project}/preannotations", body)
    if not args.no_wait:
        run = client.wait_preannotation(project, run["number"])
    return report(run, args)


def _param(text: str) -> tuple[str, Any]:
    """One ``--param name=value`` of ``train``.

    Args:
        text: ``name=value``; the value is read as JSON (``5``, ``0.01``, ``true``), else it is text.

    Returns:
        The name and the value.

    Raises:
        argparse.ArgumentTypeError: The text has no ``=``.
    """
    name, found, value = text.partition("=")
    if not name or not found:
        raise argparse.ArgumentTypeError(f"{text!r}: write name=value")
    try:
        return name, json.loads(value)
    except ValueError:
        return name, value


def add_train(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    """Add ``activelabel train``.

    Args:
        sub: The subcommands of the program.
    """
    parser = sub.add_parser(
        "train",
        help="Train a model on a dataset version",
        description="Queue a training run on a dataset version and wait for it. The model is saved from the "
        "interface, as for a run started there.",
    )
    parser.add_argument("project", help="The number or the exact name of the project.")
    parser.add_argument("version", help="The number of the dataset version, or latest.")
    parser.add_argument(
        "--model", required=True, help="The catalog id of the network (as in the new-run dialog)."
    )
    parser.add_argument(
        "--start",
        choices=("transfer", "finetune", "scratch"),
        default="transfer",
        help="Where the weights start from.",
    )
    parser.add_argument(
        "--param",
        action="append",
        default=[],
        type=_param,
        metavar="NAME=VALUE",
        help="A hyperparameter, such as epochs=30 or lr=0.001; repeat it for more.",
    )
    parser.add_argument("--device", default="auto", help="auto, cpu, cuda:N or mps (default: auto).")
    _connection(parser)
    parser.set_defaults(handler=run_train)


def run_train(args: argparse.Namespace) -> int:
    """``activelabel train``: queue a training run and wait for it.

    Args:
        args: The arguments (``project``, ``version``, ``model``, ``start``, ``param``, ``device``, ...).

    Returns:
        The exit code (see :func:`report`).
    """
    client = open_client(args)
    project = client.project_id(args.project)
    body = {
        "dataset": client.version_number(project, args.version),
        "model": args.model,
        "start": args.start,
        "params": dict(args.param),
        "device": args.device,
    }
    run = client.call("POST", f"/projects/{project}/runs", body)
    if not args.no_wait:
        run = client.wait_run(project, run["number"])
    return report(run, args)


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
