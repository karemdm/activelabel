"""What the front end (static/js) relies on, checked without a JS runner: its files and the API it reads."""

from __future__ import annotations

import json
import re
from pathlib import Path

from api_client import make_client, upload
from frontend import css_source, js_source
from sample_images import make_image

from activelabel import i18n
from activelabel.labels.model import AnnotationSet, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.core import pages
from activelabel.workspace.backups import REASONS, make_backup

STATIC = Path(pages.STATIC_DIR)
SRC = STATIC.parents[1]
JS = js_source()
CSS = css_source()
DATASETS_SOURCE = "".join(
    path.read_text(encoding="utf-8") for path in sorted((SRC / "datasets").glob("*.py"))
)


def test_the_page_does_not_patch_the_dom():
    """Optional children are skipped by ``fill``/``add``/``el``, not by changing ``Element.prototype``."""
    assert "Element.prototype" not in JS
    assert ".replaceChildren(" not in re.sub(r"const fill = .*?\n\s*};", "", JS, flags=re.S)


def test_toasts_are_shown_inside_an_open_dialog():
    """A modal dialog hides everything behind it, so error toasts must be placed in it."""
    assert "dialog:modal" in JS
    assert re.search(r"function toastBox\(\)", JS)


def test_unused_rules_are_gone():
    assert ".annotate-box" not in CSS
    assert not re.search(r"^\.center\b", CSS, re.M)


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


def test_the_annotation_summary_has_the_fields_the_screen_reads(tmp_path):
    """loadGt reads exactly these fields (it used to also try older names the API no longer sends)."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["cat"]})
    assert upload(client, 1, [make_image(tmp_path / "in/a.png", seed=1)]).json()["added"] == 1
    for field in ("labels_per_class", "labels_total", "images_annotated", "images_preannotated"):
        assert re.search(rf"data\.{field}\b", JS), field
    assert client.get("/api/projects/1/annotations").json() == {"loaded": False}


def test_a_missing_comparison_is_the_only_stale_one(tmp_path):
    """Applying an unknown comparison answers 404 (stale); 409 means a job is running, which is not stale."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    assert client.post("/api/projects/1/sync/cvat/unknown/apply", json={}).status_code == 404
    assert "err.status === 404) view.st.error = 'stale'" in JS
    assert "err.status === 409) view.st.error = 'stale'" not in JS


def test_destructive_dialogs_start_on_cancel():
    """Enter must not confirm a deletion: dialogs with a destructive answer focus Cancel first."""
    assert "(input || (danger ? cancelBtn : okBtn)).focus()" in JS
    assert "cancelBtn.focus();  // Enter must never pick an answer" in JS
    assert "okBtn.focus()" not in JS


def test_steps_are_history_entries_and_errors_have_no_prefix():
    assert "history[steps.ctx.shown ? 'pushState' : 'replaceState']" in JS
    assert "toast(String(err && err.message ? err.message : err), 'error', 10000)" in JS
    assert "t('common.error')} ${err" not in JS


def test_a_project_deleted_elsewhere_is_reported():
    """The jobs poll answers 404 for a deleted project: the page says so instead of staying silent."""
    assert re.search(r"err\.status === 404\) \{ fm\.showMissing\(\)", JS)
    assert "project.gone_title" in JS


def test_the_project_page_draws_its_loading_state_before_any_script_runs():
    """The server page has the skeleton and preloads the modules, so a direct link is never blank (#1626)."""
    page = (SRC / "web" / "templates" / "project.html").read_text(encoding="utf-8")
    assert 'class="proj-skeleton"' in page and 'role="status"' in page
    base = (SRC / "web" / "templates" / "base.html").read_text(encoding="utf-8")
    assert 'rel="modulepreload"' in base
    project = (STATIC / "js" / "pages" / "project.js").read_text(encoding="utf-8")
    assert "const links = view.loadLinks();" in project  # the links are read together with the project


def test_curation_actions_come_before_the_image_grid():
    """The actions of the step (analyze, FiftyOne, limits, reset) are a bar above the tabs (#865).

    The first tab holds the grid.
    """
    panel = (STATIC / "js" / "cv" / "curation" / "curation.js").read_text(encoding="utf-8")
    mounted = panel[panel.index("add(state.node,") :]
    assert mounted.index("state.actionsBar") < mounted.index("state.sections.node")
    tabs = panel[panel.index("state.sections = state.tabsView(") :]
    assert tabs.index("id: 'problems'") < tabs.index("state.grid.node") < tabs.index("id: 'labelcheck'")
    assert "fo-box" not in panel and "fo-box" not in CSS
    # "reset analysis" is a danger-outline button ending the row, with no "…" menu for one item (#1331)
    assert "class: 'btn danger-outline cur-reset'" in panel
    assert "menuButton" not in panel


def test_every_dialog_opens_through_the_one_pattern():
    """Dialogs get the same head (title and X) when they open, and their foot stays in view."""
    opened = re.findall(r"(\w+)\.showModal\(\)", JS)
    # the others go through openModal(); the search palette (#860) is a field and its results, with no head
    assert set(opened) <= {"dlg", "lightbox", "newDlg", "palette"}
    assert opened.count("dlg") == 1  # only inside openModal()
    assert re.search(r"\.dialog-body \.form-actions\s*\{[^}]*position: sticky", CSS)


def test_the_steps_mark_their_state_in_the_sidebar():
    """#860: a step shows done, attention or busy besides its number, and they live in the sidebar."""
    for state in ("done", "attention", "busy"):
        assert f"step.state_{state}" in (SRC / "i18n" / "en.json").read_text(encoding="utf-8")
        assert f".step.is-{state}" in CSS
    assert "document.getElementById('side-project')" in JS
    assert "stepper.scrollLeft" not in JS  # no sideways bar to scroll any more


