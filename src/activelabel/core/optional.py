"""Optional parts of ActiveLabel: the one place that imports FiftyOne (docs/DEVELOPMENT.md, *Light install*).

Installing the wheel of a release (README, *Install*) installs the core: projects, images, curation measures
and the similarity map, annotations, tasks and videos, CVAT synchronization, datasets, training and
pre-annotation (their packages go to the separate training environment, docs/TRAINING.md). The extra
``fiftyone`` adds FiftyOne: its App, its annotation tool, the import of CVAT projects (read with FiftyOne's
CVAT reader) and the similarity map in the App. Without it these answer ``fiftyone_not_installed`` and the
rest works.

Modules that need FiftyOne import it from here; when it is missing the names are None and
:data:`FIFTYONE` is False. The names are lazy (:mod:`activelabel.core.lazy`): FiftyOne takes tens of seconds
to import, so the real import runs the first time a feature uses it, not when the server starts.
"""

from __future__ import annotations

import re
from importlib import metadata
from importlib.util import find_spec
from typing import TYPE_CHECKING

from activelabel import __version__
from activelabel.core.errors import CodedError
from activelabel.core.lazy import LazyModule, LazyName

#: Whether FiftyOne can be used (found without importing it).
FIFTYONE = find_spec("fiftyone") is not None
if TYPE_CHECKING:  # the type checker sees the real names
    import fiftyone as fo
    import fiftyone.brain as fob
    import fiftyone.core.odm.database as fo_database
    import fiftyone.core.service as fo_service
    from fiftyone import ViewField as F
    from fiftyone.core.odm.dataset import ActiveFields, SidebarGroupDocument
    from fiftyone.core.utils import to_slug
    from fiftyone.utils import cvat as fouc
    from fiftyone.utils.eval.base import BaseClassificationResults
elif FIFTYONE:
    fo = LazyModule("fiftyone")
    fob = LazyModule("fiftyone.brain")
    fouc = LazyModule("fiftyone.utils.cvat")
    fo_service = LazyModule("fiftyone.core.service")
    fo_database = LazyModule("fiftyone.core.odm.database")
    F = LazyName("fiftyone", "ViewField")
    ActiveFields = LazyName("fiftyone.core.odm.dataset", "ActiveFields")
    SidebarGroupDocument = LazyName("fiftyone.core.odm.dataset", "SidebarGroupDocument")
    to_slug = LazyName("fiftyone.core.utils", "to_slug")
    BaseClassificationResults = LazyName("fiftyone.utils.eval.base", "BaseClassificationResults")
else:  # the light install: FiftyOne is an extra
    fo = fob = fouc = fo_service = fo_database = F = ActiveFields = SidebarGroupDocument = to_slug = (
        BaseClassificationResults
    ) = None

#: The wheel that each GitHub release carries (ActiveLabel is not on PyPI).
RELEASE_WHEEL_URL = "https://github.com/karemdm/activelabel/releases/download/v{version}/activelabel-{version}-py3-none-any.whl"
_RELEASE_VERSION = re.compile(r"\d+\.\d+\.\d+")


def fiftyone_install_command(version: str) -> str:
    """The command that adds FiftyOne to the installed ActiveLabel, with no PyPI, git or account.

    Args:
        version: The running version (``activelabel.__version__``).

    Returns:
        ``pip install "activelabel[fiftyone] @ <wheel of that release>"`` for a released version (the same
        wheel that is running, plus the extra); for any other version (a build between two releases, a
        source folder) there is no wheel to point at, so the command of a clone:
        ``pip install -e ".[fiftyone]"``.
    """
    if _RELEASE_VERSION.fullmatch(version):
        return f'pip install "activelabel[fiftyone] @ {RELEASE_WHEEL_URL.format(version=version)}"'
    return 'pip install -e ".[fiftyone]"'


#: The command that adds FiftyOne (built from the running version).
FIFTYONE_INSTALL = fiftyone_install_command(__version__)
#: What FiftyOne brings (shown with the installed parts).
FIFTYONE_PROVIDES = ("fiftyone_app", "fiftyone_annotation", "cvat_import", "similarity_in_app")


class FeatureMissing(CodedError):
    """A feature whose optional packages are not installed (the message says how to add them)."""


def require_fiftyone() -> None:
    """Stop here when FiftyOne is not installed.

    Raises:
        FeatureMissing: with the code ``fiftyone_not_installed`` and the install command as ``install``.
    """
    if not FIFTYONE:
        raise FeatureMissing(
            "fiftyone_not_installed",
            f"FiftyOne is not installed. Add it with: {FIFTYONE_INSTALL}",
            install=FIFTYONE_INSTALL,
        )


def version(distribution: str) -> str | None:
    """The installed version of a Python distribution, read without importing it.

    Args:
        distribution: name of the distribution (``fiftyone``).

    Returns:
        The version, or None when it is not installed.
    """
    try:
        return metadata.version(distribution)
    except metadata.PackageNotFoundError:
        return None
