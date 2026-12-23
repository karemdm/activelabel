"""What the front end (static/js) relies on, checked without a JS runner: its files and the API it reads."""

from __future__ import annotations

import json
import re
from pathlib import Path

from api_client import make_client, upload
from frontend import js_source
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.core import pages
from activelabel.workspace.backups import REASONS, make_backup

STATIC = Path(pages.STATIC_DIR)
SRC = STATIC.parents[1]
JS = js_source()
DATASETS_SOURCE = "".join(
    path.read_text(encoding="utf-8") for path in sorted((SRC / "datasets").glob("*.py"))
)


def test_the_page_does_not_patch_the_dom():
    """Optional children are skipped by ``fill``/``add``/``el``, not by changing ``Element.prototype``."""
    assert "Element.prototype" not in JS
    assert ".replaceChildren(" not in re.sub(r"const fill = .*?\n\s*};", "", JS, flags=re.S)


def test_progress_message_shapes_match_what_the_server_writes():
    """Messages with a tool name are matched by shape in the JS; each one the server writes must match."""
    shapes = [re.compile(p) for p in re.findall(r"\[/(\^[^/]+\$)/, 'jobmsg\.\w+'\]", JS)]
    assert len(shapes) == 5
    written: set[str] = set()
    for path in SRC.rglob("*.py"):
        text = path.read_text(encoding="utf-8")
        written |= {
            m.replace("{tool}", "cvat").replace("{body.tool}", "cvat").replace("{session['tool']}", "cvat")
            for m in re.findall(r'progress\.update\((?:[^"\n]*?, )?message=f"([^"]+)"', text)
        }
    assert {"Reading cvat", "Writing to cvat", "Sending to cvat", "Reading annotations from cvat"} <= written
    for message in sorted(written):
        assert any(s.match(message) for s in shapes), message


def test_the_annotation_summary_is_empty_until_annotations_are_loaded(tmp_path):
    """The summary the annotations step reads is empty until annotations are loaded."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["cat"]})
    assert upload(client, 1, [make_image(tmp_path / "in/a.png", seed=1)]).json()["added"] == 1
    assert client.get("/api/projects/1/annotations").json() == {"loaded": False}


def test_a_missing_comparison_is_the_only_stale_one(tmp_path):
    """Applying an unknown comparison answers 404 (stale); 409 means a job is running, which is not stale."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    assert client.post("/api/projects/1/sync/cvat/unknown/apply", json={}).status_code == 404
    assert "err.status === 404) view.st.error = 'stale'" in JS
    assert "err.status === 409) view.st.error = 'stale'" not in JS


def test_every_dialog_opens_through_the_one_pattern():
    """Dialogs get the same head (title and X) when they open, and their foot stays in view."""
    opened = re.findall(r"(\w+)\.showModal\(\)", JS)
    # the others go through openModal(); the search palette (#860) is a field and its results, with no head
    assert set(opened) <= {"dlg", "lightbox", "newDlg", "palette"}
    assert opened.count("dlg") == 1  # only inside openModal()


def test_api_errors_are_translated_by_code_and_never_by_the_server_text_alone():
    """``api()`` keeps the code and params; the text comes from ``error.<code>`` (server text: fallback)."""
    body = JS[JS.index("function errorMessage") :]
    body = body[: body.index("\n}\n")]  # shell/api.js: ends at the first closing brace in column 0
    assert "`error.${code}` in I18N" in body
    assert body.index("`error.${code}` in I18N") < body.index("String(detail)")
    api = JS[JS.index("async function api(") :]
    api = api[: api.index("\n}\n")]
    assert "errorMessage(data, response.status)" in api
    assert "err.code" in api and "err.params" in api
    assert "detailText" not in JS


def test_every_error_param_the_page_names_is_a_param_the_server_sends():
    """The ``ERROR_PARAMS`` table, and what main.js adds with ``nameErrorParams``, only name params that some
    error really carries."""
    table = JS[JS.index("const ERROR_PARAMS") :]
    added = JS[JS.index("nameErrorParams({") :]
    blocks = table[: table.index("\n};")] + added[: added.index("});")]
    named = set(re.findall(r"^\s+(\w+):", blocks, re.M))
    assert {"runs", "file", "task", "tool", "status"} <= named
    sent: set[str] = set()
    for path in SRC.rglob("*.py"):
        sent |= set(re.findall(r"\b(\w+)=", path.read_text(encoding="utf-8")))
    assert named <= sent, named - sent


