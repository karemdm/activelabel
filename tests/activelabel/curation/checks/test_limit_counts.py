from curation_images import LIMITS, build
from raisers import Raises

from activelabel.curation.checks.issues import flag_issues
from activelabel.curation.checks.limit_counts import limit_counts
from activelabel.curation.checks.quality import measure_images
from activelabel.images.curation_record import Thresholds
from activelabel.images.manifest import Manifest
from activelabel.images.similarity_index import SimilarityStore


def test_counts_match_the_flags_the_same_limits_give(tmp_path):
    manifest = build(tmp_path)
    measure_images(manifest)
    counted = limit_counts(manifest, LIMITS)
    flagged = flag_issues(manifest, LIMITS)
    assert counted["dark"] == flagged["dark"] == 1
    assert counted["bright"] == flagged["bright"]
    assert counted["low_contrast"] == flagged["low_contrast"]
    assert counted["blur_floor"] + counted["blur_relative"] >= flagged["blurry"] >= 1
    assert counted["blur_relative"] == counted["blur_ceiling"]


def test_trying_limits_changes_the_counts_but_no_flag(tmp_path):
    manifest = build(tmp_path)
    measure_images(manifest)
    flag_issues(manifest, LIMITS)
    before = {r.id: list(r.issues) for r in manifest.all()}
    everything = Thresholds(
        dark=255, bright=255, low_contrast=255, blur_floor=1_000_000, blur_ceiling=1_000_000
    )
    counts = limit_counts(manifest, everything)
    assert counts["dark"] == counts["low_contrast"] == counts["blur_floor"] == 7
    assert {r.id: list(r.issues) for r in manifest.all()} == before


def test_the_near_duplicate_distance_counts_the_images_paired_on_the_map(tmp_path):
    manifest = build(tmp_path)
    a, b, c, gone = (r.id for r in list(manifest.active())[:4])
    manifest.set_status([gone], "excluded", "manual")
    pairs = [[a, b, 0.01], [b, c, 0.05], [c, gone, 0.005]]
    SimilarityStore(manifest.project_dir).update(near_pairs=pairs)
    assert limit_counts(manifest, Thresholds(embedding_distance=0.02))["embedding_distance"] == 2
    assert limit_counts(manifest, Thresholds(embedding_distance=0.06))["embedding_distance"] == 3
    assert limit_counts(manifest, Thresholds(embedding_distance=0))["embedding_distance"] == 0


def test_the_map_limit_is_not_counted_before_a_similarity_map_exists(tmp_path):
    """Without a map the limit gave no count, where it used to say it finds 0 images (#3980)."""
    manifest = build(tmp_path)
    assert "embedding_distance" not in limit_counts(manifest, Thresholds(embedding_distance=0.02))
    SimilarityStore(manifest.project_dir).update(near_pairs=[])
    assert limit_counts(manifest, Thresholds(embedding_distance=0.02))["embedding_distance"] == 0


def test_trying_limits_reads_the_shared_records_and_copies_none(tmp_path, monkeypatch):
    """#3140: each pause in typing built every record twice (active images, then all for the median)."""
    manifest = build(tmp_path)
    measure_images(manifest)
    expected = limit_counts(manifest, LIMITS)
    monkeypatch.setattr(Manifest, "all", Raises(AssertionError("a copy of every record")))
    monkeypatch.setattr(Manifest, "active", Raises(AssertionError("a copy of every record")))
    assert limit_counts(manifest, LIMITS) == expected
