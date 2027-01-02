"""How many images each limit finds, without changing any flag (#1333, #4124).

The counts use the same rules as :func:`activelabel.curation.checks.issues.flag_issues`, so a count
matches the number of images the filter shows once the limit is applied. Each check of the curation step
has its limits in its own panel (#4124), so a panel asks only for its own limits: the hash distance of
near duplicates compares pairs of hashes and is counted only when it is asked for.
"""

from __future__ import annotations

from collections.abc import Collection, Iterable
from typing import Any

import numpy as np

from activelabel.curation.checks.issues import near_duplicates, same_colors, typical_sharpness
from activelabel.images.curation_record import NEAR_DUPLICATE, Thresholds, hash_pairs
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.similarity_index import PAIR_LIMIT, SimilarityStore

#: The limits counted when none is named: the quality limits, the size and shape limits and the distance
#: of near duplicates on the similarity map (how close is "almost the same" depends on the map's model,
#: #1738).
COUNTED = (
    "dark",
    "bright",
    "low_contrast",
    "blur_floor",
    "blur_relative",
    "blur_ceiling",
    "min_side",
    "max_aspect",
    "embedding_distance",
)
#: Every limit that can be counted: the ones above and the hash distance, counted only when named.
COUNTABLE = (*COUNTED, "phash_distance")
#: The largest hash distance the histogram of the pairs reaches: farther pairs cost much more to find.
PHASH_HISTOGRAM_BITS = 10
#: The bins of the histogram of the distances of the pairs on the similarity map.
MAP_BINS = 20


def limit_counts(
    manifest: Manifest,
    thresholds: Thresholds,
    members: Collection[str] | None = None,
    names: Iterable[str] | None = None,
) -> dict[str, int]:
    """Count the active, measured images each limit would flag.

    ``blur_relative`` and ``blur_ceiling`` work together (an image is relatively blurry when it is below
    both), so both give the number of images that pair finds, whether or not ``blur_floor`` finds them too.
    ``phash_distance`` and ``embedding_distance`` work together too: both give the near duplicates the two
    distances flag, the number the Near duplicates tile shows once they are saved (#4574).
    ``embedding_distance`` is left out of the answer without a similarity map (a count of 0 would say the
    limit finds nothing when it cannot look, #3980).

    Args:
        manifest: Images of the project.
        thresholds: The limits to try (they are not saved).
        members: Count only these images (a task's, #2422); the typical sharpness stays the project's.
        names: The limits to count; :data:`COUNTED` when None.

    Returns:
        The number of images per limit asked (without ``embedding_distance`` when the project has no
        similarity map with near pairs).
    """
    wanted = [n for n in (COUNTED if names is None else names) if n in COUNTABLE]
    scoped = [r for r in manifest.active_readonly() if members is None or r.id in members]  # only read
    measured_records = [r for r in scoped if r.metrics]
    measured = [r.metrics for r in measured_records]
    counts: dict[str, int] = {
        "dark": sum(m.get("brightness", 128) < thresholds.dark for m in measured),
        "bright": sum(m.get("brightness", 128) > thresholds.bright for m in measured),
        "low_contrast": sum(m.get("contrast", 255) < thresholds.low_contrast for m in measured),
        "min_side": sum(min(r.width, r.height) < thresholds.min_side for r in measured_records),
        "max_aspect": sum(_aspect(r) > thresholds.max_aspect for r in measured_records),
    }
    if any(n.startswith("blur_") for n in wanted):
        counts.update(_blur_counts(manifest, measured, thresholds))
    has_map = SimilarityStore(manifest.project_dir).read().get("near_pairs") is not None
    distances = [n for n in ("phash_distance", "embedding_distance") if n in wanted]
    if distances:
        found = _near_count(manifest, thresholds, {r.id for r in measured_records})
        counts.update(dict.fromkeys(distances, found))
        if not has_map:
            counts.pop("embedding_distance", None)
    return {n: counts[n] for n in wanted if n in counts}


