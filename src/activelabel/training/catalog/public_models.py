"""Public pretrained models that can pre-annotate without any local training (docs/PREANNOTATE.md).

A public model is added to a project as a saved model (``m<N>``, source ``public``) with a mapping
from the model's categories to the project's classes; categories that are not mapped are ignored.
Its weights are downloaded into the temporary folder of each pre-annotation and removed at the end,
like every other download.

The catalog is data: each entry names the torchvision builder, the kind of task, the categories in
the order of the network's outputs (index 0 is the background) and where the weights come from.

An open-vocabulary entry (#625: OWL-ViT, OWLv2, Grounding DINO of Hugging Face ``transformers``) has no
categories: it looks for the project's classes by their names, as typed, so it is added without a mapping and
always writes the project's current classes. Its builder is ``<architecture>:<Hub checkpoint>``
(``training/workers/open_vocab.py`` runs it) and it needs ``transformers`` in the training environment.

A classification entry (#728) is a network of the training catalog (``training/catalog/``) with its
ImageNet-1k weights and classifier as published: its builder is the catalog id, its categories the 1000 of
ImageNet (``imagenet_categories.py``, no background), and the classification worker builds it from
:meth:`PublicModel.build` (``workers/classification.py``).

The segmentation entries (#728) are torchvision networks with their published weights: Mask R-CNN ResNet-50
FPN v2 (COCO 2017, instance masks; run by the prediction worker like the detectors) and the semantic networks
of the training catalog (DeepLabV3, LR-ASPP) with the weights torchvision trained on a subset of COCO 2017
with the 20 Pascal VOC categories (``VOC_CATEGORIES``, 0 = background); the segmentation worker builds a
semantic one from :meth:`PublicModel.build` (``workers/segmentation.py``).
"""

from __future__ import annotations

import math
import re
from dataclasses import asdict, dataclass, field
from typing import Any

from activelabel.preannotate import options as preannotate_options
from activelabel.training.catalog.category_names import coco_name, name_key
from activelabel.training.catalog.imagenet_categories import IMAGENET_CATEGORIES
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.packages import TORCH_PACKAGES

#: COCO categories in the order of torchvision's detection outputs ("N/A" are unused indexes).
COCO_CATEGORIES = (
    "__background__", "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat",
    "traffic light", "fire hydrant", "N/A", "stop sign", "parking meter", "bench", "bird", "cat", "dog",
    "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe", "N/A", "backpack", "umbrella", "N/A",
    "N/A", "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard", "sports ball", "kite",
    "baseball bat", "baseball glove", "skateboard", "surfboard", "tennis racket", "bottle", "N/A",
    "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple", "sandwich", "orange",
    "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch", "potted plant", "bed",
    "N/A", "dining table", "N/A", "N/A", "toilet", "N/A", "tv", "laptop", "mouse", "remote", "keyboard",
    "cell phone", "microwave", "oven", "toaster", "sink", "refrigerator", "N/A", "book", "clock", "vase",
    "scissors", "teddy bear", "hair drier", "toothbrush",
)  # fmt: skip
#: The 80 COCO categories a detector names, without the background and the unused indexes (YOLO ids).
COCO80 = 80
#: The name a class gets when a YOLO file has no names: the id of the category.
NUMBERED = re.compile(r"class_(\d+)")
COCO_KEYPOINTS = (
    "nose", "left_eye", "right_eye", "left_ear", "right_ear", "left_shoulder", "right_shoulder",
    "left_elbow", "right_elbow", "left_wrist", "right_wrist", "left_hip", "right_hip", "left_knee",
    "right_knee", "left_ankle", "right_ankle",
)  # fmt: skip
SOURCE = "torchvision (BSD-3-Clause code); weights trained on COCO 2017"
OPEN_SOURCE = "Hugging Face transformers (Apache-2.0 code); weights under the Apache-2.0 license"
OPEN_PACKAGES = (*TORCH_PACKAGES, "transformers")  # what an open-vocabulary model needs
#: Said with every classification model: its weights were trained on ImageNet-1k.
IMAGENET_TERMS = (
    "weights trained on ImageNet-1k, whose terms of access are for non-commercial research and education: "
    "check them before a commercial use"
)
#: The categories of torchvision's semantic segmentation weights (a subset of COCO 2017 with the 20 Pascal VOC
#: categories), in the order of the network's outputs (0 = background).
VOC_CATEGORIES = (
    "__background__", "aeroplane", "bicycle", "bird", "boat", "bottle", "bus", "car", "cat", "chair",
    "cow", "diningtable", "dog", "horse", "motorbike", "person", "pottedplant", "sheep", "sofa", "train",
    "tvmonitor",
)  # fmt: skip
VOC_SOURCE = (
    "torchvision (BSD-3-Clause code); weights trained on a subset of COCO 2017 with the 20 Pascal VOC "
    "categories"
)
#: Kinds of task whose public networks are built from the training catalog (:meth:`PublicModel.build`).
CATALOGUE_KINDS = ("classification", "semantic")
#: Family of a classification network → where its code and weights come from, and their licenses.
IMAGENET_SOURCES = {
    "torchvision": f"torchvision (BSD-3-Clause code); {IMAGENET_TERMS}",
    "timm": f"timm (Apache-2.0 code; the weights' license is on their Hugging Face card); {IMAGENET_TERMS}",
}


