import datetime
import json
import ssl
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from types import SimpleNamespace

import pytest
from cryptography import x509  # FiftyOne brings it (eta, paramiko)
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from activelabel.fiftyone_bridge.plugin import activelabel_review as plugin


class Ops:
    def __init__(self):
        self.notes = []

    def notify(self, text, variant="info"):
        self.notes.append((variant, text))


class View:
    def __init__(self, name):
        self.name = name


class Dataset:
    def __init__(self, info, samples=None):
        self.info = info
        self.samples = samples or {}

    def __getitem__(self, sample_id):
        return self.samples[sample_id]


class Context:
    def __init__(self, info, params=None, view_name=None, samples=None, current_sample=None):
        self.dataset = Dataset(info, samples)
        self.params = params or {}
        self.ops = Ops()
        self.view = View(view_name)
        self.results = {}
        self.current_sample = current_sample
        self.triggered = []

    def trigger(self, uri, params=None):
        self.triggered.append((uri, params))


class _Handler(BaseHTTPRequestHandler):
    """Answers from the ``routes`` of its server and notes each request in its ``seen``."""

    def answer(self):
        """Answer the request with the status and JSON body of its route, or a 404."""
        self.server.seen.append((self.command, self.path))  # type: ignore[attr-defined]
        routes = self.server.routes  # type: ignore[attr-defined]
        status, body = routes.get((self.command, self.path), (404, {"detail": "no such route"}))
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = answer

    def log_message(self, *args):
        """Keep the test output quiet."""


@pytest.fixture
def server():
    """A fake ActiveLabel server on a free local port: ``routes`` maps (method, path) to (status, JSON)."""
    routes: dict = {}
    seen: list = []

    httpd = HTTPServer(("127.0.0.1", 0), _Handler)
    httpd.routes, httpd.seen = routes, seen  # type: ignore[attr-defined]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{httpd.server_port}", routes, seen
    httpd.shutdown()
    httpd.server_close()


@pytest.fixture(autouse=True)
def no_browser(monkeypatch):
    opened = []
    monkeypatch.setattr(plugin.webbrowser, "open", opened.append)
    monkeypatch.setattr(plugin.time, "sleep", lambda s: None)
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")  # the texts these tests check are the Portuguese ones
    return opened


def session(sid, status="open", tool="fiftyone"):
    return {"id": sid, "tool": tool, "status": status, "scope": "all"}


def info_for(base, project=2):
    return {"project_id": project, plugin.URL_KEY: base}


def warning_label(prop):
    return prop.type.properties["warning"].view.label


@pytest.mark.parametrize(
    "raw", ["http://127.0.0.1:8167", "http://localhost:8167/", "http://[::1]:8167", "https://127.0.0.1:8167"]
)
def test_a_local_server_address_is_accepted(raw):
    assert plugin.server_url({plugin.URL_KEY: raw}) is not None


@pytest.mark.parametrize(
    "raw",
    [
        None,
        42,
        "",
        "https://example.com:8167",
        "ftp://127.0.0.1:8167",
        "http://example.com:8167",
        "http://192.168.1.5:8090",
        "http://127.0.0.1",
        "http://127.0.0.1:8167/api",
        "http://user:pw@127.0.0.1:8167",
        "http://127.0.0.1:8167?x=1",
        "http://127.0.0.1:99999",
        "file:///etc/passwd",
        "http://127.0.0.1.evil.com:8167",
    ],
)
def test_any_other_address_is_refused(raw):
    assert plugin.server_url({plugin.URL_KEY: raw}) is None


def test_the_address_is_rebuilt_without_the_original_text():
    assert plugin.server_url({plugin.URL_KEY: "http://localhost:8167/"}) == "http://localhost:8167"
    assert plugin.server_url({plugin.URL_KEY: "http://[::1]:8167"}) == "http://[::1]:8167"


def test_only_a_dataset_of_activelabel_has_a_project():
    assert plugin.project_of({"project_id": 3}) == 3
    assert plugin.project_of({}) is None
    assert plugin.project_of({"project_id": True}) is None
    assert plugin.project_of({"project_id": "3"}) is None


def test_the_session_of_a_view():
    assert plugin.session_of_view("annotate - session s1") == "s1"
    assert plugin.session_of_view("annotate - session ") is None
    assert plugin.session_of_view("task-4") is None
    assert plugin.session_of_view(None) is None


