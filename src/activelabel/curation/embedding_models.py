"""The networks that can make the embeddings of the similarity map (#627).

Each choice is a key the worker ``training/workers/embed.py`` knows (``tests`` keep the two lists equal), with
what the interface shows next to it: the licence of the weights, their download size and the packages the
training environment needs. The default is the small torchvision network; DINOv2 (Meta, Apache-2.0, from the
Hugging Face Hub) gives embeddings that separate near duplicates and groups better, at a higher cost on a CPU.
DINOv3 is not offered: its weights are gated (they need a Hub token and the owner's approval).
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

from activelabel.errors import CodedError

#: Packages every embedding network needs in the training environment.
BASE_PACKAGES = ("torch", "torchvision", "pillow", "numpy")


@dataclass(frozen=True)
class EmbeddingModel:
    """One network for the embeddings.

    Attributes:
        key: Identifier saved with the map and sent to the worker.
        label: Name shown in the interface (model names are not translated).
        source: Where the weights come from (``torchvision`` or ``huggingface``).
        checkpoint: The Hub repository (``huggingface`` only; ``""`` otherwise).
        licence: Licence of the weights.
        size_mb: Approximate download size of the weights, in MB.
        packages: Packages the training environment needs besides ``BASE_PACKAGES``.
    """

    key: str
    label: str
    source: str
    checkpoint: str
    licence: str
    size_mb: int
    packages: tuple[str, ...] = ()


DEFAULT = "mobilenet_v3_small"
MODELS: tuple[EmbeddingModel, ...] = (
    EmbeddingModel(DEFAULT, "MobileNetV3 small", "torchvision", "", "BSD-3-Clause", 10),
    EmbeddingModel(
        "dinov2_small",
        "DINOv2 small",
        "huggingface",
        "facebook/dinov2-small",
        "Apache-2.0",
        90,
        ("transformers",),
    ),
    EmbeddingModel(
        "dinov2_base",
        "DINOv2 base",
        "huggingface",
        "facebook/dinov2-base",
        "Apache-2.0",
        350,
        ("transformers",),
    ),
)


def get(key: str) -> EmbeddingModel:
    """The model with a key.

    Args:
        key: A key of ``MODELS``.

    Returns:
        The model.

    Raises:
        CodedError: ``embedding_model_unknown`` when no model has this key.
    """
    for model in MODELS:
        if model.key == key:
            return model
    raise CodedError("embedding_model_unknown", f"Unknown embedding model '{key}'.", model=key)


def packages(key: str) -> tuple[str, ...]:
    """The packages the training environment needs to make the embeddings with a model.

    Args:
        key: A key of ``MODELS``.

    Returns:
        ``BASE_PACKAGES`` plus the packages of the model.

    Raises:
        CodedError: ``embedding_model_unknown`` when no model has this key.
    """
    return (*BASE_PACKAGES, *get(key).packages)


def listing() -> list[dict[str, object]]:
    """The models as the interface lists them.

    Returns:
        One dict per model (the fields of :class:`EmbeddingModel`, plus ``default``).
    """
    return [{**asdict(m), "default": m.key == DEFAULT} for m in MODELS]
