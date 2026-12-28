"""Tests of the integrity check of a project (``activelabel.workspace.integrity``)."""

import io
import threading
from dataclasses import replace

import pytest
from sample_images import make_image

from activelabel.datasets.options import parse_options
from activelabel.datasets.splitter import plan_split
from activelabel.datasets.store import DatasetStore
from activelabel.datasets.version_digest import DIGEST_DIR
from activelabel.images.ingest import ingest_files, thumbnail
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Job, Progress
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.workspace import integrity as integrity_module
from activelabel.workspace.integrity import check_project, missing_file_ids, rebuild_thumbnails
from activelabel.workspace.projects import ProjectStore
from activelabel.workspace.tasks_store import TaskStore


def _snapshot(folder):
    """Every file under ``folder`` with its size and modification time.

    The digests of the versions are left out: reading a version saves one beside it, made again from
    the version whenever it is missing or stale, so it is not data of the project.
    """
    return {
        p: (p.stat().st_size, p.stat().st_mtime_ns)
        for p in folder.rglob("*")
        if p.is_file() and DIGEST_DIR not in p.relative_to(folder).parts
    }


@pytest.fixture
def project(tmp_path):
    store = ProjectStore(tmp_path / "ws")
    proj = store.create("P", "", Task.DETECTION, ["a", "b"])
    folder = store.dir(proj.id)
    manifest = Manifest(folder)
    for k in range(12):
        data = make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG").read_bytes()
        ingest_files(manifest, [(f"{k}.png", io.BytesIO(data))])
    ids = [r.id for r in manifest.all()]
    images = {i: [Label("a" if k % 2 else "b", bbox=[0, 0, 0.5, 0.5])] for k, i in enumerate(ids)}
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["a", "b"], images, {}))
    DatasetStore(folder).create(plan_split(folder, proj, parse_options({}, [])))
    return folder, manifest, ids


def test_a_sound_project_is_ok(project):
    folder, _, ids = project
    report = check_project(folder).as_dict()
    assert report == {
        "ok": True,
        "images": len(ids),
        "missing_files": [],
        "versions": [],
        "orphan_annotations": [],
        "point_count_mismatch": [],
        "orphan_files": [],
        "tasks_missing_images": [],
        "orphan_thumbnails": 0,
    }


def test_a_missing_file_is_listed_with_the_version_that_uses_it(project):
    folder, manifest, ids = project
    record = manifest.get(ids[0])
    manifest.file_path(record).unlink()
    report = check_project(folder)
    assert report.missing_files == [{"id": record.id, "name": record.name}]
    assert [(v.version, v.not_in_project, v.missing_files) for v in report.versions] == [(1, [], [record.id])]
    assert report.ok is False


def test_images_that_left_the_project_break_the_version_and_leave_stray_records(project):
    folder, manifest, ids = project
    thumbnail(manifest, manifest.get(ids[1]))
    manifest.delete(ids[:2])  # records and files go; annotations and thumbnails stay behind
    report = check_project(folder)
    assert report.missing_files == []
    assert set(report.versions[0].not_in_project) == set(ids[:2])
    assert report.orphan_annotations == sorted(ids[:2])
    assert report.orphan_thumbnails == 1
    assert report.images == len(ids) - 2


def test_stray_thumbnails_alone_do_not_make_the_project_faulty(project):
    folder, _, _ = project
    (folder / "thumbs").mkdir(exist_ok=True)
    (folder / "thumbs" / "gone.jpg").write_bytes(b"x")
    report = check_project(folder)
    assert report.orphan_thumbnails == 1 and report.ok is True


def test_the_check_changes_nothing(project):
    folder, manifest, ids = project
    manifest.file_path(manifest.get(ids[0])).unlink()
    manifest.delete(ids[1:3])
    before = _snapshot(folder)
    check_project(folder)
    assert _snapshot(folder) == before


def test_missing_file_ids_lists_only_the_images_without_file(project):
    folder, manifest, ids = project
    manifest.file_path(manifest.get(ids[2])).unlink()
    assert missing_file_ids(folder) == [ids[2]]


def test_files_are_listed_once_and_a_file_outside_images_is_looked_up(project):
    """#1954: images/ is listed once; a file elsewhere, and a path leaving the folder, still count."""
    folder, manifest, ids = project
    moved = folder / "frames" / "kept.png"
    moved.parent.mkdir()
    manifest.file_path(manifest.get(ids[0])).rename(moved)
    records = manifest.load()
    stored = {ids[0]: "frames/kept.png", ids[1]: "frames/gone.png", ids[2]: "../x.png"}
    manifest.save({i: replace(r, file=stored.get(i, r.file)) for i, r in records.items()})
    assert missing_file_ids(folder) == [ids[1], ids[2]]
    report = check_project(folder)
    assert len(report.orphan_files) == 2  # the files of ids[1] and ids[2] stay in images/ without a record


def test_rebuild_thumbnails_keeps_the_good_ones_and_reports_what_it_did(project):
    folder, manifest, ids = project
    kept = thumbnail(manifest, manifest.get(ids[0]))
    stamp = kept.stat().st_mtime_ns
    (folder / "thumbs" / "stray.jpg").write_bytes(b"x")
    manifest.file_path(manifest.get(ids[1])).write_bytes(b"not an image")
    progress = Progress(Job("j", 1, "rebuild_thumbnails"), threading.Event())
    assert rebuild_thumbnails(folder, progress) == {"removed": 1, "made": len(ids) - 2, "failed": 1}
    assert kept.stat().st_mtime_ns == stamp
    assert not (folder / "thumbs" / "stray.jpg").exists()


def test_poses_with_another_number_of_points_than_the_project_are_listed(tmp_path):
    """#992: a pose of 4 points in a project of 3 named points was reported as ok."""
    store = ProjectStore(tmp_path / "ws")
    proj = store.create("P", "", Task.KEYPOINTS, ["a"])
    store.update(proj.id, keypoint_names=["n", "l", "r"])
    folder = store.dir(proj.id)
    poses = {
        "x": [Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1, 0.1, 2]] * 4)],
        "y": [Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1, 0.1, 2]] * 3)],
    }
    save_annotations(folder, AnnotationSet(Task.KEYPOINTS, ["a"], poses, {}))
    report = check_project(folder)
    assert report.point_count_mismatch == ["x"] and report.ok is False


def test_a_file_without_a_record_and_a_task_with_missing_images_are_found(project):
    """#1683: what a package without its image list leaves behind is reported."""
    folder, manifest, ids = project
    (folder / "images" / "stray.png").write_bytes(b"x")
    task = TaskStore(folder).create("Imported", images=[ids[0], "ghost1", "ghost2"])
    report = check_project(folder)
    assert not report.ok
    assert report.orphan_files == ["images/stray.png"]
    assert report.tasks_missing_images == [{"id": task.id, "name": "Imported", "missing": 2}]


def test_the_check_reads_each_stored_path_once(project, monkeypatch):
    """#2143: the check built every record twice and read each stored path twice (9 s on 50 000 images)."""
    folder, _, ids = project
    seen = []
    plain = integrity_module.normalise_relative
    monkeypatch.setattr(integrity_module, "normalise_relative", lambda text: seen.append(text) or plain(text))
    assert check_project(folder).ok
    assert len(seen) == len(ids)
