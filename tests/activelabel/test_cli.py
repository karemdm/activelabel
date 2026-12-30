import os
import socket
import subprocess
import sys
import time
from functools import partial
from pathlib import Path

import pytest

from activelabel import cli
from activelabel.core.workspace_lock import acquire, holder


@pytest.fixture
def served(monkeypatch, tmp_path):
    """Replace the server, the app and the browser with recorders, on a workspace of the test."""
    calls: dict[str, object] = {"opened": []}
    monkeypatch.setenv("ACTIVELABEL_WORKSPACE", str(tmp_path))
    monkeypatch.setattr(
        cli, "create_app", lambda settings, access_token=None: calls.update(token=access_token) or "the-app"
    )
    monkeypatch.setattr(cli, "_port_in_use", lambda host, port: False)  # 8090 may be the owner's server
    monkeypatch.setattr(cli, "new_token", lambda: "fixed-test-token-0001")
    monkeypatch.setattr(cli.uvicorn, "run", lambda app, **kw: calls.update(app=app, **kw))
    monkeypatch.setattr(cli.webbrowser, "open", lambda url: calls["opened"].append(url))  # type: ignore[attr-defined]
    return calls


def test_serve_runs_the_app_on_the_local_address_by_default(served, capsys):
    assert cli.main(["serve"]) == 0
    assert served["app"] == "the-app"
    assert (served["host"], served["port"]) == ("127.0.0.1", 8090)
    assert served["opened"] == []
    assert "activelabel: starting at http://127.0.0.1:8090" in capsys.readouterr().err


def test_serve_takes_host_and_port(served, capsys):
    cli.main(["serve", "--host", "192.168.1.5", "--port", "9000"])
    assert (served["host"], served["port"]) == ("192.168.1.5", 9000)
    assert "http://192.168.1.5:9000" in capsys.readouterr().err


def test_listening_on_every_address_shows_a_link_that_opens(served, capsys):
    cli.main(["serve", "--host", "0.0.0.0", "--port", "8123"])
    assert served["host"] == "0.0.0.0"
    assert "http://127.0.0.1:8123" in capsys.readouterr().err


def test_a_server_on_the_network_asks_a_token_and_says_where_to_open_it(served, capsys):
    cli.main(["serve", "--host", "192.168.1.5", "--port", "9000"])
    assert served["token"] == "fixed-test-token-0001"
    err = capsys.readouterr().err
    assert "http://192.168.1.5:9000/?token=fixed-test-token-0001" in err and "other machines" in err


def test_a_local_server_asks_no_token(served, capsys):
    cli.main(["serve"])
    assert served["token"] is None and "token" not in capsys.readouterr().err


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _listen_until_opened(served, listen_port, app, **kw):
    """A fake ``uvicorn.run``: notes what was opened so far, then listens until the browser is opened."""
    served["opened_before_listening"] = list(served["opened"])
    with socket.create_server(("127.0.0.1", listen_port)):
        end = time.monotonic() + 10
        while not served["opened"] and time.monotonic() < end:
            time.sleep(0.05)


def test_open_waits_until_the_server_accepts_connections(served, monkeypatch):
    port = _free_port()

    monkeypatch.setattr(cli.uvicorn, "run", partial(_listen_until_opened, served, port))
    cli.main(["serve", "--port", str(port), "--open"])
    assert served["opened_before_listening"] == []
    assert served["opened"] == [f"http://127.0.0.1:{port}"]


def test_open_gives_up_when_the_server_never_comes_up(monkeypatch):
    opened: list[str] = []
    monkeypatch.setattr(cli.webbrowser, "open", opened.append)  # type: ignore[attr-defined]
    cli._open_when_listening("http://x", "127.0.0.1", _free_port(), timeout=0.3)
    assert opened == []


def test_a_command_is_required(served, capsys):
    with pytest.raises(SystemExit) as stop:
        cli.main([])
    assert stop.value.code == 2
    assert "app" not in served


def test_the_port_must_be_a_number(served):
    with pytest.raises(SystemExit):
        cli.main(["serve", "--port", "x"])


