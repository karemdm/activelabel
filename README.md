# ActiveLabel

[![ci](https://github.com/karemdm/activelabel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/karemdm/activelabel/actions/workflows/ci.yml?query=branch%3Amain)

Image datasets from curation to trained models, step by step, in a simple web interface
(English and Portuguese, light and dark theme).

A project goes from images to a trained model in six steps, in two groups: **Data** (images,
annotations, curation) and **Model** (data split, training, models). A trained model can then
pre-annotate new images, which a person reviews in CVAT or FiftyOne and feeds back into the next
training.

```mermaid
flowchart TB
  subgraph G1["Data"]
    direction LR
    A["1 Images"] --> B["2 Annotations"] --> C["3 Curation"]
  end
  subgraph G2["Model"]
    direction LR
    D["4 Data split"] --> E["5 Training"] --> F["6 Models"]
  end
  subgraph G3["Improve the model"]
    direction LR
    N["New images"] --> P["Pre-annotate"] --> X["Next images"] --> R["Annotate and review"]
  end
  G1 --> G2
  G2 -- "current model" --> G3
  G3 -- "reviewed images" --> G2
```

The current model pre-annotates new images, *Next images* picks the ones worth annotating first (the most
uncertain for the model, unlike each other), a person annotates and reviews them, and the reviewed images go into
a new split and a new training (the arrows between *Model* and *Improve the model*). Each batch is a round, and
the rounds show the metric of the model saved after each one.

Guia em português: [docs/GUIA.pt-BR.md](docs/GUIA.pt-BR.md). Engineering overview with diagrams:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md).

**Names in the interface.** This page and the other documents quote the English interface. The
Portuguese interface has the same screens; its names are given once in parentheses where they are not
obvious (for example *Gallery* (*Galeria*)). *Task*, *Job* and *Fold* are the same word in both languages,
as in CVAT. The full list is in
[`src/activelabel/i18n/pt.json`](src/activelabel/i18n/pt.json).

## Install

Python 3.12 or newer. ActiveLabel is not on PyPI: one `pip` command installs the wheel of a release from
GitHub, with no git and no account.

**From the release wheel** (to use it):

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate    Linux/macOS: source .venv/bin/activate
python -m pip install https://github.com/karemdm/activelabel/releases/download/v0.8.2/activelabel-0.8.2-py3-none-any.whl
python -m pip install "activelabel[fiftyone] @ https://github.com/karemdm/activelabel/releases/download/v0.8.2/activelabel-0.8.2-py3-none-any.whl"  # instead of the line above: the core plus FiftyOne
activelabel serve --open
```

The command names version 0.8.0; the [Releases](https://github.com/karemdm/activelabel/releases) page has the
newest one (replace the version in both places of the URL). The same wheel can be downloaded and installed from
the folder of the file: `python -m pip install "./activelabel-0.8.0-py3-none-any.whl"`.

**From a clone** (to develop, or to run the newest code of `main`; it needs git):

```bash
git clone https://github.com/karemdm/activelabel.git
cd activelabel
python -m venv .venv
# Windows: .venv\Scripts\activate    Linux/macOS: source .venv/bin/activate
python -m pip install -e .              # the core
python -m pip install -e ".[fiftyone]"  # the core plus FiftyOne (".[all]" is the same; ".[dev]" includes it)
python -m pip install -e ".[dev]"       # to develop: FiftyOne plus the test and lint tools
```

`requirements-constraints.txt` lists the versions of the dependencies that the tests ran with. Installing with
it (`python -m pip install -e . -c requirements-constraints.txt`, and the same with `".[fiftyone]"`; from a
release, download the file of the same tag) gives those versions, so a newer, incompatible release of a
dependency does not break a new installation. Without `-c`, pip takes the newest version that `pyproject.toml` allows. How the file is made is in
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md), *Constraints of the dependencies*.

The core is a light install: projects, images, curation measures and the similarity map, annotations,
tasks, videos, CVAT synchronisation, datasets, training and pre-annotation. The extra adds FiftyOne:

| Install | What you get |
| --- | --- |
| the core (no extra) | everything above; the training packages are not part of it, they go to a separate training environment installed on first use ([docs/TRAINING.md](docs/TRAINING.md)) |
| the extra `[fiftyone]` (or `[all]`) | also the FiftyOne App, the FiftyOne annotation tool, the import of a CVAT task that belongs to no project (read with FiftyOne's CVAT reader) and the similarity map in the App |

Without FiftyOne, the features of the extra answer HTTP 501 `fiftyone_not_installed` with the install
command, and the rest works. *GET /api/features* tells what is installed and how much space the training
environment takes; *DELETE /api/training/environment* removes that environment (the next run installs what
it needs again). See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md), *Light install*.

If the install or the training environment fails (a Python below 3.12, a proxy, a busy port, no GPU, a long path on
Windows), see [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

*App settings*, at the foot of the sidebar, holds the language and the theme (light, dark or the system's), *Components*
and the workspace tools. The server log is in `<workspace>/logs/activelabel.log`; *Download diagnostics* gives a
zip with the log, the versions, the queue, the jobs, the integrity check of the projects and the training
environment, to attach to a problem report (passwords, tokens and the home folder are left out). *Check
integrity* checks every project, one at a time, and lists the problems of each; *See and fix* opens that
project's *Integrity* tab, where the repairs are.

## Run

```bash
activelabel serve --open
```

Options of `serve`: `--host` (default `127.0.0.1`), `--port` (default `8090`) and `--open` (opens
the browser); `activelabel --version` shows the installed version. With another `--host` than a loopback address (`0.0.0.0`, the address of a network card), other
machines of the network can reach the server: `serve` then makes an access token for that run and prints the
address to open with it (`http://<machine>:<port>/?token=...`). The first visit with the token sets an
`HttpOnly`, `SameSite=Strict` cookie and drops the token from the address; a request from another machine
without it gets HTTP 401 (`token_required`). Requests from this computer need no token. Without activating the environment, use the launcher of the repository, which runs
the Python of the `.venv` folder next to it: `activelabel.cmd serve --open` (Windows) or
`./activelabel.sh serve --open` (Linux, macOS). The interface opens at `http://127.0.0.1:8090`.

The service has no login: keep the default host `127.0.0.1` unless you are on a trusted network.

A busy port, a workspace already in use, the access token and where the log is: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## How it works

**New project** (not a step): name, description and **type** (classification, detection,
segmentation, keypoints or regression). The project number is automatic. Classes are optional, except that a keypoints project asks for its point names (one per line) and a regression project for at least one target; they can
come from the annotation files, or be typed (Enter or a comma adds a class) or pasted as a list. A project that already exists in CVAT can
be imported instead ([docs/IMPORT.md](docs/IMPORT.md)). The project page then opens on its
overview: the six steps in two groups, each with a marker (done, needs attention, in progress), its number and
its status, and one button to go on with the next step.
Inside a project the accent colour is the one of its type (for example teal for classification, violet for
detection), always with the type's icon and name; the home page stays blue.
(In ActiveLabel a *task* is a package of images, as in CVAT; the kind of
project is its *type*.)

### Data

1. **Images** has three tabs. *Gallery* (*Galeria*) is the grid of images, with a tab per task (each with its number of images), filtered by job and by the side filters (status,
   classes, object size, objects per image, and the part of the newest data split version; each value shows how
   many images it has). The labels show over the
   thumbnails in the colour of their class (*Annotations* turns them off), a slider sets the thumbnail size, and
   the images sort by project order, oldest first, name or most objects. *Select all (N)* in the top row marks
   every image of the filter and then turns into *Clear selection (n)*; Shift+click marks a range, space the card
   in focus, Ctrl+A everything and Esc clears. The selection gets a one-line bar at the top of the grid, kept in
   view while scrolling, with their class, *Open in annotator*, *Edit in FiftyOne* and *Exclude selected*.
   *Tasks and jobs* (*Tasks e jobs*) lists the tasks (one upload, or one video, is one task) split
   into jobs of a chosen size, as in CVAT; *New task* takes files, a folder, a .zip or a video. In a
   classification project, images in class folders (a folder or .zip with one sub-folder per class) can
   become their classes right after the upload, with a preview of the classes found.
   Files are stored unchanged (the kind of an image is decided by its content, not its extension),
   identical images are added once and unreadable files are listed with the reason. Each task and job has
   an open menu: *Edit in FiftyOne* (*Editar no FiftyOne*) and *Open in CVAT* (*Abrir no CVAT*), an entry
   that cannot be used yet being disabled with the reason (for example, CVAT not set up); FiftyOne does not edit keypoints, so a keypoints project offers *View in
   FiftyOne* and edits its points in the image window (*Edit points*) or in CVAT. *Integrity* (*Integridade*) checks,
   without changing anything, for images whose file is gone, split versions with missing images and annotations of
   images the project does not have; after a confirmation it removes the images without file (and the split versions
   that use them) or rebuilds the thumbnails. See [docs/TASKS.md](docs/TASKS.md) and [docs/VIDEO.md](docs/VIDEO.md).
2. **Annotations** (optional) has six tabs in two groups: *View* (*Summary*, *Next images*) and *Bring in*
   (*Pre-annotate*, *Import*, *CVAT*, *FiftyOne*); on a phone each group is a row, so the open tab stays in view. *Open in CVAT* (*Abrir no CVAT*), in the CVAT tab, opens the linked CVAT
   project (or the task or job chosen there), and *Edit in FiftyOne* (*Editar no FiftyOne*), in the FiftyOne tab, sends the images and opens the App to edit them;
   when the project cannot be opened in CVAT yet (not set up, not linked, not in CVAT yet), the tab says why in one line instead of a button. The edits come back:
   through *Compare with CVAT* and through a FiftyOne edit session.
   - *Summary* (*Resumo*): what the project has, as tiles (images annotated, annotations, classes with
     annotations, to review) and the top classes, with a search and *Show all*.
   - *Pre-annotate* (*Pré-anotar*): a saved model, or a public pretrained one (COCO), suggests
     labels for the images of a task; in the FiftyOne App they show in their own field (`predictions`),
     are fixed with the mouse and accepted into the ground truth (*Aceitar pré-anotações*). A regression
     model suggests values, accepted or rejected one by one in the Images cards; see
     [docs/PREANNOTATE.md](docs/PREANNOTATE.md).
   - *Next images* (*Próximas imagens*): the active-learning cycle in one place. It ranks the images nobody
     annotated by the uncertainty of a pre-annotation run (entropy, margin or least confidence for
     classification; mean or lowest box confidence or count disagreement for detection, keypoints and
     instances; pixel confidence for semantic segmentation) and spreads the batch over the similarity map
     (k-center or balanced groups), or uses diversity alone before any model. *Start round in Images* or
     *in FiftyOne* opens the batch; *Assisted review* opens the pre-annotations to review from the least
     confident; *Rounds* shows each round with the model saved after it and its metric. See
     [docs/ACTIVE_LEARNING.md](docs/ACTIVE_LEARNING.md).
   - *CVAT*: link the project to CVAT and synchronise annotations in both directions with
     *Compare with CVAT* (*Comparar com o CVAT*), a review, and *Apply synchronisation*
     (*Aplicar a sincronização*); see [docs/ANNOTATION.md](docs/ANNOTATION.md) and
     [docs/SYNC.md](docs/SYNC.md).
   - *FiftyOne*: edit annotations in the FiftyOne App and bring them back after a review; the label
     schema the App needs is written by ActiveLabel, and a safety copy of the annotations is made before
     anything is replaced (the newest 20 are kept).
   - *Import* (*Importar*): drop annotation files (or a .zip). The format is
     detected (COCO JSON, YOLO txt with `data.yaml`/`classes.txt`, Pascal VOC XML, CVAT for images or
     video XML, MOT, class folders), the files are matched with the images and a
     report (which takes the place of the drop zone) shows what was found and any problem. Labels that do
     not have the shape of the project's type are reported and left out. Nothing is imported until you choose *Import*,
     *Change the type to {task} and import*, *Convert to {task} and import* (for example outlines to
     boxes) or *Discard*; when the project already has annotations you also choose *Complete* (only
     images without annotations are filled), *Add objects* (annotated images also get the objects of the file
     they do not have yet) or *Replace*. Files made for a whole video go to a video task by frame number
     ([docs/VIDEO.md](docs/VIDEO.md)).

   Review in CVAT goes only through the synchronisation (docs/SYNC.md).
3. **Curation**: *Analyze images* measures brightness, contrast, sharpness, size and a
   perceptual hash of each image. Filters per issue (blurry, dark, bright, low contrast, small, odd
   aspect ratio, grayscale, near duplicate) show the flagged images; *Select suggested (N)* picks the
   ones that are probably worth excluding (*Select all (N)* picks the filter); select and *Keep selected* (the problem stops counting; reversible) or *Exclude selected* (reversible, *Excluded*
   tab, *Restore selected*) or *Delete permanently* (asks first). The limits of brightness, contrast and
   sharpness sit under their histogram (a dashed line marks them on the chart), the others after them, all in the
   folded *Thresholds* panel beside the problems, next to a compact similarity map that marks the images of the
   chosen filter; they change without measuring again (before the analysis only *Analyze images* and
   *Open in FiftyOne* are offered), and *Reset analysis* forgets the
   measures, flags and near-duplicate groups (images, exclusions and annotations stay).
   With a similarity map, pairs of images the network sees as almost the same (crops, brightness
   changes, neighbouring video frames the hash misses) are near duplicates too; the limit is
   *Near duplicate from the similarity map* under *Thresholds* (0 turns it off).
   In a group of near duplicates the image kept is the annotated one, then the one without problems
   (grayscale, blurry, dark...), the largest and the sharpest; only the images within the limit of that
   one are suggested for exclusion (the far end of a chain of look-alikes is not).
   *Open in FiftyOne* opens the same filter in the FiftyOne App; images tagged `exclude` there can
   be brought back with *Bring exclusions from FiftyOne*. *Distribution of the annotations* shows, as bars,
   the objects and images per class, the images by number of objects and the size of the boxes (#623); the FiftyOne
   App has the workspace *ActiveLabel: distribuições* (grid, Histograms and, with the similarity map, Embeddings).
   (Corrupt files never get here: they are
   rejected when uploaded. *Analyze images* also checks that each stored file is still the imported one:
   a file deleted or replaced outside ActiveLabel is flagged *File missing* or *File changed*, and a
   training refuses such images with `dataset_images_missing` / `dataset_images_changed`.) The *Similarity map* groups similar images: *Compute map* reads every
   active image with a network of your choice in the training environment: the small ImageNet network of
   torchvision (default, BSD-3-Clause) or DINOv2 from Hugging Face (small or base, Apache-2.0), which tells near
   duplicates and groups apart better but is slower on a CPU and needs the `transformers` package, or an image-text
   model, OpenCLIP ViT-B/32 (LAION, MIT) or SigLIP base (Apache-2.0), which also reads text. The list shows
   the licence and the download size of each; the weights go to the temporary folder of the computation and are
   removed afterwards. The first time it asks before installing PyTorch (and `transformers` for DINOv2), as the
   training dialog does; you also choose the device; at least 5 active images. The map records its model: a map
   made with another model is replaced by the new one, never mixed with it (the uniqueness scores of the old model
   ask to be computed again, and the embedding distances of near duplicates differ from model to model, so check
   the *Near duplicate from the similarity map* threshold after changing it),
   places them on a 2-D map (t-SNE, or PCA for very small or large sets)
   and splits them into groups (k-means), each shown with its size and most typical image. *Regroup* (a CPU job of the
   global queue, with progress and Cancel) groups the same map again without recomputing it: *Automatic*, a *Number of
   groups* you choose, or *Groups of any size* (HDBSCAN, with the *Smallest group*), where images that fit no group are
   drawn in a neutral colour and have their own filter, *No group*, above the grid. The same
   map opens in the FiftyOne App (Embeddings panel, run `activelabel_similarity`, coloured by the
   field `similarity_group`). With a map, *Show similar* in an image's window (Curation) keeps that image and
   the 24 closest to it in the grid, nearest first; the App sorts by similarity too (index
   `activelabel_similar`, scikit-learn, no PyTorch).
   *Uniqueness* scores each active image from 0 (it has a near twin) to 1 (the most unique) from the
   embeddings the map saved (compute the map first; the button says so while there is no map): *Compute uniqueness*
   is a CPU job of the global queue, with progress and Cancel, and the scores also go to the field `uniqueness` in
   FiftyOne. Once scored, the grid can be sorted by it (*Most unique first* or *Most repeated first*) and filtered
   to the images with a uniqueness *below* a value, which finds the near-repeated ones; the value shows on each card
   while one of them is on, and in the image detail. A notice says when the images changed since the scores.
   *Text search and zero-shot classification* work on a map made by OpenCLIP or SigLIP (the block says so
   otherwise). *Search by description* ranks the active images by a short sentence, in English for best results
   ("a person partly hidden", "a photo taken at night"), and the grid shows the best 24 to 200, best first;
   *Classify without training* gives each image the project class whose sentence fits it best (*Sentence of each
   class*, `a photo of a {}.` by default, `{}` being the class) with its confidence (a softmax over the classes for
   CLIP, a sigmoid per class for SigLIP). The suggestions are never written over the annotations: each class is a
   filter of the grid, most confident first, and the card and the image window show the suggestion. Both are CPU
   jobs of the global queue that read the texts with the map's model in the training environment (the weights are
   downloaded only when you start one; texts already read are kept, so asking again is quick); without the packages
   of the model the block asks to compute the map again. In FiftyOne the search fills the field `text_search` and the
   saved view *curation - text search* (best 100), the suggestions the field `zero_shot` (a classification with its
   confidence, apart from the ground truth) and the saved view *curation - zero-shot*.
   Each analysis is also recorded as a FiftyOne run (with its parameters and time) that the App lists next to FiftyOne's own.

   *Videos* (only when the project has video tasks) groups the frames of each video into **clips**, runs of
   consecutive frames that look alike (from the embeddings of the similarity map, else from the perceptual hash;
   the distance that ends a clip can be changed). Each video shows its frames, excluded frames, near duplicates and
   mean uniqueness, a *Timeline* with one square per frame coloured by uniqueness (hatched: excluded; yellow bar:
   has issues), and a table of its clips. *Keep 1 frame in every N* keeps the first frame of every block of N
   (or the most unique one) and excludes the rest of a clip or of every clip, after a confirmation that says how
   many frames stay and how many go; *Restore* brings back only the frames that this action excluded.
   *Clips with objects* lists, per class, the runs of consecutive frames with labels or pre-annotations, to open in
   the gallery or in FiftyOne's video views (`to_frames`, `to_clips`, on a video dataset of the stored videos made
   from the frames already extracted).

   *Possible label errors and hard images* compares a saved model's predictions with the labels (API for now;
   a job of the global queue, on the lane of the device you choose): FiftyOne Brain's mistakenness says how
   likely each label is wrong (for objects, also the objects the model finds that have no label and the labels
   it does not find), and for a classification model the hardness says how hard each image is for it. Only
   the active images that have labels are checked, the labels are never changed, and the predictions and
   numbers are written to the FiftyOne dataset (`activelabel_predictions`, `mistakenness`, `hardness`).

   *Evaluating a model* (button *Evaluate* on a model card in step 6, a job of the global queue) predicts the test
   part of the dataset version the model was trained on (the validation part without a test one) and lets FiftyOne
   compare it with the labels: the card shows precision, recall, F1 and mAP (accuracy and macro F1 for a
   classification), the metrics of each class, the confusion matrix, the worst images (they filter *Images*) and
   *Open in FiftyOne*, where the *Model Evaluation* panel (the **+** beside the sample tabs, evaluation `eval_m<N>`)
   compares models. Not for keypoints or regression projects.

