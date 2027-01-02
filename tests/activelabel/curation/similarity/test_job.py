from functools import partial, partialmethod
from types import SimpleNamespace

import numpy as np
import pytest
from api_client import make_client, upload
from sample_images import make_image
from training_fakes import FAKE_EMBED, FakeEnv
from training_fakes import wait_for as poll

from activelabel.core import optional
from activelabel.core.errors import CodedError
from activelabel.curation.checks import issues
from activelabel.curation.similarity import embedding_models, parts
from activelabel.curation.similarity import job as similarity_job
from activelabel.images import similarity_index as similarity
from activelabel.images.manifest import Manifest
from activelabel.training.environment import weights_cache
from activelabel.training.runs.runner import TrainingRunner

FINISHED = ("done", "failed", "cancelled")
#: Seconds a queued job may take to reach a state: generous, because the suite also runs in parallel
#: (pytest-xdist) on a loaded machine; the state is polled, so a fast job does not wait for it.
DEADLINE = 240


def wait_for(predicate, timeout=DEADLINE):
    """Poll ``predicate`` until it is truthy, for up to ``timeout`` seconds (``DEADLINE`` by default).

    Args:
        predicate: called every few milliseconds.
        timeout: the longest wait, in seconds.

    Returns:
        The first truthy value of ``predicate``.
    """
    return poll(predicate, timeout)


@pytest.fixture
def setup(tmp_path, monkeypatch):
    """A project with 9 images and a runner whose embeddings worker is the fake one (no torch)."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(9)]
    assert upload(client, 1, paths).status_code == 200
    (tmp_path / "embed.py").write_text(FAKE_EMBED)
    runner = TrainingRunner(
        tmp_path / "ws",
        state.store.dir,
        lambda: [1],
        environment=FakeEnv(tmp_path / "ws"),
        scripts=lambda kind: tmp_path / "train.py",
        poll=0.05,
    )
    state.runner = runner
    published = []
    monkeypatch.setattr(similarity_job, "_publish", lambda *args: published.append(args) or "")
    yield client, state, runner, published
    runner.shutdown()


def finished(state):
    return lambda: (
        (s := similarity.SimilarityStore(state.store.dir(1)).read()).get("status") in FINISHED and s
    )


def test_the_map_is_computed_in_the_queue_and_saved(setup):
    client, state, runner, published = setup
    queued = similarity_job.start(runner, state.project(1), state.store.dir(1))
    assert queued["status"] == "queued" and queued["job"]
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert sorted(g["size"] for g in done["groups"]) == [3, 6]  # 9 // 4 = 2 groups (#3198)
    job = wait_for(lambda: (j := runner.tool_job(queued["job"])) and j.status == "done" and j)
    assert job.result == {"images": 9, "groups": 2}  # what the Activity says of the map (#4581)
    assert done["backbone"] == embedding_models.DEFAULT and done["unreadable"] == []
    assert runner.environment.ensured == [list(similarity_job.PACKAGES)]
    ids, vectors, _ = similarity.SimilarityStore(state.store.dir(1)).load_vectors()
    assert len(ids) == 9 and vectors.shape == (9, 8)
    assert len(published) == 1
    # the status is saved before the worker's ``finally`` removes the temporary folder: wait for it
    assert wait_for(lambda: not list(runner.tmp_root.iterdir()), 10)
    active = {r.id for r in state.manifest(1).active()}
    assert similarity_job.state(runner, state.store.dir(1), active)["outdated"] is False


def test_unreadable_images_are_listed_and_not_outdated(setup):
    client, state, runner, _ = setup
    similarity_job.start(runner, state.project(1), state.store.dir(1), device="skip")
    done = wait_for(finished(state))
    assert len(done["unreadable"]) == 1 and len(done["points"]["ids"]) == 8
    active = {r.id for r in state.manifest(1).active()}
    assert similarity_job.state(runner, state.store.dir(1), active)["outdated"] is False


def test_a_worker_error_is_kept_and_the_previous_map_stays(setup):
    client, state, runner, _ = setup
    similarity_job.start(runner, state.project(1), state.store.dir(1))
    wait_for(finished(state))
    similarity_job.start(runner, state.project(1), state.store.dir(1), device="fail")
    failed = wait_for(finished(state))
    assert failed["status"] == "failed" and "boom" in failed["error"]
    assert len(failed["points"]["ids"]) == 9  # the last good map is still shown


def test_cancel_stops_the_worker(setup):
    client, state, runner, _ = setup
    similarity_job.start(runner, state.project(1), state.store.dir(1), device="slow")
    wait_for(lambda: similarity.SimilarityStore(state.store.dir(1)).read().get("phase") == "embedding")
    similarity_job.cancel(runner, 1, state.store.dir(1))
    assert wait_for(finished(state))["status"] == "cancelled"


class _Noting:
    """Stands for ``runner.run_worker`` and notes how many images each run of the worker is given."""

    def __init__(self, real, seen):
        self.real, self.seen = real, seen

    def __call__(self, project_id, worker, spec, *args):
        self.seen.append(len(spec["items"]))
        return self.real(project_id, worker, spec, *args)


def _items_given(runner, seen):
    """Wrap ``runner.run_worker`` so it notes how many images each run of the worker is given."""
    runner.run_worker = _Noting(runner.run_worker, seen)


def test_a_map_cut_short_goes_on_with_the_images_it_had_not_embedded(setup):
    """#3437: the embeddings made before a cancel are kept; the next run embeds only the rest."""
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    seen: list[int] = []
    _items_given(runner, seen)
    similarity_job.start(runner, state.project(1), project_dir, device="slow")
    wait_for(lambda: len(parts.kept(project_dir, embedding_models.DEFAULT, set(_ids(state)))) == 1)
    similarity_job.cancel(runner, 1, project_dir)
    assert wait_for(finished(state))["status"] == "cancelled"
    stopped = similarity_job.state(runner, project_dir, set(_ids(state)))
    assert stopped["left"] == 8 and stopped["asked"]["device"] == "slow"  # Retomar asks the same again
    similarity_job.start(runner, state.project(1), project_dir)
    done = wait_for(lambda: (s := finished(state)()) and s["status"] != "cancelled" and s)
    assert done["status"] == "done", done.get("error")
    assert seen == [9, 8]  # the image of the first run is not embedded again
    assert len(done["points"]["ids"]) == 9
    assert not (project_dir / parts.FOLDER).exists()  # saved with the map: the parts are gone


