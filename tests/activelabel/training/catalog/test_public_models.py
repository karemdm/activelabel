import json
import textwrap
from functools import partial
from pathlib import Path

import pytest
from api_client import upload
from sample_images import make_image
from training_fakes import tmp_dirs, wait_for

from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate.run import PreannotationStore
from activelabel.training.catalog import public_models
from activelabel.training.catalog.imagenet_categories import IMAGENET_CATEGORIES
from activelabel.training.catalog.public_models import (
    COCO_CATEGORIES,
    PUBLIC_MODELS,
    VOC_CATEGORIES,
    get_public,
    public_for,
    suggest_mapping,
    suggest_names,
)
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.licences import licences_of_packages
from activelabel.training.models.store import ModelStore

FAKE_PREDICT = textwrap.dedent(
    """
    import json, sys
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    Path(spec["items"][0]["path"]).with_name("public_spec.json").write_text(json.dumps(spec))
    mapping = spec["public"]["mapping"]
    for step, item in enumerate(spec["items"], start=1):
        box = [0.1, 0.1, 0.2, 0.3]
        labels = [{"label": mapping["person"], "bbox": box, "score": 0.8, "model": spec["model"]}]
        print(json.dumps({"event": "prediction", "id": item["id"], "labels": labels}), flush=True)
        print(json.dumps({"event": "progress", "step": step, "steps": len(spec["items"])}), flush=True)
    print(json.dumps({"event": "done", "results": {"images": len(spec["items"])}}), flush=True)
    """
)


def test_catalogue_and_suggestions():
    assert {m.task_kind for m in PUBLIC_MODELS} == {
        "detection",
        "keypoints",
        "classification",
        "instance",
        "semantic",
    }
    detector = get_public("coco_fasterrcnn_mobilenet_v3")
    assert detector is not None and detector.categories == COCO_CATEGORIES and "N/A" not in detector.classes()
    assert len(detector.classes()) == 80 and detector.classes()[0] == "person"
    assert [m.id for m in public_for("detection")] == [
        m.id for m in PUBLIC_MODELS if m.task_kind == "detection"
    ]
    assert [m.task_kind for m in public_for("keypoints")] == ["keypoints"]
    assert {m.task_kind for m in public_for("classification")} == {"classification"}
    assert suggest_mapping(detector, ["Person", "traffic_light", "weld"]) == {
        "person": "Person",
        "traffic light": "traffic_light",
    }
    data = detector.as_dict()
    assert data["classes"][0] == "person" and "torchvision" in data["source"] and get_public("nope") is None


@pytest.fixture
def det(setup, tmp_path):
    """A detection project (person, car) with 3 images in one task, and the fake predict script."""
    client, state, runner = setup
    (tmp_path / "predict.py").write_text(FAKE_PREDICT)
    client.post("/api/projects", json={"name": "D", "task": "detection", "classes": ["person", "car"]})
    paths = [make_image(tmp_path / "det" / f"{k}.png", seed=50 + k, fmt="PNG") for k in range(3)]
    assert upload(client, 2, paths).status_code == 200
    return client, state, runner


def _post_public(client, first_id, **body):
    """Add a public model to project 2; ``body`` overrides the model and the mapping."""
    payload = {"public": first_id, "mapping": {"person": "person"}, **body}
    return client.post("/api/projects/2/models/public", json=payload)