@dataclass(frozen=True)
class PublicModel:
    """One public model.

    Attributes:
        id: catalog id.
        label: name shown on screen.
        task_kind: ``detection``, ``keypoints``, ``classification``, ``instance`` or ``semantic``.
        builder: torchvision.models.detection builder name (detection, keypoints, instance),
            ``<architecture>:<checkpoint>`` of an open-vocabulary model, or the catalog id of a
            classification or semantic segmentation network.
        categories: output categories in index order (0 = background, only the background for an
            open-vocabulary model; classification: no background).
        box_map: COCO box mAP reported by torchvision (for comparing the entries); None when not comparable.
        size_mb: download size of the weights.
        note: one line on when to choose it.
        keypoints: keypoint names (keypoint models only).
        open_vocabulary: it looks for the project's classes by name (no categories, no mapping).
        packages: what it needs in the training environment.
        source: where the code and the weights come from, and their licenses.
        top1: ImageNet-1k top-1 accuracy (%) torchvision reports for the weights of a classification
            network; None when not given.
        mask_map: COCO mask mAP torchvision reports for an instance segmentation model; None otherwise.
        miou: mean IoU (%) torchvision reports for the weights of a semantic segmentation network; None
            otherwise.
        confidence: the minimum confidence its pre-annotation starts from when it has a scale of its own (an
            open-vocabulary model, calibrated for the best F1 on COCO 128, #3207); None: the kind's default.
    """

    id: str
    label: str
    task_kind: str
    builder: str
    categories: tuple[str, ...]
    box_map: float | None
    size_mb: int
    note: str
    keypoints: tuple[str, ...] = field(default=())
    open_vocabulary: bool = False
    packages: tuple[str, ...] = TORCH_PACKAGES
    source: str = SOURCE
    top1: float | None = None
    mask_map: float | None = None
    miou: float | None = None
    confidence: float | None = None

    def classes(self) -> list[str]:
        """Categories a project class can be mapped from (no background, no unused indexes).

        Returns:
            The category names without the background (the first one of a detector) and the ``N/A``
            placeholders.
        """
        first = 0 if self.task_kind == "classification" else 1
        return [c for c in self.categories[first:] if c != "N/A"]

    def build(self) -> dict[str, Any]:
        """What a worker builds the network of a classification or semantic segmentation entry from (#728).

        Returns:
            ``{model, family, image_size}``: the name torchvision or timm builds it by, its family and its
            input size (the catalog's); empty for any other entry.
        """
        network = get_model(self.builder) if self.task_kind in CATALOGUE_KINDS else None
        if network is None:
            return {}
        return {"model": network.library_name, "family": network.family, "image_size": network.image_size}

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form (with the mappable classes).

        Returns:
            The model as a dict, with ``categories`` as a list and ``classes`` and ``family`` (``torchvision``
            or ``timm`` for a network of the training catalog, else None) added.
        """
        data = asdict(self)
        data["categories"] = list(self.categories)
        data["keypoints"] = list(self.keypoints)
        data["packages"] = list(self.packages)
        data["classes"] = self.classes()
        data["family"] = self.build().get("family")
        return data


def _imagenet(model_id: str, note: str, top1: float | None = None) -> PublicModel:
    """A classification network of the training catalog with its ImageNet-1k weights (#728).

    Args:
        model_id: id of the network in ``training/catalog/`` (torchvision or timm).
        note: one line on when to choose it.
        top1: ImageNet-1k top-1 accuracy torchvision reports for the weights, when known.

    Returns:
        The public model (id ``imagenet_<model_id>``), with its size and packages taken from the catalog.

    Raises:
        ValueError: the catalog has no such network.
    """
    network = get_model(model_id)
    if network is None:
        raise ValueError(f"The catalogue has no model '{model_id}'.")
    family = "" if network.family == "torchvision" else f"{network.family}, "
    return PublicModel(
        f"imagenet_{model_id}",
        f"{network.label} ({family}ImageNet)",
        "classification",
        model_id,
        IMAGENET_CATEGORIES,
        None,
        math.ceil(network.as_dict()["file_mb"]),
        note,
        packages=network.packages,
        source=IMAGENET_SOURCES[network.family],
        top1=top1,
    )


def _voc(model_id: str, note: str, miou: float) -> PublicModel:
    """A semantic segmentation network of the training catalog with torchvision's COCO-VOC weights (#728).

    Args:
        model_id: id of the torchvision network in ``training/catalog/``.
        note: one line on when to choose it.
        miou: mean IoU torchvision reports for the weights (on COCO 2017 val with the VOC categories).

    Returns:
        The public model (id ``voc_<model_id>``), with its size and packages taken from the catalog.

    Raises:
        ValueError: the catalog has no such semantic segmentation network of torchvision.
    """
    network = get_model(model_id)
    if network is None or network.task_kind != "semantic" or network.family != "torchvision":
        raise ValueError(f"The catalogue has no torchvision semantic segmentation model '{model_id}'.")
    return PublicModel(
        f"voc_{model_id}",
        f"{network.label} (COCO-VOC)",
        "semantic",
        model_id,
        VOC_CATEGORIES,
        None,
        math.ceil(network.as_dict()["file_mb"]),
        note,
        packages=network.packages,
        source=VOC_SOURCE,
        miou=miou,
    )


PUBLIC_MODELS: tuple[PublicModel, ...] = (
    PublicModel(
        "coco_fasterrcnn_mobilenet_v3",
        "Faster R-CNN MobileNetV3 (COCO)",
        "detection",
        "fasterrcnn_mobilenet_v3_large_fpn",
        COCO_CATEGORIES,
        32.8,
        74,
        "Fastest; good to start, also on a computer without a GPU.",
    ),
    PublicModel(
        "coco_retinanet_resnet50_v2",
        "RetinaNet ResNet-50 v2 (COCO)",
        "detection",
        "retinanet_resnet50_fpn_v2",
        COCO_CATEGORIES,
        41.5,
        146,
        "More accurate, slower.",
    ),
    PublicModel(
        "coco_fasterrcnn_resnet50_v2",
        "Faster R-CNN ResNet-50 v2 (COCO)",
        "detection",
        "fasterrcnn_resnet50_fpn_v2",
        COCO_CATEGORIES,
        46.7,
        167,
        "The most accurate here; slowest.",
    ),
    PublicModel(
        "coco_keypointrcnn_resnet50",
        "Keypoint R-CNN ResNet-50 (COCO people)",
        "keypoints",
        "keypointrcnn_resnet50_fpn",
        ("__background__", "person"),
        54.6,
        226,
        "People with 17 body keypoints.",
        COCO_KEYPOINTS,
    ),
    PublicModel(
        "owlvit_base_patch32",
        "OWL-ViT B/32 (open vocabulary)",
        "detection",
        "owlvit:google/owlvit-base-patch32",
        ("__background__",),
        None,
        613,
        "Finds the project's classes by name; the fastest, often needs a lower confidence.",
        open_vocabulary=True,
        packages=OPEN_PACKAGES,
        source=OPEN_SOURCE,
        confidence=0.1,
    ),
    PublicModel(
        "owlv2_base_patch16_ensemble",
        "OWLv2 B/16 (open vocabulary)",
        "detection",
        "owlv2:google/owlv2-base-patch16-ensemble",
        ("__background__",),
        None,
        620,
        "Finds the project's classes by name; better boxes than OWL-ViT, slower.",
        open_vocabulary=True,
        packages=OPEN_PACKAGES,
        source=OPEN_SOURCE,
        confidence=0.25,
    ),
    PublicModel(
        "grounding_dino_tiny",
        "Grounding DINO Tiny (open vocabulary)",
        "detection",
        "grounding_dino:IDEA-Research/grounding-dino-tiny",
        ("__background__",),
        None,
        690,
        "Finds the project's classes by name; reads longer names as phrases, the slowest.",
        open_vocabulary=True,
        packages=OPEN_PACKAGES,
        source=OPEN_SOURCE,
        confidence=0.3,
    ),
    _imagenet(
        "mobilenet_v3_large", "Light and fast; good to start, also on a computer without a GPU.", 75.274
    ),
    _imagenet("resnet50", "A balance of accuracy and speed.", 80.858),
    _imagenet(
        "efficientnet_v2_s", "The most accurate of torchvision here; slower (384 pixel input).", 84.228
    ),
    _imagenet("efficientnet_b0", "Light and fast, through timm."),
    _imagenet("timm_convnext_tiny", "A balance of accuracy and speed, through timm."),
    _imagenet("vit_base_patch16_224", "The most accurate of timm here; the largest download."),
    PublicModel(
        "coco_maskrcnn_resnet50_v2",
        "Mask R-CNN ResNet-50 v2 (COCO)",
        "instance",
        "maskrcnn_resnet50_fpn_v2",
        COCO_CATEGORIES,
        47.4,
        178,
        "One mask per object, 80 categories.",
        mask_map=41.8,
    ),
    _voc(
        "lraspp_mobilenet_v3_large", "Light and fast; coarse edges, also on a computer without a GPU.", 57.9
    ),
    _voc("deeplabv3_mobilenet_v3_large", "A balance of accuracy and speed.", 60.3),
    _voc("deeplabv3_resnet50", "The most accurate here; slower.", 66.4),
)

#: Kind of task → the project type that uses its labels.
PROJECT_TYPE = {
    "detection": "detection",
    "keypoints": "keypoints",
    "classification": "classification",
    "instance": "segmentation",
    "semantic": "segmentation",
}


def get_public(model_id: str) -> PublicModel | None:
    """A public model by id, or None.

    Args:
        model_id: id of the public model.

    Returns:
        The model, or ``None`` when the id is unknown.
    """
    return next((m for m in PUBLIC_MODELS if m.id == model_id), None)


def suggested_confidence(card: dict[str, Any]) -> float | None:
    """The confidence a model starts from: its validation's suggestion or a public model's calibrated one.

    Args:
        card: the saved model's card (``suggested_threshold`` first; a public model of the catalog with a
            calibrated ``confidence`` gives that one when the card has no suggestion).

    Returns:
        The confidence kept within the limits of the setting, or ``None``.
    """
    if card.get("suggested_threshold") is None and card.get("source") == "public":
        entry = get_public(str(card.get("public") or ""))
        if entry is not None and entry.confidence is not None:
            card = {**card, "suggested_threshold": entry.confidence}
    return preannotate_options.suggested_confidence(card)


def public_for(project_type: str | None) -> list[PublicModel]:
    """Public models that make the labels a project of this type uses (all without a type).

    Args:
        project_type: project type (``detection``, ``keypoints``...), or ``None`` for every model.

    Returns:
        The matching public models, in catalog order.
    """
    return [m for m in PUBLIC_MODELS if project_type is None or PROJECT_TYPE.get(m.task_kind) == project_type]


def suggest_names(
    categories: list[str], project_classes: list[str], by_index: bool = False
) -> dict[str, str]:
    """Model category → project class for names that match (public and own models).

    A name matches ignoring case, accents, spaces and underscores, or as the Portuguese name of a COCO
    category (``gato`` for ``cat``). An exact name wins over a translation. With ``by_index``, a class named
    ``class_N`` (the id of a YOLO file without names) stands for the category at position ``N``.

    Args:
        categories: The model's categories.
        project_classes: The classes of the project.
        by_index: Whether ``class_N`` names stand for the category at that position.

    Returns:
        ``{category: project class}`` for every category that a class stands for.
    """
    exact = {name_key(c): c for c in project_classes}
    translated = {coco: c for c in project_classes if (coco := coco_name(c))}
    numbered = {
        categories[int(m[1])]: c
        for c in project_classes
        if by_index and (m := NUMBERED.fullmatch(c)) and int(m[1]) < len(categories)
    }
    mapping = {}
    for category in categories:
        chosen = exact.get(name_key(category)) or translated.get(category) or numbered.get(category)
        if chosen:
            mapping[category] = chosen
    return mapping


def suggest_mapping(model: PublicModel, project_classes: list[str]) -> dict[str, str]:
    """Public category → project class for names that match (see :func:`suggest_names`).

    Args:
        model: The public model.
        project_classes: The classes of the project.

    Returns:
        ``{category: project class}`` for every category of the model that a class stands for.
    """
    categories = model.classes()
    coco80 = (
        len(categories) == COCO80 and categories[0] == "person"
    )  # the ids of a YOLO file are its positions
    return suggest_names(categories, project_classes, by_index=coco80)
