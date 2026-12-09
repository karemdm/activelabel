"""Tests of the dependencies shared by the feature routers (``activelabel.web.core.api_common``)."""

from typing import get_args

from fastapi import UploadFile
from fastapi.params import Depends, File

from activelabel.web.core.api_common import STATE, UPLOADS
from activelabel.web.core.state import get_state


def test_state_is_the_dependency_on_the_shared_state():
    assert isinstance(STATE, Depends) and STATE.dependency is get_state


def test_uploads_are_a_list_of_uploaded_files_read_as_form_files():
    kind, marker = get_args(UPLOADS)
    assert kind == list[UploadFile] and isinstance(marker, File)
