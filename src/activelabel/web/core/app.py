"""The web application: pages, API and static files."""

from __future__ import annotations

import asyncio
import mimetypes
import os
import threading
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path, PurePath
from urllib.parse import parse_qs

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.responses import Response
from starlette.types import Scope

from activelabel import __version__
from activelabel.annotations import cleanup_staging
from activelabel.core import server_log
from activelabel.core.config import Settings
from activelabel.curation.text_search.warm import TEXT_HELPERS
from activelabel.exporting.version import clear_exports
from activelabel.fiftyone_bridge import database as fiftyone_database
from activelabel.images import list_index
from activelabel.training.inference.sam_helper import HELPERS
from activelabel.training.runs import auto_resume
from activelabel.web.api.curation import active_learning as active_learning_api
from activelabel.web.api.curation import curation as curation_api
from activelabel.web.api.curation import fiftyone_runs as fiftyone_runs_api
from activelabel.web.api.curation import label_check as label_check_api
from activelabel.web.api.curation import map_groups as map_groups_api
from activelabel.web.api.curation import scope_actions as scope_actions_api
from activelabel.web.api.curation import similarity as similarity_api
from activelabel.web.api.curation import text_search as text_search_api
from activelabel.web.api.curation import uniqueness as uniqueness_api
from activelabel.web.api.curation import video as video_curation_api
from activelabel.web.api.data import annotate as annotate_api
from activelabel.web.api.data import annotate_tools as annotate_tools_api
from activelabel.web.api.data import annotations as annotations_api
from activelabel.web.api.data import datasets as datasets_api
from activelabel.web.api.data import fiftyone as fiftyone_api
from activelabel.web.api.data import image_list as image_list_api
from activelabel.web.api.data import images as images_api
from activelabel.web.api.data import importing as import_api
from activelabel.web.api.data import labels as labels_api
from activelabel.web.api.data import package as package_api
from activelabel.web.api.data import sync as sync_api
from activelabel.web.api.data import values as values_api
from activelabel.web.api.data import video as video_api
from activelabel.web.api.model import augment_preview as augment_preview_api
from activelabel.web.api.model import auto_resume as auto_resume_api
from activelabel.web.api.model import batch_predict as batch_predict_api
from activelabel.web.api.model import box_masks as box_masks_api
from activelabel.web.api.model import evaluation as evaluation_api
from activelabel.web.api.model import gradcam as gradcam_api
from activelabel.web.api.model import models as models_api
from activelabel.web.api.model import preannotate as preannotate_api
from activelabel.web.api.model import run_detail as run_detail_api
from activelabel.web.api.model import sam_click as sam_click_api
from activelabel.web.api.model import training as training_api
from activelabel.web.api.model import training_catalog as training_catalog_api
from activelabel.web.api.model import weights_cache as weights_cache_api
from activelabel.web.api.workspace import app_storage as app_storage_api
from activelabel.web.api.workspace import backups as backups_api
from activelabel.web.api.workspace import client_errors as client_errors_api
from activelabel.web.api.workspace import diagnostics as diagnostics_api
from activelabel.web.api.workspace import example as example_api
from activelabel.web.api.workspace import features as features_api
from activelabel.web.api.workspace import history as history_api
from activelabel.web.api.workspace import integrity as integrity_api
from activelabel.web.api.workspace import job_limit as job_limit_api
from activelabel.web.api.workspace import jobs as jobs_api
from activelabel.web.api.workspace import project_templates as project_templates_api
from activelabel.web.api.workspace import projects as projects_api
from activelabel.web.api.workspace import queue as queue_api
from activelabel.web.api.workspace import storage as storage_api
from activelabel.web.api.workspace import tasks as tasks_api
from activelabel.web.api.workspace import trash as trash_api
from activelabel.web.core import features_report, pages
from activelabel.web.core.access import TokenGate
from activelabel.web.core.body_limit import MB, BodyLimit, upload_folders
from activelabel.web.core.compress import Compress
from activelabel.web.core.errors import install_error_handlers
from activelabel.web.core.guard import LocalOnly
from activelabel.web.core.headers import SecurityHeaders
from activelabel.web.core.pages import CACHE_FOREVER
from activelabel.web.core.state import AppState
from activelabel.web.core.touch import TouchProject
from activelabel.workspace.migrations import migrate
from activelabel.workspace.package_import import clear_imports

STATIC_DIR = Path(__file__).parents[1] / "static"

# Windows may map ".js" to "text/plain" in its registry: browsers refuse a module script served that way.
mimetypes.add_type("text/javascript", ".js")


