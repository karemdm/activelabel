from curation_images import LIMITS, build
from raisers import Raises

from activelabel.curation.checks.issues import flag_issues
from activelabel.curation.checks.limit_counts import limit_counts, pair_histograms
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


def test_the_near_duplicate_distances_count_what_the_tile_shows_once_saved(tmp_path):
    """#4574: "Map distance up to 0.02: 81 images" beside a tile of 2; both say the near duplicates now."""
    manifest = build(tmp_path)
    measure_images(manifest)
    a, b, c, gone = (r.id for r in list(manifest.active())[:4])
    manifest.set_status([gone], "excluded", "manual")
    pairs = [[a, b, 0.01], [b, c, 0.05], [c, gone, 0.005]]
    SimilarityStore(manifest.project_dir).update(near_pairs=pairs)
    names = ["phash_distance", "embedding_distance"]
    found = []
    for distance in (0, 0.02, 0.06):
        limits = Thresholds(embedding_distance=distance)
        counted = limit_counts(manifest, limits, names=names)
        found.append(flag_issues(manifest, limits)["near_duplicate"])
        assert counted == dict.fromkeys(names, found[-1])
    assert found[0] < found[1]  # the map joins a and b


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


def test_the_size_and_shape_limits_count_what_their_checks_flag(tmp_path):
    """#4124: the small and odd-shaped checks have a count under their slider too."""
    manifest = build(tmp_path)
    measure_images(manifest)
    counted = limit_counts(manifest, LIMITS)
    flagged = flag_issues(manifest, LIMITS)
    assert counted["min_side"] == flagged["small"] == 1
    assert counted["max_aspect"] == flagged["odd_aspect"] == 1
    assert limit_counts(manifest, Thresholds(min_side=100_000), names=["min_side"]) == {"min_side": 7}


def test_only_the_limits_asked_are_counted_and_the_hash_distance_only_then(tmp_path):
    manifest = build(tmp_path)
    measure_images(manifest)
    assert "phash_distance" not in limit_counts(manifest, LIMITS)
    assert set(limit_counts(manifest, LIMITS, names=["dark", "phash_distance"])) == {"dark", "phash_distance"}
    assert (
        limit_counts(manifest, Thresholds(phash_distance=64), names=["phash_distance"])["phash_distance"] >= 2
    )
    assert limit_counts(manifest, LIMITS, names=["unknown"]) == {}


def test_the_pairs_are_charted_by_distance(tmp_path):
    """#4124: the hash distances one bin per bit up to 10, the map distances up to the farthest pair kept."""
    manifest = build(tmp_path)
    measure_images(manifest)
    charts = pair_histograms(manifest)
    assert charts["phash"]["edges"][0] == -0.5 and len(charts["phash"]["counts"]) == 11
    assert charts["embedding"] == {"edges": [], "counts": []}
    a, b, c = (r.id for r in list(manifest.active())[:3])
    SimilarityStore(manifest.project_dir).update(near_pairs=[[a, b, 0.01], [b, c, 0.095]])
    embedding = pair_histograms(manifest)["embedding"]
    assert sum(embedding["counts"]) == 2 and embedding["edges"][-1] == 0.1
    assert sum(pair_histograms(manifest, members={a, b})["embedding"]["counts"]) == 1