def test_the_class_counts_show_the_biggest_few_with_search_and_see_all():
    """The annotation summary does not list every class: top rows, a search and a toggle."""
    assert "BARS_SHOWN" in JS and "ann.show_all" in JS and "stat-tiles" in JS


def test_a_dataset_version_leads_on_to_training_and_groups_its_warnings():
    """A card offers "train with this version" (the dialog opens on it) and one line for all its warnings."""
    assert "panel.startWith" in JS and "ctx.panels.training.startWith(v.version)" in JS
    assert "warnSummary(" in JS and ".ds-warn-group" in CSS


def test_a_stale_version_is_flagged_on_its_card_and_in_the_training_dialog():
    """The API's ``stale`` counts become a warning (icon and text) with a "new version from this" action; the
    training dialog warns too, and the warning does not disable the start button."""
    api = DATASETS_SOURCE
    assert '"stale"' in api and "changed_images" in api and "changed_images" in JS
    start = JS.index("function versionDetail")
    card = JS[start : JS.index("\nfunction ", start + 20)]
    assert "staleCount(v)" in card and "ds-new-from" in card and "step.openNew(null, v)" in card
    assert "drawStale(state)" in JS and "tr-dataset-stale" in JS
    assert ".ds-stale" in CSS
    for lang in ("pt", "en"):
        texts = (SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8")
        for key in (
            "ds.stale_one",
            "ds.stale_other",
            "ds.new_from",
            "ds.stale_train_one",
            "ds.stale_train_other",
        ):
            assert f'"{key}"' in texts, (lang, key)


def test_the_split_preview_ranks_classes_by_rarity_and_marks_zero_cells():
    """Rare classes come first; a 0 in a part with images has an icon and a hidden text; each cell shows
    the class's share; a missing-class warning says whether the class could have been in every part."""
    api = DATASETS_SOURCE
    assert '"available"' in api and '"avoidable"' in api
    assert "avoidable" in JS and "available" in JS and "ds-zero" in JS and "ds.zero_sr" in JS
    assert "Number(b.zero) - Number(a.zero)" in JS and "a.sum - b.sum" in JS
    assert ".ds-zero" in CSS and ".ds-share" in CSS
    for lang in ("pt", "en"):
        texts = (SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8")
        for key in (
            "ds.w_avoidable_one",
            "ds.w_unavoidable_other",
            "ds.w_unavoidable_some_one",
            "ds.zero_sr",
        ):
            assert f'"{key}"' in texts, (lang, key)


def test_the_safety_gap_is_a_switch_and_shared_video_parts_are_flagged():
    """The gap is an on-by-default switch (off sends 0 and warns), "new version from this" restores it, and
    the ``video_parts_shared`` warning and the per-video ``gap_seconds`` are shown."""
    assert "ds-gap-on" in JS
    assert (
        "gapBox.checked ? parseFloat(String(state.gapInput.value).replace(',', '.')) : 0" in JS
    )  # "0,5" in pt
    assert "gapBox.checked = gapSeconds > 0" in JS
    assert "video_parts_shared" in JS and "gap_seconds" in JS and "sharedAlert(" in JS
    assert ".ds-shared" in CSS and ".ds-gap-off" in CSS
    for lang in ("pt", "en"):
        texts = (SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8")
        for key in ("ds.gap_switch", "ds.gap_off_warn", "ds.video_gap_s", "ds.w_video_parts_shared"):
            assert f'"{key}"' in texts, (lang, key)


def test_the_training_settings_are_closed_with_a_line_for_what_is_not_the_default():
    """The hyperparameters sit in a closed section whose line lists only the changed values."""
    assert "changedLine(state" in JS and "tr.params_default" in JS
    assert re.search(r"\.tr-adv\s*\{", CSS)


def test_empty_lists_carry_their_action_and_models_do_not_need_images():
    """Empty data splits, runs and models put the action in the empty state; step 6 is not gated by images."""
    assert JS.count("emptyState(") >= 4  # the helper and its three users
    assert "step !== 'models' && !hasImages(steps)" in JS


def test_model_cards_and_the_public_mapping_stay_short_and_lead_to_pre_annotation():
    """The class list opens on demand, and a model card can open pre-annotation on that model."""
    assert "md.mapping_summary" in JS and "md.classes_n" in JS
    assert "preannotateWith(m.number)" in JS and "panel.preannotateWith" in JS


def test_the_import_report_replaces_the_drop_zone_and_offers_other_files_when_nothing_is_usable():
    """The report is seen first; with nothing usable the way on is another file, not only Discard."""
    assert "drop.hidden = true" in JS and "drop.hidden = false" in JS
    assert "ann.choose_other" in JS and "ann.nothing_usable" in JS


def test_the_new_project_form_is_one_column_and_the_cards_show_the_six_steps():
    """New project is one column with the type cards first (#1429);
    a project card shows its six steps as a bar (#862)."""
    template = (SRC / "web" / "templates" / "new_project.html").read_text(encoding="utf-8")
    assert "form-cols" not in template and "form-cols" not in JS
    ids = ('id="task-picker"', 'id="f-name"', 'id="classes-field"', 'id="f-desc"')
    order = [template.index(i) for i in ids]
    assert order == sorted(order)
    assert "max-width: 720px" in CSS and "position: sticky; bottom: 0" in CSS
    assert "projects.steps_done" in JS and ".pc-steps span {" in CSS


def test_the_step_header_is_one_line_and_the_project_switcher_is_in_the_breadcrumb():
    """#1381: the header is one line with the step title; the sidebar has no project name."""
    assert "'step-head'" in JS and "project-head" not in JS and "side-proj-name" not in JS
    assert "projectSwitcher(c.switcher)" in JS and "rememberProject(" in JS
    assert re.search(r"\.step-title-row h1\s*\{[^}]*font-size: 20px", CSS)


def test_split_warnings_of_the_label_checks_have_texts():
    """Warnings the split adds for label content (#112, #113) and the duplicates cause of a big group."""

    i18n = Path(__file__).parents[3] / "src" / "activelabel" / "i18n"
    for lang in ("en", "pt"):
        texts = json.loads((i18n / f"{lang}.json").read_text(encoding="utf-8"))
        for code in ("labels_without_geometry", "multiple_classes", "keypoints_count_mismatch"):
            for form in ("one", "other"):
                assert f"ds.w_{code}_{form}" in texts and f"ds.b_{code}_{form}" in texts, (lang, code, form)
        assert "ds.w_group_drift_duplicates" in texts and "ds.warn_g_labels" in texts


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


def test_the_steps_are_rows_of_the_sidebar_with_a_short_number():
    """#860: each group (data, model) is a column of rows; a row has the marker, the name and a short number
    (or a dot while it runs); the full summary stays for screen readers and in a tooltip."""
    rule = re.search(r"^\.stepper \{([^}]*)\}", CSS, re.M)
    assert rule and "position: relative" in rule.group(1)  # holds the .sr-only texts
    assert "flex-direction: column" in rule.group(1)
    assert re.search(r"^\.step-metric \{[^}]*var\(--font-mono\)", CSS, re.M)
    # #1892: the number of the tinted current row uses the readable shell text, not the muted grey
    assert re.search(r"^\.step\.current \.step-metric \{[^}]*var\(--shell-text\)", CSS, re.M)
    assert re.search(r"^\.step-title \{[^}]*text-overflow: ellipsis", CSS, re.M)
    assert "el('span', { class: 'sr-only', id: `step-st-${step}` }, status)" in JS
    assert "'aria-describedby': `step-st-${step}`" in JS
    assert ".step-now" not in CSS and "step-now" not in JS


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
    for lang in ("pt", "en"):
        texts = (SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8")
        assert "kind_later" not in texts
        assert not re.search(r"segmentation models comes later|segmentação virá depois", texts)


def test_a_run_whose_model_was_deleted_cannot_be_saved_again():
    """Deleting a model takes the run's weights: the dialog says so (and that the project loses its current
    model), and the run's save button is disabled with the reason, also after a refused save."""
    assert "ctx.weightless.add(m.run)" in JS
    assert "run_no_weights" in JS
    assert "r.has_weights === false" in JS  # the list says so, also after a reload
    card = JS[JS.index("const noWeights") :]
    assert "disabled: noWeights(state, r)" in card  # the "Saved model" column button
    assert (
        "{ label: t('md.save'), disabled: true, reason: t('md.no_weights') }" in card
    )  # and the row menu entry
    assert "t('md.no_weights')" in card[:1500]  # the note under the row
    remove = JS[JS.index("async function removeModel") :]
    assert "md.delete_text_current" in remove[:600]


def test_every_select_has_the_field_look():
    """A select with no class of its own (the task chooser of the import) is styled like the other fields."""
    rule = re.search(r"^select \{([^}]*)\}", CSS, re.M)
    assert rule, "there is no base rule for select"
    assert "border: 1px solid var(--border-control)" in rule.group(1)
    assert "background: var(--bg-surface)" in rule.group(1)


def test_the_public_model_entry_is_off_when_the_type_has_no_public_model():
    """The models step asks the catalogue once and turns the "Public" menu entry off when it is empty."""
    models = (STATIC / "js" / "cv" / "models" / "models.js").read_text(encoding="utf-8")
    assert "public-catalog" in models
    assert "publicAvailable: () => state.publicAvailable !== false" in models
    assert "md.empty_no_public" in models


def test_the_portuguese_texts_keep_task_and_say_no_english_for_boxes():
    """Task (the unit of images) stays "task", never "tarefa"; "caixas delimitadoras" has no English gloss."""
    pt = (SRC / "i18n" / "pt.json").read_text(encoding="utf-8")
    assert "bounding box" not in pt.lower()
    assert not re.search(r"tarefa", pt, re.I)


def test_changing_only_the_step_in_the_address_closes_the_open_windows():
    """A hashchange to another step closes the open dialogs (an upload that cannot be cancelled stays); a form
    dialog with changes asks first and "Keep editing" stays on the step (#852)."""
    hash_source = (STATIC / "js" / "pages" / "project_hash.js").read_text(encoding="utf-8")
    follow = re.search(
        r"^export async function followHash\(view\) \{.*?\n\}", hash_source, re.S | re.M
    ).group(0)
    assert "if (!(await closeOpenDialogs())) { restoreAddress(view); return; }" in follow
    assert "history.replaceState(null, '', `#${view.ctx.tab}" in hash_source
    assert "addEventListener('hashchange', () => followHash(view))" in JS
    assert "dispatchEvent(new Event('cancel', { cancelable: true }))" in JS


def test_the_new_task_dialog_says_cancel_until_something_was_done():
    """Like the other dialogs, its foot is "Cancel"; only a finished upload or video turns it into "Close"."""
    button = re.search(r"id: 'new-task-close'.*?\n", JS).group(0)
    assert "t('common.cancel')" in button
    stage = re.search(r"^( *)function setStage\(dialog, stage\) \{.*?\n\1\}", JS, re.S | re.M).group(0)
    assert "dialog.closeBtn.textContent = t(stage === 'done' ? 'common.close' : 'common.cancel')" in stage


def test_the_viewer_shows_the_class_of_a_classification_image():
    box = (STATIC / "js" / "cv" / "images" / "lightbox.js").read_text(encoding="utf-8")
    assert "t('lightbox.classes')" in box and "img.classes" in box


def test_the_sync_result_rows_are_counts_the_engine_sends_and_have_texts():
    """Each row of the result card reads a key of the apply result and has its text in both languages."""
    keys = re.findall(r"'(\w+)'", re.search(r"const RESULT_KEYS = \[(.*?)\];", JS, re.S).group(1))
    engine_source = "".join(path.read_text(encoding="utf-8") for path in sorted((SRC / "sync").glob("*.py")))
    for lang in ("pt", "en"):
        texts = json.loads((Path(i18n.__file__).parent / f"{lang}.json").read_text(encoding="utf-8"))
        assert not [k for k in keys if f"sync.res_{k}" not in texts], lang
    assert not [k for k in keys if f'"{k}":' not in engine_source]


def test_editing_a_setup_field_clears_the_old_test_message():
    """Editing a setup field clears the message of the last connection test (#465)."""
    assert re.search(r"addEventListener\('input', clearMessage\)", JS)


def test_the_import_page_has_one_setup_button_per_tool():
    """The error card under the source cards no longer repeats the card's own Configurar button (#465)."""
    card = re.search(r"^( *)function drawMain\(page\) \{.*?\n\1\}\n", JS, re.S | re.M).group(0)
    assert "setup(page, page.state.tool)" not in card
    # #1432: the one button leads to the connection in the app settings; the page has no form of its own
    assert "href: INTEGRATIONS_URL" in JS
    assert "openToolSetup(tool, page.state.tools[tool]" not in JS


def test_the_tasks_tab_can_refresh_the_cvat_states_and_shows_stage_and_assignee_in_the_row():
    """#423, #1701: an Update button reads CVAT again; stage and assignee of a job are text, not a tooltip."""
    assert "`/projects/${projectId}/tasks/remote?${params}`" in JS
    assert "if (refresh) params.set('refresh', 'true');" in JS
    assert "id: 'tasks-refresh'" in JS
    assert "class: 'job-who muted small'" in JS
    assert "title: rj.assignee" not in JS
    for lang in ("pt", "en"):
        messages = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        for key in (
            "tasks.refresh",
            "tasks.job_stage.annotation",
            "tasks.job_stage.validation",
            "tasks.job_stage.acceptance",
        ):
            assert key in messages, (lang, key)


def test_the_update_button_shows_only_for_cvat_tasks_and_answers_when_clicked():
    """#461: no silent button, and no CVAT wording on a project without CVAT."""
    assert "step.linked   // only tasks linked to CVAT" in JS
    refresh = JS[JS.index("async function refreshTasks") :][:400]
    assert "toast(t('tasks.refreshed')" in refresh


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


def test_a_count_in_an_error_or_a_summary_is_singular_for_one():
    """#416: "1 imagens mudaram" and "1 projetos": counts in errors and in the audit use the plural forms."""
    for lang in ("pt", "en"):
        messages = _messages(lang)
        for key in ("error.annotations_changed", "audit.summary_projects", "audit.summary_inprojects"):
            assert f"{key}_one" in messages and f"{key}_other" in messages, (lang, key)
        assert "{n}" in messages["error.annotations_changed_one"]
    assert re.search(r"tn\(`error\.\$\{code\}`", JS), (
        "errorMessage must pick the plural form of a counted error"
    )
    assert "t('audit.summary'" not in JS and "tn('audit.summary_projects'" in JS


def test_forms_answer_in_the_apps_language_before_saving():
    """Empty names get the app's own message; the delete dialog says why it is off (#433)."""
    assert "error.task_name_empty" in JS and ("noValidate = true" in JS or "novalidate: true" in JS)
    assert JS.count("maxlength: '100'") >= 3  # new task, rename and project name: the server's limit
    assert "maxlength: '200'" not in JS
    assert "delete.mismatch" in JS


def test_a_long_file_name_wraps_inside_the_activity_card():
    rule = re.search(r"^\.job \{([^}]*)\}", CSS, re.M)
    assert rule is not None and "overflow-wrap: anywhere" in rule.group(1)


def test_a_session_button_refused_with_404_or_409_reloads_the_sessions():
    """Another tab may have applied, discarded or closed the session: the card must show the real state."""
    assert "await reloadIfChanged(block, err)" in JS
    start = JS.index("async function reloadIfChanged(block, err)")
    helper = JS[start : JS.index("\n}\n", start)]
    assert "404" in helper and "409" in helper and "loadSessions()" in helper


def test_the_open_icon_of_a_task_and_of_a_job_is_an_accessible_menu():
    """Both open a menu (FiftyOne edit session, CVAT), not only FiftyOne: aria, keyboard and Escape."""
    start = JS.index("export function menuButton(")
    helper = JS[
        start : JS.index("\nexport ", start + 10)
    ]  # the function and the ones it calls, up to the next export
    for needle in (
        "'aria-haspopup': 'menu'",
        "'aria-expanded'",
        "role: 'menuitem'",
        "'ArrowDown'",
        "'Escape'",
        "'Home'",
    ):
        assert needle in helper, needle
    card = (STATIC / "js" / "cv" / "images" / "tasks_table.js").read_text(encoding="utf-8")
    assert "menuButton(" in card
    # the row menu of the task and the menu of each job row
    assert card.count("openMenu(") >= 1 and "env.openItems(task, null)" in card
    assert "scope: 'task'" in JS and "tasks.cvat_not_synced" in JS and "tasks.fo_no_keypoints" in JS
    assert ".menu-wrap" in CSS and '.menu [aria-disabled="true"]' in CSS


def test_the_menu_texts_exist_in_both_languages():
    keys = [
        "tasks.open_menu",
        "tasks.open_menu_job",
        "tasks.menu_edit_fo",
        "tasks.menu_view_fo",
        "tasks.menu_cvat",
        "tasks.fo_no_keypoints",
        "tasks.cvat_not_configured",
        "tasks.cvat_not_linked",
        "tasks.cvat_not_synced",
        "tasks.cvat_unreachable",
        "annotate.scope_task_named",
        "annotate.scope_job_named",
    ]
    for lang in ("pt", "en"):
        texts = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        assert all(texts.get(k) for k in keys), lang


def test_the_diff_table_does_not_repeat_the_per_class_heading():
    """#459: the heading above the table says it; a caption with the same text read twice in a card."""
    body = JS[JS.index("function diffView(") :]
    body = body[: body.index("\n  }\n")]
    assert "el('caption'" not in body
    assert body.count("el('h4', null, t('annotate.diff_per_class'))") == 1


def test_a_task_error_404_or_409_reloads_the_tasks():
    """Rename/delete of a task already changed in another tab reloads the list: no dead card (#426)."""
    assert (
        "async function reloadIfChanged(step, err)" in JS and "err.status !== 404 && err.status !== 409" in JS
    )
    assert JS.count("reloadIfChanged(step, err)") >= 3


def test_bulk_actions_on_a_selection_run_once_per_click():
    """A double click on Exclude/Restore/Delete must not send a second, empty request (#430)."""
    for act, handler in (("exclude", "exclude"), ("restore", "restore"), ("delete", "remove")):
        assert re.search(rf"'data-act': '{act}', onclick: once\(\(\) => {handler}\(state\)\)", JS), act


def test_an_upload_that_creates_no_task_reports_no_success():
    """No "task created" toast or green mark when the empty task was removed; the card says why (#417)."""
    assert re.search(r"closed && closed\.removed", JS)
    assert re.search(r"if \(removed\) \{\s*created = null;", JS)
    assert "images.none_added" in JS
    assert re.search(r"if \(r\.added\) rows\.push\(el\('p', \{ class: 'report-line ok'", JS)
    assert "else failure = err" in JS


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


def test_task_card_tells_about_excluded_images():
    """The task and its jobs say how many images are excluded (#413)."""
    assert re.search(r"task\.images - task\.active", JS)
    assert re.search(r"j\.images - j\.active", JS)
    assert "tasks.meta_excluded" in JS and "tasks.job_excluded" in JS
    assert ".job-excluded" in CSS


def test_the_cvat_scope_selector_counts_active_images_and_the_review_names_where_its_count_is():
    """#413: the selector counts active images; the review header says whose count it shows."""
    assert (
        "tn('tasks.meta_images', task.active ?? task.images)" in JS
        and "tn('tasks.meta_images', task.images)" not in JS
    )
    assert "tn('sync.remote_images', Number(view.remote.images) || 0, { tool: view.name })" in JS
    for lang in ("pt", "en"):
        messages = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        assert "{tool}" in messages["sync.remote_images_other"] and "sync.remote_images_one" in messages


def test_the_cvat_settings_start_empty_with_an_example_and_the_tab_names_the_connection():
    """#419: placeholder instead of a prefilled address, one name for the secret, the tab names the server."""
    assert "value: entry.url || DEFAULT_URLS" not in JS
    assert re.search(r"id: 'tool-url'[^\n]*placeholder: DEFAULT_URLS\[tool\]", JS)
    # #602: "connected" only while CVAT answers; when the task list found it down, the line says so
    assert "t(down ? 'annotate.connected_down' : 'annotate.connected_as'" in JS
    for lang in ("pt", "en"):
        messages = _messages(lang)
        assert (
            "{server}" in messages["annotate.connected_as"] and "{user}" in messages["annotate.connected_as"]
        )
        assert "token" in messages["annotate.field_password"].lower()  # the same words as the error


def test_empty_strips_are_gone_from_task_cards_sessions_and_home():
    """Session buttons stay together, empty text wraps balanced (#421); the tasks are a table now (#1433)."""
    assert "danger-outline { margin-left: auto" not in CSS
    assert re.search(r"\.ds-empty p \{[^}]*text-wrap: balance", CSS)


def test_the_tasks_are_a_table_with_a_long_name_cut_to_one_line():
    """#1433: the tasks use the shared table; a name takes one line, the jobs sit under the row."""
    assert re.search(r"\.task-title \{[^}]*text-overflow: ellipsis", CSS)
    assert "task-list" not in CSS and ".task-item" not in CSS
    assert re.search(r"table\.dt tr\.dt-detail > td \{", CSS)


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


def test_progress_message_tool_names_are_matched_in_lower_case():
    """The server writes ``Listing CVAT data``; the tool lookup is lower case, so lower the name (#460)."""
    assert "toolName(found[1].toLowerCase())" in JS


def test_sync_review_boxes_wrap_a_long_unbroken_name():
    """A name without spaces breaks inside its box instead of crossing the border (#463)."""
    assert re.search(r"\.sync-dir \{[^}]*min-width: 0; overflow-wrap: anywhere", CSS)
    assert re.search(r"\.dir-sub \{[^}]*grid-template-columns: minmax\(0, 1fr\)", CSS)


def test_an_old_sync_result_is_not_shown_again_and_the_ready_toast_skips_its_own_step():
    """Done syncs found on the first poll are dismissed; no "plan ready" toast on Annotations (#466)."""
    assert re.search(
        r"if \(!fm\.ctx\.jobsSeen\) \{.*?'sync_apply' && j\.status === 'done'.*?syncDismissed\.add",
        JS,
        re.S,
    )
    assert "if (job.kind === 'sync_plan' && fm.ctx.tab === 'annotations') continue;" in JS


def test_on_a_phone_the_review_table_fits_and_the_scrolling_tabs_show_their_edge():
    """#422: the class table shrinks its columns on small screens; the tab bar fades where it can scroll."""
    small = "".join(re.findall(r"@media \(max-width: 480px\) \{(.*?)\n\}", CSS, re.S))  # every phone block
    assert re.search(r"\.diff-table th, \.diff-table td \{[^}]*padding", small)
    assert re.search(r"\.step-tabs\[data-more~=\"end\"\] \{ mask-image", CSS), "tab bar fade"


def test_the_fiftyone_scope_defaults_to_all_or_the_last_choice_and_every_class_shows_its_count():
    """#425: no silent "only the unannotated" default; the report counts a class with no annotations."""
    assert "return 'unlabeled'" not in re.search(
        r"^( *)(?:export )?function defaultScope\(block\) \{.*?\n\1\}", JS, re.S | re.M
    ).group(0)
    assert "al-scope-" in JS
    assert "perClass[c] != null ?" not in JS
    for lang in ("pt", "en"):
        text = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))[
            "problem.no_images_matched"
        ].lower()
        assert "folder" in text or "pasta" in text, (
            "the text says the file name must match, also for class folders"
        )


def test_the_split_total_is_red_for_an_invalid_value_and_the_error_names_the_field():
    """#431: a negative part is not "100%"; the video warning is only for a group made of video frames."""
    assert "ds.err_sum'" not in JS, "one generic sum error hid which field was wrong"
    assert "ds.err_pct_range" in JS and "ds.err_sum_is" in JS and "ds.err_train_min" in JS
    assert re.search(r"const raw = ", JS) and "Math.max(0, Math.min(100" in JS
    assert "(cause === 'video' ? ''" in JS and "driftReason(w.cause)" in JS and "'_generic'" in JS
    for lang in ("pt", "en"):
        messages = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        for key in (
            "ds.err_pct_range",
            "ds.err_sum_is",
            "ds.err_train_min",
            "ds.err_test_range",
            "ds.w_group_drift_generic",
        ):
            assert key in messages, (lang, key)
        assert "{part}" in messages["ds.err_pct_range"] and "{n}" in messages["ds.err_sum_is"]


def test_the_texts_for_non_technical_people_say_what_happens_and_use_one_name_per_idea():
    """#432: no bare package names or statistics jargon, and the safety gap has a single name."""
    for lang in ("pt", "en"):
        messages = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        names = ("intervalo", "segurança") if lang == "pt" else ("safety gap",)
        for key in ("ds.gap", "ds.err_gap", "error.gap_not_number", "error.gap_range"):
            assert all(name in messages[key].lower() for name in names), (lang, key)
        assert "margem" not in " ".join(messages.values()).lower()
        assert not re.search(r"median|mediana", messages["threshold.blur_relative"], re.I)
        assert "64" not in messages["threshold.phash_distance"]
        note = messages["tr.packages_note"]
        assert "{list}" in note and "internet" in note


def test_a_failed_activity_pill_has_a_dismiss_button():
    """A failure stays on the pill until opened; a × closes it without opening the card (lead decision)."""
    body = JS[JS.index("function renderJobs(") :]
    body = body[: body.index("function fillHistory(")]  # the next function, whatever the indent
    assert "state === 'failed' && !fades" in body and "'data-jobs': 'dismiss'" in body
    assert "onclick: close }, icon('close', 14))" in body
    assert ".jobs-dismiss" in CSS
    for lang in ("pt", "en"):
        assert json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))["jobs.dismiss"]


