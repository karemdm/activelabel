"""Start an ActiveLabel server for manual or browser tests on a FiftyOne database of its own.

Usage (from the repository root)::

    python tests/helpers/isolated_server.py --port 8112 --workspace <scratch folder>

The server gets its own ``mongod`` (see :mod:`fiftyone_isolation`), a workspace of its own and FiftyOne
folders under that workspace, so it never attaches to the database service of the person's real
ActiveLabel. It refuses to start when the settings are not safe (:func:`fiftyone_isolation.problem`), and
stops the mongod when the server ends (Ctrl+C).
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

import fiftyone_isolation as isolation

#: ``src`` of the checkout this helper lives in, so a worktree serves its own code, not the main checkout's
#: (the editable install of the shared ``.venv`` points at the main checkout).
SOURCE = Path(__file__).resolve().parents[2] / "src"
REFUSED_PORTS = {8090, 8091}  # the person's own servers
#: Keyring service of a test server: a login saved there never replaces the person's own (``activelabel``).
KEYRING_SERVICE = "activelabel-test"


#: Per-user folders a server may write to, each pointed inside the workspace (``profile/<name>``): with a long
#: workspace path the training environment falls back to ``%LOCALAPPDATA%\activelabel``, and the download
#: caches default to the home folder, which would put test files in the person's real profile.
PROFILE_VARIABLES = ("LOCALAPPDATA", "APPDATA", "XDG_CACHE_HOME", "XDG_DATA_HOME", "TORCH_HOME", "HF_HOME")


def server_env(base: dict[str, str], workspace: Path, port: int) -> dict[str, str]:
    """The environment of the test server: its workspace, its own FiftyOne database and profile folders.

    Secrets go to the keyring service :data:`KEYRING_SERVICE`, never the person's own.
    A real training needs a short workspace path on Windows: its environment then lives in
    ``profile/localappdata`` under the workspace instead of the person's ``%LOCALAPPDATA%``.

    Args:
        base: The current environment.
        workspace: The workspace folder of this server (its FiftyOne and profile folders go under it).
        port: Port of the server's own mongod.

    Returns:
        A new environment (``base`` is not changed).
    """
    env = dict(base)
    env["ACTIVELABEL_WORKSPACE"] = str(workspace)
    env["ACTIVELABEL_KEYRING_SERVICE"] = KEYRING_SERVICE
    isolation.apply(env, workspace / "fiftyone", port)
    for name in PROFILE_VARIABLES:  # never the person's own: always under the workspace
        env[name] = str(workspace / "profile" / name.lower())
    return env


def main(argv: list[str]) -> int:
    """Start the database and the server; stop both when the server ends.

    Args:
        argv: Command-line arguments (``--port``, ``--workspace``, ``--lang``, ``--fake-workers``).

    Returns:
        The exit code (2 when the settings are refused).
    """
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--lang", default="pt")
    parser.add_argument(
        "--fake-workers",
        action="store_true",
        help="Train, embed and predict with the small stand-in workers of the tests (no torch, no weights).",
    )
    args = parser.parse_args(argv)
    if args.port in REFUSED_PORTS:
        print(f"Port {args.port} belongs to the person's own server: choose another.", file=sys.stderr)
        return 2
    workspace = args.workspace.resolve()
    database = isolation.OwnDatabase(workspace / "fiftyone", isolation.free_port())
    env = server_env(dict(os.environ), workspace, database.port)
    env["ACTIVELABEL_LANG"] = args.lang
    env["PYTHONPATH"] = os.pathsep.join(filter(None, [str(SOURCE), env.get("PYTHONPATH", "")]))
    found = isolation.problem(env, database.uri, ci=False)
    if found:
        print(f"Refused: {found}", file=sys.stderr)
        return 2
    database.start()
    try:
        command = [sys.executable, "-m", "activelabel.cli", "serve", "--port", str(args.port)]
        if args.fake_workers:
            fake = Path(__file__).with_name("e2e_cli.py")
            command = [sys.executable, str(fake), "serve", "--port", str(args.port)]
        return subprocess.call(command, env=env)
    except KeyboardInterrupt:
        return 0
    finally:
        database.stop()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
