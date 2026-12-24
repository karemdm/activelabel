"""Names shared by several packages: job states and image states.

One place for the words that the API, the files and the interface agree on, so a state is spelled once.
``activelabel.jobs.jobs`` and ``activelabel.images.manifest`` re-export these for the code that already
imports them from there.
"""

from __future__ import annotations

# State of a job (a background activity, a training run, a pre-annotation run)
QUEUED, RUNNING, DONE, FAILED, CANCELLED = "queued", "running", "done", "failed", "cancelled"
FINISHED = (DONE, FAILED, CANCELLED)
#: States of a job that has not ended yet: it is waiting in the queue or running.
UNFINISHED = (QUEUED, RUNNING)

# Scale of the progress bar of a job that prepares the FiftyOne dataset and opens the App: the dataset
# takes the first DATASET_STEPS of PROGRESS_STEPS, starting or switching the App the rest
PROGRESS_STEPS = 100
DATASET_STEPS = 70

# State of an image in a project's manifest
ACTIVE = "active"
EXCLUDED = "excluded"

#: Environment variable ``activelabel serve`` sets to its own address: the FiftyOne plugin calls back there.
SERVER_URL_ENV = "ACTIVELABEL_SERVER_URL"

#: The checkpoint a training worker writes every epoch in its run folder: a run resumes from it, the storage
#: cleanup removes it and a project package leaves it out.
CHECKPOINT = "last.pt"