def test_a_task_cut_off_midway_says_so_on_its_card():
    """The task view sends ``incomplete`` (#434); the card shows it with an explanation in both languages."""
    card = (STATIC / "js" / "cv" / "images" / "tasks_table.js").read_text(encoding="utf-8")
    assert "task.incomplete ? el('span', { class: 'task-incomplete'" in card
    assert ".task-incomplete" in CSS
    for lang in ("pt", "en"):
        messages = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        assert messages["tasks.incomplete"] and messages["tasks.incomplete_help"]


def test_a_grid_on_a_hold_out_version_counts_one_run_per_combination():
    """With 0 folds the count was combinations x 0 = 0, so a grid of 270 runs passed the limit of 50."""
    assert "Math.max(1, foldCount(state.versionOf()))" in JS
    assert "const total = trainingsOf(factors);" in JS


def test_the_import_result_says_what_the_cvat_link_allows():
    """#567: after an import the person must know whether Open in CVAT, Compare and sync work right away."""
    assert "t(r.linked ? 'import.linked' : 'import.not_linked')" in JS
    for lang in ("pt", "en"):
        texts = (SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8")
        assert '"import.linked"' in texts and '"import.not_linked"' in texts, lang
    assert re.search(r"\.report-line\.warn \.icon\s*\{", CSS)


def test_the_training_dialog_asks_for_the_family_before_the_model():
    """#537/#601: family first; only families with a model for the type; Ultralytics (AGPL) disabled. #632:
    the family, then its architecture, then the size (``model_picker.js``)."""
    form = (STATIC / "js" / "cv" / "training" / "new_run_form.js").read_text(encoding="utf-8")
    assert "sel('tr-family'" in form and "for: 'tr-family'" in form
    assert form.index("for: 'tr-family'") < form.index("state.picker.archField,")
    assert form.index("state.picker.archField,") < form.index("state.picker.variantField,")
    assert "disabled: !!reason" in JS and "t('tr.family_licence'" in JS and "tr.family_none" not in JS
    assert ".filter((f) => state.models.some((m) => m.family === f))" in JS
    assert "models.filter((m) => m.family === picker.st.family)" in JS
    for lang in ("pt", "en"):
        texts = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        for key in (
            "tr.family",
            "tr.family_help",
            "tr.family_licence",
        ):
            assert texts[key], key


def test_runs_show_coded_warnings_and_failures_and_offer_resume():
    """#560: warnings by ``tr.warn.<code>``, a failure by ``error.<code>``, Resume calls the resume route."""
    assert "tr(`tr.warn.${w.code}`, w.message, errorParams(w.params))" in JS
    assert "state.runError = (r) => jobFailure(r);" in JS
    assert "/runs/${r.number}/resume`" in JS  # the route, called by the row menu's Resume entry
    assert (
        "label: t('tr.resume'), reason: t('tr.resume_from'" in JS
        and "onclick: () => resumeRun(state, r)" in JS
    )
    for lang in ("pt", "en"):
        texts = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        for key in ("tr.resume", "tr.resume_from", "tr.resumed", "tr.warnings", "error.resume_no_checkpoint"):
            assert texts[key], key


def test_the_run_detail_shows_the_setup_and_the_learning_rate():
    """#529: the setup the worker recorded (device, amp, batch used vs asked, resize) and the ``lr`` curve."""
    detail = JS[JS.index("function setupBlock(r)") :]
    assert "r.setup || {}" in detail and "'tr.setup_batch_asked'" in detail and "r.resize" in detail
    assert "pts('lr')" in JS and "notation: 'scientific'" in JS
    for lang in ("pt", "en"):
        texts = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        for key in ("tr.setup", "tr.setup_amp_on", "tr.setup_amp_off", "tr.setup_batch_asked"):
            assert texts[key], key


def test_the_pre_annotate_tab_offers_the_device():
    """#553: the same device list as the training dialog, sent as ``device``."""
    assert (
        "id: 'pre-device'" in JS
        and "scope: block.form.scope, device: block.form.device, options: sentOptions(block, model)" in JS
    )
    assert JS.count("export const deviceName") == 1 and "    const deviceName" not in JS  # one shared namer
    for lang in ("pt", "en"):
        assert json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))["pre.device_help"]


