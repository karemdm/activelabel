"""Open-vocabulary detectors (#625): tiny OWL-ViT, OWLv2 and Grounding DINO built from configurations.

Nothing is downloaded: every network is built from a small configuration, with a tokenizer made of a few
letters. The tests need torch and transformers (they are skipped without them).
"""

from types import SimpleNamespace

import pytest
from PIL import Image
from tiny_hf import tiny_grounding_dino, tiny_owl
from worker_loader import load_worker


@pytest.fixture(scope="module")
def ov():
    module = load_worker("open_vocab")
    if module.transformers is None:
        pytest.skip("transformers is not installed")
    return module


def test_a_builder_names_an_architecture_and_a_checkpoint(ov):
    assert ov.split_builder("owlv2:google/owlv2-base-patch16-ensemble") == (
        "owlv2",
        "google/owlv2-base-patch16-ensemble",
    )
    for bad in ("owlv2", "detr:facebook/detr-resnet-50", "grounding_dino:"):
        with pytest.raises(ValueError, match="Unknown open-vocabulary model"):
            ov.split_builder(bad)


def test_grounding_dino_text_knows_the_tokens_of_each_class(ov):
    _, processor = tiny_grounding_dino(ov)
    ids, spans = ov.grounding_text(processor.tokenizer, ["cat", "Big dog"], 32)
    tokens = processor.tokenizer.convert_ids_to_tokens(ids)
    assert tokens == [
        "[CLS]",
        "cat",
        ".",
        "[UNK]",
        "dog",
        ".",
        "[SEP]",
    ]  # "big" is not in the tiny vocabulary
    assert [tokens[a:b] for a, b in spans] == [["cat"], ["[UNK]", "dog"]]  # as typed, lower-cased by BERT
    with pytest.raises(ValueError, match="at most 6 tokens"):
        ov.grounding_text(processor.tokenizer, ["cat", "Big dog"], 6)


def test_a_class_scores_its_best_token_and_candidates_come_back_in_photo_pixels(ov):
    torch = ov.torch
    probabilities = torch.tensor([[0.0, 0.2, 0.9, 0.1], [0.0, 0.6, 0.1, 0.3]])
    scores = ov.span_scores(probabilities, [(1, 2), (2, 4)])
    assert scores.tolist() == [
        [pytest.approx(0.2), pytest.approx(0.9)],
        [pytest.approx(0.6), pytest.approx(0.3)],
    ]
    boxes = torch.tensor([[0.5, 0.5, 0.2, 0.4], [0.9, 0.1, 0.4, 0.4]])
    found = ov.candidates(scores, boxes, (200, 100), (200.0, 100.0), 0.5)
    assert found["labels"] == [2, 1] and found["scores"] == [pytest.approx(0.9), pytest.approx(0.6)]
    assert found["boxes"][0] == pytest.approx([80.0, 30.0, 120.0, 70.0])
    assert found["boxes"][1] == pytest.approx([140.0, 0.0, 200.0, 30.0])  # clamped to the photo
    assert found["keypoints"] is None and found["masks"] is None
    # OWLv2's boxes are relative to the padded square: the longer side scales both axes
    square = ov.candidates(scores[:1], boxes[:1], (200, 100), (200.0, 200.0), 0.5)
    assert square["boxes"][0] == pytest.approx([80.0, 60.0, 120.0, 100.0])
    assert ov.candidates(scores, boxes, (200, 100), (200.0, 100.0), 0.95)["boxes"] == []


@pytest.mark.parametrize("arch", ["owlvit", "owlv2", "grounding_dino"])
def test_an_engine_looks_for_the_queries_in_a_photo(ov, arch):
    model, processor = tiny_grounding_dino(ov) if arch == "grounding_dino" else tiny_owl(ov, arch)
    engine = ov.OpenVocabEngine(model, processor, arch, ["cat", "dog", "a very long name of a class"], 0.0)
    found = engine.run(Image.new("RGB", (50, 40), (90, 140, 200)))
    assert found["boxes"] and len(found["boxes"]) == len(found["labels"]) == len(found["scores"])
    assert set(found["labels"]) <= {1, 2, 3} and found["scores"] == sorted(found["scores"], reverse=True)
    assert all(0 <= x1 < x2 <= 50 and 0 <= y1 < y2 <= 40 for x1, y1, x2, y2 in found["boxes"])
    with pytest.raises(ValueError, match="at least one class"):
        ov.OpenVocabEngine(model, processor, arch, [], 0.0)


def test_the_score_of_a_class_is_the_best_of_its_texts(ov):
    torch = ov.torch
    scores = torch.tensor([[0.1, 0.7, 0.2], [0.5, 0.3, 0.9]])
    assert ov.class_scores(scores, [0, 0, 1]).tolist() == [
        [pytest.approx(0.7), pytest.approx(0.2)],
        [pytest.approx(0.5), pytest.approx(0.9)],
    ]
    assert ov.class_scores(scores, [0, 1, 2]).tolist() == scores.tolist()  # one text per class: unchanged


