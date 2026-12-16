"""Shared builders of the tests of engine."""

import pytest
from sync_fakes import SETTINGS, FakeRemote, box, make_project, progress

from activelabel.annotations import links
from activelabel.labels.model import AnnotationSet, load_annotations, save_annotations
from activelabel.sync import apply as sync_apply
from activelabel.sync import plan as sync_plan

CAT = [box("cat")]
CAT2 = [box("cat", 0.5, 0.5)]
CAT3 = [box("cat", 0.2, 0.6)]


class Env:
    pass


def plan(env, **kw):
    return sync_plan.make_plan(env.store, env.project.id, "cvat", SETTINGS, env.remote, progress(), **kw)


def apply(env, plan_id, resolutions=None, default=None):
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
    )


def set_local(env, index, labels):
    annotations = load_annotations(env.dir) or AnnotationSet(env.project.task, ["cat", "dog"], {}, {})
    annotations.images[env.ids[index]] = labels
    save_annotations(env.dir, annotations)


def local(env, index):
    annotations = load_annotations(env.dir)
    return annotations.images.get(env.ids[index], []) if annotations else []


def set_remote(env, name, labels):
    env.remote.projects[env.rid]["items"][env.remote.key_of(env.rid, name)].labels = labels


def build(tmp_path, count, labels):
    e = Env()
    e.store, e.project, e.ids = make_project(tmp_path, count, labels)
    e.dir = e.store.dir(e.project.id)
    e.remote = FakeRemote()
    return e


@pytest.fixture
def env(tmp_path):
    """Three images, annotated alike on both sides and synchronised once."""
    e = build(tmp_path, 3, {0: CAT, 1: CAT, 2: CAT})
    e.info = e.remote.seed("Pets remote", [(f"img{i}.png", CAT) for i in range(3)])
    first = plan(e, remote_id=e.info.id)
    assert (first["pull"], first["push"], first["add"], first["unchanged"]) == (0, 0, 0, 3)
    apply(e, first["plan_id"])
    e.rid = e.info.id
    return e


def make_conflicts(env):
    for i in range(3):
        set_local(env, i, CAT2)
        set_remote(env, f"img{i}.png", CAT3)


TINY = [box("cat", 0.1005)]  # within the tolerance of CAT


def mark(env, index, labels):
    set_local(env, index, labels)
    assert links.mark_edited(env.dir, env.ids[index], labels) == ["cvat"]
