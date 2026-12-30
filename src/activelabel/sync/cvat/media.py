"""The media of a CVAT task: one frame, and the video of a video task from the task backup."""

from __future__ import annotations

import shutil
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from activelabel.core.safe_paths import normalise_relative
from activelabel.images.video import VIDEO_EXTENSIONS
from activelabel.jobs.jobs import check_cancelled
from activelabel.sync.contract import ToolError, ToolSettings
from activelabel.sync.cvat import http as cvat_http
from activelabel.sync.cvat.api import (
    DOWNLOAD_CHUNK,
    MAX_POLLS,
    POLL_INTERVAL,
    UPLOAD_TIMEOUT,
    Api,
    meta_selection,
    wait_between_checks,
)
from activelabel.sync.cvat.remote_base import CvatBase


def on_server(server: str, url: str) -> str:
    """The address of a file CVAT made, always on the server the user set up.

    CVAT answers with the address of the backup it made, and the download sends the user's login with it.
    A full address naming another host (CVAT behind a proxy names its inner host, a hostile server any
    host) would get that login, so only its path and query are kept, on the scheme and host of ``server``.

    Args:
        server: The address of the CVAT server, without a trailing ``/``.
        url: The address from CVAT, full or starting with ``/``.

    Returns:
        ``server + url`` for a path, else the path and query of ``url`` on the scheme and host of ``server``.
    """
    if url.startswith("/"):
        return f"{server}{url}"
    base, found = urlsplit(server), urlsplit(url)
    query = f"?{found.query}" if found.query else ""
    return f"{base.scheme}://{base.netloc}{found.path or '/'}{query}"


