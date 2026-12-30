import numpy as np
import pytest
from raisers import Raises
from sample_images import make_image

from activelabel.active_learning import neighbours
from activelabel.core.errors import CodedError
from activelabel.images.ingest import ingest_folder
from activelabel.images.manifest import Manifest
from activelabel.images.similarity_index import SimilarityStore
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.workspace.projects import ProjectStore


def test_vote_gives_the_class_of_the_nearest_examples_and_its_share():
    examples = np.array([[1.0, 0.0]] * 5 + [[0.0, 1.0]] * 5)
    y = np.array([0] * 5 + [1] * 5)
    best, share = neighbours.vote(np.array([[0.9, 0.1], [0.1, 0.9]]), examples, y, 2)
    assert best.tolist() == [0, 1] and (share > 0.99).all()


def test_voters_leave_out_the_classes_with_too_few_images():
    enough, short = neighbours.voters(
        {"a": "cat", **{f"c{i}": "cat" for i in range(5)}, "d": "dog"}, {"cat", "dog", "fox"}
    )
    assert enough == ["cat"] and short == {"dog": 1, "fox": 0}


def _project(tmp_path, task="classification", cats=5, dogs=5, free=4, embed=True):
    """A project with labeled cats and dogs and ``free`` unlabeled images, all on a similarity map.

    Returns:
        ``(store, project id, ids)``: the ids are cats, then dogs, then the free ones (half near each class).
    """
    store = ProjectStore(tmp_path / "projects")
    project = store.create("P", "", task, ["cat", "dog"])
    folder = tmp_path / "src"
    total = cats + dogs + free
    for i in range(total):
        make_image(folder / f"{i:02d}.png", size=(40, 30), seed=i + 1, fmt="PNG")
    manifest = Manifest(store.dir(project.id))
    ingest_folder(manifest, folder, folder)
    by_name = {r.name: r.id for r in manifest.all()}
    ids = [by_name[f"{i:02d}.png"] for i in range(total)]
    labels = {i: [Label("cat")] for i in ids[:cats]} | {i: [Label("dog")] for i in ids[cats : cats + dogs]}
    save_annotations(store.dir(project.id), AnnotationSet(project.task, ["cat", "dog"], labels, {}))
    if not embed:
        return store, project.id, ids
    rng = np.random.default_rng(0)
    direction = [0] * cats + [1] * dogs + [n % 2 for n in range(free)]
    vectors = np.array([np.eye(2)[d] + rng.normal(0, 0.05, 2) for d in direction])
    SimilarityStore(store.dir(project.id)).save_vectors(ids, vectors, "fake")
    return store, project.id, ids


def test_suggest_labels_the_free_images_with_the_class_of_their_neighbours(tmp_path):
    store, pid, ids = _project(tmp_path)
    result = neighbours.suggest(store, pid, ids)
    assert (result.images, result.considered, result.no_embedding, result.skipped) == (4, 4, 0, [])
    assert result.classes == ["cat", "dog"] and result.backup
    found = load_annotations(store.dir(pid)).images
    guesses = [found[i][0] for i in ids[10:]]
    assert [g.label for g in guesses] == ["cat", "dog", "cat", "dog"]
    assert all(g.model == "neighbours" and 0.9 <= g.score <= 1 for g in guesses)
    assert neighbours.suggest(store, pid, ids).images == 0  # nothing free is left


def test_suggest_counts_the_free_images_that_are_not_on_the_map(tmp_path):
    store, pid, ids = _project(tmp_path)
    result = neighbours.suggest(store, pid, [*ids[10:12], "not-on-the-map"])
    assert (result.considered, result.no_embedding, result.images) == (3, 1, 2)


def test_suggest_with_nothing_free_writes_nothing(tmp_path):
    store, pid, ids = _project(tmp_path)
    result = neighbours.suggest(store, pid, ids[:10])
    assert (result.considered, result.images, result.backup) == (0, 0, "")


def test_suggest_leaves_alone_an_image_that_cannot_be_saved(tmp_path, monkeypatch):
    store, pid, ids = _project(tmp_path)
    monkeypatch.setattr(neighbours.edit, "save_image_labels", Raises(CodedError("revision_changed", "moved")))
    result = neighbours.suggest(store, pid, ids[10:])
    assert result.images == 0 and [s["problem"] for s in result.skipped] == ["revision_changed"] * 4


def test_suggest_refuses_what_it_cannot_do(tmp_path):
    store, pid, ids = _project(tmp_path, dogs=4)
    with pytest.raises(CodedError) as few:
        neighbours.suggest(store, pid, ids)
    assert few.value.code == "neighbours_few_examples" and few.value.params["counts"] == "dog 4"
    store, pid, ids = _project(tmp_path / "other", task="detection")
    with pytest.raises(CodedError) as other:
        neighbours.suggest(store, pid, ids)
    assert other.value.code == "neighbours_not_classification"
    store, pid, ids = _project(tmp_path / "none", embed=False)
    with pytest.raises(CodedError) as none:
        neighbours.suggest(store, pid, ids)
    assert none.value.code == "neighbours_no_embeddings"
