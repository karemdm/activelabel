import numpy as np
import pytest
from api_client import make_client, upload
from sample_images import make_image
from training_fakes import FAKE_EMBED, FAKE_EMBED_TEXT, FakeEnv, wait_for

from activelabel.core import optional
from activelabel.core.errors import CodedError
from activelabel.curation.similarity import parts
from activelabel.curation.text_search import job as text_search_job
from activelabel.curation.text_search import search as text_search
from activelabel.curation.text_search import warm
from activelabel.images import similarity_index as similarity
from activelabel.labels.model import load_annotations
from activelabel.training.runs.runner import TrainingRunner

FINISHED = ("done", "failed", "cancelled")
CLIP = "clip_vit_b32"
SIGLIP = "siglip_base"
# the image worker with 4-D rows, the size of the fake texts
FAKE_EMBED_4D = (
    FAKE_EMBED.replace("np.zeros(8)", "np.zeros(4)")
    .replace("normal(0, 0.1, 8)", "normal(0, 0.1, 4)")
    .replace("reshape(len(rows), 8)", "reshape(len(rows), 4)")
)
PUBLISH = text_search_job._publish  # the fixture replaces it


class ReadyEnv(FakeEnv):
    """A training environment that has every package (the fake one lists only torch)."""

    def missing(self, packages):
        return []


class EmptyEnv(FakeEnv):
    """A training environment that was removed."""

    def missing(self, packages):
        return list(packages)


def save_map(project_dir, ids, backbone=CLIP):
    """A map whose image k points along axis k % 4 (the fake text worker makes one-hot texts)."""
    vectors = np.zeros((len(ids), 4), dtype=np.float32)
    for k in range(len(ids)):
        vectors[k, k % 4] = 1.0
    store = similarity.SimilarityStore(project_dir)
    store.save_vectors(ids, vectors, backbone)
    store.update(
        status="done",
        backbone=backbone,
        points={"ids": ids, "xy": [[0, 0]] * len(ids), "group": [0] * len(ids)},
    )


@pytest.fixture
def setup(tmp_path, monkeypatch):
    """A project of 6 images and 3 classes with a CLIP map, and a runner whose text worker is the fake one."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["c0", "c1", "c2"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(6)]
    assert upload(client, 1, paths).status_code == 200
    (tmp_path / "embed_text.py").write_text(FAKE_EMBED_TEXT)
    runner = TrainingRunner(
        tmp_path / "ws",
        state.store.dir,
        lambda: [1],
        environment=ReadyEnv(tmp_path / "ws"),
        scripts=lambda kind: tmp_path / "train.py",
        poll=0.05,
    )
    state.runner = runner
    ids = [r.id for r in state.manifest(1).active()]
    save_map(state.store.dir(1), ids)
    written = []
    monkeypatch.setattr(text_search_job, "_publish", lambda *args: written.append(args) or "")
    yield state, runner, ids, written
    warm.TEXT_HELPERS.close()
    runner.shutdown()


def finished(state, kind):
    store = text_search_job.store_of(kind, state.store.dir(1))
    return lambda: (s := store.read()).get("status") in FINISHED and s


def published(state, kind):
    """Like ``finished``, but waits for the last phase: the status is ``done`` before the FiftyOne write."""
    store = text_search_job.store_of(kind, state.store.dir(1))
    return lambda: (s := store.read()).get("status") in FINISHED and not s.get("phase") and s


def test_a_search_ranks_the_images_by_the_description(setup):
    state, runner, ids, written = setup
    queued = text_search_job.start_search(runner, state.project(1), state.store.dir(1), "  a photo of 2 ")
    assert queued["status"] == "queued" and queued["asked"] == "a photo of 2" and "query" not in queued
    done = wait_for(published(state, text_search_job.SEARCH))
    assert done["status"] == "done", done.get("error")
    assert list(done["scores"])[0] == ids[2]  # the only image along the axis of the description
    assert done["scores"][ids[2]] == pytest.approx(1.0) and done["scores"][ids[0]] == 0.0
    assert done["backbone"] == CLIP and done["images"] == len(ids) and len(written) == 1
    assert done["query"] == "a photo of 2"
    left = [p for p in runner.tmp_root.iterdir() if not p.name.startswith(warm.PREFIX)]
    assert left == []  # no folder of a worker run once: the warm worker answered
    assert text_search.TextCache(state.store.dir(1)).get(CLIP, ["a photo of 2"]) is not None


def test_the_searches_after_the_first_ask_the_warm_worker_started_once(setup, tmp_path):
    """#3642: the model is loaded once, not at every search."""
    state, runner, ids, _ = setup
    for query in ("1", "a photo of 3"):
        text_search_job.start_search(runner, state.project(1), state.store.dir(1), query)
        done = wait_for(finished(state, text_search_job.SEARCH))
        assert done["status"] == "done", done.get("error")
    assert list(done["scores"])[0] == ids[3]
    assert (tmp_path / "served.txt").read_text().split() == [CLIP]  # one start for both
    helper = warm.TEXT_HELPERS.find(
        (str(runner.environment.python()), str(tmp_path / "embed_text.py"), CLIP, "cpu")
    )
    assert helper is not None and helper.alive()


