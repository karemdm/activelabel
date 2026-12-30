"""Files the app reads again are written atomically, through ``activelabel.core.storage``.

``storage.write_text``/``write_json`` write a temporary file, flush it to disk and replace the old one, so a
crash never leaves a cut file behind (a cut file reads as ``file_damaged`` and the project stops opening).
A plain ``Path.write_text``/``write_bytes`` or ``open(..., "w")`` does not.

``ALLOWED`` lists the places that may still write directly, as ``file:function`` (path relative to
``src/activelabel``): streams of downloads and uploads into a temporary file that is renamed or unpacked
afterwards, the specs handed to a worker in its temporary folder, and the training workers, which run in the
training environment without the ``activelabel`` package. A new direct write fails the test, and so does an
entry that no longer exists, so the list only shrinks.
"""

import ast
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2] / "src" / "activelabel"
STORAGE = "core/storage.py"
WORKERS = "training/workers/"  # run without the package (see training/workers/common.py)
WRITE_METHODS = frozenset({"write_text", "write_bytes"})
OPENERS = frozenset({"open", "fdopen"})

ALLOWED = {
    # streams of uploads and downloads into a temporary file, renamed or unpacked when complete
    "annotations/staging.py:_copy",
    "batch/client.py:BatchClient.download",  # the zip of an export streamed into a .part file, then renamed
    "images/ingest.py:_Ingester._receive",  # a large image streamed into a temporary file
    "images/ingest.py:_write_new",  # a new image, not in the manifest yet; removed if it fails
    "images/similarity_index.py:SimilarityStore.save_vectors",  # numpy into a temporary file, then os.replace
    "images/video.py:extract_frames",  # one JPEG per frame of a video being imported
    "sync/cvat/media.py:CvatMedia._download_to",
    "sync/cvat/media.py:CvatMedia._extract_video",
    "sync/remote_import.py:_download_frames",  # a frame at a time into a scratch folder, removed after
    "training/inference/batch_predict.py:_keep",
    "training/inference/sam_click.py:download_file",  # checked against its SHA-256 before the rename
    "training/models/own_files.py:extract_hf_zip",
    "training/models/own_files.py:save_stream",
    "training/models/package_import.py:_unpack",
    "web/api/data/package.py:import_project_package",
    "web/api/data/video.py:upload_video",
    "web/api/model/models.py:import_model_package",
    "workspace/package_import.py:unpack",
    # the spec handed to a worker in its temporary folder (written anew at every start)
    "training/inference/export.py:ModelExports._export",
    "training/inference/prediction.py:Predictions._preannotate",
    "training/inference/prediction.py:Predictions.predict",
    "training/inference/sam_helper.py:SamHelper.start",
    "training/runs/augment_preview.py:preview",
    "training/runs/children.py:ChildRuns._child_spec",
    "training/runs/runner.py:TrainingRunner._run",
    "training/runs/runner.py:TrainingRunner.run_worker",
}


def _opens_for_writing(call: ast.Call) -> bool:
    mode = call.args[1] if len(call.args) > 1 else None
    if isinstance(call.func, ast.Attribute) and call.func.attr == "open":
        mode = call.args[0] if call.args else None  # Path.open(mode)
    for keyword in call.keywords:
        if keyword.arg == "mode":
            mode = keyword.value
    return (
        isinstance(mode, ast.Constant) and isinstance(mode.value, str) and any(c in mode.value for c in "wx")
    )


def _is_direct_write(call: ast.Call) -> bool:
    func = call.func
    if isinstance(func, ast.Attribute):  # path.write_text(...), path.open("w"), os.fdopen(fd, "w")
        return func.attr in WRITE_METHODS or (func.attr in OPENERS and _opens_for_writing(call))
    return isinstance(func, ast.Name) and func.id in OPENERS and _opens_for_writing(call)


class _Finder(ast.NodeVisitor):
    """Collect the ``file:Class.function`` of every direct write of one module."""

    def __init__(self, relative: str) -> None:
        self.relative = relative
        self.scopes: list[str] = []
        self.found: set[str] = set()

    def _scoped(self, node: ast.AST, name: str) -> None:
        self.scopes.append(name)
        self.generic_visit(node)
        self.scopes.pop()

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self._scoped(node, node.name)

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self._scoped(node, node.name)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self._scoped(node, node.name)

    def visit_Call(self, node: ast.Call) -> None:
        if _is_direct_write(node):
            self.found.add(f"{self.relative}:{'.'.join(self.scopes) or '<module>'}")
        self.generic_visit(node)


def _direct_writes() -> set[str]:
    found: set[str] = set()
    for path in sorted(SOURCE.rglob("*.py")):
        relative = path.relative_to(SOURCE).as_posix()
        if relative == STORAGE or relative.startswith(WORKERS):
            continue
        finder = _Finder(relative)
        finder.visit(ast.parse(path.read_text(encoding="utf-8")))
        found |= finder.found
    return found


def test_persistent_files_are_written_atomically():
    new = sorted(_direct_writes() - ALLOWED)
    assert not new, f"write through activelabel.core.storage.write_text/write_json instead: {new}"


def test_allowed_has_no_stale_entries():
    stale = sorted(ALLOWED - _direct_writes())
    assert not stale, f"no direct write there any more: remove from ALLOWED: {stale}"