def test_with_every_image_kept_the_worker_does_not_run(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    folder = parts.folder(project_dir, embedding_models.DEFAULT)
    folder.mkdir(parents=True)
    ids = _ids(state)
    np.savez(folder / "part-a.npz", ids=np.array(ids), vectors=np.eye(9, 8, dtype=np.float32))
    seen: list[int] = []
    _items_given(runner, seen)
    similarity_job.start(runner, state.project(1), project_dir)
    assert wait_for(finished(state))["status"] == "done" and seen == []
    assert sorted(similarity.SimilarityStore(project_dir).load_vectors()[0]) == sorted(ids)


def _ids(state):
    return [r.id for r in state.manifest(1).active()]


def test_cancel_while_queued_never_starts(setup):
    client, state, runner, _ = setup
    gate: list[bool] = []
    blocker = runner.enqueue_tool(1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30))
    similarity_job.start(runner, state.project(1), state.store.dir(1))
    assert similarity_job.cancel(runner, 1, state.store.dir(1))["status"] == "cancelled"
    gate.append(True)
    wait_for(lambda: runner.tool_job(blocker).status == "done")
    assert similarity.SimilarityStore(state.store.dir(1)).read()["status"] == "cancelled"
    assert similarity_job.cancel(runner, 1, state.store.dir(1))["status"] == "cancelled"  # nothing to cancel


def test_a_computation_left_by_a_previous_start_is_interrupted(setup):
    client, state, runner, _ = setup
    similarity.SimilarityStore(state.store.dir(1)).update(status="running", job="gone")
    shown = similarity_job.state(runner, state.store.dir(1), set())
    assert shown["status"] == "failed" and shown["error"] == "interrupted"
    assert similarity_job.state(runner, state.store.dir(2), set()) == {}


def test_no_image_fails_with_a_message(setup, tmp_path):
    client, state, runner, _ = setup
    client.post("/api/projects", json={"name": "Empty", "task": "classification", "classes": ["a"]})
    similarity_job.start(runner, state.project(2), state.store.dir(2))
    store = similarity.SimilarityStore(state.store.dir(2))
    done = wait_for(lambda: store.read().get("status") in FINISHED and store.read())
    assert done["status"] == "failed" and "no image" in done["error"]