def test_texts_are_pure_and_the_language_follows_activelabel(monkeypatch):
    assert plugin.TEXT["pt"].keys() == plugin.TEXT["en"].keys()
    monkeypatch.delenv("ACTIVELABEL_LANG", raising=False)
    assert plugin.say("label") == "Send to ActiveLabel"  # English, as the app, when the variable is not set
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt-BR")
    assert plugin.say("label") == "Enviar ao ActiveLabel"
    monkeypatch.setenv("ACTIVELABEL_LANG", "en")
    assert plugin.say("label") == "Send to ActiveLabel"
    assert plugin.say("down", url="http://x") == "Could not reach http://x. Start ActiveLabel and try again."


def test_a_server_that_is_down_raises():
    with pytest.raises(plugin.ServerError):
        plugin.call("http://127.0.0.1:1", "GET", "/api/x")


def test_an_error_answer_keeps_its_message(server):
    base, routes, _ = server
    routes[("GET", "/api/x")] = (409, {"detail": "busy"})
    with pytest.raises(plugin.ServerError, match="busy"):
        plugin.call(base, "GET", "/api/x")


def test_only_live_fiftyone_sessions_are_listed(server):
    base, routes, _ = server
    sessions = [session("a"), session("b", "applied"), session("c", "pulled"), session("d", tool="cvat")]
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": sessions})
    assert [s["id"] for s in plugin.live_sessions(base, 2)] == ["a", "c"]


def test_pull_waits_for_the_job(server):
    base, routes, seen = server
    routes[("POST", "/api/projects/2/annotate/a/pull")] = (200, {"id": "j1", "status": "queued"})
    routes[("GET", "/api/jobs/j1")] = (200, {"id": "j1", "status": "done", "result": {"diff": {}}})
    assert plugin.pull(base, 2, "a") == {"diff": {}}  # without apply_auto: the plain pull
    assert seen == [("POST", "/api/projects/2/annotate/a/pull"), ("GET", "/api/jobs/j1")]


def test_pull_reports_a_failed_job(server):
    base, routes, _ = server
    failed = {"id": "j1", "status": "failed", "error": "boom"}
    routes[("POST", "/api/projects/2/annotate/a/pull")] = (200, failed)
    with pytest.raises(plugin.ServerError, match="boom"):
        plugin.pull(base, 2, "a")


def test_pull_gives_up_after_the_wait(server):
    base, routes, _ = server
    routes[("POST", "/api/projects/2/annotate/a/pull")] = (200, {"id": "j1", "status": "running"})
    routes[("GET", "/api/jobs/j1")] = (200, {"id": "j1", "status": "running"})
    with pytest.raises(plugin.ServerError, match=plugin.TIMED_OUT):
        plugin.pull(base, 2, "a", wait=-1)


def test_apply_auto_asks_the_server_to_apply(server):
    base, routes, seen = server
    routes[("POST", "/api/projects/2/annotate/a/pull?apply=auto")] = (200, {"id": "j", "status": "done"})
    plugin.pull(base, 2, "a", apply_auto=True)
    assert seen == [("POST", "/api/projects/2/annotate/a/pull?apply=auto")]


def test_the_session_id_cannot_change_the_path(server):
    base, routes, seen = server
    routes[("POST", "/api/projects/2/annotate/a%2F..%2Fb/pull")] = (200, {"id": "j", "status": "done"})
    plugin.pull(base, 2, "a/../b")
    assert seen == [("POST", "/api/projects/2/annotate/a%2F..%2Fb/pull")]


def test_the_review_page_is_the_annotations_step():
    url = plugin.review_url("http://127.0.0.1:8167", 2, "a b")
    assert url == "http://127.0.0.1:8167/projects/2?review=a%20b#annotations"


def test_the_dialog_refuses_a_dataset_that_is_not_from_activelabel():
    prop = plugin.SendToActiveLabel().resolve_input(Context({}))
    assert warning_label(prop) == plugin.TEXT["pt"]["not_ours_title"]


def test_the_dialog_refuses_a_server_address_that_is_not_local():
    info = {"project_id": 2, plugin.URL_KEY: "http://example.com:80"}
    prop = plugin.SendToActiveLabel().resolve_input(Context(info))
    assert warning_label(prop) == plugin.TEXT["pt"]["no_url_title"]


def test_the_dialog_says_when_the_server_is_not_reachable():
    prop = plugin.SendToActiveLabel().resolve_input(Context(info_for("http://127.0.0.1:1")))
    assert warning_label(prop) == plugin.TEXT["pt"]["down_title"]


