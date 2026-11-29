"""The next images to annotate: the most uncertain for a model, spread over the similarity map.

The *pool* is every active image no person annotated yet: without labels, or with only pre-annotations waiting
for review. A suggestion ranks the pool by the uncertainty of a pre-annotation run (:mod:`.uncertainty`, from
the summaries of :mod:`.signals`), keeps the :data:`SHORTLIST` times more uncertain candidates than wanted,
and picks the batch among them with a diversity method (:mod:`.diversity`) on the embeddings of the similarity
map; the annotated images count as already covered. Without a run, diversity alone chooses among the whole
pool (useful for the first round, before any model). The batch is shown from the most uncertain image to the
least.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np

from activelabel.active_learning import diversity, signals, uncertainty
from activelabel.constants import DONE
from activelabel.curation.similarity import SimilarityStore
from activelabel.errors import CodedError
from activelabel.images.manifest import ACTIVE, Manifest
from activelabel.labels import is_preannotation, load_annotations
from activelabel.preannotate import PreannotationStore, image_state

SHORTLIST = 3  # candidates kept by uncertainty for each image to pick, before diversity chooses among them
MAX_COUNT = 500  # a batch is opened in Images by its ids in the address: keep it short
DEFAULT_COUNT = 20
SEED = 0


def pool(project_dir: Path) -> tuple[list[str], set[str]]:
    """The active images still to annotate, and those annotated.

    Args:
        project_dir: Folder of the project.

    Returns:
        The ids still to annotate (no labels, or only pre-annotations), in the order of the project, and the
        ids of the active images a person annotated (with or without objects).
    """
    annotations = load_annotations(project_dir)
    images = annotations.images if annotations else {}
    todo, done = [], set()
    for image_id, record in Manifest(project_dir).load().items():
        if record.status != ACTIVE:
            continue
        if image_state(images, image_id) == "human":
            done.add(image_id)
        else:
            todo.append(image_id)
    return todo, done


def runs(project_dir: Path, todo: list[str]) -> list[dict[str, Any]]:
    """The finished pre-annotation runs that kept the confidence of their images, newest first.

    Args:
        project_dir: Folder of the project.
        todo: The images still to annotate (:func:`pool`).

    Returns:
        One dict per run: ``number``, ``model``, ``model_label``, ``task_name``, ``finished``, ``kind``, the
        ``strategies`` that fit it and ``scored``: how many images still to annotate it has a summary for.
    """
    waiting = set(todo)
    out = []
    for run in PreannotationStore(project_dir).list():
        if run.get("status") != DONE:
            continue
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


def check_choice(kind: str | None, strategy: str, method: str, count: int) -> None:
    """Refuse a strategy, diversity method or batch size that does not fit.

    Args:
        kind: Kind of the run's model, or None without a run (diversity only).
        strategy: The uncertainty strategy (ignored without a run).
        method: The diversity method.
        count: How many images to pick.

    Raises:
        CodedError: ``al_strategy_invalid``, ``al_diversity_invalid``, ``al_count_invalid`` or
            ``al_needs_scores`` (no run and no diversity: nothing would rank the images).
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


def choose(
    order: list[str],
    scores: dict[str, float] | None,
    count: int,
    method: str,
    vectors: dict[str, np.ndarray] | None,
    covered: list[str],
    seed: int = SEED,
) -> list[str]:
    """Pick the batch: the shortlist by uncertainty, then the diversity method on the embeddings.

    Candidates without an embedding can only be picked by the ranking: when diversity leaves the batch short
    (fewer candidates with embeddings than wanted, or k-means groups left empty), the next ones in ``order``
    fill it.

    Args:
        order: The candidates, most uncertain first (:func:`ranked`).
        scores: Uncertainty per candidate, or None.
        count: How many to pick.
        method: ``kcenter``, ``clusters`` or ``none``.
        vectors: Embedding per image id (the map's), or None.
        covered: Ids of the annotated images (centers of k-center greedy).
        seed: Seed of the PCA and k-means.

    Returns:
        The picked ids, the most uncertain first (without scores: in the order diversity picked them).
    """
    shortlist = order[: SHORTLIST * count] if scores is not None else order
    placed = [i for i in shortlist if vectors is not None and i in vectors]
    if method == "none" or vectors is None or not placed:
        return order[:count]
    centers = [i for i in covered if i in vectors] if method == "kcenter" else []
    reduced = diversity.reduce(np.stack([vectors[i] for i in placed + centers]), seed)
    points, known = reduced[: len(placed)], reduced[len(placed) :]
    if method == "kcenter":
        picked = diversity.k_center_greedy(points, count, known if len(known) else None)
    else:
        weights = None if scores is None else np.array([scores[i] for i in placed])
        picked = diversity.cluster_balanced(points, count, weights, seed)
    chosen = [placed[k] for k in picked]
    taken = set(chosen)
    chosen += [i for i in order if i not in taken][: count - len(chosen)]
    return ranked(chosen, scores) if scores is not None else chosen


