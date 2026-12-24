"""Annotation tools by name."""

from __future__ import annotations

from activelabel.annotate.fiftyone_tool import FiftyOneTool
from activelabel.core.optional import require_fiftyone
from activelabel.sync.contract import AnnotationTool, ToolError

OVERRIDES: dict[str, AnnotationTool] = {}  # tests register fakes here


def get_tool(name: str) -> AnnotationTool:
    """The tool called ``name``.

    Args:
        name: name of the tool (``fiftyone``, or a fake registered in :data:`OVERRIDES`).

    Returns:
        The tool.

    Raises:
        FeatureMissing: ``fiftyone`` without FiftyOne installed (code ``fiftyone_not_installed``, HTTP 501).
        ToolError: unknown tool.
    """
    if name in OVERRIDES:
        return OVERRIDES[name]
    if name == "fiftyone":
        require_fiftyone()
        return FiftyOneTool()
    raise ToolError(f"The tool '{name}' is not available.")
