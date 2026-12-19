"""A project with its counts and the status of each step, as the stepper and the project list show it."""

from __future__ import annotations

from typing import Any

from activelabel.images.curation_record import has_problem
from activelabel.images.manifest import ACTIVE, Manifest
from activelabel.labels.model import load_annotations_readonly
from activelabel.preannotate.run import annotated_ids, empty_ids, image_state
from activelabel.web.core.state import AppState
from activelabel.workspace.origin import read_origin
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskStore


def project_overview(state: AppState, project: Project) -> dict[str, Any]:
    """Project with counts and the status of each step (what the stepper shows).

    Args:
        state: The shared state of the application.
        project: The project.

    Returns:
        The project with its origin, counts and the status of each step.
    """
    project_dir = state.store.dir(project.id)
    records = Manifest(project_dir).all()
    active = [r for r in records if r.status == ACTIVE]
    annotations = load_annotations_readonly(project_dir)
    ids = {r.id for r in active}
    # "annotated" = at least one reviewed label, as in the tasks and jobs; an image reviewed with no
    # objects is counted apart (empty) and an image with only pre-annotations waits for review
    images_map = annotations.images if annotations else {}
    labelled = annotated_ids(images_map, ids)
    empty = empty_ids(images_map, ids)
    preannotated = {i for i in ids if image_state(images_map, i) == "pre"}
    measured = [r for r in active if r.metrics]
    with_issues = [r for r in active if has_problem(r.issues)]  # informative checks are not problems
    if not measured:
        curation = "not_analyzed"
    elif len(measured) < len(active):
        curation = "outdated"  # images added after the last analysis
    else:
        curation = "analyzed"
    return {
        **project.as_dict(),
        "segmentation_mode": project.effective_segmentation_mode(),  # the default shows for an old project
        "origin": read_origin(project_dir),  # where an imported project came from (None otherwise)
        "counts": {
            "images": len(records),
            "active": len(active),
            "excluded": len(records) - len(active),
            "annotated": len(labelled),
            "empty": len(empty),
            "preannotated": len(preannotated),
            "labels": sum(len(annotations.images[i]) for i in labelled) if annotations else 0,
            "with_issues": len(with_issues),
            "analyzed": len(measured),
            "tasks": len(TaskStore(project_dir).load()),
        },
        "steps": {
            "images": "done" if active else "empty",
            "annotations": "loaded" if labelled or empty or preannotated else "none",
            "curation": curation,
        },
    }