### Model

4. **Data split** freezes a *dataset version*: train, validation and test parts (or K folds
   plus a test part) that keep frames of one video and near duplicates together, balanced by
   class, with rare classes placed in every part first. Videos stay whole when that works and are cut
   into distant segments with a safety gap (a switch, on by default) when it does not. The preview shows
   the classes by rarity and warns about missing classes (saying whether it could be avoided), empty
   parts and labels left out; a version whose training or validation part would be empty is refused; a
   version whose labels changed afterwards says so. Each version card has *Train with this version*;
   see [docs/DATASETS.md](docs/DATASETS.md).
5. **Training** runs a model of the catalogue on one dataset version (transfer learning,
   fine-tuning or from scratch; single run, grid search or all folds) with live curves (loss, metrics and
   the learning rate) and evaluation on the test part. The dialog chooses the family, then the architecture
   (or YOLO generation) and the size; the task comes from the project type. The families:
   classification, detection, semantic segmentation, instance segmentation (Mask R-CNN) and keypoints
   (torchvision) are available; the YOLO models of Ultralytics (AGPL-3.0) are offered once the licence is
   read and accepted in the same dialog (docs/TRAINING.md, *Licences*). A run chooses its device
   (automatic, CPU, a GPU or Apple MPS), the resize policy (stretch, letterbox or centre crop), the learning
   rate schedule with warmup, mixed precision on a CUDA GPU and the data augmentation techniques; when the
   GPU runs out of memory the batch is halved and the run says so. A run that failed or was cancelled can
   be resumed from its last checkpoint, and warnings and failures of a run are shown by code in the
   interface language. Packages are installed on demand, at pinned and tested versions, in a separate
   environment. See [docs/TRAINING.md](docs/TRAINING.md).
