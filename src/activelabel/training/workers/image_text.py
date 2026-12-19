"""Image-text models (OpenCLIP and SigLIP, #624) for the embeddings of the curation and for text prompts.

An image-text model has two encoders that map an image and a text to the same space: the cosine of the two
embeddings tells how well the text describes the image. ``embed.py`` uses the image encoder for the
similarity map (:class:`ImageFeatures`, with the model's own image processor: :class:`Preprocess`) and
``embed_text.py`` the text encoder for a search prompt or the prompts of the project's classes
(:func:`encode_texts`).

The weights come from the Hugging Face Hub (``transformers``), downloaded where ``HF_HOME`` says: the
app points it to its weights cache, so a model is downloaded once (see ``hf_models``). Standalone like the
workers: it runs in the training environment, which has no ActiveLabel.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import torch

try:
    from activelabel.training.workers import hf_models
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    import hf_models  # type: ignore[no-redef]

#: Key -> Hugging Face checkpoint (the same keys and checkpoints as ``embedding_models`` in the app).
CHECKPOINTS = {
    "clip_vit_b32": "laion/CLIP-ViT-B-32-laion2B-s34B-b79K",
    "siglip_base": "google/siglip-base-patch16-224",
}
#: How the texts of a model are padded: SigLIP was trained on texts padded to the full length.
PADDING = {"siglip_base": "max_length"}


def checkpoint(name: str) -> str:
    """The Hub checkpoint of an image-text model.

    Args:
        name: A key of ``CHECKPOINTS``.

    Returns:
        The checkpoint.

    Raises:
        ValueError: ``name`` is not an image-text model, or ``transformers`` is missing.
    """
    if name not in CHECKPOINTS:
        raise ValueError(f"Unknown image-text model '{name}'.")
    if hf_models.transformers is None:
        raise ValueError("The image-text models need the 'transformers' package in the training environment.")
    return CHECKPOINTS[name]


def projected(output: Any) -> Any:
    """The embeddings a ``get_*_features`` call gives (a tensor, or the pooled output of newer versions).

    Args:
        output: What ``get_image_features`` or ``get_text_features`` returned.

    Returns:
        A tensor ``N x D``.
    """
    return output if torch.is_tensor(output) else output.pooler_output


def load_model(name: str) -> Any:
    """The image-text network of a key, in evaluation mode.

    Args:
        name: A key of ``CHECKPOINTS``.

    Returns:
        The ``transformers`` model (downloaded the first time).
    """
    return hf_models.transformers.AutoModel.from_pretrained(checkpoint(name)).eval()


class ImageFeatures(torch.nn.Module):
    """An image-text network that answers with its image embedding (the one compared with texts)."""

    def __init__(self, network: Any) -> None:
        """Wrap a ``transformers`` CLIP or SigLIP model.

        Args:
            network: The model (it has ``get_image_features``).
        """
        super().__init__()
        self.network = network

    def forward(self, images: Any) -> Any:
        """The image embeddings of a batch.

        Args:
            images: A float tensor ``N x 3 x H x W``, prepared by :class:`Preprocess`.

        Returns:
            A tensor ``N x D``.
        """
        return projected(self.network.get_image_features(pixel_values=images))


class Preprocess:
    """The input of one image as the model was trained on it (its processor's resize, crop, normalisation)."""

    def __init__(self, name: str) -> None:
        """Load the image processor of a model.

        Args:
            name: A key of ``CHECKPOINTS``.
        """
        self.processor = hf_models.transformers.AutoImageProcessor.from_pretrained(checkpoint(name))

    def __call__(self, image: Any) -> Any:
        """The network input of one RGB image.

        Args:
            image: A PIL image in RGB.

        Returns:
            A float tensor ``3 x H x W``.
        """
        return self.processor(images=[image], return_tensors="pt")["pixel_values"][0]


def scale_and_bias(model: Any) -> tuple[float, float]:
    """How a cosine between an image and a text becomes a logit: ``scale * cosine + bias``.

    Args:
        model: A CLIP model (learned ``logit_scale``, no bias) or a SigLIP model (``logit_scale`` and
            ``logit_bias``).

    Returns:
        ``(scale, bias)``.
    """
    scale = float(model.logit_scale.exp())
    bias = getattr(model, "logit_bias", None)
    return scale, float(bias) if bias is not None else 0.0


def encode_texts(
    name: str, texts: list[str], device: Any, model: Any = None
) -> tuple[np.ndarray, float, float]:
    """The embeddings of some texts, each scaled to length 1, with the scale and bias of the model's logits.

    Args:
        name: A key of ``CHECKPOINTS``.
        texts: The texts (a search prompt, or one prompt per class).
        device: The torch device the network runs on.
        model: The network already loaded (``None``: loaded here).

    Returns:
        ``(vectors, scale, bias)``: one float32 row per text, and see :func:`scale_and_bias`.
    """
    network = (model if model is not None else load_model(name)).to(device)
    tokenizer = hf_models.transformers.AutoTokenizer.from_pretrained(checkpoint(name))
    tokens = tokenizer(texts, padding=PADDING.get(name, True), truncation=True, return_tensors="pt")
    inputs = {k: v.to(device) for k, v in tokens.items() if k in ("input_ids", "attention_mask")}
    if name in PADDING:  # SigLIP's text encoder reads the whole padded text, without a mask
        inputs.pop("attention_mask", None)
    with torch.no_grad():
        features = projected(network.get_text_features(**inputs)).cpu().numpy().astype(np.float32)
    norms = np.linalg.norm(features, axis=1, keepdims=True)
    scale, bias = scale_and_bias(network)
    return features / np.where(norms == 0, 1.0, norms), scale, bias
