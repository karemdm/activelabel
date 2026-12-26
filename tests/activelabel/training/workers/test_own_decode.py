"""Tests of ``workers/own_decode.py``."""

import numpy as np
import pytest
from worker_loader import load_worker


@pytest.fixture(scope="module")
def own_decode():
    return load_worker("own_decode")


@pytest.fixture(scope="module")
def own_engines():
    return load_worker("own_engines")


torch = pytest.importorskip("torch", reason="the own-model worker needs torch (CI job 'training workers')")


class DetectionModel(torch.nn.Module):
    """Answers like a YOLOv8 detector in eval mode: ``((1, 4 + categories, anchors), features)``."""

    def __init__(self, names=None, boxes=None):
        super().__init__()
        self.names = names or {0: "cat", 1: "dog"}
        self.yaml = {}
        self.scale = torch.nn.Parameter(torch.ones(1))
        # one anchor per row: cx, cy, w, h (input pixels) and one score per category
        self.boxes = boxes if boxes is not None else torch.tensor([[32.0, 32.0, 20.0, 20.0, 0.9, 0.1]])

    def forward(self, x, augment=False):
        assert x.shape[1:] == (3, 64, 64)
        out = self.boxes.T.unsqueeze(0) * self.scale + x.mean() * 0  # keeps the input in an exported graph
        if augment:  # Ultralytics' test-time augmentation (#325): told apart here by a lower score
            out = out.clone()
            out[:, 4] = 0.8
        return (out, None)


def test_only_a_detection_network_without_an_end_to_end_head_has_native_augmentation(own_decode, own_engines):
    assert own_decode.native_augment(DetectionModel())
    end_to_end = DetectionModel()
    end_to_end.end2end = True
    assert not own_decode.native_augment(end_to_end)
    with_head = DetectionModel()
    with_head.model = torch.nn.Sequential(torch.nn.Identity())
    with_head.model[-1].end2end = True
    assert not own_decode.native_augment(with_head)
    assert not own_decode.native_augment(torch.nn.Linear(1, 1))
    engine = own_engines.YoloEngine(lambda a: a, "detection", 1, 8, 0, 0.5)
    assert not engine.native_tta and not engine.augment


def test_yolo_outputs_are_decoded_in_both_layouts(own_decode):
    columns = np.array([[[10.0, 50.0], [10.0, 50.0], [4.0, 8.0], [4.0, 8.0], [0.9, 0.2], [0.1, 0.3]]])
    boxes, labels, scores, points = own_decode.yolo_decode(columns, 2, 0, 0.25)
    assert boxes == [[8.0, 8.0, 12.0, 12.0], [46.0, 46.0, 54.0, 54.0]] and labels == [1, 2]
    assert scores == pytest.approx([0.9, 0.3]) and points is None
    rows = np.array([[[1.0, 2.0, 3.0, 4.0, 0.8, 1.0, 5.0, 6.0, 1.0], [0, 0, 1, 1, 0.1, 0.0, 0, 0, 0]]])
    boxes, labels, scores, points = own_decode.yolo_decode(rows, 2, 1, 0.5)
    assert boxes == [[1.0, 2.0, 3.0, 4.0]] and labels == [2] and points == [[[5.0, 6.0, 1.0]]]
    with pytest.raises(ValueError, match="not that of a YOLO model"):
        own_decode.yolo_decode(np.zeros((1, 9, 9)), 2, 0, 0.5)


def test_semantic_maps_leave_what_the_input_did_not_show_empty(own_decode):
    logits = torch.zeros(1, 2, 8, 8)
    logits[:, 1] = 5.0
    out = own_decode.semantic_of(logits, 40, 20, 8, "center_crop")
    assert out["classes_map"].shape == (20, 40)
    assert (out["classes_map"][:, 0] == 0).all() and (out["classes_map"][:, 20] == 2).all()
    assert out["logits"].shape == (1, 2, 20, 40) and out["shown"].shape == (20, 40)
    again = own_decode.semantic_maps(
        out["logits"], out["shown"]
    )  # what a test-time augmentation recomputes (#325)
    assert (again["classes_map"] == out["classes_map"]).all()