def test_the_agpl_licence_is_accepted_in_a_dialog_before_ultralytics_can_be_chosen():
    """#213: plain texts of what AGPL-3.0 means, the link, an explicit checkbox, then the accept route."""
    start = JS.index("function openLicence(")
    dialog = JS[start : JS.index("function openNewRun(", start)]
    assert "type: 'checkbox', id: 'lic-confirm'" in dialog and "disabled: true" in dialog
    assert "externalLink(licence.url, null, t('tr.licence_link'" in dialog
    assert "/accept`, { json: { accept: true } }" in dialog
    assert "api('GET', '/training/licences')" in JS and "data-act': `licence-${f}`" in JS
    assert "filter((m) => m.family !== 'ultralytics')" not in JS
    keys = (
        "tr.licence_title",
        "tr.licence_text_what",
        "tr.licence_text_share",
        "tr.licence_text_private",
        "tr.licence_text_kept",
        "tr.licence_link",
        "tr.licence_confirm",
        "tr.licence_accept",
        "tr.licence_accepted",
        "tr.licence_open",
        "tr.family_licence",
        "tr.note.ultralytics",
    )
    for lang in ("pt", "en"):
        texts = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        for key in keys:
            assert texts[key], key
        assert "tr.family_license" not in texts


def test_the_classes_field_says_how_to_add_a_class_and_takes_a_pasted_list():
    """#586: Enter or a comma adds a class (Enter does not submit); a pasted list is split into classes."""
    assert "input.addEventListener('paste'" in JS and r".replace(/[;\t\r\n]+/g, ',')" in JS
    for lang, enter in (("pt", "Enter ou vírgula"), ("en", "Enter or a comma")):
        texts = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        assert enter in texts["new.classes_hint"]


