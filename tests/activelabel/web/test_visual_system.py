"""The visual system of the interface ("Instrument", #859): tokens, accent, step markers, activities, type.

These are contract checks on ``tokens.css``, ``app.css`` and the JavaScript (``static/js``): the look itself
is checked in a browser.
"""

import json
import re
from pathlib import Path

from frontend import css_source, js_source

STATIC = Path(__file__).resolve().parents[3] / "src" / "activelabel" / "web" / "static"
CSS = css_source()
TOKENS = (STATIC / "tokens.css").read_text(encoding="utf-8")
JS = js_source()
DESIGN = (STATIC.parents[3] / "docs" / "DESIGN.md").read_text(encoding="utf-8")


def test_the_page_loads_the_tokens_before_the_rules():
    base = (STATIC.parent / "templates" / "base.html").read_text(encoding="utf-8")
    assert base.index("/static/tokens.css?v=") < base.index("/static/app.css?v=")


def test_every_style_file_is_linked_between_the_tokens_and_app_css():
    """The cascade is the order of the links: tokens.css, css/*.css in order of the areas, then app.css."""
    base = (STATIC.parent / "templates" / "base.html").read_text(encoding="utf-8")
    linked = re.findall(r'href="/static/(css/[a-z-]+\.css)\?v=', base)
    assert sorted(linked) == sorted(
        path.relative_to(STATIC).as_posix() for path in (STATIC / "css").glob("*.css")
    )
    assert base.index("/static/tokens.css?v=") < base.index(f"/static/{linked[0]}?v=")
    assert base.index(f"/static/{linked[-1]}?v=") < base.index("/static/app.css?v=")


def test_one_accent_and_the_task_colour_is_the_identity_of_a_project():
    """#859, #4050: one accent (the brand blue) for actions, selection and focus on every page; the project
    page keeps ``data-task`` on <html> but it no longer remaps the accent; the top bar has a quiet
    1px line."""
    assert "document.documentElement.dataset.task = p.task" in JS
    assert "--area" not in CSS and ":root[data-task" not in CSS and "--primary" not in CSS
    assert re.search(r"^  --accent: light-dark\(var\(--blue-600\), var\(--blue-400\)\);", TOKENS, re.M)
    assert re.search(r"^  --blue-600: #2457d6;", TOKENS, re.M) and "--iris-" not in TOKENS
    assert "'data-group': group" in JS
    assert re.search(r"\.topbar \{[^}]*border-bottom: 1px solid var\(--border-subtle\)", CSS)
    # #3767: opaque, so a button scrolling under it is not a purple smudge behind the title
    assert (
        re.search(r"\.topbar \{ background: var\(--bg-canvas\);", CSS)
        and "backdrop-filter" not in CSS.split(".topbar {")[1].split("}")[0]
    )


def test_every_task_type_has_its_colour_its_icon_and_its_badge():
    """#621, #859: each task of ``TASKS`` (names.js) has a ``--type-*`` token that sets ``--task`` on its
    badge, its picker card and its project card; the badge always carries the icon (in the type color)
    and the name (in the text color, so it keeps AA contrast)."""
    names = (STATIC / "js" / "cv" / "common" / "names.js").read_text(encoding="utf-8")
    tasks = re.findall(r"'(\w+)'", re.search(r"export const TASKS = \[([^\]]*)\]", names).group(1))
    dom = (STATIC / "js" / "shell" / "dom.js").read_text(encoding="utf-8")
    for task in tasks:
        assert re.search(rf"^  --type-{task}: light-dark\(", TOKENS, re.M), task
        assert re.search(rf"^\.task-{task} \{{ --task: var\(--type-{task}\); \}}", CSS, re.M), task
        assert re.search(rf"^  {task}: '<", dom, re.M), f"no icon for {task}"
    assert "class: `badge task-badge task-${task}` }, icon(task, 14), taskName(task)" in JS
    assert "class: `project-card card task-${p.task}`" in JS
    assert "class: `task-card task-${task}" in JS
    badge = re.search(r"^\.task-badge \{([^}]*)\}", CSS, re.M)
    assert badge and "var(--task-soft" in badge.group(1) and "color: var(--text-primary)" in badge.group(1)
    assert re.search(r"^\.task-badge \.icon \{ color: var\(--task,", CSS, re.M)
    # the project card shows its type in the badge and in the done segments of its six steps (#862)
    assert ".pc-steps .is-done { background: var(--task, var(--accent)); }" in CSS


def test_motion_is_off_with_reduced_motion():
    assert re.search(
        r"prefers-reduced-motion: reduce\) \{\s*:root \{ --dur-fast: 0ms; --dur-base: 0ms;", TOKENS
    )
    assert re.search(r"prefers-reduced-motion: reduce\) \{ \* \{ transition: none !important", CSS)


def test_controls_share_one_height_and_a_legible_disabled_state():
    """#859: buttons, fields and selects are --control-h high (34 px), no control sets its own height,
    and a disabled control keeps its text readable on the sunken background."""
    assert re.search(r"--control-h: 34px;", TOKENS)
    for rule in (r"^\.btn \{", r"^\.icon-btn \{", r"^select \{"):
        assert re.search(rule + r"[^}]*height: var\(--control-h\)", CSS, re.M), rule
    assert not re.search(r"min-height: (34|36|40)px", CSS)  # only the 44 px phone targets stay in px
    assert re.search(r"\.btn:disabled[^{]*\{[^}]*color: var\(--text-disabled\)", CSS)
    assert re.search(r"cursor: not-allowed", CSS)