def test_a_seeded_tiny_owl_vit_merges_the_texts_of_a_class(ov):
    """#625: with texts grouped by class, each box keeps the best score of its class's texts."""
    ov.torch.manual_seed(0)
    model, processor = tiny_owl(ov, "owlvit")
    photo = Image.new("RGB", (50, 40), (90, 140, 200))
    queries = ["cat", "a cat", "dog"]
    each = ov.OpenVocabEngine(model, processor, "owlvit", queries, 0.0).run(photo)
    merged = ov.OpenVocabEngine(model, processor, "owlvit", queries, 0.0, [0, 0, 1]).run(photo)
    assert set(merged["labels"]) <= {1, 2} and len(merged["boxes"]) == len(each["boxes"])
    assert merged["scores"] == pytest.approx(each["scores"])  # the same boxes, the best text of each
    as_class = {1: 1, 2: 1, 3: 2}  # "cat" and "a cat" are class 1, "dog" class 2
    assert sorted(
        (round(s, 5), c) for s, c in zip(merged["scores"], merged["labels"], strict=True)
    ) == sorted((round(s, 5), as_class[q]) for s, q in zip(each["scores"], each["labels"], strict=True))


def test_open_engine_loads_the_checkpoint_of_the_builder(ov, monkeypatch):
    model, processor = tiny_owl(ov, "owlv2")
    asked = []
    load = lambda name: asked.append(name) or model  # noqa: E731
    monkeypatch.setattr(ov.transformers.Owlv2ForObjectDetection, "from_pretrained", load)
    monkeypatch.setattr(ov.transformers.AutoProcessor, "from_pretrained", lambda name: processor)
    engine = ov.open_engine("owlv2:google/owlv2-base-patch16-ensemble", ["cat"], "cpu", 0.1)
    assert asked == ["google/owlv2-base-patch16-ensemble"] and engine.arch == "owlv2" and engine.floor == 0.1
    monkeypatch.setattr(ov, "transformers", None)
    with pytest.raises(ImportError, match="transformers is not installed"):
        ov.open_engine("owlv2:google/owlv2-base-patch16-ensemble", ["cat"], "cpu", 0.1)


# -- YOLO-World through Ultralytics (#625 part 2) -----------------------------------------------------------


class _FakeWorld:
    """Ultralytics' ``YOLOWorld``: its network finds one box of the last class in the centre of the input."""

    def __init__(self, weights):
        self.weights, self.classes, self.device = weights, [], None
        self.model = self

    def set_classes(self, classes):
        self.classes = list(classes)

    def float(self):
        return self

    def eval(self):
        return self

    def to(self, device):
        self.device = device
        return self

    def __call__(self, x):
        out = x.new_zeros((1, 4 + len(self.classes), 2))  # one column per anchor: cx, cy, w, h, scores
        out[0, :4, 0] = x.new_tensor([320.0, 320.0, 64.0, 128.0])
        out[0, 3 + len(self.classes), 0] = 0.8
        out[0, 4, 1] = 0.01  # below the floor
        return out, None


@pytest.fixture(scope="module")
def world():
    return load_worker("open_vocab")  # no transformers needed


def test_yolo_world_looks_for_the_queries_as_its_classes(world, monkeypatch):
    made = []
    fake = SimpleNamespace(YOLOWorld=lambda weights: made.append(_FakeWorld(weights)) or made[-1])
    monkeypatch.setattr(world, "ultralytics", fake)
    assert world.split_builder("yolo_world:yolov8s-worldv2.pt") == ("yolo_world", "yolov8s-worldv2.pt")
    engine = world.open_engine("yolo_world:yolov8s-worldv2.pt", ["cat", "traffic light"], "cpu", 0.1)
    (net,) = made
    assert (net.weights, net.classes, net.device) == ("yolov8s-worldv2.pt", ["cat", "traffic light"], "cpu")
    assert not engine.native_tta  # Ultralytics' augment does nothing for YOLO-World: predict.py flips
    found = engine.run(Image.new("RGB", (1280, 640)))  # letterbox: half size, 160 px of padding above
    assert found["labels"] == [2] and found["scores"] == [pytest.approx(0.8)]
    assert found["boxes"][0] == pytest.approx([576.0, 192.0, 704.0, 448.0])
    two = world.open_engine(
        "yolo_world:yolov8s-worldv2.pt", ["a cat", "cat", "traffic light"], "cpu", 0.1, [0, 0, 1]
    )
    assert two.count == 2 and two.run(Image.new("RGB", (1280, 640)))["labels"] == [2]  # the class of the text
    with pytest.raises(ValueError, match="at least one class"):
        world.open_engine("yolo_world:yolov8s-worldv2.pt", [], "cpu", 0.1)
    monkeypatch.setattr(world, "ultralytics", None)
    with pytest.raises(ImportError, match="ultralytics is not installed"):
        world.open_engine("yolo_world:yolov8s-worldv2.pt", ["cat"], "cpu", 0.1)


def test_a_real_yolo_world_built_from_its_configuration_runs(world, monkeypatch):
    """Ultralytics' YOLO-World v2 S without weights; random text features stand in for CLIP (no download)."""
    ultralytics = pytest.importorskip("ultralytics")
    tasks = pytest.importorskip("ultralytics.nn.tasks")
    torch = world.torch
    monkeypatch.setattr(
        tasks.WorldModel,
        "get_text_pe",
        lambda self, text, **kwargs: torch.randn(1, len(text), 512),
    )
    monkeypatch.setattr(world, "ultralytics", ultralytics)
    engine = world.open_engine("yolo_world:yolov8s-worldv2.yaml", ["cat", "dog"], "cpu", 0.0)
    found = engine.run(Image.new("RGB", (96, 64), (90, 140, 200)))
    assert found["boxes"] and set(found["labels"]) <= {1, 2}
    assert len(found["boxes"]) == len(found["labels"]) == len(found["scores"])
