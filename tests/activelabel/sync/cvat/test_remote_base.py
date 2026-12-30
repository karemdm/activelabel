"""remote_base"""

from cvat_remote_cases import (
    SETTINGS,
    FakeCvat,
    cvat,  # noqa: F401  (pytest fixtures)
    project,
    seeded,
)

from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync.cvat import attributes
from activelabel.sync.cvat.remote import CvatRemote


def test_ensure_classes_adds_only_missing(cvat: FakeCvat) -> None:
    pid, _ = seeded(cvat)
    CvatRemote().ensure_classes(SETTINGS, str(pid), ["cat", "bird", "fish"])
    patches = [c for c in cvat.calls if c[0] == "PATCH"]
    assert len(patches) == 1
    assert [x["name"] for x in patches[0][2]["json"]["labels"]] == ["bird", "fish"]
    CvatRemote().ensure_classes(SETTINGS, str(pid), ["bird"])
    assert len([c for c in cvat.calls if c[0] == "PATCH"]) == 1


def test_the_visibility_attribute_is_added_only_when_a_pose_needs_it(cvat: FakeCvat) -> None:
    pid, tid = seeded(cvat)
    cvat.tasks[tid]["ann"]["tracks"] = []
    uniform = Label("cat", bbox=[0, 0, 1, 1], keypoints=[[0.1, 0.1, 2.0], [0.2, 0.2, 2.0]])
    CvatRemote().write(SETTINGS, str(pid), project(Task.KEYPOINTS), {f"{tid}:0": [uniform]})
    assert not [c for c in cvat.calls if c[0] == "PATCH" and c[1].startswith("/api/projects")]
    mixed = Label("cat", bbox=[0, 0, 1, 1], keypoints=[[0.1, 0.1, 2.0], [0.2, 0.2, 1.0]])
    CvatRemote().write(SETTINGS, str(pid), project(Task.KEYPOINTS), {f"{tid}:0": [mixed]})
    (patch,) = [c[2]["json"] for c in cvat.calls if c[0] == "PATCH" and c[1].startswith("/api/projects")]
    assert patch == {
        "labels": [
            {"id": cvat.label_id(pid, "cat"), "name": "cat", "attributes": [attributes.visibility_spec()]}
        ]
    }


def test_ensure_does_not_create_a_class_that_differs_only_in_case(cvat: FakeCvat) -> None:
    pid, _ = seeded(cvat)
    CvatRemote().ensure_classes(SETTINGS, str(pid), ["Cat", "DOG"])
    assert not [c for c in cvat.calls if c[0] == "PATCH"]


def test_the_labels_ensure_classes_adds_are_returned_and_can_be_removed_again(cvat: FakeCvat) -> None:
    """#3937: an apply that fails before anything is sent leaves the CVAT project as it was."""
    pid, _ = seeded(cvat)
    before = [x["name"] for x in cvat.labels if x["project_id"] == pid]
    created = CvatRemote().ensure_classes(SETTINGS, str(pid), ["cat", "bird"])
    assert list(created) == ["bird"] and created["bird"] == str(cvat.label_id(pid, "bird"))
    CvatRemote().drop_classes(SETTINGS, str(pid), created)
    assert [x["name"] for x in cvat.labels if x["project_id"] == pid] == before
    assert ("DELETE", f"/api/labels/{created['bird']}") in [c[:2] for c in cvat.calls]
