from training_fakes import wait_for

from activelabel.curation.similarity import weights_watch
from activelabel.curation.similarity.weights_watch import WeightsWatch, folder_bytes


def test_folder_bytes_adds_every_file_and_ignores_a_missing_folder(tmp_path):
    assert folder_bytes(tmp_path / "none") == 0
    (tmp_path / "a" / "b").mkdir(parents=True)
    (tmp_path / "a" / "one.bin").write_bytes(b"x" * 10)
    (tmp_path / "a" / "b" / "two.part").write_bytes(b"y" * 5)
    assert folder_bytes(tmp_path) == 15


def test_the_watch_reports_the_growth_since_it_was_made_and_never_more_than_the_size(tmp_path, monkeypatch):
    monkeypatch.setattr(weights_watch, "EVERY", 0.02)
    (tmp_path / "old.pth").write_bytes(b"o" * 1000)  # a model downloaded before: not counted
    seen = []
    watch = WeightsWatch(tmp_path, 1, lambda done, total: seen.append((done, total)))
    watch.start()
    (tmp_path / "new.partial").write_bytes(b"n" * 400_000)
    wait_for(lambda: (400_000, 1_000_000) in seen, timeout=10)
    (tmp_path / "new.partial").write_bytes(b"n" * 3_000_000)  # more than the 1 MB the model is known to have
    wait_for(lambda: seen[-1][0] == 1_000_000, timeout=10)
    watch.stop()
    assert seen and all(total == 1_000_000 for _, total in seen)
    assert 400_000 in [done for done, _ in seen] and seen[-1][0] == 1_000_000
