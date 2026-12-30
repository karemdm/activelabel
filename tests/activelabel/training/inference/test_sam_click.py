import hashlib
import http.server
import os
import threading
from functools import partial

import pytest
from api_client import make_client, upload
from sample_images import make_image
from training_fakes import FakeEnv, wait_for

from activelabel.core.errors import CodedError
from activelabel.jobs.jobs import Cancelled
from activelabel.training.inference import sam_click
from activelabel.training.inference.sam_helper import DECODER, ENCODER, HELPERS
from activelabel.training.runs.runner import TrainingRunner

TINY = sam_click.get_model(sam_click.DEFAULT)
MOBILE = sam_click.get_model("mobilesam")


@pytest.fixture
def setup(tmp_path):
    """A segmentation project of 2 images and a runner whose environment is this Python."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "segmentation", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(2)]
    assert upload(client, 1, paths).status_code == 200
    ws = tmp_path / "ws"
    runner = TrainingRunner(
        ws,
        state.store.dir,
        lambda: [1],
        environment=FakeEnv(ws),
        scripts=lambda kind: tmp_path / "x.py",
        poll=0.05,
    )
    ids = sorted(r.id for r in state.manifest(1).active())
    yield state, runner, ws, ids
    runner.shutdown()
    HELPERS.close()


def test_the_models_are_pinned_official_downloads():
    assert TINY.label == "SAM 2.1 Tiny" and TINY.licence == "Apache-2.0" and TINY.folder
    assert MOBILE.licence == "MIT" and not MOBILE.folder and "timm" in MOBILE.packages
    for model in sam_click.MODELS:
        for item in model.files:
            assert item.url.startswith("https://huggingface.co/") and "/resolve/" in item.url
            assert len(item.sha256) == 64
    assert TINY.size_mb == 156 and MOBILE.size_mb == 41
    with pytest.raises(CodedError) as caught:
        sam_click.get_model("sam9")
    assert caught.value.code == "sam_model_unknown"


def test_where_the_weights_and_embeddings_live(tmp_path):
    assert sam_click.weights_path(tmp_path, TINY) == tmp_path / "training" / "sam-click" / TINY.key
    assert sam_click.weights_path(tmp_path, MOBILE).name == "mobile_sam.pt"
    path = sam_click.cache_path(tmp_path, TINY, 3, "img")
    assert path == tmp_path / "training" / "sam-click" / "cache" / TINY.key / "3" / "img.npz"


def test_a_download_is_kept_only_with_its_checksum(tmp_path):
    source = tmp_path / "remote.bin"
    source.write_bytes(b"weights")
    good = sam_click.WeightFile("w.bin", source.as_uri(), hashlib.sha256(b"weights").hexdigest(), 7)
    target = tmp_path / "m" / "w.bin"
    sam_click.download_file(good, target, lambda: None)
    assert target.read_bytes() == b"weights"
    bad = sam_click.WeightFile("v.bin", source.as_uri(), "0" * 64, 7)
    with pytest.raises(CodedError) as caught:
        sam_click.download_file(bad, tmp_path / "m" / "v.bin", lambda: None)
    assert caught.value.code == "sam_weights_mismatch" and caught.value.params == {"file": "v.bin"}
    assert sorted(p.name for p in (tmp_path / "m").iterdir()) == ["w.bin"]


def test_needs_lists_the_weights_and_packages_until_they_are_there(setup):
    _, runner, ws, _ = setup
    needs = sam_click.needs(runner, ws, MOBILE)
    assert needs["weights_mb"] == 41 and needs["licence"] == "MIT"
    assert (
        "pillow" not in needs["packages"] and MOBILE.packages[-1] in needs["packages"]
    )  # FakeEnv has Pillow
    folder = sam_click.weights_dir(ws, MOBILE)
    folder.mkdir(parents=True)
    (folder / "mobile_sam.pt").write_bytes(b"0" * MOBILE.files[0].size)
    assert sam_click.weights_ready(ws, MOBILE) and sam_click.needs(runner, ws, MOBILE)["weights_mb"] == 0


def test_the_least_recently_used_embeddings_leave_the_cache(tmp_path):
    for k in range(4):
        path = sam_click.cache_path(tmp_path, TINY, 1, str(k))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")
        os.utime(path, ns=(k * 10**9, k * 10**9))
    assert sam_click.trim_cache(tmp_path, keep=2) == 2
    assert sorted(p.stem for p in (tmp_path / "training" / "sam-click" / "cache").rglob("*.npz")) == [
        "2",
        "3",
    ]


def test_prepare_encodes_once_then_each_click_decodes(setup):
    state, runner, ws, ids = setup
    project, project_dir = state.project(1), state.store.dir(1)
    with pytest.raises(CodedError) as caught:
        sam_click.decode(runner, ws, 1, ids[0], TINY, "cpu", {"points": [[0.5, 0.5, 1]]}, fake=True)
    assert caught.value.code == "sam_not_prepared"
    assert not sam_click.settled(runner, project_dir, ws, TINY, 1, ids), "#1666: nothing cached, no job"
    first = sam_click.prepare(runner, project, project_dir, ws, ids, TINY, "cpu", fake=True)
    assert first["ready"] == {ids[0]: False, ids[1]: False} and first["job"]["status"] == "queued"
    done = wait_for(lambda: (s := sam_click.store(project_dir).read()).get("status") == "done" and s)
    assert done["done"] == 2 and done["total"] == 2
    assert sam_click.settled(runner, project_dir, ws, TINY, 1, ids), "#1666: every image is cached"
    again = sam_click.prepare(runner, project, project_dir, ws, ids, TINY, "cpu", fake=True)
    assert again["ready"] == {ids[0]: True, ids[1]: True} and again["job"]["status"] == "done"
    answer = sam_click.decode(runner, ws, 1, ids[0], TINY, "cpu", {"points": [[0.5, 0.5, 1]]}, fake=True)
    areas = [c["area"] for c in answer["candidates"]]
    assert areas == sorted(areas) and answer["best"] == 2 and answer["candidates"][2]["score"] == 0.9
    three = {"points": [[0.5, 0.5, 1], [0.4, 0.4, 1]], "box": [0.1, 0.1, 0.9, 0.9]}
    single = sam_click.decode(runner, ws, 1, ids[0], TINY, "cpu", three, fake=True)
    assert len(single["candidates"]) == 1 and single["best"] == 0, "#3386: three prompts, one mask"
    asked = sam_click.decode(runner, ws, 1, ids[0], TINY, "cpu", {**three, "multimask": True}, fake=True)
    assert len(asked["candidates"]) == 3, "an explicit multimask wins"
    with pytest.raises(CodedError) as caught:
        sam_click.decode(runner, ws, 1, ids[0], TINY, "cpu", {"points": []}, fake=True)
    assert caught.value.code == "sam_bad_prompt"
    roles = sorted(key[-1] for key in HELPERS.helpers)
    assert roles == [DECODER, ENCODER], "#3321: a click never waits behind the encoder of the next images"
    decoder = sam_click.helper(runner, ws, TINY, "cpu", True)
    assert decoder is not sam_click.helper(runner, ws, TINY, "cpu", True, ENCODER) and decoder.threads >= 1


class Warm:
    def __init__(self, ready):
        self.is_ready, self.warmed = ready, False

    def ready(self):
        return self.is_ready

    def warm(self):
        self.warmed = True

    def stop(self):
        return False


def test_a_click_goes_to_the_encoder_only_while_the_decoder_loads(setup, monkeypatch):
    _, runner, ws, _ = setup
    key = (TINY.key, str(sam_click.weights_path(ws, TINY)), "cpu")
    loading, encoder = Warm(False), Warm(True)
    monkeypatch.setitem(HELPERS.helpers, (*key, DECODER), loading)
    monkeypatch.setitem(HELPERS.helpers, (*key, ENCODER), encoder)
    assert sam_click.clicker(runner, ws, TINY, "cpu", True) is encoder and loading.warmed
    loading.is_ready = True
    assert sam_click.clicker(runner, ws, TINY, "cpu", True) is loading
    encoder.is_ready, loading.is_ready = False, False
    assert sam_click.clicker(runner, ws, TINY, "cpu", True) is loading, "no worker loaded: the decoder loads"


def test_the_decoder_loads_when_the_annotator_opens_only_with_its_weights_on_disk(setup, monkeypatch):
    _, runner, ws, _ = setup
    idle = {"loaded": False, "loading": False}
    assert sam_click.preload(runner, ws, TINY, "cpu") == idle, "#3411: no weights, nothing loads"
    assert HELPERS.helpers == {}, "no worker is made before the weights are downloaded"
    first = sam_click.preload(runner, ws, TINY, "cpu", fake=True)
    assert first == {"loaded": False, "loading": True}, "the load runs in the background"
    assert wait_for(lambda: sam_click.loaded(ws, TINY, "cpu")), "#3411: the first click finds it loaded"
    assert sam_click.preload(runner, ws, TINY, "cpu", fake=True) == {"loaded": True, "loading": False}
    HELPERS.close()
    waited = sam_click.preload(runner, ws, TINY, "cpu", fake=True, wait=60)
    assert waited == {"loaded": True, "loading": False}, "#3496: one request waits for the load to end"
    key = (TINY.key, str(sam_click.weights_path(ws, TINY)), "cpu")
    monkeypatch.setitem(HELPERS.helpers, (*key, DECODER), Warm(False))
    monkeypatch.setitem(HELPERS.helpers, (*key, ENCODER), Warm(True))
    assert sam_click.loaded(ws, TINY, "cpu"), "a loaded encoder answers the click too"


def test_three_candidates_only_while_the_prompt_is_ambiguous():
    assert sam_click.multimask_for({"points": [[0.5, 0.5, 1]], "box": None})
    assert sam_click.multimask_for({"points": [[0.5, 0.5, 1]], "box": [0, 0, 1, 1]})
    assert not sam_click.multimask_for({"points": [[0.5, 0.5, 1], [0.2, 0.2, 0]], "box": [0, 0, 1, 1]})
    assert not sam_click.multimask_for({"points": [[0.1, 0.1, 1]] * 3})


def test_the_share_of_a_mask():
    assert sam_click.mask_share({"size": [2, 5], "counts": [3, 4, 3]}) == 0.4


def test_forget_cache_removes_the_embeddings_of_deleted_images_or_of_a_whole_project(tmp_path):
    cache = sam_click.root(tmp_path) / "cache"
    files = [
        cache / model / str(pid) / f"{image}.npz"
        for model in ("m1", "m2")
        for pid in (1, 2)
        for image in "ab"
    ]
    for path in files:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")
    outside = cache / "m1" / "a.npz"
    outside.write_bytes(b"x")
    sam_click.forget_cache(tmp_path, 1, ["a", "..\\a"])
    assert sorted(p.relative_to(cache).as_posix() for p in cache.rglob("*.npz")) == [
        "m1/1/b.npz",
        "m1/2/a.npz",
        "m1/2/b.npz",
        "m1/a.npz",
        "m2/1/b.npz",
        "m2/2/a.npz",
        "m2/2/b.npz",
    ]
    sam_click.forget_cache(tmp_path, 2)
    assert not (cache / "m1" / "2").exists() and not (cache / "m2" / "2").exists()
    assert outside.exists() and (cache / "m1" / "1" / "b.npz").exists()


class Closing:
    """An encoder stopped from outside (the annotator closed) or that stops by itself while it encodes."""

    def __init__(self, closed):
        self.stops, self.closed = 0, closed

    def request(self, op, **fields):
        self.stops += 2 if self.closed else 1  # the close, then the request's own stop
        raise CodedError("sam_unavailable", "SAM stopped.")


class Steps:
    def check(self):
        pass

    def update(self, **fields):
        pass


@pytest.mark.parametrize("closed", [True, False])
def test_closing_the_annotator_while_images_are_prepared_cancels_the_job(setup, monkeypatch, closed):
    """#3523: a close is not a failure; a worker that stops by itself still is."""
    state, runner, ws, ids = setup
    monkeypatch.setattr(sam_click, "helper", lambda *args, **kwargs: Closing(closed))
    expected = sam_click.Cancelled if closed else CodedError
    with pytest.raises(expected):
        sam_click.encode_images(
            runner, state.project(1), state.store.dir(1), ws, ids, TINY, "cpu", True, Steps()
        )


