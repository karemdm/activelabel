"""Tests of the check of annotation files from an upload (``activelabel.web.core.annotation_check``)."""

import io

from api_client import make_client
from fastapi import UploadFile

from activelabel.web.core.annotation_check import keep_uploaded_annotations


def test_files_that_are_not_annotations_are_not_kept(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    junk = UploadFile(io.BytesIO(b"not annotations"), filename="notes.txt")
    assert keep_uploaded_annotations(state, 1, [junk]) is None