class CvatMedia(CvatBase):
    """Downloads of a CVAT task: a frame, and the source video (through the task backup)."""

    def frame(self, settings: ToolSettings, task_id: str, frame: int) -> bytes:
        """The original image of one frame.

        Args:
            settings: Address and login of the CVAT server.
            task_id: The CVAT task id.
            frame: Index of the frame in the task.

        Returns:
            The bytes of the image in its original quality.

        Raises:
            ToolError: CVAT cannot be reached or answers with an error.
        """
        api = self._api(settings)
        try:
            r = api._http.get(  # noqa: SLF001 - raw bytes, not JSON
                f"{api.url}/api/tasks/{task_id}/data",
                params={"type": "frame", "number": str(int(frame)), "quality": "original"},
                auth=api._auth,  # noqa: SLF001
                timeout=cvat_http.timeouts(UPLOAD_TIMEOUT),
            )
        except Exception:  # noqa: BLE001 - never echo the exception text
            raise cvat_http.unreachable(api.url) from None
        if r.status_code >= 400:
            raise ToolError(
                f"CVAT error {r.status_code} while downloading frame {frame} of task {task_id}.",
                "cvat_download_failed",
                http=r.status_code,
            )
        return bytes(r.content)

    def video_source(
        self, settings: ToolSettings, task_id: str, dest_dir: Path
    ) -> tuple[Path, dict[str, int]] | None:
        """The original video of a video task, taken from the task backup (None for an image task).

        Args:
            settings: Address and login of the CVAT server.
            task_id: The CVAT task id.
            dest_dir: Folder where the video is written (created when missing).

        Returns:
            The path of the video file and its selection ``{start, stop, step}`` (frame indices of the
            video); None when the task is not made from a video.

        Raises:
            ToolError: the backup could not be made, downloaded or does not contain the video.
            Cancelled: the job was canceled while CVAT was making the backup.
        """
        api = self._api(settings)
        meta = api.get(f"/api/tasks/{task_id}/data/meta") or {}
        frames = list(meta.get("frames") or [])
        if len(frames) != 1 or int(meta.get("size") or 0) <= 1:
            return None
        start, stop, step = meta_selection(meta)
        answer = api.request("POST", f"/api/tasks/{task_id}/backup/export", timeout=UPLOAD_TIMEOUT)
        rq_id = str((answer or {}).get("rq_id") or "") if isinstance(answer, dict) else ""
        if not rq_id:
            raise ToolError("CVAT did not start the task backup.", "cvat_backup_failed")
        url = ""
        for _ in range(MAX_POLLS):
            check_cancelled()
            data = api.get(f"/api/requests/{rq_id}") or {}
            state = str(data.get("status", "")).lower()
            if state == "failed":
                raise ToolError(
                    f"CVAT could not make the task backup: {str(data.get('message') or '')[:200]}",
                    "cvat_backup_failed",
                )
            if state == "finished":
                url = str(data.get("result_url") or "")
                break
            wait_between_checks(POLL_INTERVAL)
        if not url:
            raise ToolError("CVAT did not finish the task backup in time.", "cvat_backup_timeout")
        url = on_server(api.url, url)
        dest_dir.mkdir(parents=True, exist_ok=True)
        archive = dest_dir / "backup.zip"
        try:
            self._download_to(api, url, archive, f"the backup of task {task_id}")
            return self._extract_video(archive, dest_dir, frames, (start, stop, step))
        finally:
            archive.unlink(missing_ok=True)

    @staticmethod
    def _download_to(api: Api, url: str, dest: Path, what: str) -> None:
        """Stream a CVAT download to ``dest`` in chunks, so that a large file never sits whole in memory.

        The caller removes a partial ``dest`` when this raises.

        Args:
            api: The REST client of the server.
            url: Absolute address of the file.
            dest: File that receives the bytes.
            what: Short description of the download, used in the error text.

        Raises:
            ToolError: CVAT cannot be reached (also in the middle of the download) or answers with an error.
        """
        try:
            r = api._http.request(  # noqa: SLF001
                "GET",
                url,
                auth=api._auth,  # noqa: SLF001
                timeout=cvat_http.timeouts(UPLOAD_TIMEOUT),
                stream=True,
            )
        except Exception:  # noqa: BLE001 - never echo the exception text
            raise cvat_http.unreachable(api.url) from None
        try:
            if r.status_code >= 400:
                raise ToolError(
                    f"CVAT error {r.status_code} while downloading {what}.",
                    "cvat_download_failed",
                    http=r.status_code,
                )
            chunks = r.iter_content(chunk_size=DOWNLOAD_CHUNK)
            with dest.open("wb") as out:
                while True:
                    try:
                        chunk = next(chunks, None)
                    except Exception:  # noqa: BLE001 - never echo the exception text
                        raise cvat_http.unreachable(api.url) from None
                    if chunk is None:
                        break
                    out.write(chunk)
        finally:
            r.close()

    @staticmethod
    def _extract_video(
        archive: Path, dest_dir: Path, frames: list[dict[str, Any]], selection: tuple[int, int, int]
    ) -> tuple[Path, dict[str, int]]:
        """Take the original video out of a task backup.

        Args:
            archive: The downloaded backup zip.
            dest_dir: Folder where the video is written.
            frames: The ``frames`` of the task meta (one entry for a video task).
            selection: The ``(start, stop, step)`` frame selection of the task.

        Returns:
            The path of the video file and its selection ``{start, stop, step}``.

        Raises:
            ToolError: the archive is not valid or does not contain the video.
        """
        start, stop, step = selection
        try:
            with zipfile.ZipFile(archive) as zf:
                names = [n for n in zf.namelist() if n.startswith("data/") and not n.endswith("/")]
                wanted = str(frames[0].get("name") or "")
                pick = next((n for n in names if n == f"data/{wanted}"), None) or next(
                    (n for n in names if Path(n).suffix.lower() in VIDEO_EXTENSIONS), None
                )
                if pick is None:
                    raise ToolError(
                        "The task backup does not contain the original video.", "cvat_backup_invalid"
                    )
                plain = normalise_relative(pick)  # a drive or stream (``Z:x``) would leave dest_dir
                if plain is None:
                    raise ToolError("The task backup holds an unsafe video name.", "cvat_backup_invalid")
                target = dest_dir / Path(plain).name  # the name only: nothing is written outside dest_dir
                with zf.open(pick) as src, target.open("wb") as out:
                    shutil.copyfileobj(src, out)
        except zipfile.BadZipFile:
            raise ToolError(
                "The task backup from CVAT is not a valid archive.", "cvat_backup_invalid"
            ) from None
        return target, {"start": start, "stop": stop, "step": step}
