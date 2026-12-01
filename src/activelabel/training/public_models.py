"""Public pretrained models that can pre-annotate without any local training (docs/PREANNOTATE.md).

A public model is added to a project as a saved model (``m<N>``, source ``public``) with a mapping
from the model's categories to the project's classes; categories that are not mapped are ignored.
Its weights are downloaded into the temporary folder of each pre-annotation and removed at the end,
like every other download.

The catalogue is data: each entry names the torchvision builder, the kind of task, the categories in
the order of the network's outputs (index 0 is the background) and where the weights come from.

An open-vocabulary entry (#625: OWL-ViT, OWLv2, Grounding DINO of Hugging Face ``transformers``) has no
categories: it looks for the project's classes by their names, as typed, so it is added without a mapping and
always writes the project's current classes. Its builder is ``<architecture>:<Hub checkpoint>``
(``training/workers/open_vocab.py`` runs it) and it needs ``transformers`` in the training environment.
YOLO-World (``yolo_world:<Ultralytics weights>``) is open-vocabulary too, through Ultralytics: it needs
``ultralytics`` and its CLIP text encoder, so its AGPL-3.0 licence must be accepted first, as for the YOLO
models of training (#213, ``training/licences.py``).
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

from activelabel.training.category_names import coco_name, name_key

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
COCO_KEYPOINTS = (
    "nose", "left_eye", "right_eye", "left_ear", "right_ear", "left_shoulder", "right_shoulder",
    "left_elbow", "right_elbow", "left_wrist", "right_wrist", "left_hip", "right_hip", "left_knee",
    "right_knee", "left_ankle", "right_ankle",
)  # fmt: skip
SOURCE = "torchvision (BSD-3-Clause code); weights trained on COCO 2017"
OPEN_SOURCE = "Hugging Face transformers (Apache-2.0 code); weights under the Apache-2.0 licence"
TORCHVISION_PACKAGES = ("torch", "torchvision")  # what a public torchvision model needs
OPEN_PACKAGES = ("torch", "torchvision", "transformers")  # what an open-vocabulary model needs
YOLO_WORLD_SOURCE = "Ultralytics (AGPL-3.0 code and weights); CLIP ViT-B/32 text encoder (MIT)"
#: The CLIP package Ultralytics encodes the class names with (a fixed commit of its fork, no git needed).
CLIP_REQUIREMENT = (
    "clip @ https://github.com/ultralytics/CLIP/archive/7ffa84b3bfa40c42ecc1c77147a855e69cb2dd40.zip"
)
YOLO_WORLD_PACKAGES = ("torch", "torchvision", "ultralytics", CLIP_REQUIREMENT)
CLIP_MB = 338  # the CLIP ViT-B/32 weights, downloaded with YOLO-World's own


@dataclass(frozen=True)
class PublicModel:
    """One public model.

    Attributes:
        id: catalogue id.
        label: name shown on screen.
        task_kind: ``detection`` or ``keypoints``.
        builder: torchvision.models.detection builder name, or ``<architecture>:<checkpoint>`` of an
            open-vocabulary model.
        categories: output categories in index order (0 = background; only the background for an
            open-vocabulary model).
        box_map: COCO box mAP reported by torchvision (for comparing the entries); None when not comparable.
        size_mb: download size of the weights (with the CLIP text encoder, for YOLO-World).
        note: one line on when to choose it.
        keypoints: keypoint names (keypoint models only).
        open_vocabulary: it looks for the project's classes by name (no categories, no mapping).
        packages: what it needs in the training environment.
        source: where the code and the weights come from, and their licences.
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
    packages: tuple[str, ...] = TORCHVISION_PACKAGES
    source: str = SOURCE

    def classes(self) -> list[str]:
        """Categories a project class can be mapped from (no background, no unused indexes).

        Returns:
            The category names without the first one (background) and the ``N/A`` placeholders.
        """
        return [c for c in self.categories[1:] if c != "N/A"]

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form (with the mappable classes).

        Returns:
            The model as a dict, with ``categories`` as a list and ``classes`` added.
        """
        data = asdict(self)
        data["categories"] = list(self.categories)
        data["keypoints"] = list(self.keypoints)
        data["packages"] = list(self.packages)
        data["classes"] = self.classes()
        return data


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
    ),
    PublicModel(
        "yolov8s_worldv2",
        "YOLO-World S (open vocabulary)",
        "detection",
        "yolo_world:yolov8s-worldv2.pt",
        ("__background__",),
        None,
        25 + CLIP_MB,
        "Finds the project's classes by name; fast, Ultralytics (AGPL-3.0).",
        open_vocabulary=True,
        packages=YOLO_WORLD_PACKAGES,
        source=YOLO_WORLD_SOURCE,
    ),
    PublicModel(
        "yolov8m_worldv2",
        "YOLO-World M (open vocabulary)",
        "detection",
        "yolo_world:yolov8m-worldv2.pt",
        ("__background__",),
        None,
        55 + CLIP_MB,
        "Finds the project's classes by name; more accurate than S, slower, Ultralytics (AGPL-3.0).",
        open_vocabulary=True,
        packages=YOLO_WORLD_PACKAGES,
        source=YOLO_WORLD_SOURCE,
    ),
)

#: Kind of task → the project type that uses its labels.
PROJECT_TYPE = {"detection": "detection", "keypoints": "keypoints"}


def get_public(model_id: str) -> PublicModel | None:
    """A public model by id, or None.

    Args:
        model_id: id of the public model.

    Returns:
        The model, or ``None`` when the id is unknown.
    """
    return next((m for m in PUBLIC_MODELS if m.id == model_id), None)


def public_for(project_type: str | None) -> list[PublicModel]:
    """Public models that make the labels a project of this type uses (all without a type).

    Args:
        project_type: project type (``detection``, ``keypoints``...), or ``None`` for every model.

    Returns:
        The matching public models, in catalogue order.
    """
    return [m for m in PUBLIC_MODELS if project_type is None or PROJECT_TYPE.get(m.task_kind) == project_type]


def suggest_names(categories: list[str], project_classes: list[str]) -> dict[str, str]:
    """Model category → project class for names that match (public and own models).

    A name matches ignoring case, accents, spaces and underscores, or as the Portuguese name of a COCO
    category (``gato`` for ``cat``). An exact name wins over a translation.

    Args:
        categories: The model's categories.
        project_classes: The classes of the project.

    Returns:
        ``{category: project class}`` for every category that a class stands for.
    """
    exact = {name_key(c): c for c in project_classes}
    translated = {coco: c for c in project_classes if (coco := coco_name(c))}
    mapping = {}
    for category in categories:
        chosen = exact.get(name_key(category)) or translated.get(category)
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
    return suggest_names(model.classes(), project_classes)
