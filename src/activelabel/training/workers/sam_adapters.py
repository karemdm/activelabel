"""The networks of click-to-segment behind one contract: ``load``, ``encode`` an image, ``decode`` a prompt.

* :class:`Sam2Adapter`: SAM 2.1 (Meta, Apache-2.0) through ``transformers`` (``Sam2Model``), the package the
  training environment already has for the masks from boxes. The encoder output is the list of feature maps
  of ``get_image_embeddings``; the decoder takes them back as ``image_embeddings``.
* :class:`MobileSamAdapter`: MobileSAM (code Apache-2.0, weights MIT) through the ``mobile_sam`` package, a
  tiny image encoder for a fast first click on the CPU. The encoder output is ``SamPredictor.features``.
* :class:`FakeAdapter`: a tiny NumPy network with the same contract, for the tests.

``torch`` and the packages are imported only when a network loads, so this module imports with NumPy alone.
"""

from __future__ import annotations

import importlib
from pathlib import Path
from typing import Any

import numpy as np

SAM2 = "sam2.1-tiny"
MOBILE = "mobilesam"
#: Side of the square MobileSAM resizes the longest side of an image to.
MOBILE_SIZE = 1024
Masks = tuple[np.ndarray, np.ndarray]


def torch_device(torch: Any, choice: str) -> str:
    """The torch device of a choice (``auto`` takes a GPU when there is one), threads capped on the CPU.

    Args:
        torch: the torch module.
        choice: ``auto``, ``cpu``, ``cuda``, ``cuda:N`` or ``mps``.

    Returns:
        The device name.
    """
    try:
        options = importlib.import_module("activelabel.training.workers.options")
    except ImportError:  # run as a script in the training environment: the sibling file
        options = importlib.import_module("options")
    return str(options.pick_device(torch, choice))


def build(spec: dict[str, Any]) -> Any:
    """The adapter a spec asks for.

    Args:
        spec: ``{model, weights, device, fake}``.

    Returns:
        The adapter, not loaded yet.

    Raises:
        ValueError: for a model this worker does not know.
    """
    device = str(spec.get("device") or "auto")
    if spec.get("fake"):
        return FakeAdapter(device)
    if spec.get("model") == SAM2:
        return Sam2Adapter(Path(str(spec["weights"])), device)
    if spec.get("model") == MOBILE:
        return MobileSamAdapter(Path(str(spec["weights"])), device)
    raise ValueError(f"unknown click-to-segment model: {spec.get('model')}")


class Sam2Adapter:
    """SAM 2.1 through ``transformers``.

    Args:
        folder: the folder with ``config.json``, the processor files and ``model.safetensors``.
        device: the device choice (``auto`` is resolved when the network loads).
    """

    def __init__(self, folder: Path, device: str) -> None:
        self.folder, self.device = folder, device
        self.torch: Any = None
        self.model: Any = None
        self.processor: Any = None

    def load(self) -> None:
        """Build the network from the local files (nothing is downloaded)."""
        self.torch = importlib.import_module("torch")
        self.device = torch_device(self.torch, self.device)
        transformers = importlib.import_module("transformers")
        self.model = transformers.Sam2Model.from_pretrained(str(self.folder), local_files_only=True)
        self.model = self.model.to(self.device).eval()
        self.processor = transformers.Sam2Processor.from_pretrained(str(self.folder), local_files_only=True)

    def encode(self, rgb: np.ndarray) -> dict[str, np.ndarray]:
        """The image encoder.

        Args:
            rgb: ``(height, width, 3)`` uint8.

        Returns:
            ``{"e0": ..., "e1": ..., ...}``: the feature maps, finest first as the network gives them.
        """
        inputs = self.processor(images=rgb, return_tensors="pt")
        with self.torch.no_grad():
            maps = self.model.get_image_embeddings(inputs["pixel_values"].to(self.device))
        return {f"e{k}": m.float().cpu().numpy() for k, m in enumerate(maps)}

    def decode(
        self,
        arrays: dict[str, np.ndarray],
        hw: tuple[int, int],
        points: np.ndarray,
        labels: np.ndarray,
        box: np.ndarray | None,
        multimask: bool,
    ) -> Masks:
        """The decoder on a cached embedding.

        Args:
            arrays: the encoder output of :meth:`encode`.
            hw: ``(height, width)`` of the image.
            points: ``(P, 2)`` in pixels.
            labels: ``(P,)``, 1 inside and 0 outside.
            box: ``[x0, y0, x1, y1]`` in pixels, or None.
            multimask: three masks of different extent instead of one.

        Returns:
            ``(masks (K, H, W) bool, scores (K,))``.
        """
        prompt: dict[str, Any] = {}
        if len(points):
            prompt["input_points"] = [[points.tolist()]]
            prompt["input_labels"] = [[labels.tolist()]]
        if box is not None:
            prompt["input_boxes"] = [[box.tolist()]]
        found = self.processor(original_sizes=[list(hw)], return_tensors="pt", **prompt)
        maps = [self.torch.from_numpy(arrays[f"e{k}"]).to(self.device) for k in range(len(arrays))]
        given = {
            k: found[k].to(self.device) for k in ("input_points", "input_labels", "input_boxes") if k in found
        }
        with self.torch.no_grad():
            out = self.model(image_embeddings=maps, multimask_output=multimask, **given)
        masks = self.processor.post_process_masks(out.pred_masks.cpu(), found["original_sizes"].cpu())[0][0]
        return masks.numpy().astype(bool), out.iou_scores[0, 0].float().cpu().numpy()


