"""How many images each quality limit finds, without changing any flag (#1333).

The counts use the same rules as :func:`activelabel.curation.checks.issues.flag_issues`, so a count
matches the number of images the filter shows once the limit is applied.
"""

from __future__ import annotations

from activelabel.curation.checks.issues import typical_sharpness
from activelabel.images.curation_record import Thresholds
from activelabel.images.manifest import Manifest

#: The limits counted: the ones shown beside the histograms of the quality measures.
COUNTED = ("dark", "bright", "low_contrast", "blur_floor", "blur_relative", "blur_ceiling")


def limit_counts(manifest: Manifest, thresholds: Thresholds) -> dict[str, int]:
    """Count the active, measured images each limit would flag.

    ``blur_relative`` and ``blur_ceiling`` work together (an image is relatively blurry when it is below
    both), so both give the number of images that pair finds, whether or not ``blur_floor`` finds them too.

    Args:
        manifest: Images of the project.
        thresholds: The limits to try (they are not saved).

    Returns:
        The number of images per limit in :data:`COUNTED`.
    """
    measured = [r.metrics for r in manifest.active() if r.metrics]
    sharpness = [m["sharpness"] for m in measured if "sharpness" in m]
    typical = typical_sharpness(manifest)
    relative = sum(s < thresholds.blur_relative * typical and s < thresholds.blur_ceiling for s in sharpness)
    return {
        "dark": sum(m.get("brightness", 128) < thresholds.dark for m in measured),
        "bright": sum(m.get("brightness", 128) > thresholds.bright for m in measured),
        "low_contrast": sum(m.get("contrast", 255) < thresholds.low_contrast for m in measured),
        "blur_floor": sum(s < thresholds.blur_floor for s in sharpness),
        "blur_relative": relative,
        "blur_ceiling": relative,
    }
