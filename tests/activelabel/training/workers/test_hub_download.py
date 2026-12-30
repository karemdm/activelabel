import hashlib
import http.server
import threading
from types import SimpleNamespace

import pytest

from activelabel.training.workers import hub_download

DATA = b"0123456789"
PREFIX = hashlib.sha256(DATA).hexdigest()[:8]


class _Ranged(http.server.BaseHTTPRequestHandler):
    """Serves ``DATA``: a range with 206 (416 past the end) unless ``RANGES`` is off; notes what is asked."""

    RANGES = True
    asked: list = []

    def do_GET(self):  # noqa: N802 - the name http.server calls
        wanted = self.headers.get("Range")
        type(self).asked.append(wanted)
        start = int(wanted.split("=")[1].rstrip("-")) if wanted and self.RANGES else 0
        if start >= len(DATA):
            self.send_response(416)
            self.end_headers()
            return
        body = DATA[start:]
        self.send_response(206 if start else 200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


@pytest.fixture
def url():
    _Ranged.asked, _Ranged.RANGES = [], True
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Ranged)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}/r18-{PREFIX}.pth"
    server.shutdown()


class _Bar:
    """Stands for ``tqdm``: notes where it started and what it was told."""

    made: list = []

    def __init__(self, total=None, initial=0, **kwargs):
        self.total, self.done = total, initial
        type(self).made.append(self)

    def update(self, n):
        self.done += n

    def close(self):
        pass


def test_a_download_cut_short_goes_on_from_the_part_kept_outside_the_target_folder(url, tmp_path):
    """#3437: the part stays in the downloads folder; the next download asks only for the rest."""
    parts, target = tmp_path / "downloads", tmp_path / "tmp" / "job" / "hub" / f"r18-{PREFIX}.pth"
    parts.mkdir()
    (parts / f"{target.name}.part").write_bytes(DATA[:4])
    _Bar.made = []
    hub_download.download(url, target, parts, PREFIX, _Bar)
    assert target.read_bytes() == DATA and not list(parts.iterdir())
    assert _Ranged.asked == ["bytes=4-"]
    assert (_Bar.made[0].total, _Bar.made[0].done) == (10, 10)  # the bar starts at the bytes kept


def test_a_server_without_ranges_sends_the_whole_file_again(url, tmp_path):
    _Ranged.RANGES = False
    (tmp_path / "w.pth.part").write_bytes(DATA[:4])
    hub_download.download(url, tmp_path / "out" / "w.pth", tmp_path, PREFIX)
    assert (tmp_path / "out" / "w.pth").read_bytes() == DATA


def test_a_whole_part_is_only_checked_and_moved(url, tmp_path):
    (tmp_path / "w.pth.part").write_bytes(DATA)  # a stop before the move
    hub_download.download(url, tmp_path / "out" / "w.pth", tmp_path, PREFIX)
    assert (tmp_path / "out" / "w.pth").read_bytes() == DATA and _Ranged.asked == ["bytes=10-"]


def test_a_wrong_part_is_downloaded_once_more_from_the_start(url, tmp_path):
    (tmp_path / "w.pth.part").write_bytes(b"xxxx")
    hub_download.download(url, tmp_path / "out" / "w.pth", tmp_path, PREFIX)
    assert (tmp_path / "out" / "w.pth").read_bytes() == DATA and _Ranged.asked == ["bytes=4-", None]


def test_a_file_that_does_not_match_its_hash_is_dropped_and_never_put_in_place(url, tmp_path):
    with pytest.raises(RuntimeError, match="invalid hash value"):
        hub_download.download(url, tmp_path / "out" / "w.pth", tmp_path, "ffffffff")
    assert not (tmp_path / "out" / "w.pth").exists() and not (tmp_path / "w.pth.part").exists()
    hub_download.download(url, tmp_path / "out" / "w.pth", tmp_path)  # no hash known: taken as it is
    assert (tmp_path / "out" / "w.pth").read_bytes() == DATA


def _original(*args, **kwargs):
    raise AssertionError("torch.hub's own download ran")


def test_install_replaces_the_torch_hub_download_only_when_the_app_names_a_folder(url, tmp_path, monkeypatch):
    original = _original
    hub = SimpleNamespace(download_url_to_file=original, tqdm=_Bar)
    monkeypatch.delenv(hub_download.FOLDER_VAR, raising=False)
    assert hub_download.install(hub) is False and hub.download_url_to_file is original
    monkeypatch.setenv(hub_download.FOLDER_VAR, str(tmp_path / "downloads"))
    assert hub_download.install(hub) is True
    _Bar.made = []
    hub.download_url_to_file(url, str(tmp_path / "w.pth"), PREFIX, progress=False)
    assert (tmp_path / "w.pth").read_bytes() == DATA and _Bar.made == []
    assert (tmp_path / "downloads").is_dir()


class _FirstFails:
    """Stands for ``os.replace``: the first call fails as across drives, the next ones replace."""

    def __init__(self, real, calls):
        self.real, self.calls = real, calls

    def __call__(self, src, dst):
        self.calls.append((src, dst))
        if len(self.calls) == 1:
            raise OSError("another drive")
        self.real(src, dst)


def test_a_move_to_another_drive_copies_beside_the_target_first(tmp_path, monkeypatch):
    part, target = tmp_path / "a.part", tmp_path / "out" / "a.pth"
    part.write_bytes(DATA)
    calls = []
    monkeypatch.setattr(hub_download.os, "replace", _FirstFails(hub_download.os.replace, calls))
    hub_download.move(part, target)
    assert target.read_bytes() == DATA and not part.exists()
    assert calls[1] == (target.with_name("a.pth.part"), target)
