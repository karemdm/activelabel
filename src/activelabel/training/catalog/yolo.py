"""The Ultralytics YOLO models: generations, sizes, tasks and their parameters."""

from __future__ import annotations

from activelabel.training.catalog.types import (
    CLOSE_MOSAIC,
    MOSAIC,
    ULTRA,
    YOLO_CHOICES,
    YOLO_DEFAULTS,
    YOLO_WITHOUT,
    ModelSpec,
)

#: Ultralytics generations (#632), the default first; YOLO12 is not offered (owner's decision). Every
#: generation has pretrained weights for every task and size (release v8.4.0 of ``ultralytics/assets``).
YOLO_GENERATIONS = (("yolo26", "YOLO26"), ("yolo11", "YOLO11"), ("yolov8", "YOLOv8"))
YOLO_SIZES = "nsmlx"
#: ``(id suffix, project type, kind of task)`` of the Ultralytics tasks ActiveLabel trains.
YOLO_TASKS = (
    ("", "detection", "detection"),
    ("-seg", "segmentation", "instance"),
    ("-pose", "keypoints", "keypoints"),
    ("-cls", "classification", "classification"),
)
#: Batch by size (n/s small, l/x large): what fits a common GPU at the default input size.
YOLO_BATCH = {"n": 16, "s": 16, "m": 8, "l": 4, "x": 4}
#: Parameters in millions, from Ultralytics' published tables, by generation and task (sizes n s m l x);
#: YOLO26 from https://docs.ultralytics.com/models/yolo26/.
YOLO_PARAMS: dict[tuple[str, str], tuple[float, ...]] = {
    ("yolov8", ""): (3.2, 11.2, 25.9, 43.7, 68.2),
    ("yolov8", "-seg"): (3.4, 11.8, 27.3, 46.0, 71.8),
    ("yolov8", "-pose"): (3.3, 11.6, 26.4, 44.4, 69.4),
    ("yolov8", "-cls"): (2.7, 6.4, 17.0, 37.5, 57.4),
    ("yolo26", ""): (2.4, 9.5, 20.4, 24.8, 55.7),
    ("yolo26", "-seg"): (2.7, 10.4, 23.6, 28.0, 62.8),
    ("yolo26", "-pose"): (2.9, 10.4, 21.5, 25.9, 57.6),
    ("yolo26", "-cls"): (2.8, 6.7, 11.6, 14.1, 29.6),
    ("yolo11", ""): (2.6, 9.4, 20.1, 25.3, 56.9),
    ("yolo11", "-seg"): (2.9, 10.1, 22.4, 27.6, 62.1),
    ("yolo11", "-pose"): (2.9, 9.9, 20.9, 26.2, 58.8),
    ("yolo11", "-cls"): (1.6, 5.5, 10.4, 12.9, 28.4),
}
#: Size in MiB of the official ``.pt`` files (fp16 checkpoints, release v8.4.0 of ``ultralytics/assets``), by
#: generation and task (sizes n s m l x). The other generations use the estimate from their parameters.
YOLO_FILE_MB: dict[tuple[str, str], tuple[float, ...]] = {
    ("yolo26", ""): (5.29, 19.48, 42.21, 50.75, 113.17),
    ("yolo26", "-seg"): (6.41, 22.38, 52.21, 60.75, 135.55),
    ("yolo26", "-pose"): (7.51, 23.03, 46.77, 55.31, 120.39),
    ("yolo26", "-cls"): (5.52, 12.99, 22.39, 27.21, 56.85),
}
#: The architecture each family proposes first (the dialog's default).
DEFAULT_ARCH = {"ultralytics": "YOLO26"}
#: GPU memory from which the dialog proposes a medium model rather than a small one.
LARGE_GPU_MB = 8 * 1024


def device_size(gpu_memory_mb: int | None, on_gpu: bool) -> str:
    """The size the dialog proposes first for this computer: n on the CPU, s on a small GPU, m on a large one.

    Args:
        gpu_memory_mb: memory of the GPU, in MiB (``None`` when not known).
        on_gpu: whether the training runs on a GPU.

    Returns:
        ``n``, ``s`` or ``m``.
    """
    if not on_gpu:
        return "n"
    return "m" if gpu_memory_mb is not None and gpu_memory_mb >= LARGE_GPU_MB else "s"


def yolo_models() -> list[ModelSpec]:
    """The Ultralytics YOLO models (trained by ``workers/yolo.py`` once the AGPL license is accepted).

    Returns:
        One spec per generation, size and task.
    """
    out = []
    for suffix, ptype, kind in YOLO_TASKS:
        for gen, name in YOLO_GENERATIONS:
            params = YOLO_PARAMS.get((gen, suffix))
            files = YOLO_FILE_MB.get((gen, suffix))
            for k, size in enumerate(YOLO_SIZES):
                out.append(
                    ModelSpec(
                        f"{gen}{size}{suffix}",
                        f"{name}{size}{suffix}",
                        (ptype,),
                        "ultralytics",
                        kind,
                        ULTRA,
                        224 if kind == "classification" else 640,
                        notes="Ultralytics is licensed AGPL-3.0: accept the license before it is installed.",
                        params=(MOSAIC, CLOSE_MOSAIC),
                        defaults={**YOLO_DEFAULTS, "batch_size": YOLO_BATCH[size]},
                        arch=name,
                        variant=size,
                        params_m=params[k] if params else None,
                        file_mb=files[k] if files else None,
                        choices=YOLO_CHOICES,
                        without=YOLO_WITHOUT,
                    )
                )
    return out