def test_the_placeholder_of_the_chip_field_lines_up_with_the_other_fields():
    """The text of the Classes field starts where the text of a plain field starts (10 px in): the
    box takes that padding, the input none of its own, and the empty list of chips leaves no gap before it."""
    assert re.search(r"^\.chips-box \{[^}]*padding: 2px 6px 2px 10px", CSS, re.M)
    assert re.search(r"^\.chips-box input \{[^}]*padding: 0;", CSS, re.M)
    assert re.search(r"^\.chips:empty \{ display: none; \}", CSS, re.M)


def test_the_steps_bar_of_a_project_card_sits_at_the_bottom_with_its_foot():
    """A card without a description keeps its steps bar and foot at the bottom, in line with the others."""
    assert re.search(r"^\.pc-steps \{[^}]*margin-top: auto;", CSS, re.M)
    assert not re.search(r"^\.pc-foot \{[^}]*margin-top", CSS, re.M)


def test_the_maps_state_of_a_model_row_stacks_under_the_name():
    """The state of the heat maps sits under the model name, in a column with room for it, so the other
    columns of the table stay put while it changes."""
    assert re.search(r"^\.md-name-cell \{[^}]*flex-direction: column", CSS, re.M)
    assert re.search(r"\.models-table \[data-col=\"number\"\] \{ min-width: 9rem; \}", CSS)


def test_danger_buttons_keep_their_colour_on_hover():
    """#875: a danger button stays red when hovered (it used to turn into a neutral button)."""
    assert re.search(r"^\.btn\.danger \{ color: var\(--danger-text\); \}", CSS, re.M)
    hover = re.search(
        r'^\.btn\.danger:hover:not\(:disabled\):not\(\[aria-disabled="true"\]\) \{([^}]*)\}', CSS, re.M
    )
    assert hover and "color: var(--danger-text)" in hover.group(1)


def test_one_shared_drop_zone():
    """#859: every drop zone is built by dropZone() in shell/widgets.js (queue and class reorder aside)."""
    js = STATIC / "js"
    assert "export function dropZone(" in (js / "shell" / "widgets.js").read_text(encoding="utf-8")
    for path in js.rglob("*.js"):
        if path.name not in ("widgets.js", "activity_running.js", "class_table.js"):
            text = path.read_text(encoding="utf-8")
            assert "class: 'dropzone" not in text and "'dragover'" not in text, path.name


def test_cards_are_flat_and_only_overlays_have_a_shadow():
    card = re.search(r"^\.card \{([^}]*)\}", CSS, re.M)
    assert card and "box-shadow" not in card.group(1)


def test_a_step_is_the_page_and_not_a_card():
    """#1382: the section of a step has no surface, border or padding, so no card sits in another."""
    panel = re.search(r"^\.panel \{([^}]*)\}", CSS, re.M)
    assert panel and not re.search(r"background|border|padding", panel.group(1))
    assert not re.search(r"^\s*\.panel \{ padding", CSS, re.M)


def test_step_markers_carry_the_state_in_the_shape():
    """Each step keeps its own line icon (#2241, #4050): no ring nor fill, in the colour of its group;
    attention is an amber dot on it, busy a pulsing dot; the current step is the gray row with a 2 px mark in
    that colour."""
    assert re.search(r"^\.step-num \{[^}]*background: transparent; color: var\(--nav\)", CSS, re.M)
    assert not re.search(r"^\.step-num \{[^}]*border", CSS, re.M) and "is-done .step-num" not in CSS
    current = r"^\.step\.current \{[^}]*background: var\(--shell-active\); border-left-color: var\(--nav\)"
    assert re.search(current, CSS, re.M)
    assert re.search(r'^\.step-group\[data-group="labels"\] \{ --nav: var\(--nav-label\); \}', CSS, re.M)
    assert re.search(r"^\.step-pulse \{[^}]*animation: step-pulse", CSS, re.M)
    assert re.search(
        r"^\.step\.is-attention \.step-num::after \{[^}]*background: var\(--shell-attention\)", CSS, re.M
    )
    assert "el('span', { class: 'step-num', 'aria-hidden': 'true' }, icon(STEP_ICONS[step], 16))" in JS
    assert "state === 'attention' ? '!'" not in JS  # no number nor "!" inside a step icon
    assert "t(`step.state_${state}`)" in JS  # the state as hidden text for screen readers


def test_activities_is_a_pill_where_failures_stay_and_successes_fade():
    """#262: the pill is the default; it never covers the last row; screen readers hear the changes."""
    assert "fm.jobsPrefs = { min: true, closed:" in JS
    assert re.search(r"\.jobs-pill\.is-failed \{[^}]*var\(--danger-text\)", CSS)
    assert re.search(r"\.jobs-pill\.fades \{[^}]*animation: jobs-fade", CSS)
    assert "state !== 'failed' || fm.jobsSeen.has(" in JS  # a failure fades only after it was opened
    assert re.search(r"\.page:has\(\.jobs-bar:not\(\[hidden\]\)\) \{ padding-bottom", CSS)
    assert "el('p', { class: 'sr-only', role: 'status' })" in JS
    assert re.search(r"prefers-reduced-motion[^\n]*\.jobs-pill\.fades \{ animation: none", CSS)


