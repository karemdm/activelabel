from activelabel.curation.label_check import parts as lp
from activelabel.datasets import store as dataset_store


class Version:
    """A stand-in for ``DatasetStore`` with one version."""

    def __init__(self, data):
        self.data = data

    def __call__(self, project_dir):
        return self

    def read_kept(self, number):
        if number != 1:
            raise dataset_store.DatasetNotFound(number)
        return self.data


def use(monkeypatch, **data):
    monkeypatch.setattr(lp, "DatasetStore", Version(data))


def test_a_version_without_folds_gives_each_image_its_part(monkeypatch, tmp_path):
    use(monkeypatch, parts={"train": ["a", "b"], "val": ["c"], "test": ["d"]}, folds=None)
    assert lp.parts_of(tmp_path, {"dataset": 1}) == {"a": "train", "b": "train", "c": "val", "d": "test"}


def test_with_folds_the_models_fold_is_the_validation(monkeypatch, tmp_path):
    use(monkeypatch, parts={"test": ["t"]}, folds=[["a"], ["b"], ["c"]])
    assert lp.parts_of(tmp_path, {"dataset": 1, "fold": 1}) == {
        "a": "train",
        "b": "val",
        "c": "train",
        "t": "test",
    }


def test_a_model_of_all_the_folds_has_seen_every_fold(monkeypatch, tmp_path):
    use(monkeypatch, parts={"test": ["t"]}, folds=[["a"], ["b"]])
    assert lp.parts_of(tmp_path, {"dataset": 1, "fold": "all"}) == {"a": "train", "b": "train", "t": "test"}


def test_a_version_that_is_gone_or_a_card_without_one_knows_nothing(monkeypatch, tmp_path):
    use(monkeypatch, parts={}, folds=None)
    assert lp.parts_of(tmp_path, {"dataset": 9}) == {}
    assert lp.parts_of(tmp_path, {}) == {}
    assert lp.parts_of(tmp_path, {"dataset": None}) == {}


def test_the_parts_are_read_from_the_kept_copy_so_a_deleted_version_still_gives_them(monkeypatch, tmp_path):
    use(monkeypatch, parts={"train": ["a"], "val": ["b"], "test": ["c"]}, folds=None, deleted="2027-01-01")
    assert lp.parts_of(tmp_path, {"dataset": 1}) == {"a": "train", "b": "val", "c": "test"}


def test_an_image_not_in_the_version_is_outside_and_without_a_version_it_is_unknown():
    assert lp.label_parts({"a": "train"}, ["a", "z"]) == {"a": "train", "z": "outside"}
    assert lp.label_parts({}, ["a"]) == {"a": None}
