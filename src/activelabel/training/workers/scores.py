"""The confidence a model is evaluated with, for the training workers and for the evaluation of a saved model.

Standalone like the workers (standard library only), so the application can import it too: a training run and
the evaluation of the model it saved must keep the same detections, or the same weights get two different mAP.
"""

from __future__ import annotations

#: Kinds whose answer is a list of objects with a confidence each (the others have one answer per image).
DETECTION_KINDS = ("detection", "keypoints", "instance", "obb")

#: Lowest confidence kept while a detector is evaluated: none, so the metrics (COCO style, an average over
#: every confidence) see every detection, whatever the ``score_thresh`` the person chose for pre-annotating.
#: A model that is barely trained answers with low scores only: a cut at 0.05 would leave it with no
#: detection and an mAP of 0, while its training run reported a positive one.
EVAL_SCORE_THRESH = 0.0