def test_type_has_no_uppercase_and_mono_is_only_for_code_keys_and_paths():
    """VISUAL 2.4, #2266: no uppercase; numbers and names in the interface font with tabular digits."""
    assert "text-transform: uppercase" not in CSS
    assert re.search(r"--font-mono: [^;]*ui-monospace", TOKENS) and "text-transform: uppercase" not in TOKENS
    title = re.search(r"^\.step-group-title \{([^}]*)\}", CSS, re.M)
    assert title and "--font-mono" not in title.group(1)  # kickers and step summaries stay in the sans font
    assert re.search(r"^body \{[^}]*font-variant-numeric: tabular-nums", CSS, re.M)
    uses = [line for line in CSS.splitlines() if "var(--font-mono)" in line]
    users = [line for line in uses if not line.lstrip().startswith(("--", "/*"))]
    # .pt-id: the project #id under its name, in mono as CL .project-id (#4062);
    # .picker-count: the count of a class, in mono as CL label-panel.css (#4087)
    # .api-address code: the API address in Para desenvolvedores, in mono as in the CL (#4057)
    mono = r"kbd|\.picker-key|\.picker-count|\.mono-list|\.new-mark|\.pt-id|^\.api-address code|^code"
    assert all(re.search(mono, line) for line in users), users
    assert re.search(r"^\.stat-tile dd \{[^}]*font-variant-numeric: tabular-nums", CSS, re.M)
    # #1081: on a phone the tiles wrap and every row fills the width
    narrow = re.search(
        r"@media \(max-width: 480px\) \{ \.stat-tiles \{([^}]*)\} \.stat-tiles > \.stat-tile \{([^}]*)\}", CSS
    )
    assert (
        narrow and "display: flex; flex-wrap: wrap" in narrow.group(1) and "flex: 1 1 7rem" in narrow.group(2)
    )


def test_running_badges_and_info_toasts_are_neutral():
    """VISUAL 2.3: the area color is for place, not for state; running is told by its word."""
    for selector in (r"\.status-badge", r"\.tr-badge\.running", r"\.toast-info"):
        rule = re.search(rf"^{selector} \{{([^}}]*)\}}", CSS, re.M)
        assert rule and "--accent" not in rule.group(1), selector


def test_the_dialog_head_with_its_close_button_stays_in_view():
    """#333: the head (title and X) is sticky at the top of the scrolling body, like the foot."""
    rule = re.search(r"^\.dialog-body > \.dlg-head, \.dialog-body > \.tr-detail-head \{([^}]*)\}", CSS, re.M)
    assert rule and "position: sticky" in rule.group(1) and "top: -1.25rem" in rule.group(1)
    assert "background: var(--bg-surface)" in rule.group(1)
    assert "head.append(title, el('button'" in JS  # every dialog opened by openModal gets the head and X


def test_messages_in_a_dialog_never_cover_its_buttons():
    """#790: in a dialog the toasts sit in a strip under the body, in the flow, not floating over the foot."""
    assert re.search(r"^dialog\[open\] \{ display: flex; flex-direction: column; \}", CSS, re.M)
    body = re.search(r"^dialog > \.dialog-body, dialog > \.lightbox-body \{([^}]*)\}", CSS, re.M)
    assert body and "min-height: 0" in body.group(1)
    strip = re.search(r"^dialog > \.toasts \{([^}]*)\}", CSS, re.M)
    assert strip and "position: static" in strip.group(1) and "flex: none" in strip.group(1)
    assert re.search(r"^dialog > \.toasts:empty \{ display: none; \}", CSS, re.M)
    assert "dialog.appendChild(box)" in JS  # the strip comes after the body, so after the actions


def test_each_page_template_has_at_most_one_primary_button():
    """#336: one filled button per screen; the page templates are whole screens (the project page's steps are
    checked by their own JavaScript tests)."""
    templates = STATIC.parent / "templates"
    for page in sorted(templates.glob("*.html")):
        count = len(re.findall(r'class="btn[^"]*\bprimary\b', page.read_text(encoding="utf-8")))
        assert count <= 1, f"{page.name}: {count} primary buttons"


def test_the_way_on_to_another_step_is_never_a_primary_button():
    """#336 (B1 of #235): "Next step" is an outlined small button; it never competes with the primary."""
    widgets = (STATIC / "js" / "shell" / "widgets.js").read_text(encoding="utf-8")
    helper = widgets[widgets.index("export function nextStep(") :]
    helper = helper[: helper.index("\n}\n")]
    assert "class: 'btn small', 'data-act': 'next-step'" in helper and "primary" not in helper
    assert "btn primary big', id: 'fo-open'" not in JS  # the FiftyOne button has the size of the others
    # a state is a label, not a filled button: the ranking row whose curves are shown
    assert "el('span', { class: 'tr-badge tr-showing', 'data-act': 'showing' }" in JS
    assert "shown === id ? ' primary'" not in JS


def test_phone_targets_are_44_px_wide_as_well_as_high():
    """#334: icon buttons, pager, language, brand, tabs, task names, summaries, checkboxes and chip X."""
    block = CSS[CSS.index("every target is at least 44x44 px (#334)") :]
    for selector in (
        ".icon-btn.small",
        ".pager .btn",
        ".lb-nav",
        ".crumbs a",
        ".task-title",
        "summary",
    ):
        assert selector in block, selector
    assert re.search(r"\.thumb-check \{ padding: 10px", block)  # 22px box + 2 x 10px + border = 44px
    assert re.search(r"\.chip-x \{ padding: 16px; margin: -", block)