def test_the_pre_annotate_settings_are_folded_and_follow_the_model():
    """#86: classes and parameters under one folded line, built from the schema the API sends per model."""
    assert "class: 'pre-settings'" in JS and "t('pre.set_default')" in JS and "t('pre.set_changed')" in JS
    assert "model.options || []" in JS and "o.level === 'basic'" in JS and "t('pre.params_more')" in JS
    assert "MANY_CLASSES = 12" in JS and "LIST_LIMIT = 100" in JS and "t('pre.classes_invert')" in JS
    assert "json.classes = s.classes" in JS and "repeatRun(block, r)" in JS and "SETTINGS_KEY" in JS
    assert "id: 'pre-threshold'" not in JS  # the confidence moved into the settings
    for lang in ("pt", "en"):
        texts = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        for name in (
            "margin",
            "nms_iou",
            "max_detections",
            "class_agnostic_nms",
            "min_size",
            "mask_threshold",
            "point_threshold",
        ):
            assert texts[f"pre.opt.{name}"] and texts[f"pre.opt_hint.{name}"], (lang, name)
        assert "{min}" in texts["pre.opt_range"] and "{max}" in texts["pre.opt_range"]


def test_the_new_task_placeholder_is_the_name_the_server_gives():
    """#554, #1701: the placeholder is the number the server gives (a page cannot count every name)."""
    tab = (STATIC / "js" / "cv" / "images" / "tasks_tab.js").read_text(encoding="utf-8")
    assert "page.next_number" in tab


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