def test_semantic_maps_of_a_model_trained_here_are_the_channels(own_decode):
    logits = torch.zeros(1, 3, 2, 2)
    logits[:, 2, 0] = 4.0
    out = own_decode.semantic_maps(logits)
    assert out["classes_map"].tolist() == [[2, 2], [0, 0]]
    assert out["confidence"][0, 0] > 0.9


def test_oriented_corners_turn_around_the_centre(own_decode):
    corners = own_decode.oriented_corners(np.array([[10.0, 20.0, 4.0, 2.0]]), np.array([0.0]))
    assert np.allclose(corners, [[[8, 19], [12, 19], [12, 21], [8, 21]]])


def test_yolo_rows_read_the_extra_columns_of_both_layouts(own_decode):
    columns = np.array([[[10.0], [10.0], [4.0], [2.0], [0.9], [0.5]]])  # one anchor: box, score, angle
    four, labels, scores, rest, centred = own_decode.yolo_rows(columns, 1, 1, 0.5)
    assert four.tolist() == [[10, 10, 4, 2]] and rest.tolist() == [[0.5]] and centred
    rows = np.array([[[1.0, 2.0, 3.0, 4.0, 0.8, 0.0, 0.3]]])  # end-to-end: one row per object
    four, labels, scores, rest, centred = own_decode.yolo_rows(rows, 1, 1, 0.5)
    assert labels.tolist() == [0] and rest.tolist() == [[0.3]] and not centred
    assert own_decode.corners_of(np.array([[10.0, 10.0, 4.0, 2.0]])).tolist() == [[8, 9, 12, 11]]


def test_find_protos_needs_the_prototypes_of_the_coefficients(own_decode):
    protos = np.zeros((1, 32, 4, 4))
    raw = [np.zeros((1, 37, 8)), [np.zeros((1, 70, 2, 2))], protos]
    assert own_decode.find_protos(raw, (1, 37, 8), 1) is protos
    assert own_decode.find_protos([np.zeros((1, 5, 38)), protos], (1, 5, 38), 1) is protos  # end-to-end rows
    with pytest.raises(ValueError, match="mask prototypes"):
        own_decode.find_protos([np.zeros((1, 37, 8))], (1, 37, 8), 1)


def test_yolo_masks_are_cut_to_their_box_and_brought_to_the_photo(own_decode):
    protos = np.full((1, 1, 8, 8), 10.0)
    boxes = np.array([[0.0, 0.0, 16.0, 32.0], [0.0, 0.0, 32.0, 32.0]])
    masks = own_decode.yolo_masks(np.array([[1.0], [-1.0]]), protos, boxes, (64, 32), (32, "letterbox"))
    assert [m.shape for m in masks] == [(32, 64), (32, 64)]
    # letterbox: the 64 x 32 photo fills the middle rows of the 32 px input; the box is its left half
    assert masks[0][:, :32].all() and not masks[0][:, 32:].any() and not masks[1].any()


def test_the_duplicates_of_strong_objects_do_not_take_the_places_of_weaker_ones(own_decode):
    # 40 objects with 10 shifted candidates each: a cut at 300 before the NMS loses 10 objects
    boxes, scores = [], []
    for obj in range(40):
        for copy in range(10):
            boxes.append([obj * 20 + copy * 0.1, 0, obj * 20 + 10 + copy * 0.1, 10])
            scores.append(1.0 - obj * 0.01 - copy * 0.0001)
    kept = own_decode.best_candidates(np.array(boxes), np.zeros(400, int), np.array(scores))
    assert sorted(int(i) // 10 for i in kept) == list(range(40))
    other = own_decode.best_candidates(np.array(boxes[:2]), np.array([0, 1]), np.array(scores[:2]))
    assert list(other) == [0, 1]  # the same box of two categories stays twice
    assert len(own_decode.best_candidates(np.array(boxes), np.zeros(400, int), np.array(scores), 5)) == 5