def test_the_split_screen_uses_the_protections_the_api_offers():
    """The names the JavaScript reads and sends exist in the API: the preview's ``empty_parts`` and
    ``max_kfold``, the ``allow_empty`` and ``confirm_runs`` flags, and the codes that ask for them."""
    api = DATASETS_SOURCE + (SRC / "web" / "api" / "data" / "datasets.py").read_text(encoding="utf-8")
    for name in (
        "empty_parts",
        "max_kfold",
        "allow_empty",
        "confirm_runs",
        "kfold_too_few_groups",
    ):
        assert name in api, name
        assert name in JS, name
    # the runs are named in the first dialog
    assert "/datasets/{number}/runs" in api and "`${base}/runs`" in JS
    start = JS.index("function trainButton")
    card = JS[start : JS.index("\nfunction ", start + 20)]
    assert "trainBlockReason" in card
    assert "disabled: !!v.incomplete || !!noTrain" in card


def test_no_text_says_segmentation_pre_annotation_comes_later():
    """Pre-annotation of segmentation exists: the "no usable model" message says what is needed instead."""
    assert "kind_later" not in JS
    assert "pre.none_supported" in JS


def test_the_sync_result_rows_are_counts_the_engine_sends_and_have_texts():
    """Each row of the result card reads a key of the apply result and has its text in both languages."""
    keys = re.findall(r"'(\w+)'", re.search(r"const RESULT_KEYS = \[(.*?)\];", JS, re.S).group(1))
    engine_source = "".join(path.read_text(encoding="utf-8") for path in sorted((SRC / "sync").glob("*.py")))
    assert not [k for k in keys if f'"{k}":' not in engine_source]


def test_the_import_page_has_one_setup_button_per_tool():
    """The error card under the source cards no longer repeats the card's own Configurar button (#465)."""
    card = re.search(r"^( *)function drawMain\(page\) \{.*?\n\1\}\n", JS, re.S | re.M).group(0)
    assert "setup(page, page.state.tool)" not in card
    # #1432: the one button leads to the connection in the app settings; the page has no form of its own
    assert "href: INTEGRATIONS_URL" in JS
    assert "openToolSetup(tool, page.state.tools[tool]" not in JS


def test_the_safety_copy_list_reads_the_fields_the_api_sends(tmp_path):
    """loadBackups lists and restores through the backups routes, and every copy field it reads exists."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    folder = state.store.dir(1)
    save_annotations(folder, AnnotationSet(Task.DETECTION, [], {}, {}))
    make_backup(folder, "classes")
    (item,) = client.get("/api/projects/1/annotations/backups").json()["items"]
    body = re.search(r"^( *)async function loadBackups\(view\) \{.*?\n\1\}\n", JS, re.S | re.M)
    assert body is not None
    code = body.group(0)
    assert "/annotations/backups`" in code and "encodeURIComponent(copy.name)}/restore`" in code
    read = set(re.findall(r"\bcopy\.(\w+)", code))
    assert read and read <= set(item), read - set(item)
    assert "ann.backup_reason_${copy.reason}" in code
    en = json.loads((SRC / "i18n" / "en.json").read_text(encoding="utf-8"))
    assert all(f"ann.backup_reason_{reason}" in en for reason in REASONS)


def _messages(lang: str) -> dict[str, str]:
    return json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))


def test_forms_answer_in_the_apps_language_before_saving():
    """Empty names get the app's own message; the delete dialog says why it is off (#433)."""
    assert "error.task_name_empty" in JS and ("noValidate = true" in JS or "novalidate: true" in JS)
    assert JS.count("maxlength: '100'") >= 3  # new task, rename and project name: the server's limit
    assert "maxlength: '200'" not in JS
    assert "delete.mismatch" in JS


def test_closing_an_empty_task_removes_it_and_says_so(tmp_path):
    """The front end relies on ``removed`` in the answer to PATCH (open: false) of a task with no image."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["cat"]})
    bad = {"files": ("a.jpg", b"not an image", "image/jpeg")}
    made = client.post("/api/projects/1/tasks", files=[("files", bad["files"])], data={"open": "true"}).json()
    assert made["task"]["images"] == 0
    closed = client.patch(f"/api/projects/1/tasks/{made['task']['id']}", json={"open": False}).json()
    assert closed["removed"] is True
    assert client.get("/api/projects/1/tasks").json()["tasks"] == []


def test_the_cvat_scope_selector_counts_active_images_and_the_review_names_where_its_count_is():
    """#413: the review header says whose count it shows."""
    assert "tn('sync.remote_images', Number(view.remote.images) || 0, { tool: view.name })" in JS


