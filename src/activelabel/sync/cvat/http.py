"""The CVAT REST client shared by the import and the sync, and the readable errors of CVAT's answers.

:class:`Http` reads the API with basic auth; every failure becomes a :class:`ToolError` with a code the
interface translates. Nothing about a network error is repeated in a message: it may hold secrets.
"""

from __future__ import annotations

from typing import Any

import requests

from activelabel.sync.contract import ToolError, ToolNotFound, ToolSettings

TIMEOUT = 30
CONNECT_TIMEOUT = 5  # seconds to open the connection: a wrong address or port fails fast (#3936)
PAGE = 100


def timeouts(read: float) -> tuple[float, float]:
    """The ``(connect, read)`` timeouts of a call to CVAT.

    Opening the connection gets :data:`CONNECT_TIMEOUT`: a server that does not answer (a wrong port, a
    host that drops the packets) is reported in a few seconds. Reading the answer keeps the long timeout
    a slow CVAT may need.

    Args:
        read: Seconds to wait for the answer once connected.

    Returns:
        The pair given to ``requests`` as ``timeout``.
    """
    return CONNECT_TIMEOUT, read


class RemoteNotFound(ToolNotFound):
    """The remote project or task does not exist (HTTP 404 in the API)."""


def _reason(text: str) -> str:
    """What CVAT said, on one line and at most 300 characters; nothing when it said nothing useful.

    Args:
        text: The body of the answer.

    Returns:
        The text, or an empty text when it is blank or an empty JSON document.
    """
    one = " ".join(text.split())[:300]
    return "" if one in ("{}", "[]", "null") else one


def unreachable(url: str) -> ToolError:
    """The server cannot be reached (nothing about the network error is repeated: it may hold secrets).

    Args:
        url: Address of the server.

    Returns:
        The error, code ``cvat_unreachable``.
    """
    return ToolError(
        f"Cannot reach CVAT at {url}: check the address and your network.", "cvat_unreachable", url=url
    )


def not_api(url: str) -> ToolError:
    """The address answered, but not as the CVAT API (a web page, a login page of a proxy).

    Args:
        url: Address of the server.

    Returns:
        The error, code ``cvat_not_api``.
    """
    return ToolError(f"{url} did not answer as the CVAT API: check the address.", "cvat_not_api", url=url)


def login_failed(url: str) -> ToolError:
    """CVAT refused the login.

    Args:
        url: Address of the server.

    Returns:
        The error, code ``cvat_login_failed``.
    """
    return ToolError(
        f"CVAT login failed at {url}: check the username and password.", "cvat_login_failed", url=url
    )


def forbidden_reason(r: Any) -> str:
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


def refused(reason: str) -> ToolError:
    """CVAT knows the login but does not allow the request (permissions, plan limits).

    Args:
        reason: What CVAT said (may be empty).

    Returns:
        The error: code ``cvat_plan_limit`` when the reason speaks of the plan, else ``cvat_refused``.
    """
    said = _reason(reason)
    suffix = f" CVAT says: {said}" if said else ""
    if "maximum number of" in said.lower() or "upgrade" in said.lower():
        return ToolError(f"CVAT plan limit reached.{suffix}", "cvat_plan_limit")
    return ToolError(f"CVAT refused the request.{suffix}", "cvat_refused")


def rate_limited() -> ToolError:
    """CVAT asked to slow down.

    Returns:
        The error, code ``cvat_rate_limited``.
    """
    return ToolError(
        "CVAT asked to slow down (too many requests): wait a minute and try again.", "cvat_rate_limited"
    )


def http_error(status: int, where: str, reason: str = "") -> ToolError:
    """Any other failure status of CVAT (the API path stays in the English text only).

    Args:
        status: The HTTP status.
        where: The API path that was called.
        reason: The body of the answer (may be empty).

    Returns:
        The error, code ``cvat_error`` with the status as ``http``.
    """
    said = _reason(reason)
    suffix = f" CVAT says: {said}" if said else ""
    return ToolError(f"CVAT error {status} on {where}.{suffix}", "cvat_error", http=status)