6. **Models** keeps the runs you save (*Save as model*); each card says its kind in a chip (*Trained*, *Public*
   or *Own*) and leads with its metric. Compare the ones you tick (finished runs can be
   compared the same way in Training), choose the current one
   (*Make current*), download the weights and export ONNX or TorchScript (every kind of model but
   regression). *Add a public model* adds a pretrained model that needs no training (COCO for detection,
   keypoints and segmentation, ImageNet for classification). *Send your own model* adds one trained elsewhere (a PyTorch checkpoint, a YOLO
   `.pt`, ONNX or a Hugging Face model), checked on a few images first; the file is never run in the app
   ([docs/PREANNOTATE.md](docs/PREANNOTATE.md)). The
   current model pre-annotates new images (*Annotations*, *Pre-annotate*, or *Pre-annotate with this
   one* on its card) for classification, detection, keypoints, both kinds of segmentation (masks
   become polygons) and regression (values, reviewed on the Images screen).

### Activities

Background jobs (analysis, uploads, synchronisation, training, export, pre-annotation) appear as a
small pill in the bottom-right corner of the project page; it opens a card with progress, *Stop*
(*Parar*) and *See result*. A success fades; a failure stays red until it is opened or dismissed;
finished activities stay in the history. Heavy work (training, pre-annotation, export, curation
analysis, video extraction) runs one job at a time per device (CPU, each GPU); the others wait in a
global queue that survives a restart. *Job queue* (*Fila de jobs*) in the sidebar, on every page (shortcut Alt+Q),
shows the heavy work of every project that runs or waits as a table: the job and its project, the status
(with its place in the queue), the progress, the time (how long it has run and about how long it needs, or
about when it starts) and *Cancel*.

