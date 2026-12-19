"""HTTP API of the diagnostics package (#849): ``GET /api/diagnostics`` answers the zip."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter
from starlette.responses import Response

from activelabel.web.core.api_common import STATE
from activelabel.web.core.features_report import features_report
from activelabel.web.core.state import AppState
from activelabel.workspace.diagnostics import DiagnosticsInput, build

router = APIRouter(prefix="/api")
#: Newest jobs put in the diagnostics package (the history keeps many more).
DIAGNOSTIC_JOBS = 1000


@router.get("/diagnostics")
def diagnostics(state: AppState = STATE) -> Response:
    """Make the diagnostics package of the workspace (see :mod:`activelabel.workspace.diagnostics`).

    Args:
        state: The shared state of the application.

    Returns:
        The zip, as a download named ``activelabel-diagnostics-<date>-<time>.zip``.
    """
    source = DiagnosticsInput(
        workspace=state.settings.workspace,
        features=features_report(state),
        jobs=state.job_records()[:DIAGNOSTIC_JOBS],
        projects=[(p.id, p.name, state.store.dir(p.id)) for p in state.store.list()],
    )
    name = f"activelabel-diagnostics-{datetime.now():%Y%m%d-%H%M%S}.zip"
    return Response(
        build(source),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{name}"'},
    )