def test_the_cvat_settings_start_empty_with_an_example_and_the_tab_names_the_connection():
    """#419: placeholder instead of a prefilled address, one name for the secret, the tab names the server."""
    assert "value: entry.url || DEFAULT_URLS" not in JS
    assert re.search(r"id: 'tool-url'[^\n]*placeholder: DEFAULT_URLS\[tool\]", JS)
    # #602: "connected" only while CVAT answers; when the task list found it down, the line says so
    assert "t(down ? 'annotate.connected_down' : 'annotate.connected_as'" in JS


def test_tasks_counts_are_reloaded_when_the_images_step_is_shown_again():
    """Back from Annotations after an import, the tasks show the new counts, as the step bar does (#424)."""
    shown_again = r"step\.panel\.show = async \(\) => \{ await step\.refreshCounts\(\);"
    assert re.search(r"step\.panel\.refresh = \(\) => reload\(step\);\s*" + shown_again, JS)


def test_step_summaries_are_read_again_with_the_task_list():
    """Back on Images after another tab deleted a task, the project counts are read too (#464)."""
    assert re.search(r"async function refreshCounts\(view\) \{.*?renderStepper\(\);", JS, re.S)
    body = re.search(r"^( *)async function refreshCounts\(view\) \{(.*?)\n\1\}", JS, re.S | re.M).group(2)
    assert "showTab" not in body


def test_closing_the_new_task_dialog_mid_upload_does_not_hide_it_and_leaving_asks():
    """Esc cannot hide a running upload and leaving the page asks first (#435, #434)."""
    assert re.search(r"if \(dialog\.uploading\) \{ dialog\.newDlg\.showModal\(\); return; \}", JS)
    assert "images.upload_running" in JS
    assert "ctx.busy.add('upload')" in JS and "ctx.busy.delete('upload')" in JS
    assert "addEventListener('beforeunload'" in JS


def test_the_fiftyone_scope_defaults_to_all_or_the_last_choice_and_every_class_shows_its_count():
    """#425: no silent "only the unannotated" default; the report counts a class with no annotations."""
    assert "return 'unlabeled'" not in re.search(
        r"^( *)(?:export )?function defaultScope\(block\) \{.*?\n\1\}", JS, re.S | re.M
    ).group(0)
    assert "al-scope-" in JS
    assert "perClass[c] != null ?" not in JS


def test_the_devices_have_one_shared_namer():
    """The training dialog and the pre-annotate tab name a device with the same ``deviceName`` (#553)."""
    declared = re.findall(r"^\s*(?:export\s+)?(?:const|let|var|function)\s+deviceName\b", JS, re.M)
    assert len(declared) == 1, declared


def test_numbers_dates_and_run_names_use_the_shared_helpers():
    """#548: number formats live in ``shell/i18n.js``; versions and models show the time; runs are ``#n``."""
    js = STATIC / "js"
    for path in (js / "cv").rglob("*.js"):
        text = path.read_text(encoding="utf-8")
        assert "maximumFractionDigits: 3" not in text, path.name
        assert "maximumFractionDigits: 4" not in text, path.name
    for name in ("training/training.js", "models/models.js"):
        assert "fmtDate(" not in (js / "cv" / name).read_text(encoding="utf-8"), name
    assert "export const runName" in (js / "shell" / "i18n.js").read_text(encoding="utf-8")
    assert "new Set(Object.values(m.mapping" in (js / "cv" / "models" / "models.js").read_text(
        encoding="utf-8"
    )


def test_open_in_cvat_and_fiftyone_live_in_their_tabs_not_in_the_header():
    """#602 (owner's request): the header has no Open buttons; the CVAT and FiftyOne tabs open the tools."""
    project_js = (SRC / "web" / "static" / "js" / "pages" / "project.js").read_text(encoding="utf-8")
    open_js = (SRC / "web" / "static" / "js" / "integrations" / "open.js").read_text(encoding="utf-8")
    integrations = SRC / "web" / "static" / "js" / "integrations"
    external_js = (integrations / "external.js").read_text(encoding="utf-8")
    cvat_js = (integrations / "external_cvat.js").read_text(encoding="utf-8")
    assert "headerCvatButton" not in project_js and "headerFiftyoneButton" not in project_js
    for gone in ("export function headerCvatButton", "export function headerFiftyoneButton"):
        assert gone not in open_js, gone
    assert "fill(block.cvatOpenBox, cvatOpenRow(" in cvat_js
    assert "fill(block.foOpenBox, fiftyoneOpenRow(block.page," in external_js
