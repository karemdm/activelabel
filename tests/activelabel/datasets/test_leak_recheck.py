"""Leaks of a saved version checked again once the curation measured its images (#2818)."""

from dataset_cases import balanced, build, plan

from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest


def _cross_pairs(sizes):
    """Pairs of images in different parts when every image looks the same."""
    n = [sizes[p] for p in ("train", "val", "test")]
    return n[0] * n[1] + n[0] * n[2] + n[1] * n[2]


def test_a_version_made_before_the_curation_reports_the_leaks_found_later(tmp_path):
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    made = store.create(plan(pdir, project))
    assert made["leaks"]["checked"] == ["exact"] and made["leaks"]["pairs"] == 0
    assert store.get(1)["leaks"].get("rechecked") is None  # nothing more to compare yet
    Manifest(pdir).update({i: {"phash": "0" * 16} for i in Manifest(pdir).ids()})  # the curation ran later
    for shown in (store.get(1), store.versions()[0]):
        leaks = shown["leaks"]
        expected = _cross_pairs(shown["sizes"])
        assert leaks["rechecked"] is True and leaks["checked"] == ["exact", "phash"]
        assert leaks["pairs"] == expected and leaks["images"] == 20 and leaks["unchecked"]["phash"] == 0
        assert leaks["groups"] == made["leaks"]["groups"]  # the groups of the grouping stay as frozen
        assert {"code": "split_leaks", "pairs": expected, "images": 20} in shown["warnings"]
    assert "rechecked" not in store.read(1)["leaks"]  # the stored version is not rewritten


def test_a_version_that_already_compared_the_hashes_keeps_its_report(tmp_path):
    pdir, project = build(tmp_path, balanced(20))
    Manifest(pdir).update({i: {"phash": format(n, "016x")} for n, i in enumerate(Manifest(pdir).ids())})
    store = DatasetStore(pdir)
    made = store.create(plan(pdir, project))
    assert made["leaks"]["checked"] == ["exact", "phash"]
    assert store.get(1)["leaks"] == made["leaks"] and "rechecked" not in store.versions()[0]["leaks"]


def test_images_removed_since_the_version_are_left_out_of_the_new_check(tmp_path):
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    gone = store.read(1)["parts"]["test"][0]
    Manifest(pdir).delete([gone])
    Manifest(pdir).update({i: {"phash": "0" * 16} for i in Manifest(pdir).ids()})
    leaks = store.get(1)["leaks"]
    assert leaks["rechecked"] is True and leaks["images"] == 19
    assert all(gone not in (e["a"], e["b"]) for e in leaks["examples"])