def database_down(*args):
    raise RuntimeError("database down")


def test_publish_reports_a_fiftyone_failure_without_losing_the_map(monkeypatch, tmp_path):
    monkeypatch.setattr(similarity_job.push, "sync_dataset", database_down)
    assert similarity_job._publish(SimpleNamespace(id=1), None, tmp_path, {}) == "database down"


def test_publish_keeps_only_a_code_when_the_database_did_not_answer(monkeypatch, tmp_path):
    """#3453: no pymongo dump on the map, the interface says it in its own words."""
    monkeypatch.setattr(similarity_job.push, "sync_dataset", raise_timeout(ServerSelectionTimeoutError))
    assert similarity_job._publish(SimpleNamespace(id=1), None, tmp_path, {}) == "fiftyone_unavailable"


def test_publish_sends_the_embeddings_with_their_ids_and_only_those_of_the_map_model(monkeypatch, tmp_path):
    """#4315: FiftyOne matches each point to its own row; another model's rows are not sent at all."""
    sent = []
    monkeypatch.setattr(similarity_job.push, "sync_dataset", lambda *args: "dataset")
    monkeypatch.setattr(similarity_job, "load_annotations", lambda folder: {})
    monkeypatch.setattr(similarity_job.similarity_fiftyone, "publish", lambda *args: sent.append(args[2]))
    store = similarity.SimilarityStore(tmp_path)
    store.update(backbone="dinov2_small")
    store.save_vectors(["b", "a"], np.eye(2, 4, dtype=np.float32), "dinov2_small")
    assert similarity_job._publish(SimpleNamespace(id=1), None, tmp_path, {}) == ""
    ids, vectors = sent[0]
    assert ids == ["b", "a"] and vectors.shape == (2, 4)
    store.save_vectors(["b", "a"], np.eye(2, 4, dtype=np.float32), "dinov2_base")  # saved, then cancelled
    similarity_job._publish(SimpleNamespace(id=1), None, tmp_path, {})
    assert sent[1] is None


class ServerSelectionTimeoutError(Exception):
    """Stands for pymongo's error of a database that did not answer (named as pymongo names it)."""


def raise_timeout(kind):
    """A ``sync_dataset`` that raises ``kind`` with a long technical text, as pymongo does."""
    return partial(
        raise_it, kind("localhost:1: [WinError 10061], Topology Description: <TopologyDescription>")
    )


def raise_it(exc, *args):
    raise exc


def test_republish_sends_the_saved_map_again_and_keeps_the_outcome(setup):
    client, state, runner, published = setup
    store = similarity.SimilarityStore(state.store.dir(1))
    store.update(
        points={"ids": ["a"], "xy": [[0, 0]], "group": [0]},
        fiftyone_error="",
        clustering={
            "status": "done",
            "fiftyone_error": "fiftyone_unavailable",
        },  # the regrouping did not reach it
    )
    similarity_job.republish(state.project(1), state.store.dir(1), SimpleNamespace(update=lambda **kw: None))
    assert published[-1][3] == {"points": {"ids": ["a"], "xy": [[0, 0]], "group": [0]}}
    assert store.read()["fiftyone_error"] == "" and store.read()["clustering"]["fiftyone_error"] == ""


def test_republish_without_a_map_is_refused(setup):
    client, state, runner, _ = setup
    with pytest.raises(CodedError):
        similarity_job.republish(
            state.project(1), state.store.dir(1), SimpleNamespace(update=lambda **kw: None)
        )


def test_images_to_embed_skips_missing_files(setup):
    client, state, runner, _ = setup
    manifest = state.manifest(1)
    first = manifest.active()[0]
    manifest.file_path(first).unlink()
    items = similarity_job.images_to_embed(manifest)
    assert len(items) == 8 and first.id not in {i["id"] for i in items}


# -- the global queue (#604): lane of the device and its cancel button --------------------------


