"""Names shared by several packages: job states and image states.

One place for the words that the API, the files and the interface agree on, so a state is spelled once:
every module imports a state from here, never from the module that happens to use it.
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

#: Environment variable ``activelabel serve --ssl-certfile`` sets to its certificate: the FiftyOne plugin,
#: which calls the server back over HTTPS on this computer, trusts exactly that certificate (#3802).
SERVER_CERT_ENV = "ACTIVELABEL_SERVER_CERT"

#: The cookie that carries the access token of a server open to the network (#903): the server sets it, the
#: batch commands send it.
TOKEN_COOKIE = "activelabel_token"

#: The checkpoint a training worker writes every epoch in its run folder: a run resumes from it, the storage
#: cleanup removes it and a project package leaves it out.
CHECKPOINT = "last.pt"
