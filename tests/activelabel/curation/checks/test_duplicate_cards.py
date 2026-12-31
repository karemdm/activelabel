from curation_images import LIMITS

from activelabel.core.constants import EXCLUDED
from activelabel.curation.checks import duplicate_cards as cards
from activelabel.curation.checks.issues import flag_issues
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task


def _hashed(image_id, phash, width=64, height=48):
    metrics = {"brightness": 128.0, "contrast": 50.0, "sharpness": 100.0}
    return ImageRecord(
        image_id,
        f"{image_id}.png",
        f"images/{image_id}.png",
        width,
        height,
        1,
        "2026",
        metrics=metrics,
        phash=phash,
    )


def _copies(tmp_path):
    """One group (big kept, same, near) and an image on its own."""
    manifest = Manifest(tmp_path)
    manifest.add(
        [
            _hashed("big", "0" * 16, 128, 96),
            _hashed("same", "0" * 16),
            _hashed("near", "000000000000000f"),
            _hashed("alone", "f" * 16),
        ]
    )
    flag_issues(manifest, LIMITS)
    return manifest


def test_each_image_of_a_group_says_whether_it_is_annotated_waits_for_review_or_not(tmp_path):
    manifest = _copies(tmp_path)
    labels = {
        "big": [Label("cat", bbox=[0, 0, 0.5, 0.5])],
        "same": [Label("cat", bbox=[0, 0, 0.5, 0.5], score=0.9)],
    }
    save_annotations(tmp_path, AnnotationSet(Task("detection"), ["cat"], labels, {}))
    page = cards.duplicate_cards(manifest)
    assert (page["groups_total"], page["images_total"], page["copies_total"]) == (1, 3, 2)
    (group,) = page["groups"]
    assert (group["id"], group["kept"], group["reason"]) == ("big", "big", "objects")
    assert group["images"] == [
        {"id": "big", "name": "big.png", "role": "annotated"},
        {"id": "same", "name": "same.png", "role": "review"},
        {"id": "near", "name": "near.png", "role": "unlabeled"},
    ]


def test_an_image_in_the_latest_split_version_says_its_part(tmp_path, monkeypatch):
    manifest = _copies(tmp_path)
    monkeypatch.setattr(cards, "latest_parts", lambda _: {"big": "train", "same": "test"})
    roles = [x["role"] for x in cards.duplicate_cards(manifest)["groups"][0]["images"]]
    assert roles == ["train", "test", "unlabeled"]


def test_the_groups_come_a_page_at_a_time_within_the_scope(tmp_path):
    manifest = _copies(tmp_path)
    assert cards.duplicate_cards(manifest, offset=1)["groups"] == []
    assert cards.duplicate_cards(manifest, limit=0) == {
        "groups_total": 1,
        "images_total": 3,
        "copies_total": 2,
        "groups": [],
    }
    assert cards.duplicate_cards(manifest, members={"big", "alone"})["groups_total"] == 0  # a group of one
    manifest.set_status(["same", "near"], EXCLUDED)
    assert cards.duplicate_cards(manifest)["groups_total"] == 0


def test_a_project_without_a_split_version_has_no_parts(tmp_path):
    assert cards.latest_parts(tmp_path) == {}


def test_the_copies_are_every_image_but_the_one_each_group_keeps(tmp_path):
    manifest = _copies(tmp_path)
    assert cards.copy_ids(manifest) == ["same", "near"]
    assert cards.copy_ids(manifest, members={"big", "near"}) == ["near"]
