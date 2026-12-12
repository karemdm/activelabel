"""A classification project with no trained model, for the label check estimate (#1295)."""

import numpy as np
from api_client import make_client, upload
from sample_images import make_image
from training_fakes import FakeEnv

from activelabel.curation.similarity.index import SimilarityStore
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.runs.runner import TrainingRunner

DIM = 8


def estimate_project(tmp_path, images=8, wrong=0):
    """A classification project (classes a, b; every image labelled) with embeddings and no model.

    The embeddings of the class ``a`` images lie around one axis and those of ``b`` around another; the image
    at index ``wrong`` (an ``a``) is labelled ``b``.

    Args:
        tmp_path: A folder of the test.
        images: How many images the project has.
        wrong: The index of the mislabelled image.

    Returns:
        ``(client, state, runner, ids)``; call ``runner.shutdown()`` at the end.
    """
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(images)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    truth = ["a" if k % 2 == 0 else "b" for k in range(images)]
    labels = {i: [Label("b" if k == wrong else truth[k])] for k, i in enumerate(ids)}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["a", "b"], labels, {}))
    rng = np.random.default_rng(0)
    vectors = 0.05 * rng.standard_normal((images, DIM))
    vectors[np.arange(images), [0 if name == "a" else 1 for name in truth]] += 1.0
    SimilarityStore(state.store.dir(1)).save_vectors(ids, vectors, "fake")
    runner = TrainingRunner(
        tmp_path / "ws",
        state.store.dir,
        lambda: [1],
        environment=FakeEnv(tmp_path / "ws"),
        scripts=lambda kind: tmp_path / "train.py",
        poll=0.05,
    )
    state.runner = runner
    return client, state, runner, ids
