"""The images the label check puts under suspicion, as a list to review (#1742).

A row of the check is suspicious when its mistakenness reaches :data:`SUSPICIOUS_MISTAKENNESS`, when it is
flagged by confident learning (``issue``), or when an object looks missing or without a counterpart. The list
shows each one with its labels now, the class the check suggests and its score, the highest score first. A row
leaves the list when its labels already hold the suggestion (it was accepted) or when its labels were kept
(``kept`` in ``mistakenness.json``, emptied by the next check); the kept rows can be listed apart, to put them
back on the list.

Without a model, the analysis of the images finds pairs that are almost the same picture with different
reviewed classes (``label_conflicts`` in ``curation.json``, #3633): both images of such a pair are on the
list, each with the class of the other as its suggestion, until their classes agree or one is kept. These
rows have no score (``None``): every level of the list keeps them, and they come first.
"""

from __future__ import annotations

from collections.abc import Collection, Iterable, Mapping
from pathlib import Path
from typing import Any

from activelabel.curation.label_check import job as label_check_job
from activelabel.images.curation_record import load_label_conflicts
from activelabel.images.manifest import Manifest
from activelabel.labels.model import load_annotations_readonly

#: A mistakenness (0..1) from which the label of an image looks wrong.
SUSPICIOUS_MISTAKENNESS = 0.5
#: Rows per page of the list.
PAGE_SIZE = 50
#: The most rows one page may ask for.
MAX_PAGE = 200
#: Below this probability a suggested class is a guess, not a suggestion: the row keeps no suggestion (#2305).
MIN_SUGGESTION = 0.2
#: "Accept all" takes only suggestions at least this likely: the model gives the suggested class more than
#: all the other classes together. A weak model's guesses (31-49 % with 4 classes) are accepted one by one.
ACCEPT_CONFIDENCE = 0.5
#: The lowest scores the list can start from (0 shows every row).
LEVELS = (0.0, 0.6, 0.7, 0.8, 0.9, 0.95)
#: The reason of a row of a near-duplicate pair with different classes (#3633).
DUPLICATE = "duplicate"


def reaches(row: Mapping[str, Any], level: float) -> bool:
    """Whether a row is kept from a lowest score: a row without a score (a near-duplicate pair) always is.

    Args:
        row: A row of :func:`open_rows`.
        level: The lowest score.

    Returns:
        True when the row has no score or its score reaches the level.
    """
    return row["score"] is None or float(row["score"]) >= level


def is_suspect(row: Any) -> bool:
    """Whether a row of the label check puts its image under suspicion.

    Args:
        row: The row of one image in ``mistakenness.json`` (older checks have only ``mistakenness``,
            ``missing`` and ``spurious``).

    Returns:
        True for a mistakenness of at least the threshold, an issue, or a missing or spurious object.
    """
    if not isinstance(row, dict):
        return False
    return bool(
        (row.get("mistakenness") or 0) >= SUSPICIOUS_MISTAKENNESS
        or row.get("issue")
        or (row.get("missing") or 0) > 0
        or (row.get("spurious") or 0) > 0
    )


def reasons(row: dict[str, Any]) -> list[str]:
    """Why a row of the label check is under suspicion, the strongest signal first.

    Args:
        row: The row of one image in ``mistakenness.json``.

    Returns:
        Some of ``score`` (a mistakenness of at least :data:`SUSPICIOUS_MISTAKENNESS`), ``issue`` (flagged by
        confident learning), ``missing`` and ``spurious`` (objects).
    """
    found = {
        "score": (row.get("mistakenness") or 0) >= SUSPICIOUS_MISTAKENNESS,
        "issue": bool(row.get("issue")),
        "missing": (row.get("missing") or 0) > 0,
        "spurious": (row.get("spurious") or 0) > 0,
    }
    return [name for name, on in found.items() if on]


def acceptable(row: Mapping[str, Any]) -> bool:
    """Whether "Accept all" takes the suggestion of a row: one at least :data:`ACCEPT_CONFIDENCE` likely.

    Args:
        row: A row of :func:`open_rows`.

    Returns:
        True for such a suggestion (a row of an older check, without a probability, is accepted one by one).
    """
    return bool(row["suggested"]) and float(row["confidence"] or 0) >= ACCEPT_CONFIDENCE