def test_phone_segmented_controls_stack_and_scrollers_show_their_hidden_side():
    """#337 items 1-3: .seg stacks below 480 px; scrollers show an edge shadow; first column sticks."""
    block = CSS[CSS.index("/* #337: parts that did not fit a phone */") :]
    assert re.search(r"\.seg, [^{]*\{ display: flex; flex-direction: column", block)
    assert re.search(r"\.tr-table-wrap, \.ds-table-wrap, [^{]*\{[^}]*no-repeat local", block)
    assert re.search(r"\.tr-table-wrap th:first-child, [^{]*\{ position: sticky; left: 0", block)
    # #636: the split table scrolls sideways instead of squeezing its first column to one letter per line
    assert ".ds-table { width: max-content; min-width: 100%; }" in block
    assert re.search(
        r'\.ds-table th\[scope="row"\], \.ds-table thead th:first-child \{ min-width: 8rem;', block
    )


def test_a_data_table_keeps_its_surface_under_the_scroll_covers():
    """#3401: the scroll covers (surface colored) of a table on the page painted white strips at its ends."""
    block = CSS[CSS.index("/* #337: parts that did not fit a phone */") :]
    cover = block.index("no-repeat local")
    keep = re.search(r"\.tr-table-wrap\.dt-wrap, [^{]*\{ background-color: var\(--bg-surface\);", block)
    assert keep and keep.start() > cover, "after the shorthand that resets the background"


def test_long_image_names_keep_their_end():
    """#338: a thumbnail name is cut at the start, so frame numbers and extensions stay visible."""
    assert re.search(r"^\.thumb-name \{ direction: rtl; text-align: left; \}", CSS, re.M)
    assert r'.thumb-name::before, .thumb-name::after { content: "\200E"; }' in CSS  # LTR marks
    # the whole name stays in the title and in the tip the keyboard focus shows (fullName)
    assert "fullName(cardName(img.name), img.name, null)" in JS
    # #4592: on a card the end of the name keeps its start ellipsis, on a line under its start
    gallery = (STATIC / "css" / "gallery.css").read_text(encoding="utf-8")
    assert ".thumb-name-tail { direction: rtl; text-align: left; }" in gallery


def test_curation_histograms_fill_the_row_and_limits_show_their_state():
    """#340 items 2, 3 and alignment; #4124: the limits of a check are sliders in its panel."""
    block = CSS[CSS.index("/* #340 (Curation)") :]
    assert re.search(r"\.hist \{ flex: 1 1 240px", block)
    # name, value and count share the rows of the grid (#2949)
    assert re.search(r"\.th-grid \.field\.inline \{[^}]*grid-template-rows: subgrid", block)
    assert re.search(r"\.th-grid \.field\.inline > label \{[^}]*align-self: end", block)
    # #4124: the limits sit in the panel of their check, a slider per limit as in the Continuous Learning
    assert re.search(r"\.cur-slider \{ display: grid; grid-template-columns: auto 1fr auto", CSS)
    assert "id: 'cur-limits'" not in JS


def test_a_group_of_near_duplicates_spans_its_card_without_a_sideways_scroll():
    """#3982 (as the Continuous Learning #5183): the pictures of a group wrap in as many columns as fit."""
    rule = re.search(r"\.cur-group-images \{[^}]*\}", CSS).group(0)
    assert "grid-template-columns: repeat(auto-fill, minmax(120px, 1fr))" in rule
    assert "overflow-x" not in rule


def test_runs_have_no_cards_and_the_remaining_tables_use_the_shared_one():
    """#341 (the cards are gone, #1479): runs, pre-annotations and storage are shared data tables."""
    assert ".tr-cards" not in CSS and ".tr-del" not in CSS and ".ds-cards" not in CSS and ".ds-del" not in CSS
    assert "'tr-table pre-table'" not in JS and "'tr-table storage-table'" not in JS
    assert "dataTable({" in JS


def test_small_ux_fixes_of_the_audit():
    """#342 (CSS and wording): project types 2 x 2, the FiftyOne send button sized like the others, the class
    instruction in the help line (it was cut in the placeholder) and the annotation tile renamed."""
    assert re.search(r"\.task-cards \{ grid-template-columns: repeat\(2,", CSS)
    assert re.search(r"\.send-row \.btn\.big \{ min-height: var\(--control-h-lg\); font-size: inherit;", CSS)
    i18n = STATIC.parent.parent / "i18n"
    pt = json.loads((i18n / "pt.json").read_text(encoding="utf-8"))
    en = json.loads((i18n / "en.json").read_text(encoding="utf-8"))
    assert pt["ann.tile_labels"] == "Objetos anotados" and en["ann.tile_labels"] == "Annotated objects"
    assert "Enter" not in pt["classes.placeholder"] and "Enter" in pt["new.classes_hint"]
    assert "Enter" not in en["classes.placeholder"] and "Enter" in en["new.classes_hint"]


def test_the_model_is_chosen_in_numbered_steps_of_cards():
    """#632 #4098: the architectures (step 1) and the sizes (step 2) are radio cards that share the row, at
    least 13rem each, a checked card in the accent; the steps are numbered, their words in both languages."""
    assert re.search(
        r"^\.tr-pick-list \{[^}]*grid-template-columns: repeat\(auto-fill, minmax\(min\(100%, 13rem\)",
        CSS,
        re.M,
    )
    assert re.search(r"^\.tr-pick:has\(input:checked\) \{[^}]*border-color: var\(--accent\)", CSS, re.M)
    assert "name: 'tr-arch'" in JS and "name: 'tr-size'" in JS
    i18n = STATIC.parent.parent / "i18n"
    for lang in ("pt", "en"):
        texts = json.loads((i18n / f"{lang}.json").read_text(encoding="utf-8"))
        for key in (
            "tr.step_family",
            "tr.step_size",
            "tr.step_params",
            "tr.size_hint",
            "tr.pick_params_range",
            "tr.size_facts",
        ):
            assert texts.get(key), (lang, key)
    assert "YOLO12" not in JS  # #632: not offered