def run_scores(kept: dict[str, Any], kind: str, strategy: str, todo: list[str]) -> dict[str, float]:
    """The uncertainty of the images still to annotate that a run kept a summary for.

    Args:
        kept: The summaries of the run (:func:`activelabel.active_learning.signals.load`).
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


def suggest(
    project_dir: Path,
    run: int | None,
    strategy: str,
    method: str,
    count: int = DEFAULT_COUNT,
    seed: int = SEED,
) -> dict[str, Any]:
    """The next images to annotate.

    Args:
        project_dir: Folder of the project.
        run: Number of the pre-annotation run whose uncertainty ranks the images, or None (diversity only).
        strategy: The uncertainty strategy (one of the run's kind; ignored without a run).
        method: The diversity method (``kcenter``, ``clusters`` or ``none``).
        count: How many images to suggest.
        seed: Seed of the PCA and k-means (the same choice gives the same batch).

    Returns:
        ``{"items": [{"id", "uncertainty"}], "pool", "candidates", "kind"}``: the batch (``uncertainty`` None
        without a run), how many images are still to annotate, how many could be ranked (with a summary of the
        run, or with an embedding without a run), and the kind of the run's model (None without a run).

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
            raise CodedError(
                "al_run_not_found", "This pre-annotation run has no confidences to rank.", run=run
            )
        kind = str(kept.get("kind") or "")
    check_choice(kind, strategy, method, count)
    loaded = embeddings(project_dir) if method != "none" else None
    if method != "none" and loaded is None:
        raise CodedError(
            "similarity_map_needed", "Compute the similarity map first: this uses its embeddings."
        )
    vectors = None if loaded is None else dict(zip(loaded[0], loaded[1], strict=True))
    scores = None if kept is None or kind is None else run_scores(kept, kind, strategy, todo)
    if scores is not None:
        candidates = [i for i in todo if i in scores]
    else:
        candidates = [i for i in todo if vectors is not None and i in vectors]
    if not candidates:
        raise CodedError("al_nothing_to_suggest", "No image still to annotate can be ranked this way.")
    picked = choose(ranked(candidates, scores), scores, count, method, vectors, sorted(done), seed)
    return {
        "items": [{"id": i, "uncertainty": None if scores is None else scores[i]} for i in picked],
        "pool": len(todo),
        "candidates": len(candidates),
        "kind": kind,
    }


def review_order(project_dir: Path) -> list[dict[str, Any]]:
    """The images waiting for review of their pre-annotations, the least confident first.

    The confidence of an image is the lowest of its pre-annotations (the label most likely to be wrong).
    Predicted values (regression) have none: those images come last, in the order of the project.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``[{"id", "confidence"}]`` (``confidence`` None when no pre-annotation of the image has one).
    """
    annotations = load_annotations(project_dir)
    images = annotations.images if annotations else {}
    out = []
    for image_id, record in Manifest(project_dir).load().items():
        if record.status != ACTIVE or image_state(images, image_id) != "pre":
            continue
        scored = [lb.score for lb in images[image_id] if is_preannotation(lb) and lb.score is not None]
        out.append({"id": image_id, "confidence": min(scored) if scored else None})
    return sorted(out, key=lambda x: (x["confidence"] is None, x["confidence"] or 0.0))