def not_found(where: str) -> RemoteNotFound:
    """CVAT answered 404.

    Args:
        where: The API path that was called.

    Returns:
        The error, code ``cvat_not_found``.
    """
    return RemoteNotFound(
        f"CVAT answered 'not found' for {where}: it may have been deleted.", "cvat_not_found"
    )


class Http:
    """Minimal CVAT REST client (basic auth). Failures become readable :class:`ToolError` messages."""

    def __init__(self, settings: ToolSettings) -> None:
        """Prepare a session against the CVAT server.

        Args:
            settings: Server address, username and password of CVAT.

        Raises:
            ToolError: the address, username or password is missing, or the address is not http(s).
        """
        if not settings.url or not settings.username or not settings.secret:
            raise ToolError(
                "CVAT needs the server address, the username and the password.", "cvat_config_missing"
            )
        self.url = settings.url.strip().rstrip("/")
        if not self.url.startswith(("http://", "https://")):
            raise ToolError(
                "CVAT address must start with http:// or https:// (e.g. https://app.cvat.ai).",
                "cvat_url_invalid",
            )
        self._http = requests.Session()
        self._auth = (settings.username, settings.secret)

    def get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        """GET a JSON document of the API.

        Args:
            path: Path of the endpoint, starting with ``/api``.
            params: Query parameters, or None.

        Returns:
            The decoded JSON body.

        Raises:
            RemoteNotFound: CVAT answered 404.
            ToolError: the server is unreachable, the login is refused, the account may not read it, CVAT
                is rate limiting or failing, or the answer is not JSON.
        """
        try:
            r = self._http.get(f"{self.url}{path}", params=params, auth=self._auth, timeout=timeouts(TIMEOUT))
        except requests.RequestException:
            raise unreachable(self.url) from None
        if r.status_code == 401:
            raise login_failed(self.url)
        if r.status_code == 403:  # logged in, not allowed (permissions, plan limits)
            raise refused(forbidden_reason(r))
        if r.status_code == 404:
            raise not_found(path)
        if r.status_code == 429:
            raise rate_limited()
        if r.status_code >= 400:
            raise http_error(r.status_code, path)
        try:
            return r.json()
        except ValueError:  # e.g. the address of a web page that is not CVAT
            raise not_api(self.url) from None

    def paged(self, path: str, params: dict[str, Any], limit: int) -> list[dict[str, Any]]:
        """Items of a paginated list, up to ``limit``.

        Args:
            path: Path of the list endpoint.
            params: Query parameters (the page is added).
            limit: Most items to return.

        Returns:
            The items of the pages read, at most ``limit``.
        """
        out: list[dict[str, Any]] = []
        page = 1
        while len(out) < limit:
            data = self.get(path, {**params, "page_size": PAGE, "page": page})
            if isinstance(data, list):
                return data[:limit]
            if not isinstance(data, dict):  # an answer that is not a page of the API
                raise not_api(self.url)
            results = list(data.get("results") or [])
            out += results
            if not results or not data.get("next"):
                break
            page += 1
        return out[:limit]

    def label_names(self, item: dict[str, Any], param: str) -> list[str]:
        """Label names of a project/task (inline list, or fetched through ``/api/labels``).

        Args:
            item: The project or task as CVAT returns it.
            param: Filter of ``/api/labels`` that selects it (``project_id`` or ``task_id``).

        Returns:
            The distinct top-level label names, in order (empty when they cannot be read).
        """
        labels = item.get("labels")
        try:
            if not isinstance(labels, list):
                labels = self.paged("/api/labels", {param: item["id"]}, 200)
        except ToolError:
            return []
        names = [
            str(x["name"]) for x in labels if isinstance(x, dict) and x.get("name") and not x.get("parent_id")
        ]
        return list(dict.fromkeys(names))