class RevalidatedStaticFiles(StaticFiles):
    """Static files: cached for a year when the address carries the version (``?v=``), else revalidated.

    The page links its style sheets with the version of the static files in the address (``?v=<hash>``, see
    :func:`~activelabel.web.core.pages.asset_version`); the hash changes when a file does, so those answers
    are ``immutable`` and a reload makes no request for them (#2109). Without it
    the answer must be revalidated (``Cache-Control: no-cache``; a 304 when unchanged).
    """

    def file_response(
        self,
        full_path: str | os.PathLike[str],
        stat_result: os.stat_result,
        scope: Scope,
        status_code: int = 200,
    ) -> Response:
        """Answer with the file, or with "not modified", and its cache header.

        Args:
            full_path: Path of the file on disk.
            stat_result: The file's ``os.stat`` result.
            scope: The ASGI scope of the request.
            status_code: Status of a full answer.

        Returns:
            The response of :class:`StaticFiles` with ``Cache-Control`` ``immutable`` for a versioned address,
            ``no-cache`` for any other.
        """
        response = super().file_response(full_path, stat_result, scope, status_code)
        versioned = "v" in parse_qs(scope.get("query_string", b"").decode("latin-1"))
        response.headers["Cache-Control"] = CACHE_FOREVER if versioned else "no-cache"
        return response


class VersionedStaticFiles(StaticFiles):
    """The modules of the pages under ``/static/v/<version>/`` (``pages.js_modules``), kept for a year.

    The version part only names a state of the files: the file served is the current one. A changed file has
    a new version and so a new address, so the browser never needs to ask again for an address it has.
    """

    def get_path(self, scope: Scope) -> str:
        """The path of the file asked for, without its version part.

        Args:
            scope: The ASGI scope of the request.

        Returns:
            The path under the static folder (empty when the address has nothing after the version).
        """
        parts = PurePath(super().get_path(scope)).parts
        return str(PurePath(*parts[1:])) if len(parts) > 1 else ""

    def file_response(
        self,
        full_path: str | os.PathLike[str],
        stat_result: os.stat_result,
        scope: Scope,
        status_code: int = 200,
    ) -> Response:
        """Answer with the file and a cache header of one year.

        Args:
            full_path: Path of the file on disk.
            stat_result: The file's ``os.stat`` result.
            scope: The ASGI scope of the request.
            status_code: Status of a full answer.

        Returns:
            The response of :class:`StaticFiles` with ``Cache-Control: public, max-age=31536000, immutable``.
        """
        response = super().file_response(full_path, stat_result, scope, status_code)
        response.headers["Cache-Control"] = CACHE_FOREVER
        return response


@asynccontextmanager
async def lifespan(state: AppState, app: FastAPI) -> AsyncIterator[None]:
    """Start-up and shutdown, with the server log (:mod:`activelabel.core.server_log`) open the whole time.

    Args:
        state: The shared state of the application.
        app: The application (unused; FastAPI passes it).

    Yields:
        Once, while the server is running.
    """
    log = server_log.install(state.settings.workspace)  # <workspace>/logs/activelabel.log (#849)
    try:
        async with _running(state):
            yield
    finally:
        server_log.uninstall(log)


@asynccontextmanager
async def _running(state: AppState) -> AsyncIterator[None]:
    """The start-up and shutdown work of :func:`lifespan`, between opening and closing the log.

    Args:
        state: The shared state of the application.

    Yields:
        Once, while the server is running.
    """
    migrate(state.settings.workspace)  # nothing is written when the data needs no change
    state.runner.recover(
        {
            "analyze": partial(curation_api.restore_analyze, state),
            "video_task": partial(video_api.restore_video_task, state),
            "batch_prediction": partial(batch_predict_api.restore_batch, state),
            "evaluation": partial(evaluation_api.restore_evaluation, state),
            "similarity": partial(similarity_api.restore_similarity, state),
        },
        auto=auto_resume.enabled(state.settings.workspace),  # work a restart cut goes on by itself (#3436)
    )
    for project in state.store.list():  # staged annotation files nobody applied or discarded
        cleanup_staging(state.store.dir(project.id))
    state.store.purge_trash()  # projects whose deletion Windows could not finish
    trash_api.retry_pending_drops(state)  # FiftyOne datasets of deleted projects a failed drop left (#3647)
    clear_exports(state.settings.workspace)  # zips of exports a previous server left behind
    clear_imports(state.settings.workspace)  # and the unpacking of a project import that was cut short
    threading.Thread(target=features_report.warm_up, args=(state.settings.workspace,), daemon=True).start()
    list_index.install()  # the index of the image list follows every save from now on (#3646)
    for project in state.store.list():  # and is made again where the files changed while the server was off
        list_index.open_fresh(state.store.dir(project.id))
    await asyncio.to_thread(pages.warm_up)  # hashing the static files takes seconds: not in the first request
    yield
    HELPERS.close()  # the warm workers of click-to-segment
    TEXT_HELPERS.close()  # and of the texts of the text search
    state.jobs.shutdown()
    state.runner.shutdown()
    fiftyone_database.close()  # the mongod this server started ends with it
    list_index.uninstall()