def test_add_public_model_and_preannotate(det):
    client, state, runner = det
    catalog = client.get("/api/projects/2/models/public-catalog").json()
    assert catalog["project_classes"] == ["person", "car"]
    first = catalog["models"][0]
    assert first["id"] == "coco_fasterrcnn_mobilenet_v3" and first["suggested"] == {
        "person": "person",
        "car": "car",
    }
    classification = client.get("/api/projects/1/models/public-catalog").json()["models"]
    assert {m["task_kind"] for m in classification} == {"classification"}  # the classification project

    post = partial(_post_public, client, first["id"])
    assert post(public="nope").status_code == 404
    assert post(mapping={}).status_code == 400
    assert post(mapping={"unicorn": "person"}).json()["detail"].startswith("The model has no category")
    assert post(mapping={"person": "pedestrian"}).json()["detail"].startswith("The project has no class")
    keypoints = client.post(
        "/api/projects/2/models/public",
        json={"public": "coco_keypointrcnn_resnet50", "mapping": {"person": "person"}},
    )
    assert keypoints.status_code == 400  # keypoint labels: not for a detection project
    card = post(mapping={"person": "person", "truck": "car", "car": "car"}, note=" COCO ").json()
    assert card["number"] == 1 and card["current"] and card["source"] == "public" and card["note"] == "COCO"
    assert card["classes"] == ["person", "car"] and card["mapping"]["truck"] == "car" and card["run"] is None
    listed = client.get("/api/projects/2/models").json()["models"][0]
    assert listed["label"] == "Faster R-CNN MobileNetV3 (COCO)" and listed["results"] == {}
    assert client.get("/api/projects/2/models/1/download/pytorch").status_code == 404  # no local weights

    overview = client.get("/api/projects/2/preannotations").json()
    model = overview["models"][0]
    assert model["supported"] and model["public"] and model["label"].endswith("(COCO)")
    task = overview["tasks"][0]["id"]
    resp = client.post(
        "/api/projects/2/preannotations", json={"model": 1, "task": task, "options": {"confidence": 0.3}}
    )
    assert resp.status_code == 200, resp.text
    run = wait_for(
        lambda: (
            (r := client.get("/api/projects/2/preannotations").json()["runs"][0])["status"]
            in ("done", "failed")
            and r
        )
    )
    assert run["status"] == "done", run
    assert run["counts"]["images"] == 3 and run["counts"]["objects"] == 3
    spec_file = next(Path(state.store.dir(2)).rglob("public_spec.json"))
    spec = json.loads(spec_file.read_text())
    assert "checkpoint" not in spec and spec["public"]["builder"] == "fasterrcnn_mobilenet_v3_large_fpn"
    assert spec["public"]["categories"][1] == "person" and spec["public"]["mapping"]["truck"] == "car"
    assert spec["model"] == "m1" and spec["task"] == "detection"
    assert runner.environment.ensured[-1][:2] == ["torch", "torchvision"]
    labels = next(iter(load_annotations(state.store.dir(2)).images.values()))
    assert labels[0].label == "person" and labels[0].model == "m1" and labels[0].score == 0.8
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written


def test_public_model_has_no_export_or_download_and_can_leave_the_catalogue(det, monkeypatch):
    client, state, runner = det
    body = {"public": "coco_fasterrcnn_mobilenet_v3", "mapping": {"person": "person"}}
    assert client.post("/api/projects/2/models/public", json=body).status_code == 200
    export = client.post("/api/projects/2/models/1/export", json={"format": "onnx"})
    assert export.status_code == 400 and "public model" in export.json()["detail"]
    for kind in ("pytorch", "onnx"):
        download = client.get(f"/api/projects/2/models/1/download/{kind}")
        assert download.status_code == 404 and "public model" in download.json()["detail"]

    monkeypatch.setattr(public_models, "PUBLIC_MODELS", ())  # a later version without this model
    model = client.get("/api/projects/2/preannotations").json()["models"][0]
    assert model["missing"] and not model["supported"]
    task = client.get("/api/projects/2/preannotations").json()["tasks"][0]["id"]
    start = client.post(
        "/api/projects/2/preannotations", json={"model": 1, "task": task, "options": {"confidence": 0.3}}
    )
    assert start.status_code == 400 and "catalog" in start.json()["detail"]


def test_confidence_is_checked_as_stored_and_model_delete_waits(det):
    client, state, runner = det
    body = {"public": "coco_fasterrcnn_mobilenet_v3", "mapping": {"person": "person"}}
    client.post("/api/projects/2/models/public", json=body)
    task = client.get("/api/projects/2/preannotations").json()["tasks"][0]["id"]
    for bad in (0.0004, 0.9996, 0, 1):
        r = client.post(
            "/api/projects/2/preannotations", json={"model": 1, "task": task, "options": {"confidence": bad}}
        )
        assert r.status_code == 400, bad

    PreannotationStore(state.store.dir(2)).create(model=1, task=task, scope="unlabeled", threshold=0.3)
    delete = client.request("DELETE", "/api/projects/2/models/1", json={"confirm": True})
    assert delete.status_code == 409 and "pre-annotation" in delete.json()["detail"]
    assert client.get("/api/projects/2/models").json()["models"][0]["number"] == 1


