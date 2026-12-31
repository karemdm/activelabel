"""The next images to annotate: the most uncertain for a model, spread over the similarity map.

The *pool* is every active image no person annotated yet: without labels, or with only pre-annotations waiting
for review. A suggestion ranks the pool by the uncertainty of a pre-annotation run (:mod:`.uncertainty`, from
the summaries of :mod:`.signals`), keeps the :data:`SHORTLIST` times more uncertain candidates than wanted,
and picks the batch among them with a diversity method (:mod:`.diversity`) on the embeddings of the similarity
map; the annotated images count as already covered. Without a run, diversity alone chooses among the whole
pool (useful for the first round, before any model: the default ``typical`` picks the most typical images of
the clusters of the map, never from HDBSCAN noise). With or without a run, a batch has at most one image of
each group of near duplicates in Curation (with a run, the most uncertain of them). The batch is shown from
the most uncertain image to the least.

Images where a detection run saw no candidate at all score 0 with every strategy, so the ranking never picks
them, although they are often what the model misses (an object it never saw, a new scene). An *empty share*
reserves that fraction of the batch for them, picked with the same diversity method (:func:`empty_images`).
"""

from __future__ import annotations

from functools import partial
from pathlib import Path
from typing import Any

import numpy as np

from activelabel.active_learning import diversity, uncertainty
from activelabel.core.constants import DONE
from activelabel.core.errors import CodedError, ConflictError, NotFoundError
from activelabel.images import similarity_index
from activelabel.images.curation_record import load_duplicate_of
from activelabel.images.manifest import Manifest
from activelabel.images.similarity_index import NOISE, SimilarityStore
from activelabel.labels.derived import derived
from activelabel.labels.in_progress import in_progress_ids
from activelabel.labels.model import AnnotationSet, is_preannotation
from activelabel.preannotate import signals
from activelabel.preannotate.run import PreannotationStore, image_state
from activelabel.training.models.store import ModelStore

SHORTLIST = 3  # candidates kept by uncertainty for each image to pick, before diversity chooses among them
MAX_COUNT = 500  # a batch is opened in Images by its ids in the address: keep it short
DEFAULT_COUNT = 20
SEED = 0
#: Kinds whose summaries list candidate objects (an image can have none).
OBJECT_KINDS = ("detection", "keypoints", "instance")


def pool(project_dir: Path) -> tuple[list[str], set[str]]:
    """The active images still to annotate, and those annotated.

    Counted again only when the labels or the images changed (#2142).

    Args:
        project_dir: Folder of the project.

    Returns:
        The ids still to annotate (no labels, only pre-annotations, or in progress), in the order of the
        project, and the ids of the active images a person annotated (with or without objects); the caller's
        own copies.
    """
    todo, done = derived(project_dir, "al_pool", partial(_pool, project_dir))
    return list(todo), set(done)


def _pool(project_dir: Path, annotations: AnnotationSet | None) -> tuple[list[str], set[str]]:
    """:func:`pool`, counted from the shared cached files.

    Args:
        project_dir: Folder of the project.
        annotations: Its shared labels, or None.

    Returns:
        The ids still to annotate and the ids annotated.
    """
    images = annotations.images if annotations else {}
    todo, done = [], set()
    active = Manifest(project_dir).active_ids()
    drawing = in_progress_ids(project_dir, images, active)  # still to finish: not annotated yet (#3671)
    for image_id in active:
        if image_state(images, image_id) == "human" and image_id not in drawing:
            done.add(image_id)
        else:
            todo.append(image_id)
    return todo, done


