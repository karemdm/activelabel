"""Service settings, read from environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


def _at_least_one(text: str) -> int:
    """A whole number setting that is never below 1.

    Args:
        text: The value of the variable (may be empty or not a number).

    Returns:
        The number, or 1 when ``text`` is empty, not a whole number or below 1.
    """
    try:
        return max(1, int(text.strip()))
    except ValueError:
        return 1


def _megabytes(text: str, default: int) -> int:
    """A size setting in megabytes.

    Args:
        text: The value of the variable (may be empty or not a number).
        default: The value when ``text`` is empty, not a whole number or below 1.

    Returns:
        The number of megabytes.
    """
    try:
        value = int(text.strip())
    except ValueError:
        return default
    return value if value >= 1 else default


@dataclass(frozen=True)
class Settings:
    """Settings of the service.

    Attributes:
        workspace: ``ACTIVELABEL_WORKSPACE``: projects, images and annotations live here (empty or unset:
            ``~/.activelabel``).
        language: ``ACTIVELABEL_LANG``: default interface language (``en`` or ``pt``).
        import_root: ``ACTIVELABEL_IMPORT_ROOT``: folders on this machine that may be imported
            by path (besides uploads from the browser). Empty: importing by path is off.
        allowed_hosts: ``ACTIVELABEL_ALLOWED_HOSTS``: host names, separated by commas, the server also
            answers at (besides ``127.0.0.1``, ``localhost``, ``[::1]`` and the address it listens on), for
            example a name of this machine on the local network.
        queue_cpu: ``ACTIVELABEL_QUEUE_CPU``: jobs that may run at the same time on the processor lane of the
            work queue (empty, invalid or below 1: 1).
        queue_gpu: ``ACTIVELABEL_QUEUE_GPU``: jobs that may run at the same time on each GPU lane of the
            work queue (empty, invalid or below 1: 1).
        max_upload_mb: ``ACTIVELABEL_MAX_UPLOAD_MB``: the largest request body, in MB, the server takes (an
            upload of images, a video, weights); a larger one gets HTTP 413 ``body_too_large`` before it is
            written (empty, invalid or below 1: 20480, the 20 GB an image zip may expand to).
    """

    workspace: Path = Path.home() / ".activelabel"
    language: str = "en"
    import_root: Path | None = None
    allowed_hosts: tuple[str, ...] = ()
    queue_cpu: int = 1
    queue_gpu: int = 1
    max_upload_mb: int = 20 * 1024

    @classmethod
    def from_env(cls, environ: dict[str, str] | None = None) -> Settings:
        """Build settings from the environment.

        Args:
            environ: the variables to read; None reads ``os.environ`` (injectable for tests).

        Returns:
            The settings, with defaults for what is unset or empty.
        """
        env = os.environ if environ is None else environ
        default = cls()
        root = env.get("ACTIVELABEL_IMPORT_ROOT", "").strip()
        workspace = env.get("ACTIVELABEL_WORKSPACE", "").strip()  # empty means not set, not "."
        return cls(
            workspace=Path(workspace).expanduser() if workspace else default.workspace,
            language=env.get("ACTIVELABEL_LANG", "").strip() or default.language,
            import_root=Path(root).expanduser().resolve() if root else None,
            allowed_hosts=tuple(
                name.strip() for name in env.get("ACTIVELABEL_ALLOWED_HOSTS", "").split(",") if name.strip()
            ),
            queue_cpu=_at_least_one(env.get("ACTIVELABEL_QUEUE_CPU", "")),
            queue_gpu=_at_least_one(env.get("ACTIVELABEL_QUEUE_GPU", "")),
            max_upload_mb=_megabytes(env.get("ACTIVELABEL_MAX_UPLOAD_MB", ""), default.max_upload_mb),
        )

    @property
    def projects_dir(self) -> Path:
        """Folder with one sub-folder per project.

        Returns:
            ``<workspace>/projects``.
        """
        return self.workspace / "projects"