def test_a_keypoint_model_with_another_skeleton_is_refused(det):
    client, state, runner = det
    client.post(
        "/api/projects",
        json={"name": "K", "task": "keypoints", "classes": ["person"], "keypoint_names": ["nose"]},
    )
    paths = [make_image(tmp_path_of(state) / f"k{k}.png", seed=90 + k, fmt="PNG") for k in range(3)]
    assert upload(client, 3, paths).status_code == 200
    ids = [r.id for r in state.manifest(3).all()]
    points = [[0.2, 0.2, 2], [0.4, 0.4, 2], [0.6, 0.6, 2]]  # a 3-point skeleton, not COCO's 17
    labeled = {ids[0]: [Label("person", bbox=[0.1, 0.1, 0.8, 0.8], keypoints=points)]}
    save_annotations(state.store.dir(3), AnnotationSet(Task.KEYPOINTS, ["person"], labeled, {}))
    card = client.post(
        "/api/projects/3/models/public",
        json={"public": "coco_keypointrcnn_resnet50", "mapping": {"person": "person"}},
    ).json()
    assert card["num_keypoints"] == 17
    task = client.get("/api/projects/3/preannotations").json()["tasks"][0]["id"]
    client.post(
        "/api/projects/3/preannotations",
        json={"model": card["number"], "task": task, "options": {"confidence": 0.3}},
    )
    run = wait_for(
        lambda: (
            (r := client.get("/api/projects/3/preannotations").json()["runs"][0])["status"]
            in ("done", "failed")
            and r
        )
    )
    assert run["status"] == "failed" and "17 keypoints" in run["error"] and "have 3" in run["error"]


def tmp_path_of(state):
    return state.store.root.parent / "kimg"


def test_suggestions_translate_portuguese_names_and_keep_exact_ones_first():
    detector = get_public("coco_fasterrcnn_mobilenet_v3")
    assert detector is not None
    suggested = suggest_mapping(detector, ["gato", "Cão", "pessoa", "carro", "solda"])
    assert suggested == {"person": "pessoa", "car": "carro", "cat": "gato", "dog": "Cão"}
    assert suggest_mapping(detector, ["gato", "cat"])["cat"] == "cat"


FAKE_OPEN_PREDICT = textwrap.dedent(
    """
    import json, sys
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    Path(spec["items"][0]["path"]).with_name("open_spec.json").write_text(json.dumps(spec))
    for step, item in enumerate(spec["items"], start=1):
        labels = [
            {"label": q, "bbox": [0.1, 0.1, 0.2, 0.3], "score": 0.7, "model": spec["model"]}
            for q in spec["public"]["queries"]
        ]
        print(json.dumps({"event": "prediction", "id": item["id"], "labels": labels}), flush=True)
        print(json.dumps({"event": "progress", "step": step, "steps": len(spec["items"])}), flush=True)
    print(json.dumps({"event": "done", "results": {"images": len(spec["items"])}}), flush=True)
    """
)


def test_numbered_classes_follow_the_position_of_the_coco_category():
    """#2299: a project of YOLO ids (``class_N``) maps to the COCO category at position N; names still win."""
    detector = next(m for m in PUBLIC_MODELS if m.task_kind == "detection" and not m.open_vocabulary)
    found = suggest_mapping(detector, ["class_0", "class_2", "class_79", "class_80", "cat"])
    assert found["person"] == "class_0" and found["car"] == "class_2" and found["toothbrush"] == "class_79"
    assert found["cat"] == "cat", "an exact name wins over the position"
    assert "class_80" not in found.values()
    assert suggest_names(["a", "b"], ["class_1"]) == {}, "the position counts only where it is the COCO order"


def test_open_vocabulary_entries_need_transformers_and_no_mapping():
    """#625: OWL-ViT, OWLv2 and Grounding DINO look for the project's classes by name."""
    found = [m for m in PUBLIC_MODELS if m.open_vocabulary]
    assert [m.builder.split(":")[0] for m in found] == ["owlvit", "owlv2", "grounding_dino"]
    for model in found:
        data = model.as_dict()
        assert model.task_kind == "detection" and model.classes() == [] and data["box_map"] is None
        assert "transformers" in data["packages"] and "Apache-2.0" in data["source"]
        assert suggest_mapping(model, ["cat", "person"]) == {}
    detectors = [m for m in PUBLIC_MODELS if not m.open_vocabulary and m.task_kind != "classification"]
    assert all(m.packages == ("torch", "torchvision") for m in detectors)