class _Ranged(http.server.BaseHTTPRequestHandler):
    """Serves ``DATA``, answering a range with 206 unless ``RANGES`` is off; notes the ranges asked."""

    DATA = b"0123456789"
    RANGES = True
    asked: list = []

    def do_GET(self):  # noqa: N802 - the name http.server calls
        wanted = self.headers.get("Range")
        type(self).asked.append(wanted)
        start = int(wanted.split("=")[1].rstrip("-")) if wanted and self.RANGES else 0
        body = self.DATA[start:]
        self.send_response(206 if start else 200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


@pytest.fixture
def ranged():
    _Ranged.asked, _Ranged.RANGES = [], True
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Ranged)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    item = sam_click.WeightFile(
        "w.bin", f"http://127.0.0.1:{server.server_port}/w.bin", hashlib.sha256(_Ranged.DATA).hexdigest(), 10
    )
    yield item
    server.shutdown()


def _stop_after(calls):
    calls.append(1)
    if len(calls) > 1:
        raise Cancelled


def test_a_download_cut_short_goes_on_from_the_bytes_it_kept(ranged, tmp_path, monkeypatch):
    """#3437: the part stays beside the target and the next download asks only for the rest."""
    monkeypatch.setattr(sam_click, "CHUNK", 4)
    target = tmp_path / "m" / "w.bin"
    with pytest.raises(Cancelled):
        sam_click.download_file(ranged, target, partial(_stop_after, []))
    assert target.with_name("w.bin.part").read_bytes() == b"0123"
    sam_click.download_file(ranged, target, lambda: None)
    assert target.read_bytes() == _Ranged.DATA and not target.with_name("w.bin.part").exists()
    assert _Ranged.asked == [None, "bytes=4-"]


def test_a_server_without_ranges_sends_the_whole_file_again(ranged, tmp_path):
    _Ranged.RANGES = False
    target = tmp_path / "w.bin"
    target.with_name("w.bin.part").write_bytes(b"0123")
    sam_click.download_file(ranged, target, lambda: None)
    assert target.read_bytes() == _Ranged.DATA


def test_a_whole_part_is_kept_without_asking_again_and_a_wrong_one_is_dropped(ranged, tmp_path):
    target = tmp_path / "w.bin"
    target.with_name("w.bin.part").write_bytes(_Ranged.DATA)  # a stop before the rename
    sam_click.download_file(ranged, target, lambda: None)
    assert target.read_bytes() == _Ranged.DATA and _Ranged.asked == []
    other = tmp_path / "v.bin"
    other.with_name("v.bin.part").write_bytes(b"x" * 20)  # longer than the file: not kept
    sam_click.download_file(ranged, other, lambda: None)
    assert other.read_bytes() == _Ranged.DATA and _Ranged.asked == [None]
