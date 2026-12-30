"""The color roles of ``tokens.css`` meet WCAG AA contrast in the light and the dark theme.

Every color role is written as ``--name: light-dark(<light>, <dark>);`` (or a plain ``var()`` of another
token) and the values are primitives (``--gray-900``), ``#rrggbb`` or ``rgba()``. The test resolves them for
each theme, lays a translucent color over what it is drawn on (soft backgrounds over the card) and checks the
pairs the interface really draws: text on the page, on cards and on soft backgrounds, the accent, the status
colors, the focus ring, the disabled state and the task type colors. 4.5:1 is the AA minimum for normal
text, 3:1 for focus rings, icons, fills and other UI parts. The task colors are also kept apart.
"""

import itertools
import math
import re
from pathlib import Path

import pytest
from frontend import css_source

STATIC = Path(__file__).resolve().parents[3] / "src" / "activelabel" / "web" / "static"
TOKENS_CSS = (STATIC / "tokens.css").read_text(encoding="utf-8")
CSS = css_source()
DECLARATION = re.compile(r"--([\w-]+):\s*([^;]+);")
TOKENS = dict(DECLARATION.findall(re.sub(r"/\*.*?\*/", "", TOKENS_CSS, flags=re.S)))
THEMES = (0, 1)  # index into (light, dark)
TASK_TYPES = ("classification", "detection", "segmentation", "semantic", "keypoints", "regression")
STATUS = ("success", "warning", "danger")
Rgba = tuple[float, float, float, float]


def _split(args: str) -> tuple[str, str]:
    """The two arguments of ``light-dark()``, split at the comma that is not inside parentheses.

    Args:
        args: the text between the parentheses of ``light-dark(...)``.

    Returns:
        The light and the dark value, stripped.

    Raises:
        ValueError: there is no top-level comma.
    """
    depth = 0
    for at, char in enumerate(args):
        depth += {"(": 1, ")": -1}.get(char, 0)
        if char == "," and depth == 0:
            return args[:at].strip(), args[at + 1 :].strip()
    raise ValueError(f"light-dark() needs two values: {args}")


def _colour(value: str, theme: int) -> Rgba:
    """Resolves a token value to a color for one theme.

    Args:
        value: a ``#rrggbb``, ``rgba()``, ``var(--token)`` or ``light-dark()`` value.
        theme: 0 for light, 1 for dark.

    Returns:
        The color as (red, green, blue) from 0 to 255 and alpha from 0 to 1.

    Raises:
        ValueError: the value is not one of these forms.
    """
    value = value.strip()
    if value.startswith("light-dark("):
        return _colour(_split(value[len("light-dark(") : -1])[theme], theme)
    if value.startswith("var(--"):
        return _colour(TOKENS[value[len("var(--") : -1]], theme)
    if value.startswith("#") and len(value) == 7:
        return (int(value[1:3], 16), int(value[3:5], 16), int(value[5:7], 16), 1.0)
    if value.startswith("rgba("):
        red, green, blue, alpha = (float(part) for part in value[len("rgba(") : -1].split(","))
        return (red, green, blue, alpha)
    raise ValueError(f"not a colour value: {value}")


def _over(top: Rgba, base: Rgba) -> Rgba:
    """``top`` drawn over an opaque ``base`` (alpha compositing).

    Args:
        top: the color on top, maybe translucent.
        base: the opaque color under it.

    Returns:
        The opaque color that is seen.
    """
    alpha = top[3]
    red, green, blue = (top[i] * alpha + base[i] * (1 - alpha) for i in range(3))
    return (red, green, blue, 1.0)


def _mix(colour: Rgba, base: Rgba, share: float) -> Rgba:
    """``color-mix(in srgb, colour share, base)`` as the browser computes it.

    Args:
        colour: the mixed-in color.
        base: the base color.
        share: the share of ``colour``, from 0 to 1.

    Returns:
        The mixed color.
    """
    red, green, blue = (round(colour[i] * share + base[i] * (1 - share)) for i in range(3))
    return (red, green, blue, 1.0)


def _token(name: str, theme: int, on: str = "bg-surface") -> Rgba:
    """The opaque color of a token as it is seen on another one.

    Args:
        name: the token name without ``--``; ``task-soft:<type>`` is the 12% tint of a task type on a card
            (``--task-soft`` in ``app.css``).
        theme: 0 for light, 1 for dark.
        on: the token it is drawn on (a translucent color is laid over it).

    Returns:
        The color as an opaque (red, green, blue, 1).
    """
    surface = _colour(TOKENS["bg-surface"], theme)
    if name.startswith("task-soft:"):
        return _mix(_colour(TOKENS[f"type-{name.split(':')[1]}"], theme), surface, 0.12)
    base = surface if on == name else _token(on, theme)
    return _over(_colour(TOKENS[name], theme), base)