def test_the_dialog_says_when_there_is_no_session(server):
    base, routes, _ = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": []})
    prop = plugin.SendToActiveLabel().resolve_input(Context(info_for(base)))
    assert warning_label(prop) == plugin.TEXT["pt"]["none_title"]


def test_one_session_needs_no_choice_and_several_default_to_the_open_view(server):
    base, routes, _ = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a")]})
    one = plugin.SendToActiveLabel().resolve_input(Context(info_for(base)))
    assert "session" not in one.type.properties
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a"), session("b")]})
    many = plugin.SendToActiveLabel().resolve_input(Context(info_for(base)))
    assert many.type.properties["session"].default == "a"
    chosen = plugin.SendToActiveLabel().resolve_input(
        Context(info_for(base), view_name="annotate - session b")
    )
    assert chosen.type.properties["session"].default == "b"


def test_running_it_pulls_the_session_and_opens_the_review(server, no_browser):
    base, routes, seen = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a"), session("b")]})
    routes[("POST", "/api/projects/2/annotate/b/pull?apply=auto")] = (
        200,
        {"id": "j1", "status": "done", "result": {}},
    )
    ctx = Context(info_for(base), params={"session": "b"})
    result = plugin.SendToActiveLabel().execute(ctx)
    assert result == {"url": f"{base}/projects/2?review=b#annotations"}
    assert no_browser == [f"{base}/projects/2?review=b#annotations"]
    assert ctx.ops.notes == [("info", plugin.TEXT["pt"]["done"])]  # no "review" said: the plain text
    assert ("POST", "/api/projects/2/annotate/b/pull?apply=auto") in seen


def test_without_a_choice_the_session_of_the_open_view_is_used(server):
    base, routes, seen = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a"), session("b")]})
    routes[("POST", "/api/projects/2/annotate/b/pull?apply=auto")] = (200, {"id": "j1", "status": "done"})
    plugin.SendToActiveLabel().execute(Context(info_for(base), view_name="annotate - session b"))
    assert ("POST", "/api/projects/2/annotate/b/pull?apply=auto") in seen


def test_a_failure_is_shown_in_the_app_and_nothing_is_opened(server, no_browser):
    base, routes, _ = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a")]})
    routes[("POST", "/api/projects/2/annotate/a/pull?apply=auto")] = (409, {"detail": "project busy"})
    ctx = Context(info_for(base))
    assert plugin.SendToActiveLabel().execute(ctx) == {}
    assert ctx.ops.notes[0][0] == "error"
    assert "project busy" in ctx.ops.notes[0][1]
    assert no_browser == []


def test_a_timeout_has_its_own_text(server, monkeypatch):
    base, routes, _ = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a")]})
    routes[("POST", "/api/projects/2/annotate/a/pull?apply=auto")] = (200, {"id": "j1", "status": "running"})
    routes[("GET", "/api/jobs/j1")] = (200, {"id": "j1", "status": "running"})
    monkeypatch.setattr(plugin, "PULL_WAIT", -1)
    ctx = Context(info_for(base))
    plugin.SendToActiveLabel().execute(ctx)
    assert ctx.ops.notes == [("error", plugin.TEXT["pt"]["timeout"])]


def test_it_does_not_run_for_a_dataset_that_is_not_from_activelabel(no_browser):
    ctx = Context({"project_id": 2, plugin.URL_KEY: "http://example.com:80"})
    assert plugin.SendToActiveLabel().execute(ctx) == {}
    assert ctx.ops.notes[0][0] == "error"
    assert no_browser == []


def test_the_output_links_to_the_review():
    ctx = Context({})
    ctx.results = {"url": "http://127.0.0.1:8167/projects/2?review=a#annotations"}
    assert plugin.SendToActiveLabel().resolve_output(ctx).type.properties
    ctx.results = {}
    assert not plugin.SendToActiveLabel().resolve_output(ctx).type.properties


def test_the_operator_is_registered_and_placed_in_the_grid():
    registered: list = []
    plugin.register(SimpleNamespace(register=registered.append))
    assert registered == [plugin.SendToActiveLabel, plugin.SendFromImage, plugin.EditInActiveLabel]
    op = plugin.SendToActiveLabel()
    assert op.config.name == "send_to_activelabel"
    assert op.resolve_placement(Context({})).view.label == "Enviar ao ActiveLabel"


def pulled(review=None, applied=None):
    result = {"session": session("a", "pulled"), "diff": {}}
    if review:
        result["review"] = review
    if applied:
        result["applied"] = applied
    return (200, {"id": "j1", "status": "done", "result": result})