def test_the_activity_indicator_is_a_top_bar_button_and_its_popover_is_a_sheet_on_a_phone():
    """#1389: the count pill uses the text color of the accent (contrast in test_contrast.py), the button
    pulses while a job runs, has a danger dot after a failure; the popover is 380 px (a sheet on a phone)."""
    count = re.search(r"^\.queue-count \{([^}]*)\}", CSS, re.M)
    assert count and "color: var(--text-on-accent)" in count.group(1)
    assert not re.search(r"#fff|#ffffff", CSS, re.I)  # color values live in tokens.css
    assert re.search(r"^\.queue-btn\.is-running svg \{ animation:", CSS, re.M)
    assert re.search(r"^\.queue-alert \{[^}]*background: var\(--danger\)", CSS, re.M)
    assert "button.classList.toggle('is-running'" in JS
    assert re.search(r"^\.queue-panel \{[^}]*width: min\(380px,", CSS, re.M)
    sheet = r"max-width: 767px\) \{ \.queue-panel \{ top: var\(--topbar-h\); left: 0; right: 0; width: auto;"
    assert re.search(sheet, CSS)


def test_the_class_table_drops_its_objects_column_on_a_phone():
    """#1514: at 375 px the table (overflow visible, for the color palette) must not widen the page."""
    phone = CSS[CSS.index("@media (max-width: 767px) {\n  .ps-add") :]
    phone = phone[: phone.index("\n}\n")]
    assert ".ps-col-objects { display: none; }" in phone
    assert ".ps-name-input { min-width: 4rem; }" in phone


def test_the_sidebar_folds_to_a_column_of_icons_on_a_wide_screen_only():
    """#860: folded, the sidebar is 64 px of icons whose names stay for screen readers and show in a tooltip;
    the drawer below 960 px is always unfolded and has no "Recolher menu", but keeps the app settings
    (#4051)."""
    wide = CSS[CSS.index("@media (min-width: 961px) {") :]
    wide = wide[: wide.index("\n}\n")]
    assert ".side-collapsed { --sidebar-w: 64px; }" in wide
    hidden_label = r"\.side-collapsed \.side-label[^{]*\{ position: absolute; width: 1px; height: 1px;"
    assert re.search(hidden_label, wide)
    assert "display: none" not in wide.split(".side-collapsed .side-label")[1].split("}")[0]
    assert "@media (max-width: 960px) { .side-collapse { display: none; } }" in CSS
    assert ".side-foot { display: none" not in CSS
    assert re.search(r"^\.side-tip \{ position: fixed; z-index: var\(--z-toast\);", CSS, re.M)
    assert "pointer-events: none" in CSS[CSS.index(".side-tip {") :].split("}")[0]


def test_the_search_palette_keeps_44px_targets_on_a_phone():
    """#860: the results are rows of 44 px and on a phone the search is a 44 px button."""
    assert re.search(r"^\.search-opt \{[^}]*min-height: 44px;", CSS, re.M)
    phone = CSS[CSS.index(".search-empty {") :]
    assert ".search-btn { width: 44px; min-height: 44px; }" in phone


def test_the_top_bar_has_ghost_icon_buttons_in_the_order_of_continuous_learning():
    """#4053: activity, the language (PT before EN), the theme and the search, as ghost buttons with 16 px
    icons; the search is an icon that opens the window (Ctrl K stays)."""
    base = (STATIC.parent / "templates" / "base.html").read_text(encoding="utf-8")
    tools = base[base.index('<div class="topbar-tools">') : base.index("</header>")]
    order = [tools.index(f'id="{name}"') for name in ("queue-toggle", "theme-toggle", "search-toggle")]
    assert order == sorted(order) and tools.index("lang-switch") < order[1]
    for name in ("queue-toggle", "theme-toggle", "search-toggle"):
        tag = tools[tools.rindex("<button", 0, tools.index(f'id="{name}"')) :].split(">")[0]
        assert "icon-btn topbar-btn" in tag, name
    assert "search-btn-label" not in tools and "search-kbd" not in tools
    assert 'width="20"' not in tools
    ghost = CSS[CSS.index(".topbar-tools .topbar-btn {") :].split("}")[0]
    assert "border-color: transparent; background: transparent;" in ghost


def test_a_phone_has_a_bottom_bar_and_a_top_bar_of_one_line():
    """#4068, as in Continuous Learning: under 768 px a fixed bottom bar of 56 px with the place on screen
    marked, the page and what sits at its foot kept above it; the breadcrumb keeps one crumb and the language
    and the theme move to the menu of the top bar, which is hidden from 768 px."""
    base = (STATIC.parent / "templates" / "base.html").read_text(encoding="utf-8")
    assert 'id="bottombar"' in base and 'id="app-menu"' in base
    assert ".app-menu, .bottombar { display: none; }" in CSS
    phone = CSS[CSS.index("/* the menu of the top bar (shell/app_menu.js)") :]
    phone = phone[: phone.index("\n}\n")]
    assert "--bottombar-h: calc(3.5rem + env(safe-area-inset-bottom, 0px));" in phone
    assert ".app-main { padding-bottom: var(--bottombar-h); }" in phone
    assert re.search(r"\.bottombar \{ position: fixed; bottom: 0;[^}]*display: flex;", phone)
    assert re.search(r"\.bottom-item \{[^}]*min-height: 3\.5rem;", phone)
    assert re.search(r"\.bottom-sheet \.menu-item \{[^}]*min-height: 44px;", phone)
    top = CSS[CSS.index("/* on a phone the top bar is one line (#4068") :]
    top = top[: top.index("\n}\n")]
    assert ".crumbs ol > li:not(.crumb-keep) { display: none; }" in top
    assert ".topbar-tools .lang-switch, .topbar-tools #theme-toggle { display: none; }" in top
    feet = (
        ".jobs-bar { bottom: calc(1rem + var(--bottombar-h)); }",
        ".map-gallery { bottom: var(--bottombar-h); }",
    )
    for foot in feet:
        assert foot in CSS, foot
    assert ".cur-reset" not in CSS