def _near_count(manifest: Manifest, thresholds: Thresholds, scoped: set[str]) -> int:
    """How many images of the scope the two distances flag together, as the Near duplicates tile counts them.

    The groups are of every active, measured image, as :func:`flag_issues` makes them (#4574); the count is
    of the scope.

    Args:
        manifest: Images of the project.
        thresholds: The limits to try.
        scoped: The measured images counted.

    Returns:
        The near duplicates among them.
    """
    measured = [r for r in manifest.active_readonly() if r.metrics]
    problems = {r.id: [i for i in r.issues if i != NEAR_DUPLICATE] for r in measured}
    near, _, _ = near_duplicates(manifest.project_dir, measured, thresholds, problems)
    return len(near & scoped)


def _blur_counts(
    manifest: Manifest, measured: list[dict[str, Any]], thresholds: Thresholds
) -> dict[str, int]:
    """The counts of the three limits of the blurry check.

    Args:
        manifest: Images of the project (for the typical sharpness).
        measured: The metrics of the images counted.
        thresholds: The limits to try.

    Returns:
        ``{"blur_floor", "blur_relative", "blur_ceiling"}``: the two last are the same number.
    """
    sharpness = [m["sharpness"] for m in measured if "sharpness" in m]
    typical = typical_sharpness(manifest)
    relative = sum(s < thresholds.blur_relative * typical and s < thresholds.blur_ceiling for s in sharpness)
    return {
        "blur_floor": sum(s < thresholds.blur_floor for s in sharpness),
        "blur_relative": relative,
        "blur_ceiling": relative,
    }


def _aspect(record: ImageRecord) -> float:
    """The long side over the short side of an image.

    Args:
        record: The image.

    Returns:
        The ratio, or 0 for an image without a size (it is never odd).
    """
    short, long = sorted((record.width, record.height))
    return long / short if short > 0 else 0.0


def pair_histograms(
    manifest: Manifest, members: Collection[str] | None = None
) -> dict[str, dict[str, list[Any]]]:
    """How many pairs of active images lie at each distance, for the charts of the near duplicates (#4124).

    Each pair is counted once. The hash distances go up to :data:`PHASH_HISTOGRAM_BITS`, one bin per whole
    distance (centered on it); the map distances up to the farthest pair the map keeps.

    Args:
        manifest: Images of the project.
        members: Only the pairs of these images (a task's, #2422).

    Returns:
        ``{"phash": {"edges", "counts"}, "embedding": {"edges", "counts"}}``; ``embedding`` has empty lists
        without a similarity map.
    """
    scoped = [r for r in manifest.active_readonly() if (members is None or r.id in members) and r.metrics]
    hashed = [r for r in scoped if r.phash]
    seen: dict[tuple[int, int], int] = {}
    for a, b, bits in hash_pairs([r.phash for r in hashed], PHASH_HISTOGRAM_BITS):
        if same_colors(hashed[a].metrics, hashed[b].metrics):
            seen[(a, b)] = bits  # a pair sharing several chunks comes more than once
    found_bits = np.bincount(np.array(list(seen.values()), dtype=int), minlength=PHASH_HISTOGRAM_BITS + 1)
    phash: dict[str, list[Any]] = {
        "edges": [e - 0.5 for e in range(PHASH_HISTOGRAM_BITS + 2)],
        "counts": [int(c) for c in found_bits[: PHASH_HISTOGRAM_BITS + 1]],
    }
    pairs = SimilarityStore(manifest.project_dir).read().get("near_pairs")
    if pairs is None:
        return {"phash": phash, "embedding": {"edges": [], "counts": []}}
    active = {r.id for r in scoped}
    found = [float(p[2]) for p in pairs if len(p) == 3 and str(p[0]) in active and str(p[1]) in active]
    counts, edges = np.histogram(found, bins=MAP_BINS, range=(0.0, PAIR_LIMIT))
    embedding: dict[str, list[Any]] = {
        "edges": [round(float(e), 4) for e in edges],
        "counts": [int(c) for c in counts],
    }
    return {"phash": phash, "embedding": embedding}
