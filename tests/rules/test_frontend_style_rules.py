"""Style rules the interface keeps, read from the parsed style files (declarations, not their spelling).

Each rule is a design decision that a refactor of the CSS must not undo silently: long text wraps or is cut
inside its box, a select looks like the other fields, a dialog's buttons stay in view. Moved from
``test_frontend_contract`` (#2093); a style that is only a class name needs no test.
"""

from __future__ import annotations

from frontend import css_source, css_value

CSS = css_source()
PHONE = "(max-width: 480px)"

# (selector, property, expected value, media): one row per rule
RULES = [
    ("select", "border", "1px solid var(--border-control)", ""),
    ("select", "background", "var(--bg-surface)", ""),
    (".job", "overflow-wrap", "anywhere", ""),
    (".stepper", "position", "relative", ""),
    (".stepper", "flex-direction", "column", ""),
    (".step.current .step-metric", "color", "var(--shell-text)", ""),
    (".step-title", "text-overflow", "ellipsis", ""),
    ("h1", "font-size", "24px", ""),  # the title of every page, the project's included (#2265)
    (".dialog-body .form-actions", "position", "sticky", ""),
    (".import-job", "max-width", "none", ""),
    (".result-facts > div", "display", "block", ""),
    (".result-facts dd", "text-align", "left", ""),
    (".task-title", "text-overflow", "ellipsis", ""),
    (".sync-dir", "min-width", "0", ""),
    (".sync-dir", "overflow-wrap", "anywhere", ""),
    (".dir-sub", "grid-template-columns", "minmax(0, 1fr)", ""),
    (".ds-empty p", "text-wrap", "balance", ""),
    (".tr-table-wrap.dt-wrap", "overflow-y", "auto", ""),  # rows past the 70vh box stay reachable
    (".dt-wrap:has(.tasks-table)", "max-height", "none", ""),  # a page of 50 tasks scrolls with the page
]


def test_the_style_rules_of_the_interface_keep_their_declarations():
    wrong = {
        f"{selector} {prop}{' @' + media if media else ''}": css_value(CSS, selector, prop, media)
        for selector, prop, expected, media in RULES
        if css_value(CSS, selector, prop, media) != expected
    }
    assert wrong == {}, "style rules changed: these now declare another value (or none)"


def test_the_step_number_is_sans_with_tabular_digits_and_the_review_table_shrinks_on_a_phone():
    assert "var(--font-sans)" in (css_value(CSS, ".step-metric", "font") or "")
    for cell in (".diff-table th", ".diff-table td"):
        assert css_value(CSS, cell, "padding", PHONE), cell
    assert css_value(CSS, '.step-tabs[data-more~="end"]', "mask-image"), "the tab bar fades where it scrolls"
