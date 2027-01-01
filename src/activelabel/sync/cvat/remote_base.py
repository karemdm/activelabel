"""The requests every part of the CVAT remote shares: the API client, the labels and the tasks it reads."""

from __future__ import annotations

from typing import Any

from activelabel.labels.attributes import AttributeSpec, for_class
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync.contract import ToolSettings
from activelabel.sync.cvat.api import ALL, Api, meta_frames
from activelabel.sync.cvat.attributes import (
    AttributeMap,
    attribute_spec,
    has_mixed_visibility,
    visibility_spec,
    visibility_specs,
)
from activelabel.sync.cvat.merge import label_payload
from activelabel.sync.cvat.shapes import class_id, flat_labels, skeleton_parts
from activelabel.sync.remote import RemoteInfo, RemoteJob, RemoteTask
from activelabel.workspace.projects import Project


class CvatBase:
    """The shared reads of a CVAT project: API client, labels (attributes, skeletons) and tasks."""

    # -- helpers --
    @staticmethod
    def _api(settings: ToolSettings) -> Api:
        """A REST client for the server in ``settings``.

        Args:
            settings: Address and login of the CVAT server.

        Returns:
            The client.
        """
        return Api(settings)

    @staticmethod
    def _info(api: Api, item: dict[str, Any]) -> RemoteInfo:
        """A CVAT project as a :class:`RemoteInfo`, counting the images of its tasks.

        Args:
            api: The REST client.
            item: A project as CVAT returns it (``id``, ``name``).

        Returns:
            Id, name, address and number of images of the project.
        """
        tasks = api.paged("/api/tasks", {"project_id": item["id"]}, ALL)
        images = sum(int(t.get("size") or 0) for t in tasks)
        return RemoteInfo(
            str(item["id"]), str(item.get("name", "")), f"{api.url}/projects/{item['id']}", images
        )

    @staticmethod
    def _label_rows(api: Api, rid: str) -> list[dict[str, Any]]:
        """Every label of a project as CVAT lists it (sublabels of skeletons included).

        Args:
            api: The REST client.
            rid: The CVAT project id.

        Returns:
            The labels (``id``, ``name``, ``type``, ``attributes``, ``parent_id`` ...), the sublabels of each
            skeleton as rows of their own (:func:`~activelabel.sync.cvat.shapes.flat_labels`).
        """
        return flat_labels(list(api.paged("/api/labels", {"project_id": rid}, ALL)))

    def _pose_specs(self, api: Api, rid: str, ids: dict[str, int], labels: list[Label]) -> dict[int, int]:
        """The :data:`VISIBILITY` attribute of each label, added first to the labels that need it.

        A label needs it when one of ``labels`` of its class mixes visibilities 1 and 2 and it is not a
        skeleton (the attribute is added to that CVAT label with ``PATCH /api/projects/{id}``; the others are
        not touched).

        Args:
            api: The REST client.
            rid: The CVAT project id.
            ids: CVAT label id of each class name.
            labels: The labels about to be written.

        Returns:
            ``{label id: attribute spec id}``; empty when no label is a pose.
        """
        if not any(lb.keypoints for lb in labels):
            return {}
        rows = self._label_rows(api, rid)
        specs = visibility_specs(rows)
        names = {int(r["id"]): str(r.get("name", "")) for r in rows}
        wanted = {class_id(ids, lb.label) for lb in labels if has_mixed_visibility(lb)}
        skeletons = set(skeleton_parts(rows))  # a skeleton marks each part occluded or outside
        need = sorted({lid for lid in wanted if lid is not None} - set(specs) - skeletons)
        if need:
            body = [
                {"id": lid, "name": names.get(lid, ""), "attributes": [visibility_spec()]} for lid in need
            ]
            api.request("PATCH", f"/api/projects/{rid}", json={"labels": body})
            specs = visibility_specs(self._label_rows(api, rid))
        return specs

    def _attribute_map(
        self, api: Api, rid: str, ids: dict[str, int], specs: list[AttributeSpec], classes: list[str]
    ) -> AttributeMap | None:
        """The project attributes on the CVAT labels, adding first the specs the labels of ``classes`` lack.

        An attribute spec the CVAT label already has (the same name, ignoring case) is reused and never
        changed; the missing ones are added with ``PATCH /api/projects/{id}`` (:func:`attribute_spec`), the
        other attributes of the label are not touched.

        Args:
            api: The REST client.
            rid: The CVAT project id.
            ids: CVAT label id of each class name.
            specs: The attributes of the project; none: nothing is read or sent and the result is None.
            classes: The classes of the labels about to be written.

        Returns:
            The map, or None when the project has no attributes.
        """
        if not specs:
            return None
        rows = self._label_rows(api, rid)
        names = {int(r["id"]): str(r.get("name", "")) for r in rows}
        have = {
            int(r["id"]): {str(a.get("name", "")).casefold() for a in r.get("attributes") or []} for r in rows
        }
        body: list[dict[str, Any]] = []
        for lid in sorted({lid for c in classes if (lid := class_id(ids, c)) is not None}):
            lacking = [
                attribute_spec(s)
                for s in for_class(specs, names.get(lid, ""))
                if s.name.casefold() not in have.get(lid, set())
            ]
            if lacking:
                body.append({"id": lid, "name": names.get(lid, ""), "attributes": lacking})
        if body:
            api.request("PATCH", f"/api/projects/{rid}", json={"labels": body})
            rows = self._label_rows(api, rid)
        return AttributeMap.build(rows, specs)

    @classmethod
    def _labels(cls, api: Api, rid: str) -> dict[str, int]:
        """The top-level labels of a project.

        Args:
            api: The REST client.
            rid: The CVAT project id.

        Returns:
            The CVAT label id of each class name.
        """
        found = cls._label_rows(api, rid)
        out: dict[str, int] = {}
        for x in found:
            if x.get("name") and not x.get("parent_id"):
                out.setdefault(str(x["name"]), int(x["id"]))
        return out

    @staticmethod
    def _pose(project: Project | None) -> dict[str, Any] | None:
        """The keypoint schema the labels of a project are created with (see :func:`label_payload`).

        Args:
            project: The ActiveLabel project, or None when not known.

        Returns:
            :meth:`Project.keypoint_schema` for a keypoints project, else None.
        """
        if project is None or project.task is not Task.KEYPOINTS:
            return None
        return project.keypoint_schema()

    def _ensure(self, api: Api, rid: str, names: list[str], project: Project | None = None) -> dict[str, int]:
        """Make sure the project has a label for each name (a label that differs only in case counts).

        In a keypoints project the missing labels are created as skeletons of its points (#4002); a label
        CVAT already has keeps its type.

        Args:
            api: The REST client.
            rid: The CVAT project id.
            names: The class names that must exist.
            project: The ActiveLabel project, or None to create labels of type ``any``.

        Returns:
            The CVAT label id of each label name of the project (not only of ``names``).
        """
        ids = self._labels(api, rid)
        missing = [n for n in dict.fromkeys(names) if class_id(ids, n) is None]
        if missing:
            pose = self._pose(project)
            body = {"labels": [label_payload(n, None, pose) for n in missing]}
            api.request("PATCH", f"/api/projects/{rid}", json=body)
            ids = self._labels(api, rid)
        return ids

    @staticmethod
    def _annotation_jobs(api: Api, tid: Any) -> list[dict[str, Any]]:
        """The annotation jobs of a task (not its ground-truth jobs), in frame order.

        Args:
            api: The REST client.
            tid: The CVAT task id.

        Returns:
            The jobs as CVAT returns them.
        """
        return sorted(
            (
                j
                for j in api.paged("/api/jobs", {"task_id": tid}, ALL)
                if str(j.get("type") or "annotation") == "annotation"
            ),
            key=lambda j: int(j.get("start_frame") or 0),
        )

    def _job_spans(self, api: Api, tid: Any) -> list[tuple[int, int]]:
        """The ``(start, stop)`` task frames of each annotation job of a task, in frame order.

        Args:
            api: The REST client.
            tid: The CVAT task id.

        Returns:
            One pair per job.
        """
        return [
            (int(j.get("start_frame") or 0), int(j.get("stop_frame") or 0))
            for j in self._annotation_jobs(api, tid)
        ]

    @classmethod
    def _task(cls, api: Api, t: dict[str, Any]) -> RemoteTask:
        """A CVAT task as a :class:`RemoteTask` with its annotation jobs in frame order.

        Args:
            api: The REST client.
            t: A task as CVAT returns it.

        Returns:
            The task; ``job_size`` is None when it has a single job.
        """
        tid = t["id"]
        jobs = cls._annotation_jobs(api, tid)
        segment = int(t.get("segment_size") or 0)
        size = int(t.get("size") or 0)
        return RemoteTask(
            str(tid),
            str(t.get("name", "")),
            size,
            segment if segment and segment < size else None,
            f"{api.url}/tasks/{tid}",
            [
                RemoteJob(
                    str(j["id"]),
                    n,
                    int(j.get("start_frame") or 0),
                    int(j.get("stop_frame") or 0),
                    f"{api.url}/tasks/{tid}/jobs/{j['id']}",
                    str(j.get("state") or ""),
                    str(j.get("stage") or ""),
                    str((j.get("assignee") or {}).get("username") or ""),
                )
                for n, j in enumerate(jobs, 1)
            ],
        )

    @staticmethod
    def _frames(api: Api, tid: Any) -> list[dict[str, Any]]:
        """The frames of a task (see :func:`meta_frames`).

        Args:
            api: The REST client.
            tid: The CVAT task id.

        Returns:
            One dict per frame with ``name``, ``width`` and ``height``.
        """
        meta = api.get(f"/api/tasks/{tid}/data/meta") or {}
        return meta_frames(meta)
