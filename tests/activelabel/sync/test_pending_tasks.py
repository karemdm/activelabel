"""pending_tasks: a task half made by a process that stopped is not a task added in CVAT (#4521)."""

import pytest
from cvat_roundtrip_cases import apply, make_env, plan, rel_box
from raisers import Raises

from activelabel.annotations import links
from activelabel.sync import pending_tasks
from activelabel.sync.contract import ToolError
from activelabel.sync.cvat import upload
from activelabel.sync.cvat.remote import CvatRemote


def test_mark_settle_and_orphans(tmp_path):
    pending_tasks.mark(tmp_path, "cvat", "7", "11")
    pending_tasks.mark(tmp_path, "cvat", "7", "11")  # written once
    pending_tasks.mark(tmp_path, "cvat", "8", "12")
    assert pending_tasks.pending(tmp_path, "cvat") == ["11", "12"]
    assert pending_tasks.pending(tmp_path, "cvat", "7") == ["11"]
    link = {"tasks": {"1": {"remote_task": "11"}}, "items": {"a": {"key": "13:0"}}}
    assert pending_tasks.linked_tasks(link) == {"11", "13"}
    assert pending_tasks.orphans(tmp_path, "cvat", link) == {"12"}
    pending_tasks.settle(tmp_path, "cvat", ["11", "12"])
    assert pending_tasks.pending(tmp_path, "cvat") == []
    assert not (tmp_path / pending_tasks.PENDING_FILE).exists()


def _crashed_first_send(tmp_path, monkeypatch):
    """The first send of a project stops (the app is closed) while the images of its task are sent.

    Args:
        tmp_path: pytest temp dir.
        monkeypatch: pytest monkeypatch.

    Returns:
        The environment: CVAT has the project and one half-made task, the project has no link.
    """
    env = make_env(tmp_path, monkeypatch, labels={0: [rel_box("cat", 10, 10, 50, 50)]})
    p = plan(env, create=True)
    with pytest.MonkeyPatch.context() as stop:
        stop.setattr(upload.CvatUpload, "_populate_task", Raises(KeyboardInterrupt()))
        with pytest.raises(KeyboardInterrupt):
            apply(env, p["plan_id"])
    assert len(env.server.tasks) == 1  # not deleted: the process stopped
    assert links.get_link(env.dir, "cvat") is None
    return env


def test_a_task_half_made_by_a_stopped_send_is_deleted_and_sent_again_whole(tmp_path, monkeypatch):
    env = _crashed_first_send(tmp_path, monkeypatch)
    (orphan,) = env.server.tasks
    assert pending_tasks.pending(env.dir, "cvat") == [str(orphan)]
    p = plan(env, create=True)
    assert p["tasks_new"] == [] and len(p["tasks_create"]) == 1  # not offered as a task added in CVAT
    name = env.server.tasks[orphan].name
    assert p["tasks_half_made"] == [
        {"remote_task": str(orphan), "name": name}
    ]  # shown before the apply (#4609)
    result = apply(env, p["plan_id"])
    assert result["tasks_half_made_deleted"] == 1 and result["warnings"] == []
    link = links.get_link(env.dir, "cvat")
    assert list(env.server.tasks) == [int(link["tasks"]["1"]["remote_task"])]  # one task, the linked one
    assert orphan not in env.server.tasks
    assert pending_tasks.pending(env.dir, "cvat") == []
    again = plan(env)
    assert again["tasks_new"] == [] and again["tasks_create"] == [] and again["tasks_half_made"] == []


def test_4609_a_half_made_task_cvat_refuses_to_delete_is_told_and_kept_for_the_next_apply(
    tmp_path, monkeypatch
):
    env = _crashed_first_send(tmp_path, monkeypatch)
    (orphan,) = env.server.tasks
    p = plan(env, create=True)
    monkeypatch.setattr(CvatRemote, "delete_task", Raises(ToolError("CVAT refused")))
    result = apply(env, p["plan_id"])
    assert result["tasks_half_made_deleted"] == 0
    assert [w for w in result["warnings"] if "half-made" in w and "CVAT refused" in w]
    assert pending_tasks.pending(env.dir, "cvat") == [str(orphan)]  # the next apply tries again


def test_a_pending_task_the_link_knows_is_only_forgotten(tmp_path, monkeypatch):
    """The process stopped just after the link was saved: the task stays in CVAT."""
    env = make_env(tmp_path, monkeypatch)
    p = plan(env, create=True)
    apply(env, p["plan_id"])
    link = links.get_link(env.dir, "cvat")
    tid = str(link["tasks"]["1"]["remote_task"])
    pending_tasks.mark(env.dir, "cvat", link["remote_id"], tid)
    again = plan(env)
    assert again["tasks_new"] == [] and again["tasks_create"] == []
    apply(env, again["plan_id"])
    assert int(tid) in env.server.tasks
    assert pending_tasks.pending(env.dir, "cvat") == []