class MobileSamAdapter:
    """MobileSAM through the ``mobile_sam`` package.

    Args:
        weights: the ``mobile_sam.pt`` file.
        device: the device choice (``auto`` is resolved when the network loads).
    """

    def __init__(self, weights: Path, device: str) -> None:
        self.weights, self.device = weights, device
        self.torch: Any = None
        self.predictor: Any = None

    def load(self) -> None:
        """Build the network from the weights file.

        Raises:
            FileNotFoundError: if the weights file is missing.
        """
        if not self.weights.is_file():
            raise FileNotFoundError(f"weights file not found: {self.weights}")
        self.torch = importlib.import_module("torch")
        self.device = torch_device(self.torch, self.device)
        package = importlib.import_module("mobile_sam")
        network = package.sam_model_registry["vit_t"](checkpoint=str(self.weights))
        self.predictor = package.SamPredictor(network.to(self.device).eval())

    def encode(self, rgb: np.ndarray) -> dict[str, np.ndarray]:
        """The image encoder.

        Args:
            rgb: ``(height, width, 3)`` uint8.

        Returns:
            ``{"features": ...}``.
        """
        with self.torch.no_grad():
            self.predictor.set_image(rgb)
        return {"features": self.predictor.features.float().cpu().numpy()}

    def decode(
        self,
        arrays: dict[str, np.ndarray],
        hw: tuple[int, int],
        points: np.ndarray,
        labels: np.ndarray,
        box: np.ndarray | None,
        multimask: bool,
    ) -> Masks:
        """The decoder on a cached embedding (the arguments of :meth:`Sam2Adapter.decode`).

        Args:
            arrays: the encoder output of :meth:`encode`.
            hw: ``(height, width)`` of the image.
            points: ``(P, 2)`` in pixels.
            labels: ``(P,)``, 1 inside and 0 outside.
            box: ``[x0, y0, x1, y1]`` in pixels, or None.
            multimask: three masks of different extent instead of one.

        Returns:
            ``(masks (K, H, W) bool, scores (K,))``.
        """
        predictor = self.predictor
        predictor.reset_image()
        predictor.features = self.torch.from_numpy(arrays["features"]).to(self.device)
        predictor.original_size = hw
        predictor.input_size = predictor.transform.get_preprocess_shape(hw[0], hw[1], MOBILE_SIZE)
        predictor.is_image_set = True
        with self.torch.no_grad():
            masks, scores, _ = predictor.predict(
                point_coords=points if len(points) else None,
                point_labels=labels if len(points) else None,
                box=box,
                multimask_output=multimask,
            )
        return np.asarray(masks, dtype=bool), np.asarray(scores, dtype=np.float32)


class FakeAdapter:
    """A tiny NumPy network with the contract of the real ones (tests only).

    The first positive point gives three discs of growing radius (scores 0.5, 0.7, 0.9), the box a rectangle,
    and each negative point removes a disc around it.

    Args:
        device: kept for the ``ready`` event.
    """

    def __init__(self, device: str) -> None:
        self.device = device

    def load(self) -> None:
        """Nothing to load."""

    def encode(self, rgb: np.ndarray) -> dict[str, np.ndarray]:
        """The mean colour of the image as its "embedding".

        Args:
            rgb: ``(height, width, 3)`` uint8.

        Returns:
            ``{"mean": (3,)}``.
        """
        return {"mean": rgb.reshape(-1, 3).mean(axis=0)}

    def decode(
        self,
        arrays: dict[str, np.ndarray],
        hw: tuple[int, int],
        points: np.ndarray,
        labels: np.ndarray,
        box: np.ndarray | None,
        multimask: bool,
    ) -> Masks:
        """Discs around the first positive point, or the box, less discs around the negative points.

        Args:
            arrays: the output of :meth:`encode` (unused).
            hw: ``(height, width)`` of the image.
            points: ``(P, 2)`` in pixels.
            labels: ``(P,)``, 1 inside and 0 outside.
            box: ``[x0, y0, x1, y1]`` in pixels, or None.
            multimask: three masks instead of one.

        Returns:
            ``(masks (K, H, W) bool, scores (K,))``.
        """
        height, width = hw
        ys, xs = np.mgrid[0:height, 0:width]
        side = min(height, width)
        inside = [p for p, lb in zip(points, labels, strict=True) if lb == 1]
        masks = []
        for share in (0.1, 0.2, 0.3) if multimask else (0.2,):
            mask = np.zeros(hw, dtype=bool)
            if box is not None:
                mask |= (xs >= box[0]) & (xs < box[2]) & (ys >= box[1]) & (ys < box[3])
            if inside:
                mask |= (xs - inside[0][0]) ** 2 + (ys - inside[0][1]) ** 2 <= (share * side) ** 2
            for p, lb in zip(points, labels, strict=True):
                if lb == 0:
                    mask &= (xs - p[0]) ** 2 + (ys - p[1]) ** 2 > (0.05 * side) ** 2
            masks.append(mask)
        scores = [0.5, 0.7, 0.9] if multimask else [0.8]
        return np.asarray(masks), np.asarray(scores, dtype=np.float32)