def test_the_delete_dialogs_use_the_same_verb_in_portuguese():
    """#548, #1637: "Excluir v1?" is confirmed by "Excluir ... mesmo assim", not by a second verb."""
    pt = json.loads((Path(i18n.__file__).parent / "pt.json").read_text(encoding="utf-8"))
    assert pt["ds.delete_title"].startswith("Excluir") and pt["ds.delete_used_confirm"].startswith("Excluir")
    used = pt["ds.delete_used_text_one"] + pt["ds.delete_used_text_other"]
    assert "Apagar" not in used


def test_the_grid_fields_read_the_decimal_comma_and_show_numbers_in_the_language():
    """#546: the grid reads the decimal comma and hyperparameters are shown with the language's sign."""
    cv = STATIC / "js" / "cv"
    training = "\n".join(path.read_text(encoding="utf-8") for path in sorted((cv / "training").glob("*.js")))
    assert "splitNumbers(text, spec.kind === 'int')" in training and "parseNumber(tok)" in training
    assert "const plain = (v) => nfExact.format" in training
    assert "scheduleClash(reads)" in training
    pt = json.loads((Path(i18n.__file__).parent / "pt.json").read_text(encoding="utf-8"))
    assert "ponto e vírgula" in pt["tr.mode_grid_help"]


