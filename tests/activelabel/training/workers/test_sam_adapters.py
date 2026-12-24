from pathlib import Path

import numpy as np
import pytest

from activelabel.training.workers import sam_adapters


def test_build_picks_the_adapter_of_the_spec():
    assert isinstance(sam_adapters.build({"fake": True}), sam_adapters.FakeAdapter)
    sam2 = sam_adapters.build({"model": "sam2.1-tiny", "weights": "w", "device": "cpu"})
    assert isinstance(sam2, sam_adapters.Sam2Adapter) and sam2.folder == Path("w")
    mobile = sam_adapters.build({"model": "mobilesam", "weights": "m.pt"})
    assert isinstance(mobile, sam_adapters.MobileSamAdapter) and mobile.device == "auto"
    with pytest.raises(ValueError):
        sam_adapters.build({"model": "sam9"})


def test_mobilesam_without_its_weights_file_does_not_load(tmp_path):
    with pytest.raises(FileNotFoundError):
        sam_adapters.MobileSamAdapter(tmp_path / "mobile_sam.pt", "cpu").load()


def test_the_fake_network_keeps_the_contract():
    fake = sam_adapters.FakeAdapter("cpu")
    fake.load()
    rgb = np.zeros((10, 20, 3), dtype=np.uint8)
    assert fake.encode(rgb)["mean"].shape == (3,)
    masks, scores = fake.decode({}, (10, 20), np.asarray([[10.0, 5.0]]), np.asarray([1]), None, True)
    assert (
        masks.shape == (3, 10, 20) and masks.dtype == bool and list(scores) == pytest.approx([0.5, 0.7, 0.9])
    )
    one, _ = fake.decode({}, (10, 20), np.zeros((0, 2)), np.zeros(0), np.asarray([0, 0, 5, 5]), False)
    assert one.shape == (1, 10, 20) and one[0, :5, :5].all() and not one[0, 6:, 6:].any()