def runs(project_dir: Path, todo: list[str]) -> list[dict[str, Any]]:
    """The finished pre-annotation runs that kept the confidence of their images, newest first.

    A run whose model was deleted is left out (deleting a model removes its runs; an older workspace may
    still have them).

    Args:
        project_dir: Folder of the project.
        todo: The images still to annotate (:func:`pool`).

    Returns:
        One dict per run: ``number``, ``model``, ``model_label``, ``task_name``, ``finished``, ``kind``, the
        ``strategies`` that fit it and ``scored``: how many images still to annotate it has a summary for.
    """
    waiting = set(todo)
    models = ModelStore(project_dir)
    out = []
    for run in PreannotationStore(project_dir).list():
        if run.get("status") != DONE:
            continue
        if run.get("model") is not None and not models.path(int(run["model"])).is_dir():
            continue  # its model was deleted: its confidence is not offered (#1828)
        kept = signals.load(project_dir, int(run["number"]))
        if kept is None:
            continue
        kind = str(kept.get("kind") or "")
        out.append(
            {
                "number": run["number"],
                "model": run.get("model"),
                "model_label": run.get("model_label") or "",
                "task_name": run.get("task_name") or "",
                "finished": run.get("finished") or "",
                "kind": kind,
                "strategies": list(uncertainty.strategies(kind)),
                "scored": sum(1 for i in kept["images"] if i in waiting),
            }
        )
    return out


def embeddings(project_dir: Path) -> tuple[list[str], np.ndarray] | None:
    """The embeddings of the similarity map.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``(ids, vectors)``, or None when there is no map (or its embeddings are of another model).
    """
    saved = SimilarityStore(project_dir).load_map_vectors()
    return None if saved is None else (saved[0], saved[1])


def map_groups(project_dir: Path) -> dict[str, int] | None:
    """The cluster of every image on the similarity map.

    Args:
        project_dir: Folder of the project.

    Returns:
        Cluster per image id (``-1``: noise of HDBSCAN), or None when there is no map.
    """
    return similarity_index.map_groups(project_dir) or None


def default_method(project_dir: Path, run: int | None) -> str:
    """The diversity method to use when the caller named none.

    Args:
        project_dir: Folder of the project.
        run: The pre-annotation run chosen, or None (diversity only).

    Returns:
        ``typical`` when the similarity map has clusters, ``kcenter`` when it has only embeddings, else
        ``none`` with a run (uncertainty alone) and ``kcenter`` without one (the request then asks for the
        map).
    """
    if map_groups(project_dir) is not None:
        return "typical"
    if embeddings(project_dir) is not None or run is None:
        return "kcenter"
    return "none"


def check_choice(kind: str | None, strategy: str, method: str, count: int, empty_share: float = 0.0) -> None:
    """Refuse a strategy, diversity method, batch size or empty share that does not fit.

    Args:
        kind: Kind of the run's model, or None without a run (diversity only).
        strategy: The uncertainty strategy (ignored without a run).
        method: The diversity method.
        count: How many images to pick.
        empty_share: Fraction of the batch for images without detections (0..1).

    Raises:
        CodedError: ``al_strategy_invalid``, ``al_diversity_invalid``, ``al_count_invalid``,
            ``al_empty_share_invalid`` or ``al_needs_scores`` (no run and no diversity: nothing would rank
            the images).
    """
    if kind is not None and strategy not in uncertainty.strategies(kind):
        raise CodedError(
            "al_strategy_invalid",
            f"Choose one of: {', '.join(uncertainty.strategies(kind)) or 'none'}.",
            strategies=list(uncertainty.strategies(kind)),
        )
    if method not in diversity.METHODS:
        raise CodedError(
            "al_diversity_invalid",
            f"The diversity must be one of: {', '.join(diversity.METHODS)}.",
            methods=list(diversity.METHODS),
        )
    if not 1 <= count <= MAX_COUNT:
        raise CodedError("al_count_invalid", f"Choose from 1 to {MAX_COUNT} images.", most=MAX_COUNT)
    if not 0.0 <= empty_share <= 1.0:
        raise CodedError("al_empty_share_invalid", "The share of images without detections goes from 0 to 1.")
    if kind is None and method == "none":
        raise CodedError(
            "al_needs_scores",
            "Without a pre-annotation run, choose a diversity: nothing else ranks the images.",
        )


def ranked(candidates: list[str], scores: dict[str, float] | None) -> list[str]:
    """The candidates by uncertainty, the highest first (ties keep the order of the project).

    Args:
        candidates: Image ids.
        scores: Uncertainty per id, or None (the order stays).

    Returns:
        The ids in order.
    """
    if scores is None:
        return list(candidates)
    position = {image_id: k for k, image_id in enumerate(candidates)}
    return sorted(candidates, key=lambda i: (-scores[i], position[i]))