def test_an_open_vocabulary_model_pre_annotates_the_chosen_classes_by_name(det, tmp_path):
    client, state, runner = det
    (tmp_path / "predict.py").write_text(FAKE_OPEN_PREDICT)
    catalog = client.get("/api/projects/2/models/public-catalog").json()["models"]
    owl = next(m for m in catalog if m["id"] == "owlv2_base_patch16_ensemble")
    assert owl["open_vocabulary"] and owl["classes"] == [] and owl["suggested"] == {}
    body = {"public": "owlv2_base_patch16_ensemble", "mapping": {"person": "person"}}  # a mapping is ignored
    card = client.post("/api/projects/2/models/public", json=body).json()
    assert card["open_vocabulary"] and card["mapping"] == {} and card["classes"] == []
    assert (
        client.patch("/api/projects/2", json={"classes": ["person", "car", "traffic light"]}).status_code
        == 200
    )

    model = client.get("/api/projects/2/preannotations").json()["models"][0]
    assert model["supported"] and model["open_vocabulary"]
    assert [c["name"] for c in model["classes"]] == ["person", "car", "traffic light"]
    task = client.get("/api/projects/2/preannotations").json()["tasks"][0]["id"]
    picked = ["car", "traffic light"]
    resp = client.post("/api/projects/2/preannotations", json={"model": 1, "task": task, "classes": picked})
    assert resp.status_code == 200, resp.text
    run = wait_for(
        lambda: (
            (r := client.get("/api/projects/2/preannotations").json()["runs"][0])["status"]
            in ("done", "failed")
            and r
        )
    )
    assert run["status"] == "done", run
    spec = json.loads(next(Path(state.store.dir(2)).rglob("open_spec.json")).read_text())
    assert spec["public"]["queries"] == picked and spec["public"]["builder"].startswith("owlv2:")
    assert runner.environment.ensured[-1][:3] == ["torch", "torchvision", "transformers"]
    labels = next(iter(load_annotations(state.store.dir(2)).images.values()))
    assert [lb.label for lb in labels] == picked and labels[0].score == 0.7 and labels[0].model == "m1"


def test_yolo_world_left_the_catalogue_and_its_old_pre_annotations_still_open(det):
    """#899: a project that kept a YOLO-World card and its labels still opens, lists and shows them."""
    client, state, runner = det
    assert not [m for m in PUBLIC_MODELS if "world" in m.id or m.builder.startswith("yolo_world:")]
    assert all("ultralytics" not in m.packages for m in PUBLIC_MODELS)
    gone = client.post("/api/projects/2/models/public", json={"public": "yolov8s_worldv2", "mapping": {}})
    assert gone.status_code == 404

    folder = state.store.dir(2)
    models = ModelStore(folder)
    models.add_public("coco_fasterrcnn_mobilenet_v3", {"person": "person"}, ["person", "car"])
    models.update(
        1,
        public="yolov8s_worldv2",
        model="yolo_world:yolov8s-worldv2.pt",
        label="YOLO-World S (open vocabulary)",
        open_vocabulary=True,
        mapping={},
    )
    ids = [r.id for r in state.manifest(2).all()]
    kept = {ids[0]: [Label("car", bbox=[0.1, 0.1, 0.2, 0.3], score=0.6, model="m1")]}
    save_annotations(folder, AnnotationSet(Task.DETECTION, ["person", "car"], kept, {}))
    task = client.get("/api/projects/2/preannotations").json()["tasks"][0]["id"]
    run = PreannotationStore(folder).create(
        model=1, task=task, status="done", counts={"images": 1, "objects": 1}
    )

    assert client.get("/api/projects/2").status_code == 200
    overview = client.get("/api/projects/2/preannotations").json()
    model = overview["models"][0]
    assert model["missing"] and not model["supported"] and model["label"].startswith("YOLO-World")
    assert [r["number"] for r in overview["runs"]] == [run["number"]]
    assert client.get("/api/projects/2/models").json()["models"][0]["label"].startswith("YOLO-World")
    labels = next(iter(load_annotations(folder).images.values()))
    assert [(lb.label, lb.model) for lb in labels] == [("car", "m1")]
    start = client.post("/api/projects/2/preannotations", json={"model": 1, "task": task})
    assert start.status_code == 400 and "catalog" in start.json()["detail"]


