from curation_images import LIMITS, build

from activelabel.core.constants import EXCLUDED
from activelabel.curation.checks.issues import flag_issues
from activelabel.curation.checks.quality import measure_images
from activelabel.curation.summary import (
    _histogram,
    _suggestion_kind,
    project_summary,
    suggest_exclusions,
    summary,
    target_summary,
)
from activelabel.images.curation_record import BLURRY, DARK, EXACT_DUPLICATE, NEAR_DUPLICATE, has_problem
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task


def test_summary(tmp_path):
    manifest = build(tmp_path)
    measure_images(manifest)
    flag_issues(manifest, LIMITS)
    data = summary(manifest)
    flagged = sum(1 for r in manifest.active() if has_problem(r.issues))
    assert "issue_ids" not in data and data["flagged"] == flagged > 0
    assert data["issues"]["dark"] == 1
    hist = data["histograms"]["brightness"]
    assert len(hist["counts"]) == 20 and sum(hist["counts"]) == 7 and len(hist["edges"]) == 21


def test_histogram_of_nothing_and_of_equal_values():
    assert _histogram([]) == {"edges": [], "counts": []}
    flat = _histogram([5.0, 5.0, 5.0])
    assert sum(flat["counts"]) == 3 and flat["counts"][0] == 3 and flat["edges"][:2] == [5.0, 5.05]


def record(image_id, *issues):
    """An image record of 64x48 with the given issues."""
    return ImageRecord(
        image_id, f"{image_id}.png", f"images/{image_id}.png", 64, 48, 1, "2026", issues=list(issues)
    )


def test_suggest_exclusions_is_conservative():
    assert _suggestion_kind(record("a", NEAR_DUPLICATE), set(), {}) == NEAR_DUPLICATE
    assert _suggestion_kind(record("a", NEAR_DUPLICATE), {"a"}, {}) == EXACT_DUPLICATE
    assert _suggestion_kind(record("b", BLURRY, DARK), set(), {}) == BLURRY
    assert _suggestion_kind(record("c", BLURRY), set(), {}) is None  # blur alone is left to the person
    assert _suggestion_kind(record("d", DARK), set(), {}) is None


def test_suggest_exclusions_skips_excluded_images(tmp_path):
    manifest = build(tmp_path)
    measure_images(manifest)
    flag_issues(manifest, LIMITS)
    manifest.update({"dark": {"issues": [NEAR_DUPLICATE]}})
    assert suggest_exclusions(manifest) == {EXACT_DUPLICATE: [], NEAR_DUPLICATE: ["dark"], BLURRY: []}
    manifest.set_status(["dark"], EXCLUDED, "x")
    assert suggest_exclusions(manifest) == {EXACT_DUPLICATE: [], NEAR_DUPLICATE: [], BLURRY: []}


def test_the_project_summary_has_classes_coverage_and_issues(tmp_path):
    manifest = build(tmp_path)
    manifest.update(
        {"dark": {"issues": [DARK]}, "wide": {"status": EXCLUDED, "issues": [BLURRY]}}
    )  # wide: excluded
    labels = {
        "ok1": [Label("cat", bbox=[0, 0, 0.1, 0.1]), Label("dog", bbox=[0, 0, 0.2, 0.2])],
        "ok2": [Label("cat", bbox=[0, 0, 0.1, 0.1])],
    }
    found = project_summary(
        AnnotationSet(Task.DETECTION, ["cat", "dog"], labels, {}),
        manifest,
        ["cat", "dog", "bird"],
        Task.DETECTION,
    )
    assert found["totals"]["active"] == 6 and found["totals"]["excluded"] == 1
    assert found["issues"][DARK] == 1 and found["issues"][BLURRY] == 0
    assert (found["annotated"], found["without_annotations"], found["boxes"]) == (2, 4, 3)
    assert found["coverage"] == 2 / 6
    assert found["classes"] == [
        {"name": "cat", "objects": 2, "images": 2},
        {"name": "dog", "objects": 1, "images": 1},
        {"name": "bird", "objects": 0, "images": 0},
    ]
    empty = project_summary(None, type(manifest)(tmp_path / "none"), [], Task.CLASSIFICATION)
    assert empty["coverage"] == 0.0 and empty["classes"] == []


def test_the_target_summary_has_range_mean_histogram_and_the_images_without_a_value(tmp_path):
    manifest = build(tmp_path)  # 7 active images and one excluded
    ids = [r.id for r in manifest.active()]
    labels = {
        ids[0]: [Label("age", value=2.0), Label("size", value=10.0)],
        ids[1]: [Label("age", value=4.0)],
        ids[2]: [Label("age", value=6.0), Label("size", value=30.0)],
        ids[3]: [
            Label("age", value=99.0, score=0.9, model="m")
        ],  # a model's value waits for review: not counted
    }
    found = target_summary(
        AnnotationSet(Task.REGRESSION, ["age", "size", "weight"], labels, {}),
        manifest,
        ["age", "size", "weight"],
    )
    age, size, weight = found
    assert (age["count"], age["min"], age["max"], age["mean"]) == (3, 2.0, 6.0, 4.0)
    assert age["without"] == 3 and sum(age["hist"]) == 3 and len(age["edges"]) == len(age["hist"]) + 1
    assert (size["count"], size["mean"], size["without"]) == (2, 20.0, 4)
    assert weight == {
        "name": "weight",
        "count": 0,
        "without": 6,
        "min": None,
        "max": None,
        "mean": None,
        "edges": [],
        "hist": [],
    }
    nothing = target_summary(None, manifest, ["age"])
    assert nothing[0]["count"] == 0 and nothing[0]["without"] == 7
    summary_of = project_summary(
        AnnotationSet(Task.REGRESSION, ["age"], labels, {}), manifest, ["age"], Task.REGRESSION
    )
    assert summary_of["targets"][0]["name"] == "age"
    assert "targets" not in project_summary(None, manifest, [], Task.DETECTION)