def test_edits_that_need_no_look_are_applied_and_nothing_opens(server, no_browser):
    base, routes, _ = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a")]})
    counts = {"images_changed": 1, "added": 0, "edited": 1, "removed": 2, "backup": "x.json"}
    routes[("POST", "/api/projects/2/annotate/a/pull?apply=auto")] = pulled(applied=counts)
    ctx = Context(info_for(base))
    result = plugin.SendToActiveLabel().execute(ctx)
    assert result["applied"] == counts and result["url"].endswith("?review=a#annotations")
    assert no_browser == []  # nothing to review: the person stays in the App
    variant, text = ctx.ops.notes[0]
    assert variant == "success" and "1 imagem(ns)" in text and "2 removido(s)" in text
    ctx.results = result
    text = plugin.SendToActiveLabel().resolve_output(ctx).type.properties["markdown"].default
    assert "Aplicado ao projeto" in text and "Ver ou desfazer no ActiveLabel" in text


@pytest.mark.parametrize(
    ("review", "text"),
    [("asked", "review_asked"), ("problems", "review_problems"), ("unknown_classes", "review_problems")],
)
def test_edits_that_need_a_look_open_the_review_and_say_why(server, no_browser, review, text):
    base, routes, _ = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a")]})
    routes[("POST", "/api/projects/2/annotate/a/pull?apply=auto")] = pulled(review=review)
    ctx = Context(info_for(base))
    plugin.SendToActiveLabel().execute(ctx)
    assert no_browser == [f"{base}/projects/2?review=a#annotations"]
    assert ctx.ops.notes == [("info", plugin.TEXT["pt"][text])]


def test_nothing_changed_is_read_again_once_in_case_the_app_was_still_saving(server, no_browser):
    base, routes, seen = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a")]})
    routes[("POST", "/api/projects/2/annotate/a/pull?apply=auto")] = pulled(review="nothing_changed")
    plugin.SendToActiveLabel().execute(Context(info_for(base)))
    assert [s for s in seen if s[0] == "POST"] == [("POST", "/api/projects/2/annotate/a/pull?apply=auto")] * 2


def test_an_applied_session_of_the_open_view_can_be_sent_again(server):
    base, routes, seen = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a"), session("b", "applied")]})
    counts = {"images_changed": 1, "edited": 1}
    routes[("POST", "/api/projects/2/annotate/b/pull?apply=auto")] = pulled(applied=counts)
    result = plugin.SendToActiveLabel().execute(Context(info_for(base), view_name="annotate - session b"))
    assert result["applied"] == counts
    other = plugin.live_sessions(base, 2)  # without the open view, an applied session is not offered
    assert [s["id"] for s in other] == ["a"]


def test_nothing_changed_opens_nothing(server, no_browser):
    base, routes, _ = server
    routes[("GET", "/api/projects/2/annotate")] = (200, {"sessions": [session("a")]})
    routes[("POST", "/api/projects/2/annotate/a/pull?apply=auto")] = pulled(review="nothing_changed")
    ctx = Context(info_for(base))
    plugin.SendToActiveLabel().execute(ctx)
    assert no_browser == []
    assert ctx.ops.notes == [("info", plugin.TEXT["pt"]["review_nothing"])]


def test_the_image_window_button_runs_at_once():
    op = plugin.SendFromImage()
    assert op.config.name == "send_from_image" and op.config.unlisted
    placement = op.resolve_placement(Context({}))
    assert placement.view.label == "Enviar ao ActiveLabel" and not placement.view.prompt
    assert op.resolve_input(Context({})) is None  # no dialog: one click


def test_the_applied_text_reads_the_counts_of_either_name(monkeypatch):
    monkeypatch.setenv("ACTIVELABEL_LANG", "en")
    assert "3 image(s)" in plugin.applied_text({"images": 3})
    assert "0 added, 0 edited, 0 removed" in plugin.applied_text({})


BASE = "http://127.0.0.1:8167"


def keypoints_info(task="keypoints"):
    return {**info_for(BASE), plugin.TASK_KEY: task}