def test_a_text_the_warm_worker_refuses_runs_the_worker_once(setup, tmp_path):
    state, runner, _, _ = setup
    never_ready = FAKE_EMBED_TEXT.replace('"ready"', '"nope"')
    (tmp_path / "embed_text.py").write_text(never_ready)
    text_search_job.start_search(runner, state.project(1), state.store.dir(1), "2")
    done = wait_for(finished(state, text_search_job.SEARCH))
    assert done["status"] == "done" and done["images"] == 6


def test_a_search_asked_again_reads_the_cache_and_needs_no_environment(setup, tmp_path):
    state, runner, ids, _ = setup
    text_search_job.start_search(runner, state.project(1), state.store.dir(1), "1")
    wait_for(finished(state, text_search_job.SEARCH))
    (tmp_path / "embed_text.py").write_text("raise SystemExit(3)")  # the worker would fail now
    runner.environment = EmptyEnv(tmp_path / "ws")
    text_search_job.start_search(runner, state.project(1), state.store.dir(1), "1")
    done = wait_for(finished(state, text_search_job.SEARCH))
    assert done["status"] == "done" and list(done["scores"])[0] == ids[1]


def test_zero_shot_suggests_a_class_per_image_with_its_confidence(setup):
    state, runner, ids, written = setup
    queued = text_search_job.start_zero_shot(runner, state.project(1), state.store.dir(1), "class {}")
    assert queued["asked"] == "class {}"
    done = wait_for(published(state, text_search_job.ZERO_SHOT))
    assert done["status"] == "done", done.get("error")
    assert done["classes"] == ["c0", "c1", "c2"] and done["template"] == "class {}"
    label, confidence = done["predictions"][ids[1]]
    assert label == "c1" and confidence > 0.99  # softmax of CLIP: scale 10 on a cosine of 1 against 0
    assert done["predictions"][ids[3]][0] == "c0"  # axis 3 matches no class: all equal, the first wins
    assert {row["name"]: row["images"] for row in done["summary"]} == {"c0": 3, "c1": 2, "c2": 1}
    assert len(written) == 1


def test_zero_shot_never_touches_the_labels(setup):
    state, runner, ids, _ = setup
    before = load_annotations(state.store.dir(1))
    text_search_job.start_zero_shot(runner, state.project(1), state.store.dir(1))
    assert wait_for(finished(state, text_search_job.ZERO_SHOT))["status"] == "done"
    assert load_annotations(state.store.dir(1)) == before


def test_a_worker_error_is_kept_and_the_previous_result_stays(setup):
    state, runner, ids, _ = setup
    text_search_job.start_search(runner, state.project(1), state.store.dir(1), "2")
    wait_for(finished(state, text_search_job.SEARCH))
    text_search_job.start_search(runner, state.project(1), state.store.dir(1), "fail")
    failed = wait_for(finished(state, text_search_job.SEARCH))
    assert failed["status"] == "failed" and "boom" in failed["error"]
    assert list(failed["scores"])[0] == ids[2]  # the last good ranking is kept, with its description
    assert failed["query"] == "2" and failed["asked"] == "fail"


def test_cancel_stops_the_worker(setup):
    state, runner, _, _ = setup
    text_search_job.start_search(runner, state.project(1), state.store.dir(1), "slow")
    store = text_search_job.store_of(text_search_job.SEARCH, state.store.dir(1))
    wait_for(lambda: store.read().get("status") == "running")
    text_search_job.cancel(runner, 1, state.store.dir(1), text_search_job.SEARCH)
    assert wait_for(finished(state, text_search_job.SEARCH))["status"] == "cancelled"


def test_cancel_while_queued_never_starts(setup):
    state, runner, _, _ = setup
    gate: list[bool] = []
    blocker = runner.enqueue_tool(1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30))
    text_search_job.start_zero_shot(runner, state.project(1), state.store.dir(1))
    cancelled = text_search_job.cancel(runner, 1, state.store.dir(1), text_search_job.ZERO_SHOT)
    assert cancelled["status"] == "cancelled"
    gate.append(True)
    wait_for(lambda: runner.tool_job(blocker).status == "done")
    assert (
        text_search_job.store_of(text_search_job.ZERO_SHOT, state.store.dir(1)).read()["status"]
        == "cancelled"
    )
    assert (
        text_search_job.cancel(runner, 1, state.store.dir(1), text_search_job.ZERO_SHOT)["status"]
        == "cancelled"
    )


def test_a_job_left_by_a_previous_start_is_interrupted_and_another_model_makes_it_outdated(setup):
    state, runner, _, _ = setup
    store = text_search_job.store_of(text_search_job.ZERO_SHOT, state.store.dir(1))
    store.update(status="running", job="gone", backbone="siglip_base")
    shown = text_search_job.state(runner, state.store.dir(1), text_search_job.ZERO_SHOT)
    assert shown["status"] == "failed" and shown["error"] == "interrupted" and shown["outdated"] is True
    assert text_search_job.state(runner, state.store.dir(1), text_search_job.SEARCH) == {}


