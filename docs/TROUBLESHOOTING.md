# ActiveLabel — troubleshooting

Each entry is a symptom, its cause and what to do. An error of the HTTP API carries a `code` (the interface shows
its translated text); the code is named where there is one. The settings (`ACTIVELABEL_*`) are in the
[README](../README.md#settings); the training environment is explained in [TRAINING.md](TRAINING.md); the folders
of the workspace are in [DESIGN.md](DESIGN.md#data-on-disk). The same guide in Portuguese is the section
*Solução de problemas* of [GUIA.pt-BR.md](GUIA.pt-BR.md#solução-de-problemas).

When the fix is not here, *Download diagnostics* (see [Where the log is](#where-the-log-is-and-how-to-report-a-problem))
gives the data to attach to a report.

## Install and start

### `pip` refuses to install: it requires a different Python

- **Cause:** ActiveLabel needs Python 3.12 or newer (`requires-python` of `pyproject.toml`); `pip` of an older
  Python refuses the package.
- **Fix:** check with `python --version`, install Python 3.12 or newer, create the virtual environment with it
  (`python -m venv .venv`) and install again.

### `pip` cannot download (behind a proxy, or without internet)

- **Cause:** `pip` could not reach the package index.
- **Fix:** `pip` reads the standard variables of the shell it runs in: set `HTTPS_PROXY` (and `HTTP_PROXY`) to the
  address of the proxy, or `PIP_INDEX_URL` to the index of your network, then install again. The training
  environment is installed by the server with `pip` too, from the environment the server runs in, so start the
  server from a shell with the same variables (see [The training environment cannot be created](#the-training-environment-cannot-be-created-or-a-package-cannot-be-installed)).
  `PIP_INDEX_URL` does not change where PyTorch comes from: its packages are always fetched from the PyTorch index,
  or from the folder of wheels in the offline mode.
- **Fix without internet:** see [Offline mode](#offline-mode).

### The install picked versions that do not work together

- **Cause:** without `-c`, `pip` takes the newest versions `pyproject.toml` allows, and a new release may be
  incompatible.
- **Fix:** install with the tested versions: `python -m pip install -e . -c requirements-constraints.txt`
  (README, *Install*).

### The command `activelabel` is not found

- **Cause:** the virtual environment is not active.
- **Fix:** activate it (`.venv\Scripts\activate` on Windows, `source .venv/bin/activate` on Linux and macOS), or
  use the launcher of the repository, which runs the Python of the `.venv` folder next to it:
  `activelabel.cmd serve --open` or `./activelabel.sh serve --open`.

### The port 8090 is busy

- **Cause:** another program, or another ActiveLabel, listens on the port, and the server stops at start and says that
  the port is in use (exit code 1).
- **Fix:** start on another port, `activelabel serve --port 8091`, or stop the program that holds 8090. Check what
  it is before stopping it. The FiftyOne App has its own port (see [The FiftyOne App does not open](#the-fiftyone-app-does-not-open)).

### "The workspace … is already in use" (`workspace_in_use`)

- **Cause:** one server per workspace: a second `activelabel serve` on the same workspace would overwrite the
  files of the first and stop its trainings. The message names the folder, the address and the process of the server
  that holds it, and `serve` exits with code 1.
- **Fix:** open the address the message shows (the server is already running), or stop that server, or start this
  one on another workspace: `ACTIVELABEL_WORKSPACE=<folder> activelabel serve`. The lock is the file
  `<workspace>/server.lock`, held by the operating system while the server runs: it is released when the server
  ends, even after a crash, so a leftover file does not block the next start and must not be deleted by hand.

### "The workspace was written by a newer version" (`workspace_newer`)

- **Cause:** the workspace was last used by a newer ActiveLabel than the one installed; this one would drop the
  fields it does not know, so it refuses to open it, and changes nothing.
- **Fix:** update ActiveLabel (from a release: `python -m pip install -U <URL of the newer wheel>`, as in the README, *Install*; in a clone: `python -m pip install -U -e .` after `git pull`), or use another
  workspace.

### The page answers "403": `host_not_allowed` or `origin_not_allowed`

- **Cause:** the server answers only at its own address: `127.0.0.1`, `localhost`, `[::1]` or the address of
  `--host`, with its port. Another name (for example the name of the machine) gets `host_not_allowed`, and a change
  sent by a page of another site gets `origin_not_allowed`.
- **Fix:** open `http://127.0.0.1:<port>`. To use another name, list it in `ACTIVELABEL_ALLOWED_HOSTS`
  (names separated by commas). A script must send no `Origin` or `Referer` of another site
  (README, *Calling the API from a script*).

### Other machines cannot open the server, or get 401 `token_required`

- **Cause:** by default the server listens on `127.0.0.1`, so only this computer reaches it. With another
  `--host` (`0.0.0.0`, or the address of a network card) it listens on the network and makes an access token for
  that run; a request from another machine without the token gets HTTP 401 `token_required`. The service has no login.
- **Fix:** start with `activelabel serve --host 0.0.0.0` and open, from the other machine, the address printed at
  start: `http://<machine>:<port>/?token=...`. The first visit sets an `HttpOnly`, `SameSite=Strict` cookie and
  removes the token from the address. The token lives in memory: a new run makes a new one, and the old address
  stops working. This computer needs no token. If the name of the machine gets `host_not_allowed`, add it to
  `ACTIVELABEL_ALLOWED_HOSTS`. Use `--host` only on a network you trust.

### An upload fails: 413 `body_too_large`, 507 `not_enough_disk`

- **Cause:** a request body above `ACTIVELABEL_MAX_UPLOAD_MB` (default 20480) gets 413; one larger than the free
  space of the workspace or of the temporary folder (less a reserve kept for the system) gets 507. Both answer before
  anything is written.
- **Fix:** send fewer or smaller files at a time, raise `ACTIVELABEL_MAX_UPLOAD_MB`, or free disk space (see
  [Free disk space](#free-disk-space)).

### Importing a folder by path answers `import_path_off`

- **Cause:** importing by path is off until a folder is allowed.
- **Fix:** set `ACTIVELABEL_IMPORT_ROOT` to the folder whose sub-folders may be imported and restart the server.
  Uploads from the browser need no setting.

## The training environment

Training, pre-annotation, exports and other heavy jobs run in a separate Python environment that ActiveLabel
creates on first use, in `<workspace>/training/env` (or, on Windows, in a short folder under `%LOCALAPPDATA%` when
the workspace path is long; the choice is recorded in `<workspace>/training/env.json`). It needs internet the first
time (or the [offline mode](#offline-mode)).

### The training environment cannot be created, or a package cannot be installed

- **Cause:** the step that failed (creating the environment, or a `pip install`) is named in the error, which ends
  with `Details in <workspace>/training/install.log`. The usual reasons are no connection, a proxy, a full disk or
  a path too long.
- **Fix:** open `<workspace>/training/install.log`: it has the whole output of every command, and the last lines
  say what `pip` could not do. When the file passes 2 MB it is moved to `install.log.1` and a new one starts, so look
  in both. Then:
  - no connection or a proxy: start the server from a shell with `HTTPS_PROXY` (and `HTTP_PROXY`) set, or
    `PIP_INDEX_URL` pointing to the index of your network, and run again (the setting must be there before the
    server starts, because the server passes its environment to `pip`);
  - no connection at all: [Offline mode](#offline-mode);
  - disk: [Not enough disk space](#not-enough-disk-space-for-the-training-packages-train_env_no_space);
  - a path of Windows: [A path is too long](#a-path-is-too-long-for-windows-path_too_long).
  A half-made environment is removed when its creation fails, and the next run tries again.

### Not enough disk space for the training packages (`train_env_no_space`)

- **Cause:** before the environment is created or anything is installed, the free space where it goes is compared with
  an estimate for the missing packages (several GB for PyTorch with CUDA). Too little stops the run before any
  download; the message gives the MB needed and free.
- **Fix:** free space (see [Free disk space](#free-disk-space)) or move the workspace to another disk
  (`ACTIVELABEL_WORKSPACE`).

### A path is too long for Windows (`path_too_long`)

- **Cause:** Windows refuses paths of more than 260 characters. The environment goes to a short folder under
  `%LOCALAPPDATA%` when the workspace path is long, but when that is long too, or Windows refuses a path while installing or
  downloading (`WinError 206`), the run fails with `path_too_long`.
- **Fix:** move the workspace to a shorter path (for example `C:\activelabel`, with
  `ACTIVELABEL_WORKSPACE`) or turn on long paths in Windows, and run again.

### Offline mode

- **Situation:** a computer without internet, or a network that blocks downloads.
- **Fix:** start the server with `ACTIVELABEL_OFFLINE=1` (`1`, `true`, `yes` or `on`). The workers then never use
  the network (Hugging Face and Ultralytics are told to stay offline) and `pip` installs only from a folder of wheels
  (`--no-index --find-links`): `<workspace>/training/wheels`, or the folder in `ACTIVELABEL_WHEELS`. Put there the wheels
  of the training packages with their dependencies, for the Python and the system of that computer, before the first
  run. Pretrained weights must already be in the [weights cache](#weights-cannot-be-downloaded-weights_download_failed);
  a model whose weights are not there cannot be used.
- **Error `offline_wheels_missing`:** the offline mode is on and the folder of wheels does not exist: create it
  and put the wheels there, or point `ACTIVELABEL_WHEELS` to their folder. The message gives the folder.
- *Settings*, section *Weights and cache*, card *Pretrained weights*, says when the offline mode is on.

### Weights cannot be downloaded (`weights_download_failed`)

- **Cause:** a run, pre-annotation or export downloads the pretrained weights of its model, and the download
  failed (no internet, a proxy, or the server refused). By default the weights are deleted when the job ends, so
  the next job downloads them again.
- **Fix:** check the connection and the proxy variables (above) and run again, or train from scratch (no pretrained
  weights). To download once and keep them, turn on *Keep the pretrained weights that are downloaded* in
  *Settings*, *Weights and cache*, card *Pretrained weights* (off by default): the weights go to `<workspace>/training/weights-cache`,
  the card shows the size, and *Clear the cache* deletes them (the API refuses it with 409 `busy_training` while a
  training, pre-annotation, export or similarity map waits or runs). Run each model once with a connection, and
  later runs, also in the offline mode, download nothing.

### The GPU is not used

- **Cause and fix, in the order to check:**
  1. The device is chosen in the field *Device* of the *New run* dialog (*Automatic*, *CPU*, *GPU n*, *Apple GPU
     (MPS)*), which lists only the devices of this computer. *Automatic* takes a CUDA GPU when there is one, else
     Apple MPS, else the CPU. A device the computer does not have is refused (400 `device_unavailable`; a name that is
     not a device: `device_invalid`).
  2. NVIDIA GPUs are found with `nvidia-smi`: run it in a terminal. If it fails, install or update the NVIDIA driver.
  3. PyTorch with GPU support is installed only when the driver has a CUDA build of the pinned PyTorch; with an older
     driver the CPU build is installed. Update the driver.
  4. A CPU build left from a time without a GPU is replaced by the GPU build at the next run once a GPU with a
     supported CUDA is found (a download of several GB): the dialog warns about it, and `GET /api/training/environment`
     says it with `build_mismatch`. To redo it from the start, [remove the environment](#recreate-the-training-environment).
  5. The `run.json` of a run records the device asked for (`device_choice`) and the one the worker found (`device`).
- **"Not even a batch of 1 image fits in the GPU memory" (`out_of_memory`):** lower the image size or train on the
  CPU.
- **"The computer ran out of memory (RAM)" (`host_out_of_memory`):** close other programs, lower the batch size or
  the image size, and resume the run (*Resume*): it goes on from its last epoch. It also covers the Windows
  message "The paging file is too small".

### A licence is asked (`licence_not_accepted`)

- **Cause:** a model of the catalogue uses a package with a licence that needs your acceptance (Ultralytics, AGPL-3.0)
  before it is installed or used.
- **Fix:** accept it when the dialog asks, or in *Settings*, *Accepted licences*, where it can also be revoked
  (see [TRAINING.md](TRAINING.md#licences)).

### Recreate the training environment

- **Situation:** the environment is broken, a package is at the wrong version, or the space is needed.
- **Fix:** *Settings*, *Components*, *Training environment*, *Remove the environment* (the API:
  `DELETE /api/training/environment` with `{"confirm": true}`; without it, 400 `confirm_required`; while a training,
  pre-annotation, export or similarity map waits or runs, 409 `busy_training`: wait or cancel it; the warm workers of click-to-segment and text search are stopped first,
  and a folder another program still holds gives 409 `environment_in_use`: close it or restart, then remove again). Runs, models and
  projects are not deleted; the next training, pre-annotation or export creates the environment again and installs the
  packages it needs. Removing the folder by hand also works, with the server stopped.

## FiftyOne

### "FiftyOne is not installed" (501 `fiftyone_not_installed`)

- **Cause:** FiftyOne is an extra of the package. Without it everything else works, and what needs it says so.
- **Fix:** the command of the message, which points at the wheel of the running version
  (`python -m pip install "activelabel[fiftyone] @ <URL of the wheel>"`; in a clone, `python -m pip install -e ".[fiftyone]"`; *Settings*, *Components*,
  shows and copies it), then restart the server.

### The FiftyOne database does not respond (503 `fiftyone_unavailable`)

- **Cause:** FiftyOne keeps its data in a MongoDB that it starts by itself, one per machine, and it did not answer.
  Another program that uses FiftyOne on the same machine may be holding it.
- **Fix:** try again; if it keeps failing, close the other program that uses FiftyOne and restart ActiveLabel. The
  details are in the server log ([Where the log is](#where-the-log-is-and-how-to-report-a-problem)).

### The FiftyOne database does not start (503 `fiftyone_db_folder_in_use` or `fiftyone_db_not_started`)

- **Cause:** on first use ActiveLabel starts FiftyOne's database (a `mongod`) and tries a second time when it does not
  start. Most often an older `mongod`, left by an ActiveLabel that was closed abruptly, still uses the database
  folder: the message then gives its process id and the folder. When the server ends normally (Ctrl+C), the `mongod`
  it started ends with it.
- **Fix:** end the process named in the message (Task Manager, or `kill`) or restart the computer, then try again;
  the server does not need a restart. Without a process named, restart ActiveLabel and read the server log and the
  database log (`mongo.log`, path in the message).

### The FiftyOne App does not open

- **Cause:** the App uses port 5161 (or the one in `ACTIVELABEL_FIFTYONE_PORT`), moving to the next free one when it
  is busy; a port where the App of another program already answers is skipped. Starting the App waits at most 2
  minutes, and an App that does not answer in time is dropped, with the activity failing with a message.
- **Fix:** try again; set `ACTIVELABEL_FIFTYONE_PORT` to a free port; check the server log. Its links point to
  `http://localhost:<port>`, so open them on the computer where the server runs.

## Data, log and disk

### Where the data is, and how to back it up

- Everything lives in the workspace folder: `~/.activelabel`, or the one in `ACTIVELABEL_WORKSPACE`. Each project is
  `<workspace>/projects/<id>/` (images, annotations, tasks, dataset versions, runs, models), `training/` holds the
  training environment and its log, `logs/` the server log (the folders are in [DESIGN.md](DESIGN.md#data-on-disk)).
  Passwords and tokens are not in it: they live in the system keyring, and must be entered again on another computer.
- **Backup:** stop the server and copy the whole workspace folder (or a project's folder). `training/env` can be left
  out: it is installed again. A running server is writing, so do not copy a workspace in use.
- **One project, to another workspace:** the *Edit* button of the project, section *Export project*, makes a zip
  (optionally with the saved models and the finished runs); *Import package*, on the *Projects* page, creates a new
  project from it. See [Export and import a project](#export-and-import-a-project).
- **Annotations:** each change that removes or rewrites annotations first makes a backup copy (the newest 20 are
  kept); the *Safety copies* of the *Annotations* step list them, and a copy can be restored (see
  [ANNOTATION.md](ANNOTATION.md)).

### Where the log is, and how to report a problem

- The server log is `<workspace>/logs/activelabel.log` (older parts as `.1` to `.4`, turned over at 5 MB); it keeps the
  messages of ActiveLabel, the errors of the server with their traceback, and the requests that change data and
  the answers with an error. It is there after the console window is closed. The log of the training environment is
  `<workspace>/training/install.log`, and each run has its own `log.txt`.
- **Download diagnostics** (*Baixar diagnóstico*): *Settings*, section *Workspace*, card *Diagnostics*; a `.zip` with the server log, the
  versions, the queue, the activities, the integrity check of the projects and the training environment (its install
  log, record and `pip freeze`, and the device data). Passwords, tokens and the home folder are left out. Attach it to
  the report of a problem (`GET /api/diagnostics`).
- **Check integrity** (*Verificar integridade*), in *Settings*: checks every project, one at a time, and lists images
  without a file, dataset versions with images that left and annotations of images that do not exist; *See and fix*
  opens the *Integrity* tab of that project's *Images* step, where the repairs are.
- *Unexpected error on the server* (500 `internal_error`): the log has the traceback.

### Free disk space

- **In a project:** the *Edit* button, section *Storage*, shows what the project takes (images, dataset versions, runs,
  checkpoints, models, exports, backups, analyses). *Remove checkpoints of completed runs* asks first and deletes the `last.pt` of
  completed runs that were not saved as a model (they keep `best.pt`, and lose only *Resume*); the `last.pt` of a run that
  failed or was canceled is its resume point and stays, unless *Also the resume points* is ticked in the question
  (`confirm_required` through the API without `confirm`; `resume_points` includes those runs); *Delete runs not saved older than N days*
  (1 to 3650; `invalid_days` outside this) deletes the ended runs not saved as a model, after a confirmation that
  cannot be undone (`confirm_required` through the API). Runs that are queued, running or saved as a model are never
  touched. The API is `GET /api/projects/{id}/storage`, `GET …/storage/old-runs?days=N`,
  `POST …/storage/remove-checkpoints` and `POST …/storage/delete-old-runs`.
- **Whole workspace:** remove the [training environment](#recreate-the-training-environment) and
  [clear the weights cache](#weights-cannot-be-downloaded-weights_download_failed). The disk of deleted projects that
  are not yet removed from the workspace is shown in *Storage* as a note.

### Export and import a project

- **Export:** *Edit* of the project, *Export project*. It runs as an activity (it can be cancelled) and the zip
  downloads when ready. The zip holds `format.json`, `package.json` and `project/` (images, annotations, tasks, dataset
  versions, curation, the address of the CVAT link, and optionally the saved models and the finished runs). It never
  holds backups, logs, analyses that can be made again, checkpoints, a run waiting or running, or credentials. The file
  stays on the server for a few hours: afterwards, 404 `export_gone` (export again); 409 `export_not_ready` before it
  finishes; 404 `export_not_found` when the server restarted.
- **Import:** *Import package*, on the *Projects* page. It checks everything before writing, and creates a new project
  (a new id; the name gets a number if it is taken). Errors (HTTP 400): `package_invalid` (not a package of
  ActiveLabel), `package_newer` (made by a newer version: update ActiveLabel), `package_path_unsafe` (a path in the zip
  that is not allowed), `package_too_large` (larger than an import accepts) and `not_enough_disk`. A package of an older
  format is migrated.
- After an import, enter the CVAT user and password again if the project was linked: they are not in the package.

### Export and import a model

- **Export:** step *Models*, *Model package (.zip)* (*Pacote do modelo*): for a model trained in the app (a public
  model or one of your own cannot be packed: 400 `model_not_packable`; without the weights file, 400
  `model_file_missing`).
- **Import:** step *Models*, *Import package*, with the zip of another project. Errors (HTTP 400):
  `package_no_file`, `package_not_a_model` (not a model package), `package_newer`, `package_path_unsafe`,
  `not_enough_disk`, `package_model_unknown` (this ActiveLabel does not have that model in its catalogue),
  `package_wrong_task` (the model is for another kind of task than the project type), `package_classes_mismatch`
  (the project lacks classes of the model; the message lists the missing ones and the model's classes: add them or
  import into a project that has them) and `package_hash_mismatch` (a file does not match its SHA-256: the package is
  damaged or was changed).
