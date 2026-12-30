"""Rules the interface's JavaScript keeps, read from its declarations and blocks (#2093).

Each rule ties the interface to something outside it (the server's messages, limits, parameters) or keeps
one way of doing a thing; ``tests/helpers/js_parse.py`` reads the structure, so moving code between files or
rewording a comment does not break them.
"""

from __future__ import annotations

import re
from pathlib import Path

from js_parse import block_after, code_only, function_body, modules, number_constant, object_keys

from activelabel.curation.similarity import drawn_groups
from activelabel.datasets import store as datasets_store
from activelabel.training.runs import store as runs_store
from activelabel.web.api.model import models as models_api
from activelabel.workspace import projects, tasks_store

SRC = Path(__file__).resolve().parents[2] / "src" / "activelabel"
CODE = {name: code_only(text) for name, text in modules().items()}


def test_the_page_does_not_patch_the_dom():
    """Optional children are skipped by ``fill``/``add``/``el``; ``Element.prototype`` stays as it is and only
    ``fill`` replaces the children of a node."""
    patched = [name for name, code in CODE.items() if "Element.prototype" in code]
    assert patched == []
    replacing = []
    for name, code in CODE.items():
        text = code
        if "const fill =" in text:
            body = function_body(text, "fill")
            text = text.replace(body, "")
        if ".replaceChildren(" in text:
            replacing.append(name)
    assert replacing == []


def test_every_dialog_opens_through_the_one_pattern():
    """Dialogs get the same head (title and X) when they open: only ``openModal`` shows a ``dlg``.

    The lightbox, the new-task dialog and the search palette (a field with no head) are the others."""
    opened = [m for code in CODE.values() for m in re.findall(r"(\w+)\.showModal\(\)", code)]
    assert set(opened) <= {"dlg", "lightbox", "newDlg", "palette"}
    assert opened.count("dlg") == 1


def test_progress_message_shapes_match_what_the_server_writes():
    """Messages with a tool name are matched by shape in the page; each one the server writes must match."""
    table = modules()["integrations/tools.js"]
    shapes = [re.compile(p) for p in re.findall(r"\[/(\^[^/]+\$)/, 'jobmsg\.\w+'\]", table)]
    assert len(shapes) == 5
    # the port being tried is a message of its own
    port = re.search(r"const port = /(\^[^/]+\$)/\.exec\(m\)", table)
    assert port
    shapes.append(re.compile(port.group(1)))
    written: set[str] = set()
    for path in SRC.rglob("*.py"):
        written |= {
            m.replace("{port}", "8080")
            .replace("{tool}", "cvat")
            .replace("{body.tool}", "cvat")
            .replace("{session['tool']}", "cvat")
            for m in re.findall(
                r'progress\.update\((?:[^"\n]*?, )?message=f"([^"]+)"', path.read_text("utf-8")
            )
        }
    assert {"Reading cvat", "Writing to cvat", "Sending to cvat", "Reading annotations from cvat"} <= written
    for message in sorted(written):
        assert any(s.match(message) for s in shapes), message


def test_every_error_param_the_page_names_is_a_param_the_server_sends():
    """The ``ERROR_PARAMS`` table and what main.js adds with ``nameErrorParams`` only name params that some
    error really carries."""
    named = object_keys(modules()["shell/api.js"], "const ERROR_PARAMS =")
    named |= object_keys(modules()["main.js"], "nameErrorParams(")
    assert {"runs", "file", "task", "tool", "status"} <= named
    sent: set[str] = set()
    for path in SRC.rglob("*.py"):
        text = path.read_text("utf-8")
        sent |= set(re.findall(r"\b(\w+)=", text))  # params=dict(name=...) and keyword arguments
        for params in re.findall(r"params=\{([^}]*)\}", text):  # params={"name": ...}
            sent |= set(re.findall(r"[\"'](\w+)[\"']\s*:", params))
    assert named <= sent, named - sent


def test_the_devices_have_one_shared_namer():
    """The training dialog and the pre-annotate tab name a device with the same ``deviceName`` (#553)."""
    declared = [
        name
        for name, code in CODE.items()
        for _ in re.findall(r"^\s*(?:export\s+)?(?:const|let|var|function)\s+deviceName\b", code, re.M)
    ]
    assert len(declared) == 1, declared


def test_the_status_of_a_job_is_read_only_by_the_shared_helpers():
    """Whether a job is going, over or stopped is asked of ``shell/job_status.js`` (#3753), so a new status is
    added in one place: no other module lists ``queued`` and ``running``, or ``failed`` and ``cancelled``."""
    either = r"'(?:{0})'\s*(?:\|\||&&|,)\s*(?:[\w.]+\s*[!=]==\s*)?'(?:{0})'"
    going = re.compile(either.format("queued|running"))
    stopped = re.compile(either.format("failed|cancelled"))
    listing = re.compile(r"'done',\s*'failed',\s*'cancelled'")
    found = [
        name
        for name, text in modules().items()
        if name != "shell/job_status.js" and any(rule.search(text) for rule in (going, stopped, listing))
    ]
    assert found == []


def test_numbers_dates_and_run_names_use_the_shared_helpers():
    """Number formats live in ``shell/i18n.js`` (#548); versions and models show the time; runs are ``#n``."""
    for name, code in CODE.items():
        if name.startswith("cv/"):
            assert not re.search(r"maximumFractionDigits\s*:\s*[34]\b", code), name
    for name in ("cv/training/training.js", "cv/models/models.js"):
        assert "fmtDate(" not in CODE[name], name
    assert re.search(r"export const runName\b", CODE["shell/i18n.js"])


def test_the_limits_the_page_puts_on_a_text_are_the_ones_the_server_enforces():
    """A field's ``maxlength`` is the server's limit: a longer text would be refused after typing it."""
    js = modules()
    pairs = [
        (js["shell/name_limit.js"], "NAME_MAX", projects.MAX_NAME),
        (js["shell/name_limit.js"], "NAME_MAX", tasks_store.MAX_NAME),
        (js["cv/map/map_draw.js"], "NAME_MAX", drawn_groups.MAX_NAME),
        (js["cv/common/limits.js"], "MAX_VERSION_NOTE", datasets_store.MAX_NOTE),
        (js["cv/common/limits.js"], "MAX_RUN_NAME", runs_store.MAX_NAME),
        (js["cv/common/limits.js"], "MAX_MODEL_NOTE", models_api.MAX_NOTE),
    ]
    for text, name, server in pairs:
        assert number_constant(text, name) == server, name


def test_the_helpers_read_blocks_by_their_braces_and_skip_comments_and_strings():
    """The parser: a name in a comment or a string is not code, and a block ends at its brace."""
    code = code_only(
        "// Element.prototype\nconst a = 'Element.prototype'; /* x */ function f() { if (1) { y; } }\n"
    )
    assert "Element.prototype" not in code
    assert function_body(code, "f").count("{") == 2
    assert block_after(code, 0).startswith("{")