def test_a_search_keeps_its_own_model_so_it_is_never_outdated(setup):
    state, runner, _, _ = setup
    store = text_search_job.store_of(text_search_job.SEARCH, state.store.dir(1))
    store.update(status="done", backbone="siglip_base", query="a dog")
    assert text_search_job.state(runner, state.store.dir(1), text_search_job.SEARCH)["outdated"] is False


def test_the_model_a_search_embeds_itself_is_the_one_asked_unless_the_map_has_it(setup):
    state, _, _, _ = setup
    project_dir = state.store.dir(1)
    assert text_search_job.own_backbone(project_dir, "") == ""
    assert text_search_job.own_backbone(project_dir, CLIP) == ""  # the map's embeddings serve
    assert text_search_job.own_backbone(project_dir, SIGLIP) == SIGLIP
    with pytest.raises(CodedError) as err:
        text_search_job.own_backbone(project_dir, "mobilenet_v3_small")
    assert err.value.code == "text_model_needed"


def test_a_search_with_another_model_embeds_the_images_once_and_leaves_the_map(setup, tmp_path):
    state, runner, ids, _ = setup
    project_dir = state.store.dir(1)
    (tmp_path / "embed.py").write_text(FAKE_EMBED_4D)
    before = similarity.SimilarityStore(project_dir).read()
    text_search_job.start_search(runner, state.project(1), project_dir, "a photo of 1", SIGLIP)
    done = wait_for(published(state, text_search_job.SEARCH))
    assert done["status"] == "done", done.get("error")
    assert done["backbone"] == SIGLIP and done["asked_backbone"] == SIGLIP and done["images"] == len(ids)
    assert done["done"] == 0 and done["phase"] == ""  # the counts of the embeddings are gone with the job
    assert "sentencepiece" in runner.environment.ensured[-1]  # the packages of the model, as the map installs
    after = similarity.SimilarityStore(project_dir)
    assert after.read()["backbone"] == CLIP and after.read()["points"] == before["points"]
    assert after.load_map_vectors()[2] == CLIP
    assert parts.kept_ids(project_dir, SIGLIP, parts.SEARCH_FOLDER) == set(ids)
    assert not (project_dir / parts.FOLDER).exists()  # the parts of the map are another folder
    (tmp_path / "embed.py").unlink()  # a second search reads the kept embeddings: no worker runs
    text_search_job.start_search(runner, state.project(1), project_dir, "a photo of 2", SIGLIP)
    again = wait_for(published(state, text_search_job.SEARCH))
    assert again["status"] == "done", again.get("error")
    assert again["query"] == "a photo of 2"


def test_a_search_with_another_model_and_no_readable_image_fails_clearly(setup, tmp_path):
    state, runner, _, _ = setup
    (tmp_path / "embed.py").write_text(FAKE_EMBED_4D)
    for record in state.manifest(1).active():
        state.manifest(1).file_path(record).unlink()
    text_search_job.start_search(runner, state.project(1), state.store.dir(1), "a dog", SIGLIP)
    done = wait_for(finished(state, text_search_job.SEARCH))
    assert done["status"] == "failed" and "image" in done["error"]


def test_without_a_map_or_with_an_image_only_model_it_is_refused(setup):
    state, runner, ids, _ = setup
    similarity.SimilarityStore(state.store.dir(1)).clear()
    with pytest.raises(CodedError) as error:
        text_search_job.start_search(runner, state.project(1), state.store.dir(1), "x")
    assert error.value.code == "similarity_map_needed"
    save_map(state.store.dir(1), ids, backbone="mobilenet_v3_small")
    with pytest.raises(CodedError) as error:
        text_search_job.start_zero_shot(runner, state.project(1), state.store.dir(1))
    assert error.value.code == "text_model_needed" and error.value.params == {"model": "mobilenet_v3_small"}


def test_without_the_training_environment_the_error_says_what_is_missing(setup, tmp_path):
    state, runner, _, _ = setup
    runner.environment = EmptyEnv(tmp_path / "ws")
    with pytest.raises(CodedError) as error:
        text_search_job.start_search(runner, state.project(1), state.store.dir(1), "x")
    assert error.value.code == "text_environment_needed" and "transformers" in error.value.params["missing"]


def test_zero_shot_needs_two_classes_and_no_regression(setup):
    state, runner, _, _ = setup
    project = state.project(1)
    project.classes = ["only"]
    with pytest.raises(CodedError) as error:
        text_search_job.zero_shot_classes(project)
    assert error.value.code == "zero_shot_needs_classes"
    project.classes, project.task = ["a", "b"], "regression"
    with pytest.raises(CodedError):
        text_search_job.zero_shot_classes(project)


def test_without_fiftyone_the_result_is_kept_and_the_reason_told(setup, monkeypatch):
    state, runner, _, _ = setup
    monkeypatch.setattr(optional, "FIFTYONE", False)
    manifest = state.manifest(1)
    message = PUBLISH(state.project(1), manifest, state.store.dir(1), lambda dataset: None)
    assert "not installed" in message