def on_map(image_id: str, method: str, vectors: dict[str, np.ndarray], groups: dict[str, int]) -> bool:
    """Whether the diversity method can place an image: it has an embedding (and, for ``typical``, a cluster).

    Args:
        image_id: The image.
        method: ``typical``, ``kcenter`` or ``clusters``.
        vectors: Embedding per image id (the map's).
        groups: Cluster of each image on the map (``-1``: noise of HDBSCAN).

    Returns:
        True when diversity can choose the image.
    """
    return image_id in vectors and (method != "typical" or groups.get(image_id, NOISE) != NOISE)


def choose(
    order: list[str],
    scores: dict[str, float] | None,
    count: int,
    method: str,
    vectors: dict[str, np.ndarray] | None,
    covered: list[str],
    seed: int = SEED,
    groups: dict[str, int] | None = None,
) -> list[str]:
    """Pick the batch: the shortlist by uncertainty, then the diversity method on the embeddings.

    Diversity places only the images on the map (with an embedding; for ``typical``, in a cluster, not in the
    noise of HDBSCAN). With uncertainty, an image it cannot place keeps the seat the ranking alone gives it
    (among the ``count`` most uncertain), so the most uncertain images are never dropped for lack of a place
    on the map (an image imported after the map, or an atypical one). When diversity leaves the batch short,
    the next ones in ``order`` fill it.

    Args:
        order: The candidates, most uncertain first (:func:`ranked`).
        scores: Uncertainty per candidate, or None.
        count: How many to pick.
        method: ``typical``, ``kcenter``, ``clusters`` or ``none``.
        vectors: Embedding per image id (the map's), or None.
        covered: Ids of the annotated images (centers of k-center greedy).
        seed: Seed of the PCA and k-means.
        groups: Cluster of each image on the map (for ``typical``).

    Returns:
        The picked ids, the most uncertain first (without scores: in the order diversity picked them).
    """
    groups = groups or {}
    shortlist = order[: SHORTLIST * count] if scores is not None else order
    placed = [i for i in shortlist if vectors is not None and on_map(i, method, vectors, groups)]
    if method == "none" or vectors is None or not placed:
        return order[:count]
    chosen = (
        [i for i in order[:count] if not on_map(i, method, vectors, groups)] if scores is not None else []
    )
    wanted = count - len(chosen)
    if wanted > 0:
        centers = [i for i in covered if i in vectors] if method == "kcenter" else []
        reduced = diversity.reduce(np.stack([vectors[i] for i in placed + centers]), seed)
        points, known = reduced[: len(placed)], reduced[len(placed) :]
        if method == "typical":
            picked = diversity.typical_by_cluster(points, np.array([groups[i] for i in placed]), wanted)
        elif method == "kcenter":
            picked = diversity.k_center_greedy(points, wanted, known if len(known) else None)
        else:
            weights = None if scores is None else np.array([scores[i] for i in placed])
            picked = diversity.cluster_balanced(points, wanted, weights, seed)
        chosen += [placed[k] for k in picked]
    taken = set(chosen)
    chosen += [i for i in order if i not in taken][: count - len(chosen)]
    return ranked(chosen, scores) if scores is not None else chosen


def off_map(
    candidates: list[str], method: str, vectors: dict[str, np.ndarray] | None, groups: dict[str, int] | None
) -> int:
    """How many candidates the similarity map does not have yet (imported or changed after it was computed).

    Args:
        candidates: Image ids.
        method: The diversity method (``none`` uses no map).
        vectors: Embedding per image id (the map's), or None.
        groups: Cluster of each image on the map (for ``typical``), or None.

    Returns:
        The number of candidates without an embedding (for ``typical``, also without a point on the map);
        0 with ``none`` or without a map.
    """
    if method == "none" or vectors is None:
        return 0
    return sum(1 for i in candidates if i not in vectors or (groups is not None and i not in groups))