def test_the_public_model_mapping_needs_no_ctrl_to_clear():
    """#650: each class has its categories as chips with a remove button, a list with Add (the list adds
    nothing by itself, so typing in it does not pile up categories) and Clear; no native multiple select."""
    # the editor is shared by the public and the own models (#728)
    models_js = (SRC / "web" / "static" / "js" / "cv" / "models" / "class_mapping.js").read_text(
        encoding="utf-8"
    )
    assert "multiple: true" not in models_js
    assert "t('md.mapping_remove', { category: c, cls })" in models_js
    assert "class: 'tr-select md-map-add' })" in models_js  # no onchange: Add does it
    assert "onclick: () => setCategories(state, cls, [], id)" in models_js
    for lang in ("pt", "en"):
        texts = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        assert "Ctrl" not in texts["md.mapping_help"]
        for key in ("md.mapping_add_button", "md.mapping_clear", "md.mapping_remove", "md.mapping_used"):
            assert texts[key], key


def test_a_plan_with_only_renames_can_be_applied():
    """#587: a comparison that only renames (a task, a class, the project) is not "in sync": Apply shows."""
    project_js = (SRC / "web" / "static" / "js" / "pages" / "project.js").read_text(encoding="utf-8")
    block = project_js[project_js.index("function planIsEmpty(") :][:600]
    for key in ("'tasks_rename'", "'renamed_classes'", "'project_rename'"):
        assert key in block, key


