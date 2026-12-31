"""The caches App settings › Storage lists and clears (#4059)."""

import json
import os
import subprocess
import sys

import pytest

from activelabel.core.storage import THUMBS_DIR
from activelabel.curation.similarity.parts import FOLDER, SEARCH_FOLDER
from activelabel.exporting.version import EXPORTS_DIR
from activelabel.training.environment import weights_cache
from activelabel.web.core import app_caches


def _project(root, pid=1, thumbs=2, parts=1):
    folder = root / "projects" / str(pid)
    (folder / THUMBS_DIR).mkdir(parents=True)
    for i in range(thumbs):
        (folder / THUMBS_DIR / f"im{i}.jpg").write_bytes(b"j")
    (folder / "images").mkdir()
    (folder / "images" / "im0.jpg").write_bytes(b"image")
    for i in range(parts):
        (folder / FOLDER / "mobilenet_v3_small").mkdir(parents=True, exist_ok=True)
        (folder / FOLDER / "mobilenet_v3_small" / f"part-{i}.npz").write_bytes(b"p")
    return folder


def test_the_report_counts_each_cache_and_names_the_folders(tmp_path):
    one = _project(tmp_path, 1, thumbs=2, parts=2)
    two = _project(tmp_path, 2, thumbs=1, parts=0)
    (two / SEARCH_FOLDER / "clip").mkdir(parents=True)
    (two / SEARCH_FOLDER / "clip" / "part-a.npz").write_bytes(b"p")
    (tmp_path / EXPORTS_DIR).mkdir(parents=True)
    (tmp_path / EXPORTS_DIR / "a.zip").write_bytes(b"z")
    (tmp_path / EXPORTS_DIR / "note.txt").write_bytes(b"t")
    found = app_caches.report(tmp_path, [(1, "One", one), (2, "Two", two)])
    assert found["files"] == {THUMBS_DIR: 3, "embeddings": 3, "exports": 1}
    assert found["embeddings"] == [{"id": 1, "name": "One", "files": 2}, {"id": 2, "name": "Two", "files": 1}]
    assert found["paths"]["home"] == str(tmp_path)
    assert found["paths"]["exports"] == str(tmp_path / EXPORTS_DIR)
    assert found["weights"] == []


def test_an_empty_workspace_holds_nothing(tmp_path):
    found = app_caches.report(tmp_path, [])
    assert found["files"] == {THUMBS_DIR: 0, "embeddings": 0, "exports": 0} and found["embeddings"] == []


def test_clearing_the_thumbnails_keeps_the_images(tmp_path):
    folder = _project(tmp_path)
    (folder / THUMBS_DIR / "notes.txt").write_bytes(b"kept")
    assert app_caches.clear_thumbs([folder]) == 2
    assert sorted(p.name for p in (folder / THUMBS_DIR).iterdir()) == ["notes.txt"]
    assert (folder / "images" / "im0.jpg").is_file()


def test_clearing_the_embeddings_of_one_project_keeps_the_others(tmp_path):
    one, two = _project(tmp_path, 1), _project(tmp_path, 2)
    (one / "similarity.json").write_text("{}")  # the finished map stays
    assert app_caches.clear_embeddings([one]) == 1
    assert not (one / FOLDER).exists() and (one / "similarity.json").is_file()
    assert app_caches.embedding_files(two) == 1


def test_clearing_the_exports_removes_only_the_zips(tmp_path):
    folder = tmp_path / EXPORTS_DIR
    folder.mkdir(parents=True)
    (folder / "a.zip").write_bytes(b"z")
    (folder / "b.ZIP").write_bytes(b"z")
    (folder / "keep.txt").write_bytes(b"t")
    assert app_caches.clear_exports(tmp_path) == 2
    assert [p.name for p in folder.iterdir()] == ["keep.txt"]
    assert app_caches.clear_exports(tmp_path / "none") == 0


@pytest.mark.skipif(sys.platform != "win32", reason="junctions are a Windows folder link")
def test_a_linked_folder_is_never_entered(tmp_path):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "a.jpg").write_bytes(b"x")
    folder = tmp_path / "projects" / "1"
    folder.mkdir(parents=True)
    subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(folder / THUMBS_DIR), str(elsewhere)],
        check=True,
        capture_output=True,
    )
    try:
        assert app_caches.linked(folder / THUMBS_DIR)
        assert app_caches.clear_thumbs([folder]) == 0 and (elsewhere / "a.jpg").is_file()
        assert app_caches.count_files(folder / THUMBS_DIR) == 0
    finally:
        os.rmdir(folder / THUMBS_DIR)


def test_the_weights_are_named_by_model_with_the_id_kept(tmp_path):
    cache = weights_cache.cache_dir(tmp_path)
    (cache / "t").mkdir(parents=True)
    (cache / "t" / "w.pth").write_bytes(b"w")
    (cache / weights_cache.MODELS_FILE).write_text(json.dumps(["mobilenet_v3_small", "public:nope", "odd"]))
    models = app_caches.weights_models(tmp_path)
    assert {"id": "public:nope", "name": "public:nope"} in models and {"id": "odd", "name": "odd"} in models
    named = next(m for m in models if m["id"] == "mobilenet_v3_small")
    assert named["name"] != "mobilenet_v3_small"
    (cache / "t" / "w.pth").unlink()
    assert app_caches.weights_models(tmp_path) == []  # the list without weights files says nothing
