"""Shared builders of the tests of engine."""

import pytest
from sync_fakes import SETTINGS, FakeRemote, box, make_project, progress

from activelabel.annotations import links
from activelabel.core.storage import write_json
from activelabel.images.manifest import Manifest
from activelabel.labels.model import AnnotationSet, load_annotations, save_annotations
from activelabel.sync import apply as sync_apply
from activelabel.sync import plan as sync_plan
from activelabel.workspace.tasks_store import ImageTask, TaskStore

CAT = [box("cat")]
CAT2 = [box("cat", 0.5, 0.5)]
CAT3 = [box("cat", 0.2, 0.6)]


class Env:
    pass


def plan(env, **kw):
    return sync_plan.make_plan(env.store, env.project.id, "cvat", SETTINGS, env.remote, progress(), **kw)


def apply(env, plan_id, resolutions=None, default=None, delete_tasks=False, rename_project=True):
    return sync_apply.apply_plan(
        env.store,
        env.project.id,
        "cvat",
        SETTINGS,
        env.remote,
        plan_id,
        resolutions or {},
        default,
        progress(),
        delete_tasks=delete_tasks,
        rename_project=rename_project,
    )


def set_local(env, index, labels):
    annotations = load_annotations(env.dir) or AnnotationSet(env.project.task, ["cat", "dog"], {}, {})
    annotations.images[env.ids[index]] = labels
    save_annotations(env.dir, annotations)


def local(env, index):
    annotations = load_annotations(env.dir)
    return annotations.images.get(env.ids[index], []) if annotations else []


def set_remote(env, index, labels):
    env.remote.projects[env.rid]["items"][env.key(index)].labels = labels


def build(tmp_path):
    """8 images in two local tasks: Alpha (img0-4, 2 per job) and Beta (img5-7, one job), all labeled."""
    e = Env()
    e.store, e.project, e.ids = make_project(tmp_path, 8, dict.fromkeys(range(8), CAT))
    e.dir = e.store.dir(e.project.id)
    alpha = ImageTask(1, "Alpha", "2026-01-01T00:00:00", 2, e.ids[:5])
    beta = ImageTask(2, "Beta", "2026-01-01T00:00:01", None, e.ids[5:])
    write_json(e.dir / "tasks.json", {"next_id": 3, "tasks": [alpha.as_dict(), beta.as_dict()]})
    e.remote = FakeRemote("cvat")
    e.rid = ""
    e.key = lambda index: links.get_link(e.dir, "cvat")["items"][e.ids[index]]["key"]
    return e


@pytest.fixture
def env(tmp_path):
    return build(tmp_path)


@pytest.fixture
def synced(env):
    """The project sent whole to CVAT (both tasks created) and synchronized once."""
    first = plan(env, create=True)
    assert len(first["tasks_create"]) == 2
    apply(env, first["plan_id"])
    link = links.get_link(env.dir, "cvat")
    env.rid = link["remote_id"]
    env.tids = {int(t): m["remote_task"] for t, m in link["tasks"].items()}
    env.remote.calls.clear()
    env.remote.item_calls.clear()
    return env


def frame_of(env, index):
    return int(env.key(index).partition(":")[2])


def task_of(env, index):
    return env.key(index).partition(":")[0]


def _remote_video_task(env, count=3, **mark):
    new = env.remote.new_task(env.rid, "Clip", [(f"clip_frame_{i:06d}.png", CAT) for i in range(count)])
    env.remote.mark_video(new, **mark)
    return new


def delete_local_task(env, task_id):
    ids = TaskStore(env.dir).delete(task_id)
    Manifest(env.dir).delete(ids)


def _set_tasks(env, *tasks):
    write_json(env.dir / "tasks.json", {"next_id": 9, "tasks": [t.as_dict() for t in tasks]})


# -- task names (#393) ---------------------------------------------------------------
def remote_name(env, local_id):
    return next(t.name for t in env.remote.tasks(SETTINGS, env.rid) if t.id == env.tids[local_id])


# -- project name (#587) ------------------------------------------------------------
def remote_project_name(env):
    return env.remote.projects[env.rid]["name"]
