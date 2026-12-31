"""The groups of near-copies in different parts of a version, for the Leaks tile of Curation (#4117)."""

import pytest
from dataset_cases import balanced, build, plan

from activelabel.datasets.leak_groups import curation_leaks
from activelabel.datasets.leak_recheck import wait_for_checks
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest


@pytest.fixture(autouse=True)
def checks_done():
    """Reading a version's leaks may check it again in the background: wait for it before the folder goes."""
    yield
    assert wait_for_checks(30)


def _leaky(tmp_path, n=12):
    """A project whose images all share one perceptual hash, with one version: every image leaks."""
    pdir, project = build(tmp_path, balanced(n))
    Manifest(pdir).update({i: {"phash": "0" * 16} for i in Manifest(pdir).ids()})
    DatasetStore(pdir).create(plan(pdir, project))
    return pdir


def test_without_a_version_there_is_nothing_to_show(tmp_path):
    pdir, _ = build(tmp_path, balanced(6))
    shown = curation_leaks(pdir, Manifest(pdir).load())
    assert shown == {
        "version": None,
        "checked": False,
        "partial": False,
        "groups_total": 0,
        "images_total": 0,
        "groups": [],
    }


def test_a_group_lists_its_images_by_part_with_their_names_and_states(tmp_path):
    pdir = _leaky(tmp_path)
    shown = curation_leaks(pdir, Manifest(pdir).load())
    assert shown["version"] == 1 and shown["checked"] is True and shown["partial"] is False
    assert shown["groups_total"] == 1 and shown["images_total"] == 12
    images = shown["groups"][0]["images"]
    ranks = [["train", "val", "test"].index(x["part"]) for x in images]
    assert ranks == sorted(ranks) and images[0]["name"] == f"{images[0]['id']}.png"
    assert {x["state"] for x in images} == {"active"}


def test_a_group_left_with_its_active_images_in_one_part_drops_out(tmp_path):
    pdir = _leaky(tmp_path)
    images = curation_leaks(pdir, Manifest(pdir).load())["groups"][0]["images"]
    Manifest(pdir).set_status([x["id"] for x in images[1:]], "excluded", "near_duplicate")
    shown = curation_leaks(pdir, Manifest(pdir).load())
    assert shown["groups_total"] == 0 and shown["groups"] == []


def test_the_scope_keeps_only_the_images_of_a_task(tmp_path):
    pdir = _leaky(tmp_path)
    data = DatasetStore(pdir).read_without_labels(1)
    one_part = set(data["parts"]["train"])
    assert curation_leaks(pdir, Manifest(pdir).load(), one_part)["groups_total"] == 0
    two_parts = one_part | {data["parts"]["val"][0]}
    shown = curation_leaks(pdir, Manifest(pdir).load(), two_parts)
    assert shown["images_total"] == len(two_parts)


def test_pages_and_an_unknown_version_falls_back_to_the_latest(tmp_path, monkeypatch):
    pdir = _leaky(tmp_path)
    parts = DatasetStore(pdir).read_without_labels(1)["parts"]
    report = {
        "pairs": 2,
        "copies": [[parts["train"][0], parts["val"][0]], [parts["train"][1], parts["test"][0]]],
    }
    monkeypatch.setattr(DatasetStore, "leaks", lambda self, number: report)
    shown = curation_leaks(pdir, Manifest(pdir).load(), version=9, offset=1, limit=5)
    assert shown["version"] == 1 and shown["groups_total"] == 2
    assert [g["id"] for g in shown["groups"]] == ["g1"]


def test_a_report_without_groups_is_grouped_from_its_pairs(tmp_path, monkeypatch):
    pdir = _leaky(tmp_path, 6)
    data = DatasetStore(pdir).read_without_labels(1)
    a, b = data["parts"]["train"][0], data["parts"]["test"][0]
    monkeypatch.setattr(
        DatasetStore, "leaks", lambda self, number: {"pairs": 3, "examples": [{"a": a, "b": b}]}
    )
    shown = curation_leaks(pdir, Manifest(pdir).load())
    assert shown["partial"] is True and [x["id"] for x in shown["groups"][0]["images"]] == [a, b]


def test_the_report_of_a_version_holds_the_groups(tmp_path):
    pdir = _leaky(tmp_path, 6)
    report = DatasetStore(pdir).leaks(1)
    assert report is not None and report["copies"] == [sorted(Manifest(pdir).ids())]
