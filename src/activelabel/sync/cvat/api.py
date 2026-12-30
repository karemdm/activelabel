"""The REST calls to CVAT: timeouts, batches, polling and the reasons CVAT refuses a request."""

from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import Any

from activelabel.jobs.jobs import pause
from activelabel.sync.contract import ToolError
from activelabel.sync.cvat import http as cvat_http
from activelabel.sync.cvat.http import Http

log = logging.getLogger(__name__)
TIMEOUT = 60
UPLOAD_TIMEOUT = 600
DOWNLOAD_CHUNK = 1024 * 1024  # bytes read at a time when a backup is streamed to disk
BATCH = 100  # images per CVAT task created by ``add``
POLL_INTERVAL = 2.0  # seconds between checks of a task's data
MAX_POLLS = 300  # checks before giving up (about ten minutes)
ALL = 1_000_000  # "no limit" for paginated lists


def meta_selection(meta: dict[str, Any]) -> tuple[int, int, int]:
    """``(start, stop, step)`` of a video task from its meta (``start_frame``, ``stop_frame``, ``step=N``).

    Args:
        meta: The JSON of ``GET /api/tasks/{id}/data/meta``.

    Returns:
        The first video frame, the last video frame and the step between selected frames (at least 1).
    """
    start = int(meta.get("start_frame") or 0)
    filt = str(meta.get("frame_filter") or "")
    step = int(filt.split("=", 1)[1]) if filt.startswith("step=") and filt.split("=", 1)[1].isdigit() else 1
    step = max(1, step)
    last = start + (int(meta.get("size") or 1) - 1) * step
    return start, max(int(meta.get("stop_frame") or 0), last), step


def meta_frames(meta: dict[str, Any]) -> list[dict[str, Any]]:
    """One entry per frame of a task (``/data/meta``).

    For a task made from a video CVAT lists a single entry (the video) while the task has ``size``
    frames: every frame then gets that entry's size and a name ``<video stem>_frame_<index>.jpg``
    (index in the video, from ``start_frame`` and the ``step=N`` frame filter).

    Args:
        meta: The JSON of ``GET /api/tasks/{id}/data/meta``.

    Returns:
        One dict per frame, in order, with at least ``name``, ``width`` and ``height``.
    """
    frames = list(meta.get("frames") or [])
    size = int(meta.get("size") or len(frames))
    if len(frames) != 1 or size <= 1:
        return frames
    start, _, step = meta_selection(meta)
    stem = Path(str(frames[0].get("name") or "video")).stem
    return [{**frames[0], "name": f"{stem}_frame_{start + i * step:06d}.jpg"} for i in range(size)]


def task_pattern(name: str) -> str:
    """The name of a task with every run of digits replaced by ``#`` (``ds_round_3`` -> ``ds_round_#``).

    Args:
        name: The task name as CVAT has it.

    Returns:
        The name with each run of digits replaced by ``#``, or ``(no name)`` when nothing is left.
    """
    return re.sub(r"\d+", "#", name.strip()) or "(no name)"


def wait_between_checks(seconds: float) -> None:
    """Wait ``seconds`` between two checks of CVAT; a canceled job stops waiting at once.

    A function of its own so tests can replace it.

    Args:
        seconds: How long to wait, in seconds.

    Raises:
        Cancelled: the job running this wait was canceled (:func:`activelabel.jobs.jobs.pause`).
    """
    pause(seconds)


class Api(Http):
    """CVAT REST client: the read side of the importer plus writes, with readable errors."""

    def request(self, method: str, path: str, *, timeout: int = TIMEOUT, **kw: Any) -> Any:
        """Call the API and return the decoded JSON (None when the answer has no body).

        A task is only created inside a project (review in CVAT goes through the sync with the linked
        project): ``POST /api/tasks`` without ``project_id`` is refused before anything is sent.

        Args:
            method: The HTTP method (``GET``, ``POST``, ``PUT``, ``PATCH``, ``DELETE``).
            path: The path on the server, starting with ``/api/`` (it may carry a query string).
            timeout: Seconds to wait for the answer once connected (connecting has its own short limit,
                :func:`activelabel.sync.cvat.http.timeouts`).
            **kw: Extra arguments of the HTTP call (``params``, ``json``, ``data``, ``files``).

        Returns:
            The decoded JSON of the answer, or None when it has no body or the body is not JSON (a web page
            is refused, see below).

        Raises:
            ToolError: Creating a task without a project, no connection, a 401, 403, 429 or other
                error status of CVAT, or an HTML page where the API should answer (``cvat_not_api``).
            RemoteNotFound: CVAT answered 404.
        """
        if method.upper() == "POST" and path.split("?", 1)[0].rstrip("/") == "/api/tasks":
            if not (kw.get("json") or {}).get("project_id"):
                raise ToolError(
                    "Refusing to create a CVAT task outside a project: the task needs a project_id."
                )
        try:
            r = self._http.request(
                method, f"{self.url}{path}", auth=self._auth, timeout=cvat_http.timeouts(timeout), **kw
            )
        except Exception:  # noqa: BLE001 - network/timeouts: never echo the exception text
            raise cvat_http.unreachable(self.url) from None
        status = r.status_code
        where = path.split("?", 1)[0]
        if status == 401:
            raise cvat_http.login_failed(self.url)
        if status == 403:  # logged in, not allowed (plan limits, permissions)
            raise cvat_http.refused(_forbidden_reason(r))
        if status == 404:
            raise cvat_http.not_found(where)
        if status == 429:
            raise cvat_http.rate_limited()
        if status >= 400:
            # CVAT explains validation problems in the body (never contains the login)
            raise cvat_http.http_error(status, where, getattr(r, "text", "") or "")
        if not getattr(r, "content", b"x"):
            return None
        try:
            return r.json()
        except ValueError:
            if "html" in str((getattr(r, "headers", None) or {}).get("Content-Type", "")).lower():
                raise cvat_http.not_api(self.url) from None  # a web page or a login page, not the API
            return None

    def get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        """GET a JSON document.

        Args:
            path: The path on the server, starting with ``/api/``.
            params: Query parameters, if any.

        Returns:
            The decoded JSON of the answer (None when it has no body).
        """
        return self.request("GET", path, params=params)


def _forbidden_reason(r: Any) -> str:
    """What CVAT says in a 403: the ``detail`` / ``message`` of a JSON body as one sentence, else the text.

    Args:
        r: The HTTP response (anything with ``json()`` and ``text``).

    Returns:
        At most 300 characters on one line, ending in punctuation; empty when CVAT said nothing.
    """
    try:
        body = r.json()
    except Exception:  # noqa: BLE001 - not JSON (or a fake without a body)
        body = None
    found: Any = None
    if isinstance(body, dict):
        found = body.get("detail") or body.get("message")
    elif isinstance(body, list) and body:
        found = body
    if isinstance(found, (list, tuple)):
        found = " ".join(str(x) for x in found)
    if found:
        text = " ".join(str(found).split())[:300]
    else:
        text = " ".join((getattr(r, "text", "") or "").split())[:300]
    return text if not text or text.endswith((".", "!", "?")) else text + "."
