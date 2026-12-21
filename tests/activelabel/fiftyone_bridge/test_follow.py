"""follow: an open dataset follows the images excluded, restored or deleted in ActiveLabel (#1828)."""

import pytest
from fiftyone_cases import build

from activelabel.fiftyone_bridge import follow, push
from activelabel.fiftyone_bridge.edits import EXCLUDED_TAG
from activelabel.images.manifest import ACTIVE, EXCLUDED

pytestmark = pytest.mark.integration


def test_the_dataset_loses_deleted_images_and_takes_the_new_statuses(tmp_path, project):
    manifest = build(tmp_path)
    dataset = push.sync_dataset(project, manifest, None)
    manifest.set_status(["i0"], EXCLUDED, "test")
    manifest.delete(["i1"])
    assert follow.follow_images(dataset, manifest) == {"removed": 1, "changed": 1}
    dataset.reload()
    by_image = {s["image_id"]: s for s in dataset}
    assert sorted(by_image) == ["i0", "i2"]
    assert by_image["i0"]["status"] == EXCLUDED and EXCLUDED_TAG in by_image["i0"].tags
    manifest.set_status(["i0"], ACTIVE)
    assert follow.follow_images(dataset, manifest) == {"removed": 0, "changed": 1}
    restored = dataset.match({"image_id": "i0"}).first()
    assert restored["status"] == ACTIVE and EXCLUDED_TAG not in restored.tags
    assert follow.follow_images(dataset, manifest) == {"removed": 0, "changed": 0}
