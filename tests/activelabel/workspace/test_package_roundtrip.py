"""A project exported from one workspace and imported into another gives the same results (#896)."""

import zipfile
from pathlib import Path

from api_client import make_client
from training_fakes import FAKE_PREDICT, FAKE_WORKER, FakeEnv, saved_model_project, wait_for

from activelabel.exporting.version import export_version
from activelabel.labels.model import load_annotations, save_annotations
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.runner import TrainingRunner
from activelabel.training.runs.store import RunStore
from activelabel.web.api.data import package as package_api
from activelabel.workspace.package_export import export_project

UNLABELLED = 3


def _runner(tmp_path: Path, state) -> TrainingRunner:
    """A runner with the fake workers, for the second workspace."""
    (tmp_path / "fake_worker.py").write_text(FAKE_WORKER)
    (tmp_path / "predict.py").write_text(FAKE_PREDICT)
    return TrainingRunner(
        tmp_path / "ws",
        state.store.dir,
        lambda: [p.id for p in state.store.list()],
        environment=FakeEnv(tmp_path / "ws"),
        scripts=lambda kind: tmp_path / "fake_worker.py",
        poll=0.05,
    )


def _yolo(project_dir: Path, target: Path) -> dict[str, bytes]:
    """The files of the YOLO export of version 1, by name."""
    export_version(project_dir, 1, "yolo", target, True)
    with zipfile.ZipFile(target) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


def _preannotate(client, state, project_id: int) -> dict:
    """Pre-annotate the unlabelled images with model 1, accept the result and give the labels by image."""
    task_id = client.get(f"/api/projects/{project_id}/preannotations").json()["tasks"][0]["id"]
    body = {"model": 1, "task": task_id, "options": {"confidence": 0.4}}
    assert client.post(f"/api/projects/{project_id}/preannotations", json=body).status_code == 200
    wait_for(
        lambda: client.get(f"/api/projects/{project_id}/preannotations").json()["runs"][0]["status"] == "done"
    )
    counts = client.get(f"/api/projects/{project_id}/preannotations").json()["runs"][0]["counts"]
    assert (
        client.post(f"/api/projects/{project_id}/preannotations/accept", json={"task": task_id}).status_code
        == 200
    )
    images = load_annotations(state.store.dir(project_id)).images
    return {"counts": counts, "labels": {i: [lb.as_dict() for lb in labels] for i, labels in images.items()}}


def test_export_then_import_in_another_workspace_gives_the_same_results(tmp_path):
    client_a, state_a, runner_a = saved_model_project(tmp_path / "a", images=8)
    try:
        folder_a = state_a.store.dir(1)
        annotations = load_annotations(folder_a)
        for image_id in sorted(annotations.images)[:UNLABELLED]:
            del annotations.images[image_id]  # images the model has to label
        save_annotations(folder_a, annotations)
        package = tmp_path / "package.zip"
        manifest = export_project(folder_a, state_a.settings.workspace, package, models=True, runs=True)
        assert manifest["counts"]["images"] == 8 and manifest["contents"] == {"models": True, "runs": True}

        client_b, state_b = make_client(tmp_path / "b")
        client_b.app.include_router(package_api.router)
        state_b.store.create(
            "Decoy", "", "detection", ["x"]
        )  # the id 1 of the package is taken in this workspace
        state_b.runner = runner_b = _runner(tmp_path / "b", state_b)
        try:
            sent = client_b.post(
                "/api/projects/import-package",
                files={"file": ("p.zip", package.read_bytes(), "application/zip")},
            )
            assert sent.status_code == 200, sent.text
            assert sent.json()["id"] == 2 and sent.json()["name"] == "P"
            folder_b = state_b.store.dir(2)

            # the same version exports the same YOLO files, byte for byte
            yolo_a, yolo_b = _yolo(folder_a, tmp_path / "a.zip"), _yolo(folder_b, tmp_path / "b.zip")
            assert yolo_a.keys() == yolo_b.keys() and len(yolo_a) == 8
            assert all(yolo_a[name] == yolo_b[name] for name in yolo_a)

            # the saved model and the finished run came along, without the checkpoint
            assert [m["number"] for m in ModelStore(folder_b).list()] == [
                m["number"] for m in ModelStore(folder_a).list()
            ]
            assert (ModelStore(folder_b).path(1) / "best.pt").read_bytes() == (
                ModelStore(folder_a).path(1) / "best.pt"
            ).read_bytes()
            runs_b = RunStore(folder_b)
            assert [r["number"] for r in runs_b.list()] == [r["number"] for r in RunStore(folder_a).list()]
            assert not list((folder_b / "runs").rglob("last.pt"))

            # the same model pre-annotates the same way
            result_a = _preannotate(client_a, state_a, 1)
            result_b = _preannotate(client_b, state_b, 2)
            assert result_a["counts"]["images"] == result_b["counts"]["images"] > 0
            assert result_a == result_b
        finally:
            runner_b.shutdown()
    finally:
        runner_a.shutdown()