def test_serve_holds_the_workspace_while_it_runs_and_frees_it_after(served, monkeypatch, tmp_path):
    seen: dict[str, object] = {}
    monkeypatch.setattr(cli.uvicorn, "run", lambda app, **kw: seen.update(holder(tmp_path)))
    assert cli.main(["serve", "--port", "9125"]) == 0
    assert seen == {"pid": os.getpid(), "url": "http://127.0.0.1:9125"}
    with acquire(tmp_path, "http://127.0.0.1:9126"):  # free again
        pass


def test_a_second_server_on_the_same_workspace_stops_with_a_message(served, monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    with acquire(tmp_path, "http://127.0.0.1:9127"):
        assert cli.main(["serve", "--port", "9128"]) == 1
    assert "app" not in served
    err = capsys.readouterr().err
    assert f"O workspace {tmp_path} já está em uso" in err
    assert "pelo servidor do ActiveLabel em http://127.0.0.1:9127 " in err
    assert f"(processo {os.getpid()})" in err


def test_a_workspace_of_a_newer_version_is_not_served(served, monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    (tmp_path / "format.json").write_text('{"format_version": 999}', encoding="utf-8")
    assert cli.main(["serve"]) == 1
    assert "app" not in served
    err = capsys.readouterr().err
    assert f"O workspace {tmp_path} foi gravado por uma versão mais nova do ActiveLabel (formato 999" in err
    with acquire(tmp_path, "http://127.0.0.1:9129"):  # the lock was freed
        pass


def test_the_message_follows_the_language(served, monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("ACTIVELABEL_LANG", "en")
    with acquire(tmp_path, "http://127.0.0.1:9127"):
        assert cli.main(["serve"]) == 1
    assert "is already in use by the ActiveLabel server at http://127.0.0.1:9127" in capsys.readouterr().err


def test_a_busy_port_stops_the_start_with_a_message_and_a_way_out(served, monkeypatch, tmp_path, capsys):
    """#2788: said before the start-up work, not as the raw error of the system after it."""
    monkeypatch.setattr(cli, "_port_in_use", lambda host, port: port == 9130)
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    assert cli.main(["serve", "--port", "9130"]) == 1
    assert "app" not in served
    err = capsys.readouterr().err
    assert "A porta 9130 já está em uso" in err and "activelabel serve --port 9131" in err
    with acquire(tmp_path, "http://127.0.0.1:9132"):  # the lock was freed
        pass
    assert cli.main(["serve", "--port", "9133"]) == 0


def test_the_port_probe_sees_a_listening_socket():
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen()
        port = server.getsockname()[1]
        assert cli._port_in_use("127.0.0.1", port) and cli._port_in_use("0.0.0.0", port)
    assert not cli._port_in_use("127.0.0.1", port)


def test_the_version_is_told(served, capsys):
    with pytest.raises(SystemExit) as stop:
        cli.main(["--version"])
    assert stop.value.code == 0
    assert capsys.readouterr().out.startswith("activelabel ")


def test_starting_the_server_does_not_import_fiftyone_or_scikit_learn():
    """FiftyOne (~30 s) and scikit-learn load on first use: importing the command and the app stays light."""
    code = (
        "import sys, activelabel.cli, activelabel.web.core.app; "
        "print(sorted(m for m in ('fiftyone', 'sklearn', 'scipy', 'pandas') if m in sys.modules))"
    )
    env = {**os.environ, "PYTHONPATH": str(Path(cli.__file__).resolve().parents[1])}  # this checkout's code
    done = subprocess.run(
        [sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=300, check=False
    )
    assert done.returncode == 0, done.stderr
    assert done.stdout.strip() == "[]"


def test_a_server_on_the_network_warns_when_it_has_no_certificate(served, capsys):
    cli.main(["serve", "--host", "192.168.1.5"])
    assert "unencrypted" in capsys.readouterr().err


def test_a_certificate_and_key_make_the_server_speak_https(served, capsys):
    cli.main(["serve", "--host", "192.168.1.5", "--ssl-certfile", "c.pem", "--ssl-keyfile", "k.pem"])
    assert (served["ssl_certfile"], served["ssl_keyfile"]) == ("c.pem", "k.pem")
    err = capsys.readouterr().err
    assert "https://192.168.1.5:8090/?token=fixed-test-token-0001" in err and "unencrypted" not in err


def test_a_certificate_without_its_key_is_refused(served, capsys):
    with pytest.raises(SystemExit):
        cli.main(["serve", "--ssl-certfile", "c.pem"])
    assert "go together" in capsys.readouterr().err