More: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (architecture, data model and flows),
[docs/DESIGN.md](docs/DESIGN.md) (data on disk and the HTTP API),
[docs/ASSESSMENT.md](docs/ASSESSMENT.md) (strengths, risks and a roadmap),
[CHANGELOG.md](CHANGELOG.md) (notable changes, including removed features),
[RELEASING.md](RELEASING.md) (how a release is published) and
[docs/GUIA.pt-BR.md](docs/GUIA.pt-BR.md) (user guide in Portuguese).

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `ACTIVELABEL_WORKSPACE` | `~/.activelabel` | Where projects, images and annotations are stored; one server per workspace (a second `serve` on it stops with a message) |
| `ACTIVELABEL_LANG` | `en` | Default interface language (`en` or `pt`) |
| `ACTIVELABEL_IMPORT_ROOT` | (off) | Folder of this machine whose sub-folders may be imported by path (`POST /api/projects/{id}/images/folder`; there is no button for it in the interface) |
| `ACTIVELABEL_ALLOWED_HOSTS` | (none) | Other host names, separated by commas, the server answers at, e.g. the name of this machine on the local network when it serves with `--host` |
| `ACTIVELABEL_QUEUE_CPU` | `1` | Jobs that may run at the same time on the processor lane of the work queue (empty, invalid or below 1: 1) |
| `ACTIVELABEL_QUEUE_GPU` | `1` | Jobs that may run at the same time on each GPU lane (`cuda:N`, `mps`) of the work queue (empty, invalid or below 1: 1) |
| `ACTIVELABEL_MAX_UPLOAD_MB` | `20480` | Largest request body, in MB (an upload of images, a video, weights): a larger one gets HTTP 413 `body_too_large` before anything is written, and one larger than the free disk space HTTP 507 `not_enough_disk` (empty, invalid or below 1: 20480) |
| `ACTIVELABEL_KEYRING_SERVICE` | `activelabel` | Name of the service the CVAT password or token is kept under in the system keyring; a second server with another name keeps its own login for the same address |

