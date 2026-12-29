"""The split of an old version's left-out warning into its two reasons (#3476)."""

from dataset_cases import balanced, build

from activelabel.datasets.left_out import with_split_left_out


def _project(tmp_path):
    """A project of 12 annotated images, 2 marked as having no objects and 3 never annotated."""
    spec = {**balanced(12), "e1": [], "e2": [], "n1": None, "n2": None, "n3": None}
    return build(tmp_path, spec, tasks=None)[0]


def _old(warnings, **options):
    return {"warnings": warnings, "options": options}


def _included(pdir):
    return {f"i{n:03d}" for n in range(12)}


def test_an_old_warning_is_split_by_the_state_of_the_images_that_stayed_out(tmp_path):
    pdir = _project(tmp_path)
    summary = _old([{"code": "unlabelled_left_out", "images": 5}, {"code": "no_curation"}])
    split = with_split_left_out(summary, pdir, _included(pdir))
    assert split["warnings"] == [
        {"code": "unlabelled_left_out", "images": 3, "split": True},
        {"code": "background_left_out", "images": 2},
        {"code": "no_curation"},
    ]
    assert summary["warnings"][0] == {
        "code": "unlabelled_left_out",
        "images": 5,
    }  # the argument is not changed


def test_a_warning_made_with_the_two_reasons_or_with_the_background_on_is_left_alone(tmp_path):
    pdir = _project(tmp_path)
    both = _old([{"code": "unlabelled_left_out", "images": 3}, {"code": "background_left_out", "images": 2}])
    assert with_split_left_out(both, pdir, _included(pdir)) == both
    kept = _old([{"code": "unlabelled_left_out", "images": 3}], background=True)
    assert with_split_left_out(kept, pdir, _included(pdir)) == kept
    assert with_split_left_out(_old([]), pdir, _included(pdir)) == _old([])


def test_only_the_reason_that_applies_is_listed(tmp_path):
    pdir = _project(tmp_path)
    all_empty = _old([{"code": "unlabelled_left_out", "images": 2}])
    split = with_split_left_out(all_empty, pdir, _included(pdir))
    assert split["warnings"] == [{"code": "background_left_out", "images": 2}]
    none_empty = _old([{"code": "unlabelled_left_out", "images": 3}])
    split = with_split_left_out(none_empty, pdir, _included(pdir) | {"e1", "e2"})
    assert split["warnings"] == [{"code": "unlabelled_left_out", "images": 3, "split": True}]