def test_the_map_waits_in_the_lane_of_its_device(setup):
    client, state, runner, _ = setup
    data = similarity_job.start(runner, state.project(1), state.store.dir(1), device="slow")
    job = runner.tool_job(data["job"])
    assert job is not None and job.kind == similarity_job.KIND and job.device == "slow"
    similarity_job.cancel(runner, 1, state.store.dir(1))  # the fake "slow" device never ends by itself
    wait_for(finished(state))


def test_the_queue_cancel_button_kills_the_running_worker(setup):
    client, state, runner, _ = setup
    data = similarity_job.start(runner, state.project(1), state.store.dir(1), device="slow")
    wait_for(lambda: similarity.SimilarityStore(state.store.dir(1)).read().get("phase") == "embedding")
    assert runner.cancel_job(data["job"]) is True
    assert wait_for(finished(state))["status"] == "cancelled"


def test_the_queue_cancel_button_on_a_waiting_map(setup):
    client, state, runner, _ = setup
    gate: list[bool] = []
    blocker = runner.enqueue_tool(1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30))
    data = similarity_job.start(runner, state.project(1), state.store.dir(1))
    assert runner.cancel_job(data["job"]) is True
    assert similarity.SimilarityStore(state.store.dir(1)).read()["status"] == "cancelled"
    assert runner.tool_job(data["job"]).status == "cancelled"
    gate.append(True)
    wait_for(lambda: runner.tool_job(blocker).status == "done")


def test_publish_without_fiftyone_gives_a_readable_message(monkeypatch, tmp_path):
    monkeypatch.setattr(similarity_job.optional, "FIFTYONE", False)
    monkeypatch.setattr(similarity_job.push, "sync_dataset", database_down)  # must not be called
    message = similarity_job._publish(SimpleNamespace(id=1), None, tmp_path, {})
    assert "FiftyOne is not installed" in message and optional.FIFTYONE_INSTALL in message


def test_an_image_without_its_file_is_listed_so_the_new_map_is_not_outdated(setup):
    """Found in a real run: an image whose file was deleted was left out silently, so a map just computed
    said "the images changed since this map"; it is now listed with the unreadable ones."""
    client, state, runner, _ = setup
    manifest = state.manifest(1)
    first = manifest.active()[0]
    manifest.file_path(first).unlink()
    similarity_job.start(runner, state.project(1), state.store.dir(1))
    done = wait_for(finished(state))
    assert done["status"] == "done" and done["unreadable"] == [first.id]
    active = {r.id for r in state.manifest(1).active()}
    assert similarity_job.state(runner, state.store.dir(1), active)["outdated"] is False


def test_the_near_duplicates_are_flagged_before_the_map_says_done(setup, monkeypatch):
    """Whoever reads a finished map reads its near duplicates too, not those of the previous map (#1737)."""
    client, state, runner, _ = setup
    seen = []
    store = similarity.SimilarityStore(state.store.dir(1))
    monkeypatch.setattr(similarity_job, "refresh_duplicates", lambda manifest: seen.append(store.read()))
    similarity_job.start(runner, state.project(1), state.store.dir(1))
    assert wait_for(finished(state))["status"] == "done"
    assert [(s["status"], bool(s["groups"])) for s in seen] == [("running", True)]


def test_a_new_map_flags_its_near_pairs_as_near_duplicates_when_the_images_were_analysed(setup):
    client, state, runner, published = setup
    project_dir = state.store.dir(1)
    manifest = Manifest(project_dir)
    similarity_job.refresh_duplicates(manifest)  # never analyzed: nothing to flag
    assert all(not r.issues for r in manifest.active())
    first, second = [r.id for r in manifest.active()][:2]
    measured = {"metrics": {"brightness": 128.0}}
    hashes = [
        "0000000000000000",
        "ffffffffffffffff",
        "0f0f0f0f0f0f0f0f",
        "f0f0f0f0f0f0f0f0",
        "00ff00ff00ff00ff",
    ]
    hashes += ["ff00ff00ff00ff00", "3333333333333333", "cccccccccccccccc", "5555555555555555"]
    manifest.update({r.id: {**measured, "phash": h} for r, h in zip(manifest.active(), hashes, strict=True)})
    similarity.SimilarityStore(project_dir).update(near_pairs=[[first, second, 0.001]])
    similarity_job.refresh_duplicates(manifest)
    flagged = [r.id for r in Manifest(project_dir).active() if "near_duplicate" in r.issues]
    assert len(flagged) == 1 and flagged[0] in (first, second)