def test_a_keypoints_dataset_gets_edit_in_activelabel_instead_of_send():
    """#807: the App cannot edit keypoints, so the image window offers ActiveLabel's point editor."""
    edit, send = plugin.EditInActiveLabel(), plugin.SendFromImage()
    assert edit.config.name == "edit_in_activelabel" and edit.config.unlisted
    ctx = Context(keypoints_info())
    assert edit.resolve_placement(ctx).view.label == "Editar no ActiveLabel"
    assert send.resolve_placement(ctx) is None
    assert plugin.SendToActiveLabel().resolve_placement(ctx) is None  # nor in the grid
    assert edit.resolve_input(ctx) is None  # one click, no dialog


@pytest.mark.parametrize(
    "info",
    [
        keypoints_info("detection"),
        {plugin.TASK_KEY: "keypoints"},
        {**keypoints_info(), plugin.URL_KEY: "http://example.com:80"},
    ],
)
def test_other_datasets_do_not_get_edit_in_activelabel(info):
    assert plugin.EditInActiveLabel().resolve_placement(Context(info)) is None


def test_edit_in_activelabel_opens_the_image_of_the_image_window():
    ctx = Context(keypoints_info(), samples={"s1": {"image_id": "img 1"}}, current_sample="s1")
    result = plugin.EditInActiveLabel().execute(ctx)
    url = f"{BASE}/projects/2?image=img%201&edit=points#images"
    assert result == {"url": url}
    assert ctx.triggered == [(plugin.OPEN_URL, {"url": url})]
    assert ctx.ops.notes == []


@pytest.mark.parametrize(
    ("samples", "current", "variant"),
    [({}, None, "info"), ({}, "gone", "error"), ({"s1": {"image_id": None}}, "s1", "error")],
)
def test_edit_in_activelabel_says_why_nothing_opened(samples, current, variant):
    ctx = Context(keypoints_info(), samples=samples, current_sample=current)
    assert plugin.EditInActiveLabel().execute(ctx) == {}
    assert ctx.triggered == [] and ctx.ops.notes[0][0] == variant


def test_edit_in_activelabel_needs_a_local_server():
    ctx = Context({**keypoints_info(), plugin.URL_KEY: "http://example.com:80"}, current_sample="s1")
    assert plugin.EditInActiveLabel().execute(ctx) == {}
    assert ctx.triggered == [] and ctx.ops.notes[0][0] == "error"


def _self_signed(folder):
    """A self-signed certificate named after a network address (not 127.0.0.1) and its key, as PEM files."""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "my-pc.local")])
    start = datetime.datetime.now(datetime.UTC) - datetime.timedelta(days=1)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(start)
        .not_valid_after(start + datetime.timedelta(days=30))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName("my-pc.local")]), critical=False)
        .sign(key, hashes.SHA256())
    )
    cert_file, key_file = folder / "cert.pem", folder / "key.pem"
    cert_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_file.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    return cert_file, key_file


@pytest.fixture
def secure_server(tmp_path):
    """The fake ActiveLabel server over HTTPS with a self-signed certificate; also gives the certificate."""
    cert_file, key_file = _self_signed(tmp_path)
    httpd = HTTPServer(("127.0.0.1", 0), _Handler)
    httpd.routes, httpd.seen = {("GET", "/api/x"): (200, {"ok": True})}, []  # type: ignore[attr-defined]
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert_file, key_file)
    httpd.socket = context.wrap_socket(httpd.socket, server_side=True)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"https://127.0.0.1:{httpd.server_port}", cert_file
    httpd.shutdown()
    httpd.server_close()


def test_a_server_with_a_self_signed_certificate_is_called_back_trusting_that_certificate(
    secure_server, monkeypatch
):
    """#3802: ``serve --ssl-certfile`` hands its certificate down; its name is not 127.0.0.1."""
    base, cert_file = secure_server
    monkeypatch.setenv(plugin.CERT_ENV, str(cert_file))
    assert plugin.server_url({plugin.URL_KEY: base}) == base
    assert plugin.call(base, "GET", "/api/x") == {"ok": True}


def test_without_the_certificate_of_the_server_its_https_is_not_trusted(secure_server, monkeypatch):
    base, _ = secure_server
    monkeypatch.delenv(plugin.CERT_ENV, raising=False)
    with pytest.raises(plugin.ServerError, match="CERTIFICATE_VERIFY_FAILED"):
        plugin.call(base, "GET", "/api/x")


def test_a_certificate_that_cannot_be_read_is_a_server_error(secure_server, monkeypatch, tmp_path):
    base, _ = secure_server
    monkeypatch.setenv(plugin.CERT_ENV, str(tmp_path / "missing.pem"))
    with pytest.raises(plugin.ServerError):
        plugin.call(base, "GET", "/api/x")