FAKE_CLS_PREDICT = textwrap.dedent(
    """
    import json, sys
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    Path(spec["items"][0]["path"]).with_name("cls_spec.json").write_text(json.dumps(spec))
    label = spec["public"]["mapping"]["goldfish"]
    for step, item in enumerate(spec["items"], start=1):
        labels = [{"label": label, "score": 0.9, "model": spec["model"]}]
        print(json.dumps({"event": "prediction", "id": item["id"], "labels": labels}), flush=True)
        print(json.dumps({"event": "progress", "step": step, "steps": len(spec["items"])}), flush=True)
    print(json.dumps({"event": "done", "results": {"images": len(spec["items"])}}), flush=True)
    """
)


def test_classification_entries_are_imagenet_networks_of_the_training_catalogue():
    """#728: a light, a medium and a strong network of torchvision and of timm, built by the catalog."""
    found = public_for("classification")
    assert [m.id for m in found] == [
        "imagenet_mobilenet_v3_large",
        "imagenet_resnet50",
        "imagenet_efficientnet_v2_s",
        "imagenet_efficientnet_b0",
        "imagenet_timm_convnext_tiny",
        "imagenet_vit_base_patch16_224",
    ]
    for model in found:
        network = get_model(model.builder)
        assert network is not None and network.task_kind == "classification"
        assert model.build() == {
            "model": network.library_name,
            "family": network.family,
            "image_size": network.image_size,
        }
        assert model.packages == network.packages and model.size_mb > 0 and model.box_map is None
        assert model.classes() == list(IMAGENET_CATEGORIES)  # no background to drop
        assert "ImageNet-1k" in model.source and "non-commercial" in model.source
        data = model.as_dict()
        assert data["family"] == network.family and len(data["classes"]) == 1000
        assert licences_of_packages(model.packages) == []  # nothing to accept: the license is said
    assert [m.build()["family"] for m in found] == ["torchvision"] * 3 + ["timm"] * 3
    assert [m.top1 is not None for m in found] == [True] * 3 + [False] * 3
    assert get_public("coco_fasterrcnn_mobilenet_v3").build() == {}  # type: ignore[union-attr]
    assert get_public("coco_fasterrcnn_mobilenet_v3").as_dict()["family"] is None  # type: ignore[union-attr]
    assert suggest_mapping(found[0], ["Goldfish", "tabby", "solda"]) == {
        "goldfish": "Goldfish",
        "tabby": "tabby",
    }


def test_a_classification_entry_of_a_network_the_catalogue_lacks_is_refused():
    with pytest.raises(ValueError, match="no model 'nope'"):
        public_models._imagenet("nope", "note")


def test_a_public_classification_model_pre_annotates_through_its_mapping(setup, tmp_path):
    """#728: added to a classification project, the spec says which network to build and the mapping."""
    client, state, runner = setup
    (tmp_path / "predict.py").write_text(FAKE_CLS_PREDICT)
    catalog = client.get("/api/projects/1/models/public-catalog").json()
    resnet = next(m for m in catalog["models"] if m["id"] == "imagenet_resnet50")
    assert resnet["family"] == "torchvision" and "licence" not in resnet and resnet["suggested"] == {}
    body = {"public": "imagenet_resnet50", "mapping": {"goldfish": "a", "tabby": "b", "tiger cat": "b"}}
    card = client.post("/api/projects/1/models/public", json=body).json()
    assert card["task_kind"] == "classification" and card["model"] == "resnet50"
    assert card["classes"] == ["a", "b"] and card["mapping"]["tiger cat"] == "b"
    annotations = load_annotations(state.store.dir(1))
    annotations.images.clear()  # every image waits for a label
    save_annotations(state.store.dir(1), annotations)
    task = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    resp = client.post("/api/projects/1/preannotations", json={"model": card["number"], "task": task})
    assert resp.status_code == 200, resp.text
    run = wait_for(
        lambda: (
            (r := client.get("/api/projects/1/preannotations").json()["runs"][0])["status"]
            in ("done", "failed")
            and r
        )
    )
    assert run["status"] == "done", run
    spec = json.loads(next(Path(state.store.dir(1)).rglob("cls_spec.json")).read_text())
    assert spec["task"] == "classification" and spec["public"]["task"] == "classification"
    assert spec["public"]["build"] == {"model": "resnet50", "family": "torchvision", "image_size": 224}
    assert (
        spec["public"]["categories"] == list(IMAGENET_CATEGORIES)
        and spec["public"]["mapping"] == body["mapping"]
    )
    assert runner.environment.ensured[-1][:2] == ["torch", "torchvision"]
    labels = next(iter(load_annotations(state.store.dir(1)).images.values()))
    assert [(lb.label, lb.score, lb.model) for lb in labels] == [("a", 0.9, f"m{card['number']}")]


