"""The FiftyOne App itself as an annotation tool (no login)."""

from __future__ import annotations

from typing import Any

from activelabel.core.optional import F
from activelabel.fiftyone_bridge import app, edits, fields
from activelabel.fiftyone_bridge.labels import labels_and_notes
from activelabel.labels.model import Label
from activelabel.sync.contract import Pulled, Sent, ToolError, ToolSettings, need_dataset
from activelabel.workspace.projects import Project


def view_name(session_id: str) -> str:
    """Name of the saved view of a session.

    Args:
        session_id: id of the annotation session.

    Returns:
        The saved view name.
    """
    return f"annotate - session {session_id}"


class FiftyOneTool:
    """Edit the labels in the FiftyOne App on a saved view of the session images.

    Reviewed labels are in ``ground_truth`` and pre-annotations in ``predictions`` (#701): both are edited
    with the mouse, and a pre-annotation accepted in the App moves to ``ground_truth``.
    """

    name = "fiftyone"

    def check(self, settings: ToolSettings) -> str:
        """No login needed.

        Args:
            settings: not used.

        Returns:
            A message saying that no login is needed.
        """
        return "FiftyOne needs no login."

    def send(
        self, dataset: Any, image_ids: list[str], project: Project, settings: ToolSettings, session_id: str
    ) -> Sent:
        """Save a view with the images and open the App on it.

        Args:
            dataset: the project's FiftyOne dataset.
            image_ids: ids of the images of the session.
            project: the project (its task tells how labels are read).
            settings: not used.
            session_id: id of the annotation session (names the saved view).

        Returns:
            The link to the App on the view (on the image itself when there is only one), the view name as
            reference and how many images still hold
            edits of an earlier session (the dataset was just refreshed, so only those differ from what
            ActiveLabel wrote).

        Raises:
            ToolError: no dataset, none of the images is in it, or the App could not be started.
        """
        need_dataset(dataset)
        name = view_name(session_id)
        view = dataset.match(F("image_id").is_in(list(image_ids)))
        if len(view) == 0:
            raise ToolError("None of these images is in the FiftyOne dataset.")
        dataset.save_view(name, view, overwrite=True)
        try:
            url = app.launch_app(dataset, name)
        except OSError as exc:
            raise ToolError(str(exc)) from exc
        if len(view) == 1:  # one image: the App opens straight on it (in Annotate mode, see fiftyone_plugin)
            sample_id = view.first().id
            url = app.with_sample(url, sample_id)
            app.show_sample(sample_id)  # also when the App was just started (#807)
        kept = len(edits.edited_images(dataset, image_ids, project.task))
        return Sent([{"label": "FiftyOne", "url": url}], {"view": name}, kept=kept)

    def pull(
        self,
        dataset: Any,
        image_ids: list[str],
        project: Project,
        settings: ToolSettings,
        ref: dict[str, Any],
    ) -> Pulled:
        """Read the labels of the session images, and which of them were edited in FiftyOne.

        ``ground_truth`` gives reviewed labels; ``predictions`` gives pre-annotations, each with its score and
        model (an accepted one is in ``ground_truth`` and so comes back reviewed; a deleted one is gone).

        Args:
            dataset: the project's FiftyOne dataset.
            image_ids: ids of the images of the session.
            project: the project (its task tells how labels are read).
            settings: not used.
            ref: not used.

        Returns:
            The labels of each image, keyed by image id (an empty list when it has none; reviewed labels
            first, then pre-annotations), with the images
            edited in FiftyOne since ActiveLabel wrote them, the hash of the project labels written into
            each sample, the shapes that could not be read as they are (``problems``) and the tags of each
            sample (``tags``), and the project label each label was written from (``origins``: FiftyOne keeps
            the id of a label moved or edited in the App).

        Raises:
            ToolError: no dataset.
        """
        need_dataset(dataset)
        dataset.reload()
        marks = edits.fingerprints(dataset, image_ids, project.task)  # before reading: a later edit shows
        wanted = set(image_ids)
        out: dict[str, list[Label]] = {i: [] for i in image_ids}
        problems: dict[str, dict[str, int]] = {}
        view = dataset.match(F("image_id").is_in(list(wanted)))
        ids = view.values("image_id")
        values = fields.truth_values(view, project.task, fields.fields_of(dataset))
        predicted = fields.prediction_values(view, project.task)
        for image_id, value, pre in zip(ids, values, predicted, strict=True):
            if image_id in wanted:
                reviewed, notes = labels_and_notes(value, project.task)
                models, more = labels_and_notes(pre, project.task, scored=True)
                out[image_id] = [*reviewed, *models]
                for code, count in more.items():
                    notes[code] = notes.get(code, 0) + count
                if notes:
                    problems[image_id] = notes
        edited = edits.edited_images(dataset, image_ids, project.task)
        written = edits.written_labels(dataset, image_ids)
        tags = edits.sample_tags(dataset, image_ids)
        origins = edits.label_origins(dataset, image_ids, project.task)
        return Pulled(out, edited, written, problems, tags, origins, marks)

    def applied(
        self,
        dataset: Any,
        image_ids: list[str],
        project: Project,
        labels: dict[str, list[Label]],
        marks: dict[str, str] | None = None,
    ) -> None:
        """Mark the session images as equal to the project, so they no longer count as edited.

        Args:
            dataset: the project's FiftyOne dataset, or None.
            image_ids: ids of the images of the applied session.
            project: the project (its task tells how labels are read).
            labels: the project labels after the apply, by image id.
            marks: the fingerprint of each image when it was pulled; one that changed since was edited after
                the pull, was not applied and stays edited.
        """
        if dataset is not None:
            edits.mark_applied(dataset, image_ids, project.task, labels, marks)

    def discarded(
        self, dataset: Any, image_ids: list[str], project: Project, labels: dict[str, list[Label]]
    ) -> None:
        """Put the session images back to the project's labels in FiftyOne, undoing the edits made there.

        Args:
            dataset: the project's FiftyOne dataset, or None.
            image_ids: ids of the images of the discarded session.
            project: the project (its task tells how labels are written).
            labels: the project labels, by image id.
        """
        if dataset is not None:
            edits.restore_project_labels(dataset, image_ids, project.task, labels)

    def close(self, dataset: Any, settings: ToolSettings, ref: dict[str, Any]) -> None:
        """Delete the saved view.

        Args:
            dataset: the project's FiftyOne dataset, or None.
            settings: not used.
            ref: the reference returned by :meth:`send` (``view`` is the saved view to delete).
        """
        name = ref.get("view")
        if dataset is not None and name and dataset.has_saved_view(name):
            dataset.delete_saved_view(name)