def _luminance(colour: Rgba) -> float:
    """Relative luminance of an opaque color (WCAG 2.x).

    Args:
        colour: the color as (red, green, blue, alpha).

    Returns:
        The relative luminance, from 0 (black) to 1 (white).
    """
    channels = [c / 255 for c in colour[:3]]
    linear = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def _ratio(first: Rgba, second: Rgba) -> float:
    """WCAG contrast ratio between two opaque colors.

    Args:
        first: one color.
        second: the other color.

    Returns:
        The contrast ratio, from 1 to 21.
    """
    high, low = sorted((_luminance(first), _luminance(second)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def _pairs() -> list[tuple[str, str, float]]:
    """The (foreground, background, minimum ratio) token pairs the interface draws.

    Returns:
        One tuple per pair, with token names without the leading ``--``.
    """
    pages = ("bg-canvas", "bg-surface", "bg-surface-2", "bg-sunken")
    pairs = [(fg, bg, 4.5) for fg in ("text-primary", "text-secondary") for bg in pages]
    # units, hints and axis values sit on every ground (#2759)
    pairs += [("text-tertiary", bg, 4.5) for bg in (*pages, "accent-soft")]
    pairs += [
        ("text-on-accent", "accent", 4.5),  # primary button, current step number, active chip
        ("text-on-accent", "accent-hover", 4.5),
        ("accent-text", "bg-canvas", 4.5),  # links, group titles, outlined accents
        ("accent-text", "bg-surface", 4.5),
        ("accent-text", "accent-soft", 4.5),
        ("text-primary", "accent-soft", 4.5),  # a selected row or card
        ("text-secondary", "accent-soft", 4.5),
        ("accent", "bg-surface", 3.0),  # fills, the current step line, selected borders
        ("border-focus", "bg-canvas", 3.0),
        ("border-focus", "bg-surface", 3.0),
        ("border-control", "bg-canvas", 3.0),  # #2060: the edge of a field, a select and a secondary button
        ("border-control", "bg-surface", 3.0),
        ("border-control", "bg-surface-2", 3.0),
        ("border-control", "bg-sunken", 3.0),
        ("border-control-hover", "bg-surface-2", 3.0),
        ("text-disabled", "bg-sunken", 3.0),  # #840: a disabled control stays legible
        ("text-disabled", "bg-surface", 3.0),
        ("danger", "bg-surface", 4.5),  # the error line under a field (pages/new.js)
        ("shell-text", "shell-bg", 4.5),  # the side menu
        ("shell-text-muted", "shell-bg", 4.5),  # its group titles and step counts
        ("shell-active-text", "shell-active", 4.5),  # the current item (#4050)
        ("shell-text", "shell-active", 4.5),  # the count of the current step
        ("text-primary", "bg-pressed", 4.5),  # the chosen segment, a neutral badge (#4069)
        ("text-secondary", "bg-pressed", 4.5),  # the count of a chip
    ]
    # the icons and the 2 px mark of the sidebar, in the colour of their part, on it and on its current row
    parts = ("overview", "data", "label", "models", "neutral")
    pairs += [(f"nav-{part}", bg, 3.0) for part in parts for bg in ("shell-bg", "shell-active")]
    for status in STATUS:
        pairs += [
            (f"{status}-text", "bg-surface", 4.5),
            (f"{status}-text", f"{status}-soft", 4.5),
            ("text-primary", f"{status}-soft", 4.5),
        ]
    for task in TASK_TYPES:
        pairs += [
            (f"type-{task}", "bg-surface", 3.0),  # the icon of the type badge and of the picker card
            ("text-primary", f"task-soft:{task}", 4.5),  # the name on the badge, a selected picker card
            ("text-secondary", f"task-soft:{task}", 4.5),
        ]
    return pairs


def test_every_checked_token_is_defined():
    needed = {name for fg, bg, _ in _pairs() for name in (fg, bg) if not name.startswith("task-soft:")}
    assert not needed - TOKENS.keys(), f"missing tokens: {sorted(needed - TOKENS.keys())}"


def test_colour_roles_set_both_themes():
    """A color role with a raw value is light-dark(), so the theme switch reaches every one (the shell's
    text and border, and the sides of a pose on a photo, are the same in both themes)."""
    roles = TOKENS_CSS[TOKENS_CSS.index("=== semantic roles") :]
    for name, value in DECLARATION.findall(re.sub(r"/\*.*?\*/", "", roles, flags=re.S)):
        if name in ("shell-text", "shell-border", "kp-left", "kp-right") or not re.search(r"#|rgba\(", value):
            continue
        assert value.startswith("light-dark(") or value.startswith("0 "), name  # "0 " starts a shadow


@pytest.mark.parametrize(("fg", "bg", "minimum"), _pairs())
@pytest.mark.parametrize("theme", THEMES, ids=("light", "dark"))
def test_token_pairs_meet_wcag_aa(fg: str, bg: str, minimum: float, theme: int):
    back = _token(bg, theme)
    front = _token(fg, theme) if fg.startswith("task-soft:") else _over(_colour(TOKENS[fg], theme), back)
    ratio = _ratio(front, back)
    assert ratio >= minimum, f"--{fg} on --{bg} is {ratio:.2f}:1 (needs {minimum}:1)"


PART_SERIES = {"train": 1, "val": 3, "test": 4, "fold-2": 7, "fold-3": 5, "fold-4": 2, "fold-5": 6}


@pytest.mark.parametrize("theme", THEMES, ids=("light", "dark"))
def test_data_series_parts_stay_apart(theme: int):
    """#335, #867: each part of a data split has a series color (train, validation, test and the folds) that
    stands out from the card at 2:1 and stays a CIELAB distance of 20 or more from every other part's. Every
    segment also has its written label, so 2:1 is enough here
    (WCAG 1.4.11: the bar is not the only carrier)."""
    for part, n in PART_SERIES.items():
        assert re.search(
            r"\.ds-" + re.escape(part) + r"\b[^{]*\{[^}]*var\(--series-" + str(n) + r"\)", CSS
        ), part
    surface = _token("bg-surface", theme)
    colours = {part: _token(f"series-{n}", theme) for part, n in PART_SERIES.items()}
    for part, colour in colours.items():
        assert _ratio(colour, surface) >= 2.0, f"{part} is {_ratio(colour, surface):.2f}:1 on the card"
    for (one, a), (other, b) in itertools.combinations(colours.items(), 2):
        assert math.dist(_lab(a), _lab(b)) >= 20, f"{one} and {other} are too close"


def test_data_series_and_best_values_do_not_use_status_colours():
    for rule in (
        ".ds-val",
        ".ds-test",
        ".tr-line.s2",
        ".tr-best",
        ".md-table td.best",
        ".tr-rank tr.best th",
    ):
        body = re.search(re.escape(rule) + r"[^{]*\{([^}]*)\}", CSS)
        assert body and not re.search(r"--(success|warning|danger)", body.group(1)), rule


def _lab(colour: Rgba) -> tuple[float, float, float]:
    """CIELAB coordinates of an opaque color (sRGB, D65 white).

    Args:
        colour: the color as (red, green, blue, alpha).

    Returns:
        The (L*, a*, b*) coordinates.
    """
    channels = [c / 255 for c in colour[:3]]
    r, g, b = (c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in channels)
    xyz = (
        (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047,
        0.2126 * r + 0.7152 * g + 0.0722 * b,
        (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883,
    )
    fx, fy, fz = (v ** (1 / 3) if v > 0.008856 else 7.787 * v + 16 / 116 for v in xyz)
    return 116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)


def _hue(colour: Rgba) -> float:
    """CIELAB hue angle of an opaque color, in degrees from 0 to 360.

    Args:
        colour: the color as (red, green, blue, alpha).

    Returns:
        The hue angle of its (a*, b*) coordinates.
    """
    _, a, b = _lab(colour)
    return math.degrees(math.atan2(b, a)) % 360


@pytest.mark.parametrize(("first", "second"), list(itertools.combinations(TASK_TYPES, 2)))
@pytest.mark.parametrize("theme", THEMES, ids=("light", "dark"))
def test_task_colours_stay_apart(first: str, second: str, theme: int):
    """#621: a CIELAB distance of 20 or more between two task types and hue angles 24 degrees or more apart
    (blue detection and violet classification are the closest pair). The color is never the only carrier:
    the type badge has the icon and the name."""
    one, other = _token(f"type-{first}", theme), _token(f"type-{second}", theme)
    distance = math.dist(_lab(one), _lab(other))
    gap = abs(_hue(one) - _hue(other))
    gap = min(gap, 360 - gap)
    assert distance >= 20, f"--type-{first} and --type-{second} are only {distance:.1f} apart"
    assert gap >= 24, f"--type-{first} and --type-{second} are only {gap:.0f} degrees of hue apart"