def open_rows(
    scores: Mapping[str, Any], labels: Mapping[str, list[str]], kept: Iterable[str], only_kept: bool = False
) -> list[dict[str, Any]]:
    """The suspicious rows still to review (or the ones whose labels were kept), the highest score first.

    Args:
        scores: Image id to its row of the check.
        labels: Image id to its classes now (an image left out is no longer in the project).
        kept: The images whose labels were kept.
        only_kept: Give the kept rows instead of the ones to review.

    Returns:
        ``{id, labels, suggested, confidence, own, score, missing, spurious, reasons}`` per row
        (:func:`reasons`), sorted by score (then id); ``own`` is the probability of the labeled class (None in
        an older check or without one);
        ``confidence`` is the probability of the suggestion (``None`` without one or in an older check); a
        suggestion less likely than :data:`MIN_SUGGESTION` is left out.
    """
    done = set(kept)
    rows: list[dict[str, Any]] = []
    for image_id, row in scores.items():
        if (image_id in done) != only_kept or image_id not in labels or not is_suspect(row):
            continue
        suggested = row.get("suggested")
        if suggested and suggested in labels[image_id]:
            continue  # the suggestion was accepted
        confidence = row.get("confidence") if suggested else None
        if confidence is not None and float(confidence) < MIN_SUGGESTION:
            suggested, confidence = None, None
        rows.append(
            {
                "id": image_id,
                "labels": list(labels[image_id]),
                "suggested": suggested or None,
                "confidence": confidence,
                "own": row.get("own"),
                "score": float(row.get("mistakenness") or 0),
                "missing": int(row.get("missing") or 0),
                "spurious": int(row.get("spurious") or 0),
                "reasons": reasons(row),
            }
        )
    rows.sort(key=_order)
    return rows


def _order(row: Mapping[str, Any]) -> tuple[float, str]:
    """The place of a row in the list: the rows without a score first, then the highest score.

    Args:
        row: A row of :func:`open_rows`.

    Returns:
        A key that sorts the rows.
    """
    return (-2.0 if row["score"] is None else -float(row["score"]), str(row["id"]))


def conflict_rows(
    conflicts: Mapping[str, str],
    labels: Mapping[str, list[str]],
    kept: Iterable[str],
    only_kept: bool = False,
) -> list[dict[str, Any]]:
    """The rows of the near-duplicate pairs whose classes still differ (#3633), both images of each pair.

    Args:
        conflicts: Image id to the id of the image it repeats (:func:`load_label_conflicts`).
        labels: Image id to its classes now (an image left out is no longer in the project).
        kept: The images whose labels were kept.
        only_kept: Give the kept rows instead of the ones to review.

    Returns:
        Rows as :func:`open_rows` gives them, with ``score`` None, the reason :data:`DUPLICATE`, the other
        image of the pair (``pair``) and its classes (``pair_labels``); the class of the other image is the
        suggestion when it has one class. An image in two pairs has one row.
    """
    done = set(kept)
    rows: dict[str, dict[str, Any]] = {}
    for one, other in conflicts.items():
        for me, them in ((one, other), (other, one)):
            if me in rows or (me in done) != only_kept or me not in labels or them not in labels:
                continue
            mine, theirs = set(labels[me]), set(labels[them])
            if not mine or not theirs or mine == theirs:
                continue
            rows[me] = {
                "id": me,
                "labels": list(labels[me]),
                "suggested": next(iter(theirs)) if len(theirs) == 1 else None,
                "confidence": None,
                "own": None,
                "score": None,
                "missing": 0,
                "spurious": 0,
                "reasons": [DUPLICATE],
                "pair": them,
                "pair_labels": sorted(theirs),
            }
    return list(rows.values())