def test_a_failed_refresh_of_the_duplicates_is_only_logged(setup, monkeypatch, caplog):
    client, state, runner, published = setup
    manifest = Manifest(state.store.dir(1))
    manifest.update({r.id: {"metrics": {"brightness": 128.0}} for r in manifest.active()})
    monkeypatch.setattr(issues, "flag_issues", lambda m: 1 / 0)
    similarity_job.refresh_duplicates(manifest)
    assert "near duplicates" in caplog.text


def test_a_model_is_recorded_with_the_map_and_its_packages_are_installed(setup):
    client, state, runner, _ = setup
    queued = similarity_job.start(runner, state.project(1), state.store.dir(1), model="dinov2_small")
    assert queued["status"] == "queued"
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert done["backbone"] == "dinov2_small"
    assert runner.environment.ensured == [list(embedding_models.packages("dinov2_small"))]
    assert "transformers" in runner.environment.ensured[0]
    assert similarity.SimilarityStore(state.store.dir(1)).load_vectors()[2] == "dinov2_small"


def test_computing_with_another_model_replaces_the_map_and_never_mixes(setup):
    client, state, runner, _ = setup
    store = similarity.SimilarityStore(state.store.dir(1))
    similarity_job.start(runner, state.project(1), state.store.dir(1))
    assert wait_for(finished(state))["backbone"] == embedding_models.DEFAULT
    similarity_job.start(runner, state.project(1), state.store.dir(1), model="dinov2_base")
    done = wait_for(
        lambda: (s := store.read()).get("backbone") == "dinov2_base" and s.get("status") in FINISHED and s
    )
    assert done["status"] == "done" and store.load_map_vectors()[2] == "dinov2_base"


def test_a_failed_computation_with_a_new_model_leaves_no_usable_mixed_embeddings(setup):
    client, state, runner, published = setup
    store = similarity.SimilarityStore(state.store.dir(1))
    similarity_job.start(runner, state.project(1), state.store.dir(1))
    wait_for(finished(state))
    assert store.load_map_vectors() is not None
    store.save_vectors(*store.load_vectors()[:2], "dinov2_small")  # what a run saves before the map changes
    assert store.read()["backbone"] == embedding_models.DEFAULT and store.load_map_vectors() is None


def test_an_unknown_model_is_refused_before_anything_is_queued(setup):
    client, state, runner, _ = setup
    with pytest.raises(CodedError) as error:
        similarity_job.start(runner, state.project(1), state.store.dir(1), model="dinov3_small")
    assert error.value.code == "embedding_model_unknown"
    assert similarity.SimilarityStore(state.store.dir(1)).read() == {}


def test_a_chosen_grouping_is_applied_by_the_job_and_saved_with_the_map(setup):
    client, state, runner, _ = setup
    grouping = {"method": "kmeans", "groups": 2, "min_size": 5}
    similarity_job.start(runner, state.project(1), state.store.dir(1), grouping=grouping)
    done = wait_for(finished(state))
    assert done["status"] == "done", done.get("error")
    assert sorted(g["size"] for g in done["groups"]) == [4, 5] or len(done["groups"]) == 2
    assert set(done["points"]["group"]) == {0, 1}
    assert done["clustering"]["method"] == "kmeans" and done["clustering"]["groups"] == 2
    assert done["clustering"]["status"] == "done"
    assert done["grouping"] == {"method": "kmeans", "groups": 2}  # what the map's header shows (#1739)


def test_the_automatic_grouping_leaves_the_map_as_it_is(setup):
    client, state, runner, _ = setup
    similarity_job.start(runner, state.project(1), state.store.dir(1), grouping={"method": "auto"})
    done = wait_for(finished(state))
    assert len(done["groups"]) == 2 and done["clustering"] == {}
    assert done["grouping"] == {"method": "auto"}


def test_a_grouping_out_of_range_is_refused_before_queueing(setup):
    client, state, runner, _ = setup
    with pytest.raises(CodedError) as err:
        similarity_job.start(
            runner, state.project(1), state.store.dir(1), grouping={"method": "kmeans", "groups": 1}
        )
    assert err.value.code == "cluster_groups_range"
    assert similarity.SimilarityStore(state.store.dir(1)).read().get("status") is None
    response = client.post("/api/projects/1/curation/similarity", json={"grouping": {"method": "nope"}})
    assert response.status_code == 400 and response.json()["code"] == "cluster_method_unknown"