def test_one_blocked_state_in_every_step_that_cannot_start_yet():
    """#868: Training, Pre-annotate and the annotations summary use the same blockedState, and a toast
    never sits beside the result card of a new task. #1432: the CVAT panel keeps the blocked look without a
    title of its own and opens the connection setup in the project (#2302)."""
    for name in ("cv/project/stepper.js", "cv/annotations/preannotate.js", "cv/annotations/annotations.js"):
        assert "blockedState({ title: " in (STATIC / "js" / name).read_text(encoding="utf-8"), name
    external = (STATIC / "js" / "integrations" / "external_cvat.js").read_text(encoding="utf-8")
    assert "class: 'callout blocked-callout'" in external
    assert "openToolSetup('cvat'" in external  # #2302: the connection is set up in the project
    assert "tasks.created" not in (STATIC / "js" / "cv" / "images" / "images.js").read_text(encoding="utf-8")


def test_toasts_stack_above_the_activity_strip_at_the_bottom_right():
    """#868: one stack, bottom right, lifted by the height of the activity strip while it shows."""
    rule = CSS[CSS.index(".toasts { position: fixed;") :]
    rule = rule[: rule.index("}")]
    assert "right: 1rem" in rule and "left:" not in rule
    assert "var(--jobs-h, 0px)" in rule


def test_dialog_footers_put_cancel_first_and_the_primary_on_the_right():
    """#868: every dialog foot reads Cancel, then its primary, on the right; dialogs have 16 px corners."""
    assert re.search(r"^dialog \{[^}]*border-radius: var\(--radius-xl\)", CSS, re.M)
    assert "--radius-xl: 16px" in TOKENS
    assert re.search(r"^\.dialog-body \.form-actions \{[^}]*justify-content: flex-end", CSS, re.M)
    primary = re.compile(r"\b(save|saveBtn|create|createBtn|accept|okBtn|apply)\b|btn primary")
    cancel = re.compile(r"t\('common\.cancel'\)|\bcancelBtn\b|\bcloseBtn\b")
    feet = 0
    for path in sorted((STATIC / "js").rglob("*.js")):
        source = path.read_text(encoding="utf-8")
        for start in [m.end() for m in re.finditer(r"class: 'form-actions' \},", source)]:
            foot = "\n".join(source[start:].split("\n")[:3])
            stop = cancel.search(foot)
            if not stop:
                continue
            feet += 1
            assert not primary.search(foot[: stop.start()]), f"{path.name}: the primary comes before Cancel"
    assert feet >= 12


def test_every_token_is_documented_in_the_visual_system():
    """#869: each token of tokens.css has a row in the Visual system section of docs/DESIGN.md."""
    start = DESIGN.index("## Visual system\n")
    section = DESIGN[start : DESIGN.index("\n## ", start + 5)]
    names = dict.fromkeys(re.findall(r"--([a-z0-9-]+):", re.sub(r"/\*.*?\*/", "", TOKENS, flags=re.S)))
    assert len(names) > 150
    missing = [n for n in names if f"`--{n}`" not in section]
    assert missing == [], "document these tokens in docs/DESIGN.md, Visual system"


def test_the_components_page_draws_with_the_app_code_and_its_classes_exist():
    """docs/design/instrument/index.html shows the components with the app's own CSS and widgets (#869).

    It loads tokens.css and app.css, imports the modules it calls, and every class it writes is a rule of
    app.css.
    """
    page_path = STATIC.parents[3] / "docs" / "design" / "instrument" / "index.html"
    page = page_path.read_text(encoding="utf-8")
    links = re.findall(r'(?:href=|from )["\'](\.\./[^"\']+)["\']', page)
    assert any(link.endswith("static/tokens.css") for link in links)
    assert any(link.endswith("static/app.css") for link in links)
    for link in links:
        assert (page_path.parent / link).resolve().is_file(), link
    own = set(re.findall(r"\.(cp-[a-z-]+)", page))  # the layout of the page itself
    written = set()
    for value in re.findall(r"class(?:=|: )[\"'`]([^\"'`]+)[\"'`]", page):
        written.update(
            name
            for name in value.replace("${", " ").split()
            if re.fullmatch(r"[a-z][a-z0-9_-]*[a-z0-9]", name)
        )
    missing = sorted(name for name in written - own if not re.search(rf"\.{re.escape(name)}(?![\w-])", CSS))
    assert not missing, missing


def test_the_map_has_no_bar_of_its_own_under_it():
    """#1537, #3974: nothing lies over the points of the map; the bar of Curation acts on its selection."""
    assert ".sim-selbar" not in CSS
    assert re.search(r"^\.sim-mapcol \{[^}]*flex-direction: column", CSS, re.M)