#: A 10 x 10 mask with the block of rows and columns 2 to 7 inside (run-length, zeros first).
BLOCK_MASK = {"size": [10, 10], "counts": [22, 6, 4, 6, 4, 6, 4, 6, 4, 6, 4, 6, 22]}
FAKE_SEG_PREDICT = textwrap.dedent(
    f"""
    import json, sys
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    Path(spec["items"][0]["path"]).with_name("seg_spec.json").write_text(json.dumps(spec))
    label = spec["public"]["mapping"]["cat"]
    for step, item in enumerate(spec["items"], start=1):
        labels = [{{"label": label, "score": 0.7, "model": spec["model"], "mask": {BLOCK_MASK!r}}}]
        print(json.dumps({{"event": "prediction", "id": item["id"], "labels": labels}}), flush=True)
        print(json.dumps({{"event": "progress", "step": step, "steps": len(spec["items"])}}), flush=True)
    print(json.dumps({{"event": "done", "results": {{"images": len(spec["items"])}}}}), flush=True)
    """
)


def test_segmentation_entries_are_mask_rcnn_and_semantic_networks_of_the_training_catalogue():
    """#728: Mask R-CNN on COCO for instance masks; LR-ASPP and DeepLabV3 of the catalog, VOC weights."""
    found = public_for("segmentation")
    assert [m.id for m in found] == [
        "coco_maskrcnn_resnet50_v2",
        "voc_lraspp_mobilenet_v3_large",
        "voc_deeplabv3_mobilenet_v3_large",
        "voc_deeplabv3_resnet50",
    ]
    mask_rcnn, *semantic = found
    assert mask_rcnn.task_kind == "instance" and mask_rcnn.categories == COCO_CATEGORIES
    assert mask_rcnn.mask_map is not None and mask_rcnn.box_map is not None and mask_rcnn.build() == {}
    assert len(mask_rcnn.classes()) == 80 and mask_rcnn.as_dict()["family"] is None
    for model in semantic:
        network = get_model(model.builder)
        assert network is not None and network.task_kind == "semantic" and network.family == "torchvision"
        assert model.build() == {"model": network.library_name, "family": "torchvision", "image_size": 512}
        assert model.packages == network.packages == ("torch", "torchvision") and model.size_mb > 0
        assert model.categories == VOC_CATEGORIES and len(model.classes()) == 20  # the background dropped
        assert model.miou is not None and model.box_map is None and "Pascal VOC" in model.source
        assert licences_of_packages(model.packages) == []
    assert [m.miou for m in semantic] == sorted(m.miou or 0 for m in semantic)  # from light to strong
    assert suggest_mapping(semantic[0], ["Cat", "cachorro", "TVMonitor", "solda"]) == {
        "cat": "Cat",
        "dog": "cachorro",
        "tvmonitor": "TVMonitor",
    }
    assert all(m.task_kind not in ("instance", "semantic") for m in public_for("detection"))


def test_a_semantic_entry_of_a_network_the_catalogue_lacks_is_refused():
    for model_id in ("nope", "resnet50", "smp_unet_resnet34"):  # unknown, classification, not torchvision
        with pytest.raises(ValueError, match="no torchvision semantic segmentation model"):
            public_models._voc(model_id, "note", 50.0)


@pytest.fixture
def seg(setup, tmp_path):
    """A segmentation project (cat, dog) with 2 images in one task, and the fake predict script."""
    client, state, runner = setup
    (tmp_path / "predict.py").write_text(FAKE_SEG_PREDICT)
    client.post("/api/projects", json={"name": "S", "task": "segmentation", "classes": ["cat", "dog"]})
    paths = [make_image(tmp_path / "seg" / f"{k}.png", seed=70 + k, fmt="PNG") for k in range(2)]
    assert upload(client, 2, paths).status_code == 200
    return client, state, runner


def _preannotate(client, number):
    """Run a pre-annotation of the segmentation project with a model and wait for it to end.

    Args:
        client: the test client.
        number: the number of the model.

    Returns:
        The finished run.
    """
    task = client.get("/api/projects/2/preannotations").json()["tasks"][0]["id"]
    resp = client.post("/api/projects/2/preannotations", json={"model": number, "task": task})
    assert resp.status_code == 200, resp.text
    return wait_for(
        lambda: (
            (r := client.get("/api/projects/2/preannotations").json()["runs"][0])["status"]
            in ("done", "failed")
            and r
        )
    )