def merged(found: list[dict[str, Any]], pairs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The rows of the check and of the near-duplicate pairs in one list, one row per image.

    Args:
        found: Rows of the check (:func:`open_rows`).
        pairs: Rows of the pairs (:func:`conflict_rows`).

    Returns:
        The rows, sorted as :func:`open_rows` sorts them: an image in both keeps the row of the check, with
        the pair and the reason :data:`DUPLICATE` added.
    """
    by_id = {r["id"]: r for r in found}
    rows = list(found)
    for row in pairs:
        same = by_id.get(row["id"])
        if same is None:
            rows.append(row)
        else:
            same.update(
                pair=row["pair"], pair_labels=row["pair_labels"], reasons=[*same["reasons"], DUPLICATE]
            )
    rows.sort(key=_order)
    return rows


def pending(
    project_dir: Path, manifest: Manifest, members: Collection[str] | None = None, only_kept: bool = False
) -> list[dict[str, Any]] | None:
    """The suspicious rows of the last check still to review (or kept), among the active images.

    Args:
        project_dir: Folder of the project.
        manifest: Images of the project.
        members: Only these images (a task's, #2422); every active image when None.
        only_kept: Give the rows whose labels were kept instead of the ones to review.

    Returns:
        The rows of the check (:func:`open_rows`) and of the near-duplicate pairs with different classes
        (:func:`conflict_rows`), or None when no check was ever run and the analysis found no such pair.
    """
    data = label_check_job.saved(project_dir)
    scores = data["scores"]
    conflicts = load_label_conflicts(project_dir)
    if not scores and not conflicts:
        return None
    annotations = load_annotations_readonly(project_dir)
    given = annotations.images if annotations is not None else {}
    labels = {
        r.id: [lb.label for lb in given.get(r.id, [])]
        for r in manifest.active()
        if members is None or r.id in members
    }
    pairs = conflict_rows(conflicts, labels, data["kept"], only_kept)
    if not scores and not pairs:
        return None
    return merged(open_rows(scores, labels, data["kept"], only_kept), pairs)


def first_level(counts: Mapping[float, int]) -> float:
    """The level the list starts from: the lowest that keeps one page of rows or fewer (#2305).

    Args:
        counts: Each level of :data:`LEVELS` to how many rows reach it.

    Returns:
        The lowest level with at most :data:`PAGE_SIZE` rows, or the highest level when every one has more.
    """
    return next((level for level in LEVELS if counts.get(level, 0) <= PAGE_SIZE), LEVELS[-1])


def page_of(
    rows: list[dict[str, Any]],
    names: Mapping[str, str],
    label: str | None,
    offset: int,
    limit: int,
    min_score: float | None = None,
) -> dict[str, Any]:
    """One page of the rows, of one class or all, from a lowest score.

    Args:
        rows: The rows (:func:`open_rows`).
        names: Image id to its file name.
        label: Keep the images that have this class now; None keeps all.
        offset: The first row of the page.
        limit: How many rows (at most :data:`MAX_PAGE`).
        min_score: Keep the rows whose score reaches it; None starts from :func:`first_level`.

    Returns:
        ``{items, total, all, classes, levels, min_score, suggestions, acceptable, accept_confidence}``: the
        rows of the page with their ``name``, how many match, how many there are in all, how many rows each
        class has (for the class filter), ``[level, count]`` for each level of :data:`LEVELS` (of the class
        chosen), the lowest score used, how many of the rows that match have a suggestion and how many of
        those "Accept all" takes
        (:func:`acceptable`, from ``accept_confidence``).
    """
    classes: dict[str, int] = {}
    for row in rows:
        for name in set(row["labels"]):
            classes[name] = classes.get(name, 0) + 1
    of_class = rows if label is None else [r for r in rows if label in r["labels"]]
    counts = {level: sum(1 for r in of_class if reaches(r, level)) for level in LEVELS}
    floor = first_level(counts) if min_score is None else min_score
    chosen = [r for r in of_class if reaches(r, floor)]
    start = max(0, offset)
    items = [_named(r, names) for r in chosen[start : start + min(limit, MAX_PAGE)]]
    return {
        "items": items,
        "total": len(chosen),
        "all": len(rows),
        "classes": classes,
        "levels": [[level, counts[level]] for level in LEVELS],
        "min_score": floor,
        "suggestions": sum(1 for r in chosen if r["suggested"]),
        "acceptable": sum(1 for r in chosen if acceptable(r)),
        "accept_confidence": ACCEPT_CONFIDENCE,
    }


def _named(row: Mapping[str, Any], names: Mapping[str, str]) -> dict[str, Any]:
    """A row of the page with the file name of its image, and of the other image of its pair when it has one.

    Args:
        row: A row of :func:`open_rows` or :func:`conflict_rows`.
        names: Image id to its file name.

    Returns:
        The row with ``name`` (and ``pair_name``).
    """
    out = {**row, "name": names.get(row["id"], row["id"])}
    if row.get("pair"):
        out["pair_name"] = names.get(row["pair"], row["pair"])
    return out