def test_cluster_names_wrap_instead_of_being_cut():
    """#1536: a row of the cluster list wraps its badge below the name, and the name is never ellipsised."""
    main = re.search(r"^\.sim-row-main \{[^}]*\}", CSS, re.M).group(0)
    assert "flex-wrap: wrap" in main
    name = re.search(r"^\.sim-row-name \{[^}]*\}", CSS, re.M).group(0)
    assert "text-overflow" not in name and "nowrap" not in name and "overflow-wrap: anywhere" in name


def test_a_table_wrap_clips_its_hidden_text_cells():
    """#1542: a .sr-only header is absolute; without a positioned wrap it widens the page on a phone."""
    wrap = re.search(r"^\.tr-table-wrap \{[^}]*\}", CSS, re.M).group(0)
    assert "position: relative" in wrap and "overflow-x: auto" in wrap


def test_the_runs_table_folds_its_columns_by_the_room_of_its_box():
    """#2730: the script names the columns that fold in ``data-fold``, by the room of the box."""
    script = (STATIC / "js/cv/training/runs_table.js").read_text(encoding="utf-8")
    folded = re.search(r"const FOLDABLE = \[([^\]]*)\]", script).group(1)
    rule = re.search(r"\.rt-table\[data-fold~=\"created\"\][^{]*\{ display: none; \}", CSS, re.S).group(0)
    for col in re.findall(r"'(\w+)'", folded):
        assert f'[data-fold~="{col}"] :is(th, td)[data-col="{col}"]' in rule
    columns = "name|note|created|version|duration"
    assert not re.search(rf"@media[^{{]*\{{ \.rt-table :is\(th, td\):is\(\[data-col=\"({columns})", CSS)


def test_a_disabled_button_of_the_curation_toolbar_is_outlined_not_a_grey_block():
    """#2636, #3973: the toolbar of the one grid of Curation (with the map) has no sunken fill."""
    selector = '.cur-main .toolbar .btn:not(.primary):is(:disabled, [aria-disabled="true"])'
    assert selector in CSS


def test_the_label_check_name_stays_inside_its_cell_on_one_line():
    """At 1024 px the nowrap table cell let the file name run over the label column, and a broken name read
    "train_00023." over "jpg" (#4578): it is one line cut with an ellipsis, in a cell that may shrink."""
    rule = re.search(r"^\.lcs-name \{[^}]*\}", CSS, re.M).group(0)
    assert "min-width: 0" in rule and "max-width" in rule
    name = re.search(r"^\.lcs-file \{[^}]*\}", CSS, re.M).group(0)
    assert "text-overflow: ellipsis" in name and "white-space: nowrap" in name


def test_the_runs_table_columns_shrink_on_a_laptop():
    """At 1024 px the status and result columns kept their widths of a wide screen and cut the row menu."""
    block = re.search(r"@media \(max-width: 1279px\) \{   /\* at 1024 px[^\n]*\n([^}]*\}[^}]*\})", CSS)
    assert block and 'td[data-col="status"]' in block.group(1) and 'td[data-col="best"]' in block.group(1)


def test_media_queries_use_only_the_documented_breakpoints():
    """Every media query width is a breakpoint listed in tokens.css, app.css included (#1603, #1900)."""
    allowed = {"480", "767", "768", "960", "961", "1279", "1280", "1439", "1440", "1679", "1680"}
    static = Path(__file__).resolve().parents[3] / "src/activelabel/web/static"
    found = {
        (path.name, width)
        for path in [static / "app.css", *static.glob("css/*.css")]
        for query in re.findall(r"@media[^{]*", path.read_text(encoding="utf-8"))
        for width in re.findall(r"(?:min|max)-width:\s*(\d+)px", query)
        if width not in allowed
    }
    assert not found


def test_fields_and_secondary_buttons_use_the_control_border():
    """#2060: input, select, textarea, .btn and .icon-btn draw their edge with ``--border-control`` (3:1)."""
    for selector in (r"\.btn", r"\.icon-btn", r"textarea", r"select"):
        rule = re.search(selector + r" \{[^}]*border: 1px solid var\(--border-control\)", CSS)
        assert rule, selector
    hover = (
        r'\.btn:hover:not\(:disabled\):not\(\[aria-disabled="true"\]\) '
        r"\{[^}]*border-color: var\(--border-control-hover\)"
    )
    assert re.search(hover, CSS)


def test_motion_forced_colors_and_the_breadcrumb_at_200_percent_zoom():
    """#2063: no pulse under reduced motion, a focused shape has an outline (box-shadow is dropped in
    forced-colors); the breadcrumb is text and links only (#4051: the project select moved to the sidebar), so
    the top bar keeps one row."""
    pulse = r"prefers-reduced-motion: reduce\) \{ \.tr-badge\.running \.tr-dot \{ animation: none; \}"
    assert re.search(pulse, CSS)
    for shape in ("box", "point", "vertex"):
        assert re.search(rf"\.shape-{shape}:focus-visible \{{[^}}]*outline: 2px solid transparent", CSS), (
            shape
        )
    assert "crumb-switch" not in CSS
    assert "scrollIntoView({ block: 'start', behavior: 'smooth' })" not in JS


def test_the_scroll_shadow_of_a_table_in_a_grey_panel_is_covered_in_the_grey_of_the_panel():
    """#2361: the ends of a scrolling table are covered in the color of the panel, not in white."""
    assert "var(--scroll-cover, var(--bg-surface)) 40%" in CSS
    rule = re.search(r"^table\.dt tr\.dt-detail > td \{([^}]*)\}", CSS, re.M)
    assert rule and "background: var(--bg-surface-2)" in rule.group(1)
    assert "--scroll-cover: var(--bg-surface-2)" in rule.group(1)


