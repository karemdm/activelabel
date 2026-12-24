"""The diagnostics package: one zip with what helps to understand a problem, without secrets (#849).

It holds the server log (:mod:`activelabel.core.server_log`), the versions and installed parts,
``format.json``, ``queue.json``, the jobs of this run of the server, the integrity check of every project
(:func:`activelabel.workspace.integrity.check_project`), the ``ACTIVELABEL_*`` and ``FIFTYONE_*`` variables,
and from the training environment its ``install.log``, ``env.json``, ``pip freeze`` and device data.

The keyring is never read and ``tools.json`` is left out. Every text goes through :func:`scrub` before it is
written: the user's home folder becomes ``~``, the user and password of an address become ``***``, and so
does the value after a name with KEY, TOKEN, SECRET, PASSWORD or AUTHORIZATION in it (a variable, a JSON
field, a ``name=value``).
"""

from __future__ import annotations

import ctypes
import io
import json
import os
import platform
import re
import sys
import zipfile
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from activelabel import __version__
from activelabel.core.server_log import LOG_DIR
from activelabel.core.storage import TRAINING_DIR
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.environment.shell import capture
from activelabel.workspace.integrity import check_project
from activelabel.workspace.migrations import WORKSPACE_FILE

MASK = "***"
#: Parts of a name whose value is a secret.
SECRET_WORDS = ("KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "AUTHORIZATION", "CREDENTIAL")
#: Prefixes of the environment variables written to the package (the secret ones masked).
VARIABLE_PREFIXES = ("ACTIVELABEL_", "FIFTYONE_")
_SECRET = "|".join(word.lower() for word in SECRET_WORDS)
#: ``"name": "value"``, ``name=value`` and ``name: value`` where the name holds a secret word.
_NAMED_VALUE = re.compile(
    rf"""(?ix)
    (["']?[\w.-]*(?:{_SECRET})[\w.-]*["']?\s*[:=]\s*)   # the name and its separator
    (?!\*\*\*)(?:"[^"]*"|'[^']*'|[^\s,;}}\]]+)          # the value, quoted or not
    """
)
#: The user (and password) of an address: ``https://user:pass@host``.
_USERINFO = re.compile(r"(?i)\b([a-z][a-z0-9+.-]*://)[^/\s@\"']+@")
#: ``Bearer abc``, ``Basic abc``, ``Token abc``.
_SCHEME = re.compile(r"(?i)\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}")
#: A token by its well-known shape, wherever it stands in a text (Hugging Face, GitHub, GitLab, Slack, AWS).
_LOOSE_TOKEN = re.compile(
    r"\b(?:hf_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}"
    r"|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{30,}|sk-[A-Za-z0-9_-]{20,})"
)


def is_secret_name(name: str) -> bool:
    """Whether a variable or field name says its value is a secret.

    Args:
        name: The name.

    Returns:
        ``True`` when it contains a word of :data:`SECRET_WORDS` (any case).
    """
    upper = name.upper()
    return any(word in upper for word in SECRET_WORDS)


def short_path(path: Path) -> str | None:
    """The Windows short (8.3) spelling of a folder, as in ``C:/Users/NAME~1`` (with backslashes).

    Temporary folders are often written in this form, which holds the user name too.

    Args:
        path: The folder.

    Returns:
        The short spelling, or None outside Windows, when the folder has none or it cannot be read.
    """
    if sys.platform != "win32":
        return None
    buffer = ctypes.create_unicode_buffer(1024)
    size = ctypes.windll.kernel32.GetShortPathNameW(str(path), buffer, len(buffer))
    if not 0 < size < len(buffer) or buffer.value == str(path):
        return None
    return buffer.value


def _home_forms(home: Path) -> list[str]:
    """The spellings of the home folder that may appear in a text, longest first.

    Args:
        home: The home folder.

    Returns:
        The path as written by the system and in its Windows short form, each also with forward slashes and
        JSON-escaped (doubled backslashes).
    """
    spellings = [str(home)]
    short = short_path(home)
    if short:
        spellings.append(short)
    forms: set[str] = set()
    for plain in spellings:
        forms |= {plain, plain.replace("\\", "/"), plain.replace("\\", "\\\\")}
    return sorted((f for f in forms if len(f) > 1), key=len, reverse=True)


def scrub(text: str, home: Path | None = None) -> str:
    """Remove the secrets and the home folder from a text.

    Args:
        text: The text.
        home: The home folder to replace by ``~``; None uses the user's.

    Returns:
        The text with the home folder as ``~`` and every secret as ``***``.
    """
    for form in _home_forms(home or Path.home()):
        text = re.sub(re.escape(form), "~", text, flags=re.IGNORECASE if os.name == "nt" else 0)
    text = _USERINFO.sub(rf"\1{MASK}@", text)
    text = _SCHEME.sub(rf"\1 {MASK}", text)
    text = _LOOSE_TOKEN.sub(MASK, text)
    return _NAMED_VALUE.sub(lambda m: m.group(1) + (f'"{MASK}"' if m.group(0)[-1:] == '"' else MASK), text)


def environment_variables(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    """The variables of ActiveLabel and FiftyOne, the secret ones masked.

    Args:
        environ: The environment; None reads ``os.environ``.

    Returns:
        ``{name: value}`` of the variables starting with :data:`VARIABLE_PREFIXES`, sorted by name; the value
        of a name with a secret word is ``***``.
    """
    source = os.environ if environ is None else environ
    return {
        name: MASK if is_secret_name(name) else value
        for name, value in sorted(source.items())
        if name.upper().startswith(VARIABLE_PREFIXES)
    }


@dataclass
class DiagnosticsInput:
    """What the package is made of, besides the files of the workspace.

    Attributes:
        workspace: Folder of the app's data.
        features: The installed parts (the answer of ``GET /api/features``).
        jobs: The jobs of this run of the server, as dicts.
        projects: ``(id, name, folder)`` of every project, for the integrity check.
        environ: The environment variables; None reads ``os.environ``.
        home: The home folder replaced by ``~``; None uses the user's.
    """

    workspace: Path
    features: dict[str, Any] = field(default_factory=dict)
    jobs: list[dict[str, Any]] = field(default_factory=list)
    projects: Iterable[tuple[int, str, Path]] = ()
    environ: Mapping[str, str] | None = None
    home: Path | None = None


def _integrity(projects: Iterable[tuple[int, str, Path]]) -> list[dict[str, Any]]:
    """The integrity check of every project; a project that cannot be checked says why.

    Args:
        projects: ``(id, name, folder)`` of the projects.

    Returns:
        One ``{id, name, report}`` (or ``{id, name, error}``) per project.
    """
    reports = []
    for project_id, name, folder in projects:
        try:
            reports.append({"id": project_id, "name": name, "report": check_project(folder).as_dict()})
        except Exception as exc:  # noqa: BLE001 - one damaged project must not stop the package
            reports.append({"id": project_id, "name": name, "error": f"{type(exc).__name__}: {exc}"})
    return reports


def _training(env: TrainingEnvironment) -> dict[str, str]:
    """The texts of the training environment: ``pip freeze`` and the device data (empty without it).

    Args:
        env: The training environment of the workspace.

    Returns:
        ``{member name: text}`` for ``training/pip-freeze.txt`` and ``training/device_info.json``.
    """
    if not env.exists():
        return {}
    code, freeze = capture([str(env.python()), "-m", "pip", "freeze"], timeout=120)
    return {
        "training/pip-freeze.txt": freeze if code == 0 else f"pip freeze failed (exit code {code})\n",
        "training/device_info.json": json.dumps(env.device_info(), indent=2),
    }


def _workspace_files(workspace: Path) -> dict[str, Path]:
    """The files of the workspace copied to the package, by member name.

    Args:
        workspace: Folder of the app's data.

    Returns:
        The log files, ``format.json``, ``queue.json`` and the install log and record of the training
        environment that exist.
    """
    files = {name: workspace / name for name in (WORKSPACE_FILE, "queue.json")}
    logs = workspace / LOG_DIR
    if logs.is_dir():
        files.update({f"{LOG_DIR}/{p.name}": p for p in sorted(logs.iterdir()) if p.is_file()})
    training = workspace / TRAINING_DIR
    for name in ("install.log", "install.log.1", "env.json"):
        files[f"training/{name}"] = training / name
    return {member: path for member, path in files.items() if path.is_file()}


def build(source: DiagnosticsInput, now: datetime | None = None) -> bytes:
    """Make the diagnostics package.

    Args:
        source: What goes in it.
        now: The time written in ``summary.json``; None uses the current time.

    Returns:
        The bytes of the zip. Every member is text, scrubbed by :func:`scrub`.
    """
    home = source.home or Path.home()
    summary = {
        "created": (now or datetime.now(UTC)).isoformat(timespec="seconds"),
        "activelabel": __version__,
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "workspace": str(source.workspace),
        "features": source.features,
    }
    texts: dict[str, str] = {
        "summary.json": json.dumps(summary, indent=2),
        "environment.json": json.dumps(environment_variables(source.environ), indent=2),
        "jobs.json": json.dumps(source.jobs, indent=2, default=str),
        "integrity.json": json.dumps(_integrity(source.projects), indent=2),
    }
    for member, path in _workspace_files(source.workspace).items():
        texts[member] = path.read_text(encoding="utf-8", errors="replace")
    texts.update(_training(TrainingEnvironment(source.workspace)))
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as package:
        for member, text in texts.items():
            package.writestr(member, scrub(text, home))
    return buffer.getvalue()