def test_the_general_settings_say_the_new_name_reaches_cvat():
    """#587 (renaming is not blocked): a linked project says the name goes on the next comparison."""
    general_js = (SRC / "web" / "static" / "js" / "cv" / "project" / "settings_general.js").read_text(
        encoding="utf-8"
    )
    assert "el('p', { class: 'hint', id: 'ps-name-hint' }, t('project.rename_cvat'))" in general_js
    assert "name.setAttribute('aria-describedby', 'ps-name-hint')" in general_js
    for lang in ("pt", "en"):
        assert _messages(lang)["project.rename_cvat"].endswith(".")


def test_the_start_help_says_only_what_is_true_of_the_model():
    """#653: the proposal network only for the R-CNN models; the backbone factor not for YOLO; a list written
    without its separator in Portuguese gets a hint with the right one."""
    cv = SRC / "web" / "static" / "js" / "cv"
    training = "\n".join(path.read_text(encoding="utf-8") for path in sorted((cv / "training").glob("*.js")))
    assert "startHelpText(m, state.st.start)" in training
    assert "if (/R-CNN/.test(m.arch || m.label || '')) parts.push(t('tr.start_transfer_rcnn'));" in training
    assert "if (yolo) parts.push(t('tr.start_finetune_yolo'));" in training
    assert "t('tr.err_list_sep', { v: tok, example: listExample(spec.kind === 'int') })" in training
    for lang in ("pt", "en"):
        texts = json.loads((SRC / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
        general = texts["tr.start_transfer_help"] + texts["tr.start_finetune_help"]
        assert "propost" not in general and "proposal" not in general  # said only for R-CNN
        assert "fator" not in general and "factor" not in general  # said only where it applies
        assert texts["tr.err_list_sep"].count("{example}") == 1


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


def test_the_import_report_uses_the_whole_width_and_its_summary_lines_up():
    """The report card is not narrowed to half the page and each fact reads label over value (#695)."""
    assert re.search(r"\.import-job \{ max-width: none;", CSS)
    assert re.search(r"\.result-facts > div \{ display: block;", CSS)
    assert re.search(r"\.result-facts dd \{ text-align: left;", CSS)