def test_card_grids_have_no_card_alone_on_a_row():
    """The charts use explicit columns and an odd last card takes the row: an ``auto-fit`` minimum width
    left one card alone (3 + 1) at some widths. The storage actions are one column in the width of the
    table (#2965). The overview stacks its cards in two columns, each as tall as its own cards, so no
    short card is stretched beside the tall one (#2636)."""
    overview = CSS[CSS.index(".ov-cards { display: grid;") :]
    assert "align-items: start" in overview.split("\n", 1)[0]
    columns = (
        ".ov-cards:has(> .ov-col-main + .ov-col) { grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); }"
    )
    assert columns in overview
    storage = CSS[CSS.index(".storage-actions {") :]
    assert "auto-fit" not in storage.split("\n", 1)[0]
    assert "grid-template-columns: minmax(0, 1fr)" in storage.split("\n", 1)[0]
    assert "max-width: 32rem" in storage.split("\n", 1)[0]  # the width of .storage-box, the table above it
    charts = CSS[CSS.index(".tr-charts { display: grid;") :]
    assert "auto-fit" not in charts.split("\n", 1)[0]
    assert ".tr-charts > :last-child:nth-child(odd) { grid-column: 1 / -1; }" in charts


def test_run_detail_is_wide_enough_to_read_its_charts():
    """The detail of a run goes beside the list only from 1680 px, as the CL's run card; in a narrow panel its
    charts stack so none is narrower than about 330 px, and the interval of a figure is small as in Results
    (#4622)."""
    assert "@media (min-width: 1680px) {\n  .tr-runs-body.has-detail" in CSS
    assert "@container tr-detail (max-width: 1000px)" in CSS
    assert "@container tr-detail (max-width: 760px)" in CSS
    assert ".tr-sum-tile .ci-range, .tr-sum-tile .ci-n { display: inline-block;" in CSS


def test_distribution_charts_do_not_leave_one_alone_in_two_columns():
    """The distribution charts take two columns on a mid-width screen, the odd last one on a full row."""
    rule = CSS[CSS.index(".dist-grid {") :].split("\n", 2)[1]
    assert "max-width: 1279px" in rule
    assert ".dist-grid > :last-child:nth-child(odd) { grid-column: 1 / -1; }" in rule


def test_the_lists_of_the_new_training_dialog_have_no_scroll_of_their_own():
    """#3178: the models to compare and the drawn combinations grow the dialog, which scrolls once."""
    for selector in (r"\.tr-cmp-rows", r"\.tr-drawn-list"):
        rule = re.search(rf"^{selector} \{{[^}}]*\}}", CSS, re.M).group(0)
        assert "overflow-y" not in rule and "max-height" not in rule


def test_the_map_and_the_bar_under_it_fit_the_window_height_from_a_small_laptop_up():
    """#3762, #3986: the square map is limited to the window height; from 1280 px the lists sit beside it."""
    assert (
        "--map-room: calc(100vh - 9rem)" in CSS
        and "19rem" not in CSS.split(".sim-stage")[1].split(".sim-map {")[0]
    )
    assert re.search(r"\.sim-stage \.sim-mapbox \{ max-height: var\(--map-room\)", CSS)
    assert "@media (min-width: 1280px) and (max-width: 1439px)" in CSS and "@media (max-width: 1279px)" in CSS


def test_a_chosen_segment_chip_or_toggle_has_one_look_and_keeps_its_weight():
    """#4159, as in Continuous Learning: segments, chips and toggles each showed "chosen" another way, often
    on the same screen (a gray heavier segment, a blue chip, a raised tab)."""
    css = (STATIC / "css" / "components.css").read_text(encoding="utf-8")
    segment = css[css.index('.seg-opt:has(input:checked), .tab[aria-pressed="true"]') :].split("}")[0]
    chip = css[css.index(".chip-btn.active, .chip-btn.active:hover") :].split("}")[0]
    toggle = css[css.index('.btn[aria-pressed="true"] {') :].split("}")[0]
    for rule in (segment, chip, toggle):
        assert "background: var(--accent-soft);" in rule and "color: var(--accent-text);" in rule
        assert "font-weight" not in rule
    assert "box-shadow: inset 0 0 0 1px var(--accent);" in segment
    assert "border-color: var(--accent);" in chip and "border-color: var(--accent);" in toggle
    for control in (
        ".lang-switch a[aria-current]",
        '.pl-view .seg-btn[aria-pressed="true"]',
        ".annot-chip.is-on",
    ):
        assert control in css
    # no other file draws a chosen state of its own for these controls
    old_rules = (
        ".seg-opt:has(input:checked) {",
        '.seg-btn[aria-pressed="true"] {',
        ".tab.active {",
        "#lcs-kept[aria-pressed",
        ".lang-switch a[aria-current] {",
        "--bg-pressed); color: var(--text-primary); font-weight",
    )
    for name in ("sync.css", "projects.css", "curation.css", "shell.css", "annotator.css"):
        other = (STATIC / "css" / name).read_text(encoding="utf-8")
        for old in old_rules:
            assert old not in other, (name, old)
    annotator = (STATIC / "css" / "annotator.css").read_text(encoding="utf-8")
    assert ".annot-chip.is-on { position: relative; }" in annotator
    assert ".set-choice[aria-pressed" not in (STATIC / "app.css").read_text(encoding="utf-8")