def run_scores(kept: dict[str, Any], kind: str, strategy: str, todo: list[str]) -> dict[str, float]:
    """The uncertainty of the images still to annotate that a run kept a summary for.

    Args:
        kept: The summaries of the run (:func:`activelabel.preannotate.signals.load`).
        kind: Kind of the run's model.
        strategy: The uncertainty strategy.
        todo: The images still to annotate.

    Returns:
        Uncertainty per image id (images whose summary lacks what the strategy needs are left out).
    """
    threshold = kept.get("threshold")
    level = float(threshold) if isinstance(threshold, int | float) else 0.5
    summaries = kept["images"]
    found = {i: uncertainty.score(kind, strategy, summaries[i], level) for i in todo if i in summaries}
    return {i: s for i, s in found.items() if s is not None}


def empty_images(kept: dict[str, Any], kind: str, todo: list[str]) -> list[str]:
    """The images still to annotate where a run saw no candidate object.

    Args:
        kept: The summaries of the run (:func:`activelabel.preannotate.signals.load`).
        kind: Kind of the run's model (only detection, keypoints and instance runs list objects).
        todo: The images still to annotate, in the order of the project.

    Returns:
        Their ids, in the order of the project.
    """
    if kind not in OBJECT_KINDS:
        return []
    summaries = kept["images"]
    return [
        i for i in todo if isinstance(summaries.get(i, {}).get("scores"), list) and not summaries[i]["scores"]
    ]


def empty_slots(count: int, empty_share: float, found: int) -> int:
    """How many images of the batch go to images without detections.

    Args:
        count: Size of the batch.
        empty_share: Fraction asked for (0..1).
        found: How many images without detections there are.

    Returns:
        ``round(count * empty_share)``, at least 1 for a share above 0, at most ``found``.
    """
    if empty_share <= 0.0:
        return 0
    return min(found, count, max(1, round(count * empty_share)))


UNSURE = "unsure"  # picked where the model hesitates (a run ranked it)
LOOKS_NEW = "looks_new"  # a run saw no object on it: it looks unlike what the model knows
VARIETY = "variety"  # picked for coverage (diversity only)
REASONS = (
    UNSURE,
    LOOKS_NEW,
    VARIETY,
)  # the reasons of the "Most useful first" order (#4075, as Continuous Learning)


def reason_of(image_id: str, scored: bool, empty: set[str]) -> str:
    """Why an image of a batch is useful, in one word (never a number).

    Args:
        image_id: The image.
        scored: The batch was ranked by the uncertainty of a run.
        empty: The images of the batch where the run saw no object.

    Returns:
        ``looks_new``, ``unsure`` or ``variety``.
    """
    if image_id in empty:
        return LOOKS_NEW
    return UNSURE if scored else VARIETY