#: The fake embeddings worker that also "downloads" its weights where TORCH_HOME says, once.
DOWNLOADING_EMBED = FAKE_EMBED.replace(
    "spec = json.loads",
    "import os\n"
    "_w = Path(os.environ['TORCH_HOME']) / 'hub' / 'net.pth'\n"
    "print(json.dumps({'event': 'fetched', 'again': _w.exists()}), flush=True)\n"
    "_w.parent.mkdir(parents=True, exist_ok=True)\n"
    "_w.write_bytes(b'w' * 10)\n"
    "spec = json.loads",
    1,
)


def _update_noting_phase(self, update, phases, **fields):
    """``SimilarityStore.update`` that notes the phase and total it is given."""
    phases.append((fields.get("phase"), fields.get("total")))
    return update(self, **fields)


def test_the_weights_are_downloaded_once_per_model_and_the_phase_says_so(setup, tmp_path, monkeypatch):
    """#1736: every map downloaded its weights again, and showed "Reading 0 of N" meanwhile."""
    client, state, runner, _ = setup
    (tmp_path / "embed.py").write_text(DOWNLOADING_EMBED)
    phases = []
    spy = partialmethod(_update_noting_phase, similarity.SimilarityStore.update, phases)
    monkeypatch.setattr(similarity.SimilarityStore, "update", spy)
    for _ in range(2):
        similarity_job.start(runner, state.project(1), state.store.dir(1))
        assert wait_for(finished(state))["status"] == "done"
    cache = weights_cache.cache_dir(tmp_path / "ws")
    assert (cache / "t" / "hub" / "net.pth").is_file()  # the weights cache is off, the map uses it anyway
    assert weights_cache.has_model(tmp_path / "ws", embedding_models.DEFAULT)
    started = [p for p in phases if p[0] in ("weights", "embedding")]
    assert started[0] == ("weights", 0)  # the first map downloads, and counts no image yet
    assert ("weights", 0) not in started[1:]  # the second only reads, knowing its 9 images (#3403)
    assert ("embedding", 9) in started[1:]
    queued = similarity_job.start(runner, state.project(1), state.store.dir(1))
    assert (queued["done"], queued["total"]) == (0, 0)  # the queue shows no count of the previous map
    wait_for(finished(state))


def test_the_weights_are_kept_as_cached_once_the_first_image_is_read_even_if_the_run_is_cut(tmp_path):
    """#3640: a run cut after the download left the weights unrecorded, so the next said "downloading"."""
    workspace = tmp_path / "ws"
    cache = weights_cache.cache_dir(workspace)
    (cache / "t").mkdir(parents=True)
    (cache / "t" / "net.pth").write_bytes(b"w")
    store = similarity.SimilarityStore(tmp_path)
    events = similarity_job.EmbedEvents(store, SimpleNamespace(update=lambda **kw: None))
    events.on_first_progress = partial(weights_cache.remember_model, workspace, embedding_models.DEFAULT)
    assert not weights_cache.has_model(workspace, embedding_models.DEFAULT)
    events({"event": "progress", "step": 1, "steps": 9})
    assert weights_cache.has_model(workspace, embedding_models.DEFAULT)
    assert events.on_first_progress is None


def test_the_state_says_when_the_images_began_to_be_read(tmp_path):
    """The estimate counted the environment and the download as reading time (#3698)."""
    store = similarity.SimilarityStore(tmp_path)
    events = similarity_job.EmbedEvents(store, SimpleNamespace(update=lambda **kw: None))
    events.on_first_progress = lambda: None
    events({"event": "progress", "step": 1, "steps": 9})
    first = store.read()["read_started"]
    assert first
    events._last = 0.0
    events({"event": "progress", "step": 2, "steps": 9})
    assert store.read()["read_started"] == first  # only the first image sets it


class _Watch:
    """A weights watch that only keeps the function it reports with."""

    def __init__(self, reports, folder, size_mb, report):
        reports.append(report)

    def start(self):
        pass


