"""Shared cases of the segmentation worker tests: the classes, a square and a stand-in for smp."""

from typing import Any

CLASSES = ["cat", "dog"]
SQUARE = [[0.0, 0.0], [0.5, 0.0], [0.5, 0.5], [0.0, 0.5]]


class FakeSmpNet:
    """Builds a tiny network shaped like a segmentation_models_pytorch model (encoder, decoder, head)."""

    @staticmethod
    def build(torch: Any, classes: int) -> Any:
        """A network of three convolutions named like smp's parts.

        Args:
            torch: the torch module.
            classes: output channels (the classes and the background).

        Returns:
            The network: ``encoder``, ``decoder`` and ``segmentation_head``.
        """
        net = torch.nn.Module()
        net.encoder = torch.nn.Conv2d(3, 4, 3, padding=1)
        net.decoder = torch.nn.Conv2d(4, 4, 3, padding=1)
        net.segmentation_head = torch.nn.Conv2d(4, classes, 1)
        net.forward = lambda x: net.segmentation_head(net.decoder(net.encoder(x)))
        return net


class FakeSmp:
    """Stands for the segmentation_models_pytorch package: records what it builds."""

    def __init__(self, torch: Any) -> None:
        """Start with no model built.

        Args:
            torch: the torch module.
        """
        self.torch: Any = torch
        self.calls: list[tuple[str, str, str | None, int]] = []

    def create_model(self, arch: str, encoder_name: str, encoder_weights: str | None, classes: int) -> Any:
        """Record the call and build a tiny network.

        Args:
            arch: the decoder (``Unet``, ``FPN``...).
            encoder_name: the encoder.
            encoder_weights: ``imagenet`` or None.
            classes: output channels.

        Returns:
            A :meth:`FakeSmpNet.build` network.
        """
        self.calls.append((arch, encoder_name, encoder_weights, classes))
        return FakeSmpNet.build(self.torch, classes)