def test_a_public_semantic_model_pre_annotates_masks_through_its_mapping(seg):
    """#728: the spec names the network to build; each mask becomes a polygon of the mapped class."""
    client, state, runner = seg
    catalog = client.get("/api/projects/2/models/public-catalog").json()
    assert {m["task_kind"] for m in catalog["models"]} == {"instance", "semantic"}
    deeplab = next(m for m in catalog["models"] if m["id"] == "voc_deeplabv3_mobilenet_v3_large")
    assert deeplab["suggested"] == {"cat": "cat", "dog": "dog"} and "licence" not in deeplab
    assert deeplab["family"] == "torchvision" and deeplab["miou"] == 60.3
    wrong = client.post("/api/projects/1/models/public", json={"public": deeplab["id"], "mapping": {}})
    assert wrong.status_code == 400  # segmentation labels: not for the classification project
    body = {"public": deeplab["id"], "mapping": {"cat": "cat", "dog": "dog", "sheep": "dog"}}
    card = client.post("/api/projects/2/models/public", json=body).json()
    assert card["task_kind"] == "semantic" and card["model"] == "deeplabv3_mobilenet_v3_large"
    assert card["classes"] == ["cat", "dog"] and card["export_formats"] == []
    run = _preannotate(client, card["number"])
    assert run["status"] == "done", run
    spec = json.loads(next(Path(state.store.dir(2)).rglob("seg_spec.json")).read_text())
    assert spec["task"] == "semantic" and spec["public"]["task"] == "semantic"
    assert spec["public"]["build"] == {
        "model": "deeplabv3_mobilenet_v3_large",
        "family": "torchvision",
        "image_size": 512,
    }
    assert spec["public"]["categories"] == list(VOC_CATEGORIES)
    assert spec["public"]["mapping"] == body["mapping"]
    assert runner.environment.ensured[-1][:2] == ["torch", "torchvision"]
    labels = next(iter(load_annotations(state.store.dir(2)).images.values()))
    (cat,) = labels
    assert cat.label == "cat" and cat.score == 0.7 and cat.model == "m1" and cat.polygons
    xs = [x for polygon in cat.polygons for x, _ in polygon]
    assert 0.15 <= min(xs) and max(xs) <= 0.85  # the block of the mask, relative to the image


def test_a_public_mask_rcnn_runs_as_an_instance_detector(seg):
    """#728: Mask R-CNN needs no build: the prediction worker builds it by its torchvision detection name."""
    client, state, runner = seg
    body = {"public": "coco_maskrcnn_resnet50_v2", "mapping": {"cat": "cat"}}
    card = client.post("/api/projects/2/models/public", json=body).json()
    assert card["task_kind"] == "instance" and card["model"] == "maskrcnn_resnet50_fpn_v2"
    run = _preannotate(client, card["number"])
    assert run["status"] == "done", run
    spec = json.loads(next(Path(state.store.dir(2)).rglob("seg_spec.json")).read_text())
    assert spec["task"] == "instance" and "build" not in spec["public"]
    assert spec["public"]["builder"] == "maskrcnn_resnet50_fpn_v2"
    assert spec["public"]["categories"][1] == "person"
    labels = next(iter(load_annotations(state.store.dir(2)).images.values()))
    assert [lb.label for lb in labels] == ["cat"] and labels[0].polygons


def _public_card(public: str) -> dict:
    """Build the card of a public model.

    Args:
        public: Key of the public model.

    Returns:
        The model card.
    """
    return {"source": "public", "public": public}


def test_an_open_vocabulary_public_model_starts_from_its_calibrated_confidence() -> None:
    card = _public_card
    assert public_models.suggested_confidence(card("owlvit_base_patch32")) == 0.1
    assert public_models.suggested_confidence(card("owlv2_base_patch16_ensemble")) == 0.25
    assert public_models.suggested_confidence(card("grounding_dino_tiny")) == 0.3
    assert public_models.suggested_confidence(card("coco_fasterrcnn_resnet50_v2")) is None
    assert (
        public_models.suggested_confidence(
            {**card("owlv2_base_patch16_ensemble"), "suggested_threshold": 0.4}
        )
        == 0.4
    )