def test_the_download_bytes_never_replace_the_count_of_images_once_reading_starts(tmp_path, monkeypatch):
    """The watch wrote its bytes after the first image was read: "10,000,000 of 10,000,000" images."""
    store = similarity.SimilarityStore(tmp_path)
    store.update(phase="weights", done=0, total=0)
    reports = []
    monkeypatch.setattr(similarity_job, "WeightsWatch", partial(_Watch, reports))
    assert similarity_job._watch_download(store, tmp_path, embedding_models.DEFAULT, cached=False) is not None
    reports[0](5, 10)
    assert (store.read()["done"], store.read()["total"]) == (5, 10)
    store.update(phase="embedding", done=3, total=92)
    reports[0](10, 10)  # a reading of the cache folder that was already under way
    assert (store.read()["done"], store.read()["total"]) == (3, 92)


def _build_map_noting_queue(runner, seen, build, ids, vectors):
    """``build_map`` that notes the progress the queue shows for the running job while the map is built."""
    items = runner.scheduler.snapshot(1)["items"]
    seen.extend((i["done"], i["total"]) for i in items if i["status"] == "running")
    return build(ids, vectors)


def test_the_queue_shows_no_count_while_the_map_is_built(setup, monkeypatch):
    """#2278: the bar read 100% (all the images read) while the map was still being built."""
    client, state, runner, _ = setup
    seen = []
    monkeypatch.setattr(
        similarity, "build_map", partial(_build_map_noting_queue, runner, seen, similarity.build_map)
    )
    similarity_job.start(runner, state.project(1), state.store.dir(1))
    assert wait_for(finished(state))["status"] == "done"
    assert seen == [(0, 0)]


def test_the_new_map_is_saved_before_fiftyone_gets_it(setup, monkeypatch):
    """#3399: while the map is published the saved state already holds the new map (and its groups)."""
    client, state, runner, _ = setup
    seen = []
    store = similarity.SimilarityStore(state.store.dir(1))
    monkeypatch.setattr(similarity_job, "_publish", lambda *args: seen.append(store.read()) or "")
    similarity_job.start(runner, state.project(1), state.store.dir(1))
    assert wait_for(finished(state))["status"] == "done"
    (during,) = seen
    assert (during["status"], during["phase"]) == ("running", "fiftyone")
    assert len(during["points"]["ids"]) == 9 and during["groups"]
    assert during["backbone"] == embedding_models.DEFAULT


def test_only_a_stopped_computation_asked_with_its_settings_can_go_on(setup):
    client, state, runner, _ = setup
    project_dir = state.store.dir(1)
    asked = {"model": embedding_models.DEFAULT, "device": "cpu", "grouping": {}}
    ids = set(_ids(state))
    folder = parts.folder(project_dir, embedding_models.DEFAULT)
    folder.mkdir(parents=True)
    np.savez(folder / "part-a.npz", ids=np.array(sorted(ids)[:3]), vectors=np.eye(3, 8, dtype=np.float32))
    for data, left in (
        ({"status": "cancelled", "asked": asked}, 6),
        ({"status": "failed", "error": "interrupted", "asked": asked}, 6),
        ({"status": "failed", "error": "boom", "asked": asked}, 0),
        ({"status": "cancelled"}, 0),  # saved before Retomar existed: nothing says what to ask again
        ({"status": "done", "asked": asked}, 0),
    ):
        assert similarity_job.left(project_dir, data, ids) == left, data
    other = {"status": "cancelled", "asked": {**asked, "model": "x"}}
    assert similarity_job.left(project_dir, other, ids) == 0


def test_a_queued_map_says_its_place_in_the_queue(monkeypatch, tmp_path):
    """#3990: like an evaluation, the waiting map tells its place in its lane; a running one does not."""
    entry = {"status": "queued", "job": "j1"}
    saved = SimpleNamespace(state=lambda _runner: dict(entry))
    monkeypatch.setattr(similarity_job, "lifecycle", lambda _dir: saved)
    runner = SimpleNamespace(scheduler=SimpleNamespace(position=lambda job: 2 if job == "j1" else None))
    assert similarity_job.state(runner, tmp_path, set())["queue_position"] == 2
    entry["status"] = "running"
    assert "queue_position" not in similarity_job.state(runner, tmp_path, set())