The address and user of CVAT are kept in `<workspace>/tools.json`; passwords and tokens only in the
system keyring.

### Calling the API from a script

The server has no login, so it answers only calls made to its own address, to protect it from other sites
open in the same browser: the `Host` must be `127.0.0.1`, `localhost`, `[::1]` or the address it listens on
(`--host`), with its port, and a change (POST, PUT, PATCH, DELETE) coming from a browser page must come
from one of its own pages (`Origin`/`Referer`). Anything else is refused with HTTP 403
(`host_not_allowed`, `origin_not_allowed`). A script sends neither `Origin` nor `Referer`, so it works as
is when it uses the server's address:

```bash
curl -X POST http://127.0.0.1:8090/api/projects -H "Content-Type: application/json"   -d '{"name": "Cats", "task": "classification", "classes": ["cat"]}'
```

A script must not send an `Origin` or `Referer` of another site. To call the server by another name (for
example `my-pc.local` on the local network), list it in `ACTIVELABEL_ALLOWED_HOSTS`.

## Development

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) (set-up, tests, lint, types, structure, conventions,
how the training environment and workers work) and [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
pre-commit install
python -m pytest -m "not integration"   # fast tests
python -m pytest -m integration         # tests that use FiftyOne
```

Continuous integration (`.github/workflows/ci.yml`) runs on every push to `main` and on pull requests:
ruff, mypy and the fast tests with coverage on Linux and Windows,
from a path with accents and spaces, the FiftyOne tests, a check of the built wheel, the training workers with a CPU PyTorch, and the
interface tests (JavaScript unit tests and Playwright). A nightly workflow tests the CVAT synchronisation
against a real CVAT. The list of jobs and which ones must pass is in docs/DEVELOPMENT.md. The version comes
from the git tag; releases are described in [RELEASING.md](RELEASING.md).

## License

Apache License 2.0, see [LICENSE](LICENSE).
