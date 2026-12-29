"""HTTP API of the training catalog: the models, the augmentations, the environment and the licenses."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends

from activelabel.training.catalog import augmentations
from activelabel.training.catalog.registry import get_model, models_for
from activelabel.training.catalog.types import COMMON_PARAMS, METRICS, PROJECT_TYPES
from activelabel.training.catalog.yolo import DEFAULT_ARCH, device_size
from activelabel.training.environment import devices
from activelabel.training.environment.licences import LICENCES, LicenceStore, licence_of_model
from activelabel.training.environment.packages import torch_build_mismatch
from activelabel.training.environment.processes import EXTRA_PACKAGES
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.runs.config import MAX_GRID, WARN_GRID
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError
from activelabel.web.core.features_report import installed_packages, machine_gpus
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.projects import SEGMENTATION_MODES

router = APIRouter(prefix="/api")
STATE = Depends(get_state)

#: The models each project type recommends to start with (#3554): light and quick on a CPU, in the order
#: they are tried (the screen takes the first one whose family is not waiting for a license). A semantic
#: segmentation project starts with the semantic one; an instance project with the instance one.
RECOMMENDED: dict[str, tuple[str, ...]] = {
    "classification": ("mobilenet_v3_small",),
    "detection": ("ssdlite320_mobilenet_v3_large", "yolo26n"),
    "segmentation": ("yolo26n-seg", "lraspp_mobilenet_v3_large"),
    "keypoints": ("yolo26n-pose", "keypointrcnn_resnet50_fpn"),
    "regression": ("reg_mobilenet_v3_small",),
}
SEMANTIC_RECOMMENDED = ("lraspp_mobilenet_v3_large",)


def _recommended(type: str | None, segmentation_mode: str | None, models: list[Any]) -> list[str]:  # noqa: A002
    """The ids of the recommended models of a project type that the catalog offers, best first.

    Args:
        type: The project type (``None`` for all types: nothing is recommended).
        segmentation_mode: ``semantic`` recommends the semantic model of a segmentation project.
        models: The models the type offers.

    Returns:
        The ids, possibly empty.
    """
    wanted = (
        SEMANTIC_RECOMMENDED
        if type == "segmentation" and segmentation_mode == "semantic"
        else RECOMMENDED.get(type or "", ())
    )
    offered = {m.id for m in models}
    return [i for i in wanted if i in offered]


def _check_type(type: str | None) -> None:  # noqa: A002 - named like the query parameter
    """Refuse a project type the catalogs do not know.

    Args:
        type: The ``type`` query parameter (``None`` asks for every type).

    Raises:
        ApiError: 400 ``type_invalid`` for a type that is not one of the project types.
    """
    if type is not None and type not in PROJECT_TYPES:
        raise ApiError(
            400,
            "type_invalid",
            f"The type must be one of: {', '.join(PROJECT_TYPES)}.",
            choices=list(PROJECT_TYPES),
        )


@router.get("/training/catalog")
def catalog(
    type: str | None = None,  # noqa: A002 - the query parameter is named type
    segmentation_mode: str | None = None,
    brief: bool = False,
) -> dict[str, Any]:
    """Models (with their hyperparameter specs) a project type offers; all without ``type``.

    Args:
        type: Project type to list the models of (all when omitted).
        segmentation_mode: ``semantic`` leaves out the instance models of the ``segmentation`` type (a
            semantic project cannot train them); ``instance`` or none lists them all.
        brief: Only ``models``, without their hyperparameter specs (``params``): their names, family and
            kind for the screens that only show models (#1765).

    Returns:
        ``{models, common, metrics, default_arch, recommended, grid}``: each model has its ``arch`` and
        ``variant`` (the dialog's architecture and size fields), ``experimental``, ``params_m`` and
        ``file_mb``; ``default_arch`` is the architecture a family proposes first
        (``{"ultralytics": "YOLO26"}``); ``recommended`` the ids of the models the type recommends to
        start with, best first (#3554); ``grid`` is ``{max, warn_at}``, the most trainings a run may make
        and the number from which the dialog warns;
        only ``{models}`` with ``brief``.

    Raises:
        ApiError: 400 ``type_invalid`` or ``segmentation_mode_invalid`` for a value that is not known.
    """
    _check_type(type)
    if segmentation_mode is not None and segmentation_mode not in SEGMENTATION_MODES:
        raise ApiError(
            400,
            "segmentation_mode_invalid",
            f"The segmentation mode must be one of: {', '.join(SEGMENTATION_MODES)}.",
            choices=list(SEGMENTATION_MODES),
        )
    models = models_for(type)
    if type == "segmentation" and segmentation_mode == "semantic":
        models = [m for m in models if m.task_kind != "instance"]
    if brief:
        return {"models": [{k: v for k, v in m.as_dict().items() if k != "params"} for m in models]}
    return {
        "models": [m.as_dict() for m in models],
        "common": [p.as_dict() for p in COMMON_PARAMS],
        "metrics": {kind: {"choices": list(v[0]), "default": v[1]} for kind, v in METRICS.items()},
        "default_arch": dict(DEFAULT_ARCH),
        "recommended": _recommended(type, segmentation_mode, models),
        "grid": {"max": MAX_GRID, "warn_at": WARN_GRID},
    }


@router.get("/training/augmentations")
def augmentation_catalog(
    type: str | None = None,  # noqa: A002 - the query parameter is named type
    project_id: int | None = None,
    state: AppState = STATE,
) -> dict[str, Any]:
    """Augmentation techniques and preset lists per kind of task (of the type's models; all without a type).

    With ``project_id`` the keypoint presets flip horizontally with the project's left/right pairs (when it
    defined them).

    Args:
        type: project type, or ``None`` for every kind of task.
        project_id: the project whose keypoint pairs the presets use, or ``None`` for presets without a flip.
        state: The shared state of the application.

    Returns:
        ``{"levels": [...], "kinds": {kind: {"techniques": [...], "presets": {level: [entries]}}}}``.

    Raises:
        ApiError: unknown project type.
    """
    _check_type(type)
    kinds = sorted({m.task_kind for m in models_for(type)})
    pairs = state.project(project_id).keypoint_flip_pairs if project_id is not None else None
    return {
        "levels": list(augmentations.LEVELS),
        "kinds": {k: augmentations.catalogue(k, pairs) for k in kinds},
    }


@router.get("/training/environment")
def environment(model: str | None = None, state: AppState = STATE) -> dict[str, Any]:
    """Packages installed in the training environment and the GPU found (nothing is installed here).

    With ``model`` (a catalog id) the answer also has ``missing`` (packages that model needs and the
    environment lacks) and ``install_needed``: true when the first run with it will install packages.

    Args:
        model: Catalog id of a model, to also list what it is missing.
        state: The shared state of the application.

    Returns:
        ``{exists, build_mismatch, packages, gpu, devices, default_size}`` (plus ``missing``,
        ``install_needed``, ``licence`` and ``licence_accepted`` with ``model``); ``build_mismatch`` is
        true when PyTorch is the CPU build and a GPU with a supported CUDA exists (the next run replaces
        it); ``default_size`` is the model size the dialog proposes first here (``n`` without a GPU,
        ``s`` on a GPU under 8 GB, ``m`` from 8 GB);
        ``devices`` are the device choices of this computer (``auto``, ``cpu``, ``cuda:N``, ``mps``).

    Raises:
        ApiError: 404 ``model_not_found`` for an unknown ``model``.
    """
    env = TrainingEnvironment(state.settings.workspace)
    gpu, gpu_count = machine_gpus(env)  # read at most once a minute: the tab asks every time it opens
    packages = installed_packages(env.path, env)  # read once until the environment changes
    exists = packages is not None
    installed: dict[str, str] = packages or {}
    answer: dict[str, Any] = {
        "exists": exists,
        "build_mismatch": torch_build_mismatch(installed, gpu),
        "packages": installed,
        "gpu": None if gpu is None else gpu.as_dict(),
        "devices": devices.choices(gpu_count, env.mps_hint()),
        "default_size": device_size(None if gpu is None else gpu.memory_mb, gpu is not None),
    }
    if model is not None:
        spec = get_model(model)
        if spec is None:
            raise ApiError(404, "model_not_found", "This model does not exist.")
        needed = [*spec.packages, *EXTRA_PACKAGES]
        answer["missing"] = env.missing(needed, installed) if exists else needed
        answer["install_needed"] = bool(answer["missing"])
        licence = licence_of_model(spec)
        answer["licence"] = licence.id if licence else None
        answer["licence_accepted"] = licence is None or LicenceStore(state.settings.workspace).is_accepted(
            licence.id
        )
    return answer


class AcceptLicence(Body):
    """Body of POST /training/licences/{id}/accept."""

    accept: bool = False


@router.get("/training/licences")
def licences(state: AppState = STATE) -> dict[str, Any]:
    """The licenses that must be accepted before their package is installed, and whether each was.

    Args:
        state: The shared state of the application.

    Returns:
        ``{"licences": [{id, name, package, url, accepted, accepted_at}]}``.
    """
    return {"licences": LicenceStore(state.settings.workspace).status()}


@router.post("/training/licences/{licence_id}/accept")
def accept_licence(licence_id: str, body: AcceptLicence, state: AppState = STATE) -> dict[str, Any]:
    """Record that the person accepts a license (the date is kept in the workspace settings).

    Args:
        licence_id: Id of the license (``ultralytics``).
        body: ``accept`` must be true.
        state: The shared state of the application.

    Returns:
        The license with its state, as in :func:`licences`.

    Raises:
        ApiError: unknown license (404), or ``accept`` is not true (400, ``licence_not_confirmed``).
    """
    if licence_id not in LICENCES:
        raise ApiError(404, "licence_not_found", "This license does not exist.")
    if not body.accept:
        raise ApiError(400, "licence_not_confirmed", "Send accept: true to accept the license.")
    store = LicenceStore(state.settings.workspace)
    store.accept(licence_id)
    return next(entry for entry in store.status() if entry["id"] == licence_id)


@router.delete("/training/licences/{licence_id}")
def revoke_licence(licence_id: str, state: AppState = STATE) -> dict[str, Any]:
    """Take back the acceptance of a license: the package asks for it again before its next use.

    Args:
        licence_id: Id of the license (``ultralytics``).
        state: The shared state of the application.

    Returns:
        The license with its state, as in :func:`licences` (``accepted`` is false now).

    Raises:
        ApiError: unknown license (404, ``licence_not_found``).
    """
    if licence_id not in LICENCES:
        raise ApiError(404, "licence_not_found", "This license does not exist.")
    store = LicenceStore(state.settings.workspace)
    store.revoke(licence_id)
    return next(entry for entry in store.status() if entry["id"] == licence_id)
