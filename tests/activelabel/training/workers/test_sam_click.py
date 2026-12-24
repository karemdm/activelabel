import io
import json

import numpy as np
import pytest
from PIL import Image

from activelabel.preannotate.run import decode_mask
from activelabel.training.workers import sam_adapters, sam_click


@pytest.fixture
def worker():
    return sam_click.Worker(sam_adapters.FakeAdapter("cpu"))


@pytest.fixture
def photo(tmp_path):
    path = tmp_path / "photo.png"
    Image.fromarray(np.full((40, 60, 3), 90, dtype=np.uint8)).save(path)
    return path


def test_an_embedding_is_written_in_one_step_and_read_back(tmp_path):
    target = tmp_path / "cache" / "a.npz"
    size = sam_click.write_embedding(target, {"e0": np.ones((2, 3), dtype=np.float32)}, 40, 60)
    assert size == target.stat().st_size and not list(target.parent.glob("*.part"))
    arrays, hw = sam_click.read_embedding(target)
    assert hw == (40, 60) and arrays["e0"].dtype == np.float32 and arrays["e0"].shape == (2, 3)
    other = tmp_path / "other.npz"
    np.savez(other, e0=np.ones(2))
    with pytest.raises(ValueError):
        sam_click.read_embedding(other)


def test_encode_then_decode_gives_three_masks_on_the_image_grid(worker, photo, tmp_path):
    out = tmp_path / "e.npz"
    assert worker.answer({"op": "encode", "path": str(photo), "out": str(out)})["bytes"] > 0
    answer = worker.answer({"op": "decode", "embedding": str(out), "points": [[0.5, 0.5, 1]], "box": None})
    assert answer["scores"] == [0.5, 0.7, 0.9]
    masks = [decode_mask(m) for m in answer["masks"]]
    assert all(m.shape == (40, 60) for m in masks)
    assert masks[0].sum() < masks[1].sum() < masks[2].sum() and masks[0][20, 30]


def test_a_negative_point_cuts_the_mask_and_a_box_is_a_prompt(worker, photo, tmp_path):
    out = tmp_path / "e.npz"
    worker.answer({"op": "encode", "path": str(photo), "out": str(out)})
    cut = worker.answer({"op": "decode", "embedding": str(out), "points": [[0.5, 0.5, 1], [0.5, 0.5, 0]]})
    assert not decode_mask(cut["masks"][2])[20, 30]
    boxed = worker.answer(
        {"op": "decode", "embedding": str(out), "box": [0, 0, 0.5, 0.5], "multimask": False}
    )
    mask = decode_mask(boxed["masks"][0])
    assert len(boxed["masks"]) == 1 and mask[5, 5] and not mask[30, 50]


def test_failures_are_answers_and_the_worker_goes_on(worker, photo, tmp_path):
    out = tmp_path / "e.npz"
    assert (
        worker.answer({"op": "encode", "path": str(tmp_path / "none.png"), "out": str(out)})["error"]
        == "bad_image"
    )
    worker.answer({"op": "encode", "path": str(photo), "out": str(out)})
    assert worker.answer({"op": "decode", "embedding": str(out)})["error"] == "bad_prompt"
    missing = {"op": "decode", "embedding": str(tmp_path / "gone.npz"), "points": [[0.1, 0.1, 1]]}
    assert worker.answer(missing)["error"] == "embedding_unreadable"
    assert worker.answer({"op": "paint"}) == {"error": "unknown_op", "message": "paint"}


def test_only_the_last_embeddings_stay_in_memory(worker, photo, tmp_path):
    for k in range(3):
        worker.answer({"op": "encode", "path": str(photo), "out": str(tmp_path / f"{k}.npz")})
        worker.embedding(str(tmp_path / f"{k}.npz"))
    assert [key[0] for key in worker.embeddings] == [str(tmp_path / "1.npz"), str(tmp_path / "2.npz")]


def test_serve_answers_each_line_until_stop(worker, photo, tmp_path, capsys):
    out = tmp_path / "e.npz"
    lines = io.StringIO(
        "\n".join(
            [
                json.dumps({"id": 1, "op": "encode", "path": str(photo), "out": str(out)}),
                "",
                json.dumps({"id": 2, "op": "decode", "embedding": str(out), "points": [[0.2, 0.2, 1]]}),
                json.dumps({"op": "stop"}),
                json.dumps({"id": 3, "op": "decode"}),
            ]
        )
    )
    assert sam_click.serve(worker, lines) == 2
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [(e["event"], e["id"]) for e in events] == [("reply", 1), ("reply", 2)]


def test_main_reports_a_network_that_cannot_load(tmp_path, capsys):
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"model": "sam9"}), encoding="utf-8")
    assert sam_click.main(["sam_click.py", str(spec)]) == 1
    assert json.loads(capsys.readouterr().out.splitlines()[0])["event"] == "error"
