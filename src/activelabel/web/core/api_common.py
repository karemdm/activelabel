"""Dependencies shared by the project, image, activity, annotation, curation and FiftyOne routers."""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, File, UploadFile

from activelabel.web.core.state import get_state

STATE = Depends(get_state)
UPLOADS = Annotated[list[UploadFile], File()]
