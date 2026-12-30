"""Tests of the client of the batch commands (``activelabel.batch.client``)."""

import http.server
import subprocess
import sys
import threading
from pathlib import Path

import pytest
from batch_fakes import FakeTransport, answer

from activelabel.batch import client as batch_client
from activelabel.batch.client import BatchClient, BatchError, Reply


def _client(handler) -> BatchClient:
    return BatchClient(FakeTransport(handler))


def test_the_server_address_comes_from_the_option_then_the_environment(monkeypatch):
    monkeypatch.setenv("ACTIVELABEL_SERVER_URL", "http://example:1/")
    assert batch_client.server_url(None) == "http://example:1"
    monkeypatch.delenv("ACTIVELABEL_SERVER_URL")
    assert batch_client.server_url(None) == batch_client.DEFAULT_SERVER


def test_a_project_is_found_by_its_number_or_its_name_in_any_case():
    """#3863: the server refuses names that differ only in capitals, so the CLI matches them the same way."""
    projects = [{"id": 1, "name": "Flowers"}, {"id": 2, "name": "Roses "}]
    client = _client(lambda request: answer(200, projects))
    assert [client.project_id(r) for r in ("flowers", "FLOWERS", " Flowers ", "roses")] == [1, 1, 1, 2]


def test_a_project_is_found_by_its_number_or_its_exact_name():
    projects = [{"id": 1, "name": "Flowers"}, {"id": 2, "name": "Roses"}, {"id": 3, "name": "roses"}]
    client = _client(lambda request: answer(200, projects))
    assert client.project_id("1") == 1 and client.project_id("Flowers") == 1
    with pytest.raises(BatchError, match="2 projects are named 'Roses'"):
        client.project_id("Roses")
    with pytest.raises(BatchError, match="no project 'Tulips'"):
        client.project_id("Tulips")


def test_download_writes_the_file_and_leaves_no_partial_one(tmp_path):
    client = _client(lambda request: Reply.of(200, b"zip"))
    target = tmp_path / "out.zip"
    client.download("/x", target)
    assert target.read_bytes() == b"zip"
    assert [p.name for p in tmp_path.iterdir()] == ["out.zip"]


def test_follow_tells_each_change_and_returns_the_finished_state():
    states = iter(
        [{"status": "running", "done": 1, "total": 2}, {"status": "running", "done": 1, "total": 2}]
        + [{"status": "done", "done": 2, "total": 2}]
    )
    lines: list[str] = []
    last = BatchClient.follow(lambda: next(states), lines.append, 0)
    assert last["status"] == "done"
    assert lines == ["running 1/2", "done 2/2"]


class _Server(http.server.BaseHTTPRequestHandler):
    """A local server: JSON on ``/api/ok``, a coded refusal on ``/api/no``, a zip on ``/api/zip``."""

    seen: list[tuple[str, str, str | None, bytes]] = []

    def _answer(self, status: int, body: bytes, kind: str = "application/json") -> None:
        length = int(self.headers.get("Content-Length") or 0)
        self.seen.append((self.command, self.path, self.headers.get("Cookie"), self.rfile.read(length)))
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        """Answer the routes of the test."""
        if self.path == "/api/zip":
            return self._answer(200, b"PK-zip", "application/zip")
        if self.path == "/api/no":
            return self._answer(409, b'{"detail": "busy", "code": "busy_now", "params": {"n": 2}}')
        if self.path == "/api/jump":
            self.seen.append((self.command, self.path, self.headers.get("Cookie"), b""))
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:9/api/elsewhere")
            self.send_header("Content-Length", "0")
            return self.end_headers()
        return self._answer(200, b'{"fine": true}')

    do_POST = do_GET

    def log_message(self, *args) -> None:
        """Keep the output of the tests clean."""


@pytest.fixture
def local_server():
    """A real HTTP server on a free port of this computer: its address and the requests it saw."""
    _Server.seen = []
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Server)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_port}", _Server.seen
    server.shutdown()
    server.server_close()


def test_the_standard_library_transport_sends_the_token_cookie_and_the_json_body(local_server):
    url, seen = local_server
    client = BatchClient.connect(url, "FAKE-TOKEN")
    assert client.call("POST", "/ok", {"a": 1}) == {"fine": True}
    assert seen[0][:2] == ("POST", "/api/ok") and seen[0][2] == f"{batch_client.TOKEN_COOKIE}=FAKE-TOKEN"
    assert seen[0][3] == b'{"a": 1}'
    BatchClient.connect(url).call("GET", "/ok")
    assert seen[-1][2] is None


def test_the_standard_library_transport_keeps_the_code_of_a_refusal(local_server):
    url, _ = local_server
    with pytest.raises(BatchError) as caught:
        BatchClient.connect(url).call("GET", "/no")
    assert (caught.value.code, caught.value.params) == ("busy_now", {"n": 2})
    assert "409 busy" in caught.value.detail


def test_a_redirect_is_not_followed_so_the_token_stays_with_the_server(local_server):
    url, seen = local_server
    with pytest.raises(BatchError, match="302"):
        BatchClient.connect(url, "FAKE-TOKEN").call("GET", "/jump")
    assert [path for _, path, _, _ in seen] == ["/api/jump"]


def test_the_standard_library_transport_downloads_a_file(local_server, tmp_path):
    url, _ = local_server
    BatchClient.connect(url).download("/zip", tmp_path / "x.zip")
    assert (tmp_path / "x.zip").read_bytes() == b"PK-zip"
    assert [p.name for p in tmp_path.iterdir()] == ["x.zip"]


def test_a_server_that_does_not_answer_is_unreachable():
    with pytest.raises(BatchError) as caught:
        BatchClient.connect("http://127.0.0.1:9").call("GET", "/ok")
    assert caught.value.code == batch_client.UNREACHABLE


def test_an_error_writing_the_download_is_not_taken_for_a_lost_server(local_server, tmp_path):
    url, _ = local_server
    with pytest.raises(OSError):
        BatchClient.connect(url).download("/zip", tmp_path / "missing-folder" / "x.zip")


def test_the_batch_commands_work_when_httpx_is_not_installed():
    """The installed program has no ``httpx`` (a dev extra): the commands and ``--help`` must work."""
    root = Path(__file__).resolve().parents[3]
    code = (
        "import sys\n"
        "class Block:\n"
        "    def find_spec(self, name, path=None, target=None):\n"
        "        if name.split('.')[0] == 'httpx':\n"
        "            raise ModuleNotFoundError(\"No module named 'httpx'\")\n"
        "sys.meta_path.insert(0, Block())\n"
        "import activelabel.batch.client, activelabel.batch.commands\n"
        "from activelabel import cli\n"
        "try:\n"
        "    cli.main(['export', '--help'])\n"
        "except SystemExit as stop:\n"
        "    assert stop.code == 0\n"
        "assert not [m for m in sys.modules if m.split('.')[0] == 'httpx']\n"
    )
    done = subprocess.run(
        [sys.executable, "-c", code],
        env={**__import__("os").environ, "PYTHONPATH": str(root / "src")},
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == 0, done.stderr
