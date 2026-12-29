import io
import json
import urllib.error

import numpy as np
import pytest
from tiny_hf import TinyTokenizer, tiny_clip
from worker_loader import load_worker


@pytest.fixture(scope="module")
def module():
    return load_worker("embed_text")


@pytest.fixture
def hub(module, monkeypatch):
    """A tiny CLIP and tokenizer answer for the Hub: nothing is downloaded."""
    hf = module.image_text.hf_models
    if hf.transformers is None:
        pytest.skip("transformers is not installed")
    torch = pytest.importorskip("torch")
    monkeypatch.setattr(hf.transformers.AutoModel, "from_pretrained", lambda c: tiny_clip(hf))
    monkeypatch.setattr(hf.transformers.AutoTokenizer, "from_pretrained", lambda c: TinyTokenizer(torch))


def test_the_texts_are_saved_in_order_with_the_scale_and_bias(module, hub, tmp_path, capsys):
    spec = {
        "texts": ["a dog", "a cat"],
        "backbone": "clip_vit_b32",
        "device": "cpu",
        "output": str(tmp_path / "o"),
    }
    totals = module.embed_texts(spec)
    assert totals["texts"] == 2 and totals["dims"] == 8 and totals["backbone"] == "clip_vit_b32"
    assert totals["scale"] > 1 and totals["bias"] == 0.0
    vectors = np.load(tmp_path / "o" / "texts.npy")
    assert vectors.shape == (2, 8) and np.allclose(np.linalg.norm(vectors, axis=1), 1)
    steps = [json.loads(line)["step"] for line in capsys.readouterr().out.splitlines()]
    assert steps == [0, 1, 2]


def test_no_text_or_a_model_without_text_is_an_error(module):
    with pytest.raises(ValueError, match="No text"):
        module.embed_texts({"texts": [], "backbone": "clip_vit_b32"})
    with pytest.raises(ValueError, match="Unknown image-text model"):
        module.embed_texts({"texts": ["x"], "backbone": "mobilenet_v3_small"})


def test_main_reports_done_or_error(module, hub, tmp_path, capsys):
    spec = tmp_path / "spec.json"
    spec.write_text(
        json.dumps({"texts": ["x"], "backbone": "clip_vit_b32", "device": "cpu", "output": str(tmp_path)})
    )
    assert module.main(["embed_text.py", str(spec)]) == 0
    assert json.loads(capsys.readouterr().out.splitlines()[-1])["event"] == "done"
    spec.write_text(json.dumps({"texts": [], "backbone": "clip_vit_b32"}))
    assert module.main(["embed_text.py", str(spec)]) == 1
    last = json.loads(capsys.readouterr().out.splitlines()[-1])
    assert last == {"event": "error", "message": "No text to embed."}


def _offline(name):
    raise urllib.error.URLError("[Errno 11001] getaddrinfo failed")


def test_main_gives_the_code_of_a_download_without_internet(module, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(module.image_text, "load_model", _offline)
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"texts": ["x"], "backbone": "clip_vit_b32", "output": str(tmp_path)}))
    assert module.main(["embed_text.py", str(spec)]) == 1
    last = json.loads(capsys.readouterr().out.splitlines()[-1])
    assert last["code"] == "model_download_failed" and "getaddrinfo" in last["message"]


def test_the_warm_worker_loads_once_and_answers_each_request(module, hub, capsys):
    """#3642: with ``serve`` the model stays loaded and each line of stdin is one request."""
    requests = [
        {"id": 1, "op": "encode", "texts": ["a dog", "a cat"]},
        {"id": 2, "op": "encode", "texts": []},
        {"id": 3, "op": "rotate"},
        {"op": "stop"},
        {"id": 4, "op": "encode", "texts": ["never read"]},
    ]
    lines = io.StringIO("\n".join(json.dumps(r) for r in requests) + "\n")
    served = module.serve({"backbone": "clip_vit_b32", "device": "cpu", "serve": True}, lines)
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert served == 3 and events[0] == {"event": "ready", "backbone": "clip_vit_b32"}
    first = events[1]
    assert first["id"] == 1 and np.asarray(first["vectors"]).shape == (2, 8) and first["scale"] > 1
    assert events[2]["error"] == "no_text" and events[3]["error"] == "unknown_op" and len(events) == 4