def create_app(
    settings: Settings | None = None, state: AppState | None = None, access_token: str | None = None
) -> FastAPI:
    """Build the application (``state`` is injectable for tests).

    Args:
        settings: The settings to build the state from (read from the environment when omitted).
        state: A ready state, used as is (``settings`` is then ignored).
        access_token: The token asked of requests from other machines (``serve`` on a non-loopback address,
            :class:`~activelabel.web.core.access.TokenGate`); None: no token.

    Returns:
        The FastAPI application with every router, the error handlers, the static files and the check that
        only this server's own pages (or a local script) call it
        (:class:`~activelabel.web.core.guard.LocalOnly`).
    """
    state = state or AppState(settings or Settings.from_env())
    app = FastAPI(title="activelabel", version=__version__, lifespan=partial(lifespan, state))
    app.state.activelabel = state
    app.state.settings = state.settings
    install_error_handlers(app)
    app.add_middleware(TouchProject, state=state)  # moves the project's `updated` after a change
    app.add_middleware(  # innermost: the token and the Host/Origin checks answer before the size
        BodyLimit,
        max_bytes=state.settings.max_upload_mb * MB,
        folders=upload_folders(state.settings.workspace),
    )
    if access_token:
        app.add_middleware(TokenGate, token=access_token)  # inside the Host and Origin checks
    app.add_middleware(LocalOnly, allowed_hosts=state.settings.allowed_hosts)
    app.add_middleware(SecurityHeaders)  # also on the answers of the checks above
    app.add_middleware(Compress)  # outermost: it compresses what every layer above answered (#2109)
    app.add_exception_handler(StarletteHTTPException, pages.unknown_address)
    app.include_router(example_api.router)
    app.include_router(projects_api.router)
    app.include_router(trash_api.router)
    app.include_router(images_api.router)
    app.include_router(image_list_api.router)
    app.include_router(integrity_api.router)
    app.include_router(jobs_api.router)
    app.include_router(annotations_api.router)
    app.include_router(curation_api.router)
    app.include_router(fiftyone_api.router)
    app.include_router(annotate_api.router)
    app.include_router(annotate_tools_api.router)
    app.include_router(backups_api.router)
    app.include_router(datasets_api.router)
    app.include_router(import_api.router)
    app.include_router(labels_api.router)
    app.include_router(sync_api.router)
    app.include_router(tasks_api.router)
    app.include_router(training_api.router)
    app.include_router(training_catalog_api.router)
    app.include_router(run_detail_api.router)
    app.include_router(models_api.router)
    app.include_router(package_api.router)
    app.include_router(evaluation_api.router)
    app.include_router(preannotate_api.router)
    app.include_router(augment_preview_api.router)
    app.include_router(batch_predict_api.router)
    app.include_router(gradcam_api.router)
    app.include_router(box_masks_api.router)
    app.include_router(sam_click_api.router)
    app.include_router(active_learning_api.router)
    app.include_router(similarity_api.router)
    app.include_router(map_groups_api.router)
    app.include_router(scope_actions_api.router)
    app.include_router(label_check_api.router)
    app.include_router(fiftyone_runs_api.router)
    app.include_router(uniqueness_api.router)
    app.include_router(text_search_api.router)
    app.include_router(values_api.router)
    app.include_router(video_api.router)
    app.include_router(video_curation_api.router)
    app.include_router(queue_api.router)
    app.include_router(history_api.router)
    app.include_router(features_api.router)
    app.include_router(weights_cache_api.router)
    app.include_router(auto_resume_api.router)
    app.include_router(job_limit_api.router)
    app.include_router(storage_api.router)
    app.include_router(app_storage_api.router)
    app.include_router(project_templates_api.router)
    app.include_router(client_errors_api.router)
    app.include_router(diagnostics_api.router)
    app.include_router(pages.router)
    # the versioned address goes first: ``/static`` would take it as a file named ``v/...``
    app.mount(pages.VERSIONED_PREFIX, VersionedStaticFiles(directory=STATIC_DIR), name="versioned")
    app.mount("/static", RevalidatedStaticFiles(directory=STATIC_DIR), name="static")
    return app
