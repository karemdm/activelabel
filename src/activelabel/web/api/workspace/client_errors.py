"""HTTP API that writes the unhandled errors of the interface to the server log (#849).

The page sends what reaches ``window.onerror`` and ``unhandledrejection`` (``shell/client_errors.js``), so the
server log, and the diagnostics package made from it, also tell what failed in the browser.
"""

from __future__ import annotations

import logging
from typing import Literal

from fastapi import APIRouter, Response
from pydantic import Field

from activelabel.web.core.api_common import Body

router = APIRouter(prefix="/api")
LOG = logging.getLogger("activelabel.web.client")


class ClientError(Body):
    """Body of POST /client-errors: one unhandled error of the interface."""

    kind: Literal["error", "unhandledrejection"]
    message: str = Field(max_length=2000)
    source: str = Field(default="", max_length=500)
    line: int = Field(default=0, ge=0)
    column: int = Field(default=0, ge=0)
    stack: str = Field(default="", max_length=8000)
    page: str = Field(default="", max_length=500)


@router.post("/client-errors", status_code=204)
def client_error(body: ClientError) -> Response:
    """Write an unhandled error of the interface to the server log, as a warning.

    Args:
        body: The error the page caught.

    Returns:
        An empty answer (HTTP 204).
    """
    where = f"{body.source}:{body.line}:{body.column}" if body.source else "?"
    LOG.warning(
        "Interface %s on %s at %s: %s\n%s", body.kind, body.page or "?", where, body.message, body.stack
    )
    return Response(status_code=204)