def suggest(
    project_dir: Path,
    run: int | None,
    strategy: str,
    method: str,
    count: int = DEFAULT_COUNT,
    seed: int = SEED,
    empty_share: float = 0.0,
) -> dict[str, Any]:
    """The next images to annotate.

    Args:
        project_dir: Folder of the project.
        run: Number of the pre-annotation run whose uncertainty ranks the images, or None (diversity only).
        strategy: The uncertainty strategy (one of the run's kind; ignored without a run).
        method: The diversity method (``typical``, ``kcenter``, ``clusters`` or ``none``).
        count: How many images to suggest.
        seed: Seed of the PCA and k-means (the same choice gives the same batch).
        empty_share: Fraction of the batch reserved for images where a detection, keypoints or instance run
            saw no candidate (0: none; ignored for other kinds and without a run). They come last, picked by
            the diversity method (in the order of the project with ``none``); when the other candidates are
            too few, more of them fill the batch.

    Returns:
        ``{"items": [{"id", "uncertainty", "reason"}], "pool", "candidates", "kind", "empty_share", "empty",
        "off_map"}``: the batch (``uncertainty`` None without a run; ``reason`` of :func:`reason_of`, #4075),
        how many images are still to annotate,
        how many could be ranked (with a summary of the run, or with an embedding without a run), the kind of
        the run's model (None without a run), the share used (0 when it does not apply), how many images of
        the batch have no detection and how many images still to annotate are not on the similarity map yet
        (:func:`off_map`: recompute the map to place them).

    Raises:
        CodedError: ``al_run_not_found`` (unknown run, or one that kept no summaries),
            ``similarity_map_needed`` (a diversity without the map's embeddings), ``al_nothing_to_suggest``
            (no candidate), plus those of :func:`check_choice`.
    """
    todo, done = pool(project_dir)
    kind: str | None = None
    kept: dict[str, Any] | None = None
    if run is not None:
        if any(r["number"] == run for r in runs(project_dir, todo)):
            kept = signals.load(project_dir, run)
        if kept is None:
            raise NotFoundError(
                "al_run_not_found", "This pre-annotation run has no confidences to rank.", run=run
            )
        kind = str(kept.get("kind") or "")
    check_choice(kind, strategy, method, count, empty_share)
    loaded = embeddings(project_dir) if method != "none" else None
    if method != "none" and loaded is None:
        raise ConflictError(
            "similarity_map_needed", "Compute the similarity map first: this uses its embeddings."
        )
    groups = map_groups(project_dir) if method == "typical" else None
    if method == "typical" and groups is None:
        raise ConflictError(
            "similarity_map_needed", "Compute the similarity map first: this uses its clusters."
        )
    vectors = None if loaded is None else dict(zip(loaded[0], loaded[1], strict=True))
    scores = None if kept is None or kind is None else run_scores(kept, kind, strategy, todo)
    duplicate_of = load_duplicate_of(project_dir)
    if scores is not None:  # of each group of near duplicates, only its most uncertain image
        kept_ids = set(
            diversity.one_per_group(ranked([i for i in todo if i in scores], scores), duplicate_of)
        )
        candidates = [i for i in todo if i in kept_ids]
    else:
        placed = [i for i in todo if vectors is not None and i in vectors]
        if groups is not None:  # the noise of the map's clusters is not a candidate
            placed = [i for i in placed if groups.get(i, NOISE) != NOISE]
        candidates = diversity.one_per_group(placed, duplicate_of)
    if not candidates:
        raise CodedError("al_nothing_to_suggest", "No image still to annotate can be ranked this way.")
    empty = empty_images(kept, kind, candidates) if kept is not None and kind and empty_share > 0 else []
    share = empty_share if kind in OBJECT_KINDS else 0.0
    slots = empty_slots(count, share, len(empty))
    reserved = set(empty)
    others = [i for i in candidates if i not in reserved] if slots else candidates
    picked = (
        choose(ranked(others, scores), scores, count - slots, method, vectors, sorted(done), seed, groups)
        if count > slots
        else []
    )
    if slots:
        wanted = count - len(picked)  # the others may be too few: images without detections fill the batch
        picked += choose(empty, None, wanted, method, vectors, sorted(done) + picked, seed, groups)
    return {
        "items": [
            {
                "id": i,
                "uncertainty": None if scores is None else scores[i],
                "reason": reason_of(i, scores is not None, reserved),
            }
            for i in picked
        ],
        "pool": len(todo),
        "candidates": len(candidates),
        "kind": kind,
        "empty_share": share,
        "empty": sum(1 for i in picked if i in reserved),
        "off_map": off_map(todo, method, vectors, groups),
    }


def review_order(project_dir: Path) -> list[dict[str, Any]]:
    """The images waiting for review of their pre-annotations, the least confident first.

    The confidence of an image is the lowest of its pre-annotations (the label most likely to be wrong).
    Predicted values (regression) have none: those images come last, in the order of the project.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``[{"id", "confidence"}]`` (``confidence`` None when no pre-annotation of the image has one); made
        again only when the labels or the images changed (#2142); the caller gets its own copy.
    """
    found = derived(project_dir, "al_review_order", partial(_review_order, project_dir))
    return [dict(item) for item in found]


def _review_order(project_dir: Path, annotations: AnnotationSet | None) -> list[dict[str, Any]]:
    """:func:`review_order`, made from the shared cached files.

    Args:
        project_dir: Folder of the project.
        annotations: Its shared labels, or None.

    Returns:
        The images waiting for review, the least confident first.
    """
    images = annotations.images if annotations else {}
    out = []
    for image_id in Manifest(project_dir).active_ids():
        if image_state(images, image_id) != "pre":
            continue
        scored = [lb.score for lb in images[image_id] if is_preannotation(lb) and lb.score is not None]
        out.append({"id": image_id, "confidence": min(scored) if scored else None})
    return sorted(out, key=lambda x: (x["confidence"] is None, x["confidence"] or 0.0))
