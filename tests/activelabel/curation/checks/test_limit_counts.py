from curation_images import LIMITS, build

from activelabel.curation.checks.issues import flag_issues
from activelabel.curation.checks.limit_counts import limit_counts
from activelabel.curation.checks.quality import measure_images
from activelabel.images.curation_record import Thresholds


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
