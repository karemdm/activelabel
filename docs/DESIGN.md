# ActiveLabel — design

A project covers: create it, choose its type, upload images, load annotations (if any), check them
against the type, curate the images (blurry, dark, bright, low contrast, small, odd aspect ratio,
grayscale, near duplicates), split the data into versions, train models, keep them, and pre-annotate
new images with them. This document describes the project page, the data on disk and the HTTP API.
For the architecture and the flows as diagrams see [ARCHITECTURE.md](ARCHITECTURE.md).

Quoted names are the English interface; the Portuguese names are in `src/activelabel/i18n/pt.json`.

Principles (from what went wrong in the previous tool):

- **Steps, not buttons.** A project page is a sequence of steps with a clear status each:
  two groups, *Data* (1 Images, 2 Annotations (optional), 3 Curation) and *Model* (4 Data split,
  5 Training, 6 Models). Names say what the person does.
- **Every job shows progress and can be cancelled.** When it ends, it says what changed
  and links to where the result is ("See result" scrolls to it or opens the view).
- **Nothing is lost by mistake.** Excluding an image is reversible; deleting asks first.
- **FiftyOne is a viewer, not a second place to manage data.** The project data lives in
  activelabel (JSON files per project). FiftyOne mirrors it for deep inspection, with saved
  views per issue. Tagging an image `exclude` in FiftyOne can be brought back.
- English and Portuguese, light and dark theme, works at phone width.

**Visual system** ("Instrument", reference in `docs/design/instrument/`): the tokens are in
`web/static/tokens.css`, the only file with colour values; `web/static/app.css` uses their semantic roles
(`--bg-*`, `--text-*`, `--border-*`, `--accent*`, status, `--series-*`, `--type-*`);
`tests/js/tokens.test.mjs` fails on a hex colour anywhere else under `web/static/`. Every drop zone is built by `dropZone()` in `shell/widgets.js`.

- **One accent** (the brand blue) for actions, selection and focus, on every page. **The task type is the identity of a
  project**: classification violet, detection blue, instance segmentation aqua, semantic segmentation green,
  keypoints orange, regression pink (tokens `--type-<type>`). The type badge, the project card's steps bar and the
  type picker card use it; the colour never stands alone: the badge always carries the icon and the name.
  *Data* and *Model* are told apart by place and words (two step groups, each with its title), not by colour.
  Cards are flat. Light and dark come from `light-dark()`: the theme switch sets `data-theme`, otherwise the
  system preference decides.
- **Status colours** (ok, warning, danger) only mean a state and always come with an icon or a word, never
  colour alone; data series of charts and the best values in tables do not use them.
- **Type**: system fonts only, nothing is downloaded (Segoe UI / SF Pro / system-ui, Cascadia Mono / SF Mono /
  ui-monospace); one sans-serif for text and no uppercase (it breaks Portuguese accents and names such as
  mAP50-95); a monospaced font with tabular numbers only for ids (`#2`, `v2`), counts, image names and metric
  tiles.
- **One primary button per screen** (#336): a screen (a step, a tab of a step, a dialog) has exactly one filled
  (`.btn.primary`) button, its next action; every other button is outlined, and a state (the curves shown in a
  ranking) is a label, not a filled button. In a list of cards only one card carries it: the newest version while
  the project has no run (*Train with this version*), the newest finished run not saved yet (*Save as model*), the
  current model (*Pre-annotate with this one*), the first edit session that waits (*Bring back*, *Apply*); without
  one, the screen's own button (*New version*, *New run*, *Edit in FiftyOne*) is the primary. A selection brings its
  own primary (*Exclude selected*), and the screen's one steps back while it lasts. When the next action is in
  another step, a *Next step* line leads there with an outlined button (`nextStep` in `shell/widgets.js`).
  Destructive actions that are not the next step wait in the *…* menu (*Reset analysis*).
- **Touch**: controls are 34 px high (`--control-h`); on a phone every button, tab, chip and field is at least
  44 × 44 px.
- **Connection**: while the server cannot be reached, one warning at the top of the page content says so and asks again
  every 5 s (`shell/connection.js`); the reads that fail meanwhile raise no error of their own, every loop reads
  again as soon as the server answers, and a short message says the connection is back. A list that could not be
  read says so instead of showing itself empty.
- **Dialogs**: corners of 16 px (`--radius-xl`), a head with the title and the close button that stays in view
  while a long dialog scrolls, and a footer with the actions that stays at the bottom: on the right, *Cancel*
  first and the primary last, the primary always shown and disabled while the form cannot be sent yet; a
  destructive extra (*Forget*) stays apart on the left. Messages (toasts) raised while a dialog is open appear in a
  strip under that footer, inside the dialog, so they never cover its buttons.
- **Tables**: a table of results sorts by any column from its head (`dataTable` in `shell/data_table.js`):
  a button in each sortable head and `aria-sort` on the sorted one, numbers on the right in the monospaced face,
  a star on the best value, the head in view while the table scrolls, and the secondary columns hidden on a
  phone. The runs of the Training step use it, with a filter by text and tags and the cards as the other view.
- **Charts by epoch**: `lineChart` in `cv/line_chart.js` puts round ticks on both axes, a crosshair and a tooltip
  with every series at the epoch under the pointer, or chosen with the arrow keys (Home and End go to the ends,
  Escape hides it), a legend, and optionally the name of each series at the end of its line. Compared runs take
  `--series-1`, `--series-3` and `--series-7` in the order they were chosen and keep them while chosen, whatever
  the filter; the same colour marks the run's checkbox in the table.
- **Blocked steps**: a step that cannot start yet (Training without a dataset version, Pre-annotate without a
  model, CVAT without a connection, an annotations summary with nothing) shows one component, `blockedState`
  in `shell/widgets.js`: the step's title, then a callout with an icon, the sentence that says what is missing
  and the button that leads there.
- **Messages**: toasts form one stack at the bottom right, lifted above the activity strip while it shows, so
  the two never overlap. An action is confirmed once: a dialog that shows its result raises no toast as well.
- The contrast of every pair of colour tokens, in light and in dark, is checked by
  `tests/activelabel/web/test_contrast.py`, which also keeps the task colours apart from each other.

## Data on disk

```
<workspace>/                       ACTIVELABEL_WORKSPACE (default ~/.activelabel)
  server.lock                      held by the running server (one per workspace); pid and address of that server
  tools.json                       address and user of CVAT (secrets: system keyring only)
  settings.json                    choices kept for the whole workspace: the accepted licences (docs/TRAINING.md, Licences)
  format.json                      {"format_version": N}: format of the workspace, written by a migration (absent: 0)
  format-backups/v<A>-to-v<B>-<time>/   the files a migration changed, as they were before it
  queue.json                       jobs waiting or running in the global work queue (see *Work queue*)
  logs/activelabel.log             server log (see *Server log*); older parts in activelabel.log.1 ... .4
  projects/next_id.json            next project id (ids are never reused)
  projects/<id>/...                one folder per project (below)
  training/                        training environment (docs/TRAINING.md)
    env/ , env.json, install.log   the Python environment (env.json: only when it lives elsewhere, written when the environment is created;
                                   install.log moves to install.log.1 when it passes 2 MB)
    tmp/                           temporary folder of a run; removed when the run ends

<workspace>/projects/<id>/
  project.json        name, description, task (the project type), classes, dates; for poses the keypoint schema (below)
  images.json         one record per image (id = content hash, status, metrics, issues)
  tasks.json          tasks: packages of images, split into jobs (docs/TASKS.md)
  links.json          link with a remote project per tool, with the state at the last sync (docs/SYNC.md)
  sync/<plan>.json    comparisons made and not yet applied (the last 10 are kept)
  annotate.json       edit sessions in an annotation tool (docs/ANNOTATION.md)
  annotate/<session>/pulled.json   the annotations brought back by a session, until applied or discarded
  origin.json         where an imported project came from (docs/IMPORT.md)
  fiftyone.json       {"dataset": "<name>"}: the project's FiftyOne dataset (see below)
  annotations.json    ground truth in the internal format (activelabel.labels); a label may carry `tags`
  tags.json           {"images": {"<image id>": [tags]}}: image tags brought back from FiftyOne (docs/ANNOTATION.md)
  annotations.<UTC time>Z[.<reason>].bak.json   backup made before a change that removes or rewrites annotations (a replacing or adding import, class removal, a task change that discards labels, FiftyOne or CVAT apply, a class renamed in CVAT, a restore); the newest 20 are kept; see activelabel/backups.py
  curation.json       thresholds and near-duplicate groups
  datasets/v<N>.json  frozen dataset versions: train/val/test split + label copy (docs/DATASETS.md)
  datasets/counter.json  {"next": N+1}: numbers are never reused
  runs/r<N>/          training runs: config.yaml, run.json, metrics.jsonl, results.json, ... (docs/TRAINING.md)
  runs/counter.json   {"next": N+1}
  models/m<N>/        saved models: weights, config.yaml, results.json, model.json, exports (model.onnx, model.torchscript)
  models/current.json the current model: {"model": N}; models/counter.json: {"next": N+1}
  preannotations.json pre-annotation runs; preannotations/p<N>.log: their logs (docs/PREANNOTATE.md);
                      preannotations/p<N>.signals.json: the confidence of each image (docs/ACTIVE_LEARNING.md)
  box_masks.json      the last job of masks from boxes (SAM 2.1); box_masks.log: its log (docs/PREANNOTATE.md)
  active_learning.json rounds of active learning: the batches chosen to annotate (docs/ACTIVE_LEARNING.md)
  videos.json         source videos (id, name, fps, frames, duration, size) (docs/VIDEO.md)
  videos/<id>.<ext>   original videos; their selected frames become images
  images/<id>.<ext>   original files (never re-encoded)
  thumbs/<id>.jpg     thumbnails (cache)
  staging/<token>/    annotation files waiting for a decision (+ <token>.report.json: their report; <token>.target.json: the video task)
```

**Segmentation mode (#986).** `project.json` of a segmentation project can hold `segmentation_mode`: `instance`
(each object separate: people, cars, cells) or `semantic` (one region per class: sky, road, tissue); the task stays
`segmentation` in both, the data is the same polygons. A project without the field (made before it) reads as
`instance`, and so does a new one that does not say; the API always answers the effective mode (`null` for another
task). Instance projects train every segmentation model, semantic ones only the semantic families (an instance
model is refused with `model_instance_in_semantic`). Changing a project to `semantic` while it has saved instance
models answers 409 `segmentation_mode_has_instance_models`; changing back to `instance` works and the answer has
`warnings: [{code: "segmentation_mode_overlap"}]`. Leaving the segmentation task drops the mode. In the Editar dialog
the mode is two cards (`cv/seg_mode.js`, shown only for the segmentation type): the 409 shows its message under the
cards and keeps the dialog open, the overlap text is a note while semantic is changed to instance, and each entry of
`warnings` becomes a warning toast after saving. A semantic project has no box tools: the masks-from-boxes block is
hidden and the FiftyOne hint names polygons only. The new-project form shows the same cards under the type
cards when the type is segmentation, and sends `segmentation_mode` only for that type.

**Keypoint schema (#315).** `project.json` of a pose project can also hold `keypoint_names` (one name per point,
in the order of the points of a label; distinct ignoring case; empty when the points are unnamed),
`keypoint_flip_pairs` (`[left, right]` point indexes that swap places when an image is mirrored; `null` when the
pairs were never defined, `[]` when no point has a twin) and `keypoint_skeleton` (`[a, b]` point indexes joined by
a line). Indexes are 0-based here and everywhere in the API (only a COCO `skeleton` is 1-based, converted on
import and export); the pairs and the lines may only name listed points, and a point is in one pair at most. A
project made before the schema has no such fields and reads as unnamed, pairs undefined and no skeleton, so nothing
changes for it. The schema is set in the project's *Edit* dialog (the *Keypoints* section, shown for the keypoints
type), taken from the files an import reads (docs/IMPORT.md) and written by the exports (docs/DATASETS.md); a
dataset version freezes the schema it was made with (`keypoints`), which is what its training and its export use.

**Label attributes (#702).** `project.json` can hold `attributes`: a list of
`{name, type, options, default, classes, mutable}`. `type` is `text`, `number` (a float), `bool` or `choice`
(one of `options`); `default` is the value of a label that has none (missing: `""`, `0`, `false` or the first
option); `classes` lists the classes whose labels have the attribute (empty: every class); `mutable` says whether a
CVAT track may change the value from frame to frame. A name starts with a letter and has only letters, digits and
`_`; the names the tools use themselves (`label`, `confidence`, `activelabel_model`, `index`, `tags`, `visibility`,
`occluded`...) are refused (`attribute_name_reserved`). In `annotations.json` a label keeps its values in
`attributes` (`{"color": "blue"}`), **only those that differ from the default**: values of attributes the project
does not define for the label's class, of the wrong type or equal to the default are dropped wherever labels come
in (review of an edit session, CVAT sync, import). So a label made before attributes existed has none and means
"every value is the default", and a tool that fills in every default (CVAT does) brings back the same label. The
values count in the label hash only when there are some, so older hashes, fingerprints and sync bases do not change.
Pre-annotations keep their `score` and `model` apart: those are never attributes. The attributes are set in the
project's *Edit* dialog (every type except regression), taken from the files an import reads (CVAT XML declares
them; COCO `attributes` objects suggest them) and frozen in a dataset version (`attributes`), whose COCO export
writes each annotation's values.

**Format version.** Every JSON object the workspace writes starts with `"format_version": N` (now 1), except
`project.json`, `links.json` and `pulled.json`, which code from before the field read strictly; those, the
lists (`images.json`, `videos.json`) and `projects/next_id.json` have the version of the workspace
(`format.json`). A file without the field is version 0, read the same way; readers drop the field and
ignore fields they do not know. At start-up, `activelabel.migrations.migrate` runs the steps the workspace
still needs: it copies the files they touch to `format-backups/` first, a step may only add fields (one that
would remove or change a value is refused before anything is written, so the release before still reads
the files), and it is idempotent. When no step changes a file, as from 0 to 1, nothing is written. A
workspace whose `format.json` is newer than the code is refused: `activelabel serve` stops with code 1 and the
message `workspace_newer` before anything is written, since this code would drop the fields it does not know
at its first write.

`ACTIVELABEL_WORKSPACE` can be any folder (an empty variable counts as not set); the FiftyOne database is
not inside it (FiftyOne keeps its own, see its documentation).

**One server per workspace.** The locks of the stores only exclude threads of one process, so two servers on
one workspace would overwrite each other's JSON files. `activelabel serve` takes an exclusive lock of the
operating system on `<workspace>/server.lock` (`msvcrt.locking` on Windows, `fcntl.flock` elsewhere) before it
starts and keeps it until it exits; a second server on the same workspace stops with code 1 and the message
`workspace_in_use`, naming the workspace and the address and process id of the server that holds it. The
system frees the lock when the process ends, even after a crash, so the file left behind never blocks a start.
Child processes (training and pre-annotation workers) do not inherit it.

**Server log.** While the server runs it writes `<workspace>/logs/activelabel.log` (`activelabel.server_log`):
the messages of ActiveLabel from INFO (the traceback of a failed job included), the errors of uvicorn (the
traceback behind an HTTP 500 `internal_error`) and the access log. The file turns over at 5 MB and four older
parts are kept. The access log, in the file and in the console, keeps only the requests that change data
(POST, PUT, PATCH, DELETE) and the answers with an error (400 or more): the interface polls the queue, the
curation and the training every second or two, and those lines would hide the rest.
The unhandled errors of the page (`error` and `unhandledrejection`, `shell/client_errors.js`) are sent to
`POST /api/client-errors` and written as warnings of `activelabel.web.client`: each different error once and
at most ten per page; a report that cannot be sent is dropped.

**Diagnostics package.** `GET /api/diagnostics` (`activelabel.diagnostics`) answers a zip to attach to a
problem report: the server log with its older parts, `summary.json` (versions, system and the answer of
`GET /api/features`), the `ACTIVELABEL_*` and `FIFTYONE_*` variables, `format.json`, `queue.json`, the jobs of
this run of the server, the integrity check of every project and, from the training environment,
`install.log`, `env.json`, `pip freeze` and the device data. The keyring is never read and `tools.json` is
left out; every text is scrubbed: the home folder becomes `~`, and the user and password of an address and
the value of any name with KEY, TOKEN, SECRET, PASSWORD or AUTHORIZATION become `***`.

**The project's FiftyOne dataset.** FiftyOne keeps every dataset of the machine in one database, so two
workspaces (for example a test server and the real one) must not share a name. A new project gets
`activelabel-<project id>-<8 random hex digits>`, chosen once and recorded in `<project>/fiftyone.json`.
A dataset made by an earlier version under the plain name `activelabel-<project id>` is kept under that
name (renaming it would break open FiftyOne App tabs and edit sessions), but only when its samples point
into this project's folder; a dataset that holds another workspace's images is never adopted. Deleting a
project deletes its recorded dataset (and the plain-named one only when it holds this project's images).

**Runs.** Each analysis that writes to the dataset is also recorded as a FiftyOne custom run, with its
parameters and time, under a stable key: `activelabel_uniqueness`, `activelabel_clustering` (the regrouping)
`activelabel_label_check` (the label check), `activelabel_text_search` and `activelabel_zero_shot` (#624) and
`activelabel_evaluation_m<N>` (the evaluation of model N, next to FiftyOne's own evaluation `eval_m<N>`); a new computation replaces the run of its key. The similarity
map itself is FiftyOne's brain run `activelabel_similarity`. `GET .../curation/runs` lists every run of the
dataset and `DELETE .../curation/runs/{key}` deletes one of ours (`activelabel/curation/fiftyone_runs.py`).

## Visual system

The look of the app, as `static/tokens.css` and `static/app.css` define it. `tokens.css` is the only place with colour values (`tests/js/tokens.test.mjs` fails on a hex colour anywhere else under `static/`); a rule reaches for a role, never a primitive, and both themes follow it. `docs/design/instrument/` keeps the reference pages of the direction; its `index.html` is the components page: every component drawn by the app's own `widgets.js` with `tokens.css` and `app.css`, light and dark side by side (serve the repository root, for example `python -m http.server`, and open `/docs/design/instrument/`). A test checks that it loads those files and that every class it uses is a rule of `app.css`.

### Principles

- A lab instrument: precise, calm and dense, data first. The sidebar is a surface like the panels (light in the light theme, dark in the dark one), numbers are mono with tabular figures, and there is one accent, the brand blue; data colours (classes, series, annotation types) never borrow it.
- Light and dark are finished to the same level: every colour role is `light-dark(light, dark)`; the theme button sets `data-theme` on `<html>`, otherwise the system preference decides.
- Contrast: text roles keep AA on the surfaces they sit on and type colours stay apart (CIELAB); `tests/activelabel/web/test_contrast.py` checks the pairs.
- No uppercase anywhere (it breaks Portuguese accents and names like mAP50-95); the layout uses the whole width.

### Colour roles

Every role, resolved for each theme (`light-dark()` and `var()` unfolded to their values).

**Backgrounds**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--bg-canvas` | `#f4f5f8` | `#0b0c11` | the app background behind the cards |
| `--bg-surface` | `#ffffff` | `#14171e` | card, table, dialog, input |
| `--bg-surface-2` | `#fafbfc` | `#1b1f28` | table head, inset area, hover of a secondary button |
| `--bg-sunken` | `#eceef3` | `#0f1117` | bar track, well, disabled control |
| `--bg-pressed` | `#eceef3` | `#252a35` | the chosen segment of a segmented control, a neutral badge, the count of a chip |
| `--bg-hover` | `rgba(20, 23, 30, 0.045)` | `rgba(255, 255, 255, 0.05)` | hover of a row or a quiet control |
| `--bg-overlay` | `rgba(11, 12, 17, 0.48)` | `rgba(0, 0, 0, 0.6)` | the scrim behind a dialog or the drawer |
| `--bg-media` | `#e9ebf0` | `#1a1d25` | neutral behind images (thumbnails, viewer) |

**Borders**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--border-subtle` | `#e4e7ee` | `#1f232d` | card and tile edges, dividers |
| `--border-default` | `#d9dde6` | `#2a2f3b` | cards that need a firmer edge |
| `--border-strong` | `#c2c8d4` | `#3a4050` | strong dividers |
| `--border-control` | `#80879a` | `#6b7387` | edge of an input, select, secondary button and switch track (3:1 on every ground) |
| `--border-control-hover` | `#6a7185` | `#8a91a4` | hover of those controls |
| `--border-focus` | `#2457d6` | `#9dc0ff` | the 3 px focus ring of every control |

**Text**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--text-primary` | `#14171e` | `#eceef3` | body text, titles, numbers |
| `--text-secondary` | `#4f5668` | `#a8aebd` | labels, meta, inactive tabs |
| `--text-tertiary` | `#616880` | `#8a91a4` | units, hints, axis values |
| `--text-disabled` | `#7d8497` | `#6f768a` | text of a disabled control (3:1 on bg-sunken) |
| `--text-on-accent` | `#ffffff` | `#0b0f17` | text on a primary button or an accent fill |
| `--control-thumb` | `#ffffff` | `#ffffff` | the thumb of a switch, on its gray or blue track |

**Accent**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--accent` | `#2457d6` | `#7aa2ff` | the primary button, the selected tab, the active tile edge |
| `--accent-hover` | `#1c47b5` | `#9bb9ff` | hover of the primary button |
| `--accent-soft` | `#eaf0fd` | `#18223a` | selected row, filter chip, callout background |
| `--accent-text` | `#2457d6` | `#7aa2ff` | links and accent text on the surfaces |
| `--accent-ring` | `rgba(36, 87, 214, 0.32)` | `rgba(122, 162, 255, 0.45)` | the halo of the focus shadow |

**Status**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--success` | `#12a150` | `#3ccf7a` | success marks and fills (kept image ring) |
| `--success-text` | `#0b7a3b` | `#5fdc93` | success text (AA on the surfaces) |
| `--success-soft` | `#e7f7ee` | `rgba(60, 207, 122, 0.12)` | success badge and toast background |
| `--warning` | `#b26b00` | `#f0b43b` | warning fills (tile bars) |
| `--warning-text` | `#8a5300` | `#f5c463` | warning text |
| `--warning-soft` | `#fff5e0` | `rgba(240, 180, 59, 0.12)` | warning badge and tile icon background |
| `--danger` | `#d42f3d` | `#ff6b72` | danger fills (tile bars) |
| `--danger-text` | `#b3202d` | `#ff8d92` | danger text, destructive buttons, limit lines on histograms |
| `--danger-soft` | `#ffeced` | `rgba(255, 107, 114, 0.12)` | danger badge and hover of a destructive button |

**Shell (dark in both themes)**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--shell-bg` | `#ffffff` | `#14171e` | the sidebar: the surface of the panels, light or dark with the theme |
| `--shell-border` | `#d9dde6` | `#2a2f3b` | dividers in the sidebar |
| `--shell-text` | `#4f5668` | `#a8aebd` | sidebar links |
| `--shell-text-muted` | `#616880` | `#8a91a4` | sidebar group names and footer |
| `--shell-hover` | `#f4f5f8` | `#1b1f28` | hover of a sidebar link |
| `--shell-active` | `#eceef3` | `#252a35` | the current page or step in the sidebar: a gray fill (`--bg-pressed`) |
| `--shell-active-text` | `#14171e` | `#eceef3` | text of the current sidebar link |
| `--shell-on-active` | `#14171e` | `#eceef3` | the brand and the hovered links of the sidebar |
| `--shell-accent` | `#2457d6` | `#7aa2ff` | the brand mark and the focus rings of the sidebar |
| `--shell-busy` | `#12a150` | `#b6f24a` | something is running: the pulse of a step |
| `--shell-attention` | `#b26b00` | `#f0b43b` | a step that needs a look |
| `--nav-overview` | `#2457d6` | `#7aa2ff` | Projects and the overview of a project: the icon in the sidebar and the 2 px mark of the current item |
| `--nav-data` | `#0a6f7a` | `#4fc8d1` | the Data steps (Images, Curation): icon and mark |
| `--nav-label` | `#7438c2` | `#c3a2ff` | the Annotations step: icon and mark |
| `--nav-models` | `#9a4a00` | `#ffb067` | the Model steps (Data split, Training, Models): icon and mark |
| `--nav-neutral` | `#616880` | `#8a91a4` | Activity and the settings: icon and mark |

**Charts**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--series-1` | `#257de0` | `#338ced` | chart series 1 (the class colour in charts) |
| `--series-2` | `#f47230` | `#e76624` | chart series 2 (the class colour in charts) |
| `--series-3` | `#00b894` | `#00a888` | chart series 3 (the class colour in charts) |
| `--series-4` | `#f2a600` | `#d28e05` | chart series 4 (the class colour in charts) |
| `--series-5` | `#ee7fac` | `#e24d8b` | chart series 5 (the class colour in charts) |
| `--series-6` | `#008a17` | `#0aac23` | chart series 6 (the class colour in charts) |
| `--series-7` | `#6a4ce2` | `#9887ef` | chart series 7 (the class colour in charts) |
| `--series-8` | `#ec4647` | `#eb6263` | chart series 8 (the class colour in charts) |
| `--chart-grid` | `#e4e7ee` | `#222733` | grid lines of a chart |
| `--chart-axis` | `#c2c8d4` | `#3a4050` | axis lines of a chart |
| `--chart-seq-1` | `#d3e0fb` | `#1f2c4d` | sequential scale, lowest step (heat, density) |
| `--chart-seq-2` | `#9bb9ff` | `#2f4f9e` | sequential scale, second step |
| `--chart-seq-3` | `#4a78e0` | `#4a78e0` | sequential scale, third step |
| `--chart-seq-4` | `#1c47b5` | `#9bb9ff` | sequential scale, highest step |
| `--heat-0` | `#000080` | `#000080` | colour scale of the heat maps, step 1 of 6 (the server paints the maps with it; the legend repeats it) |
| `--heat-1` | `#0000ff` | `#0000ff` | colour scale of the heat maps, step 2 of 6 (the server paints the maps with it; the legend repeats it) |
| `--heat-2` | `#00ffff` | `#00ffff` | colour scale of the heat maps, step 3 of 6 (the server paints the maps with it; the legend repeats it) |
| `--heat-3` | `#ffff00` | `#ffff00` | colour scale of the heat maps, step 4 of 6 (the server paints the maps with it; the legend repeats it) |
| `--heat-4` | `#ff0000` | `#ff0000` | colour scale of the heat maps, step 5 of 6 (the server paints the maps with it; the legend repeats it) |
| `--heat-5` | `#800000` | `#800000` | colour scale of the heat maps, step 6 of 6 (the server paints the maps with it; the legend repeats it) |

**Annotation type**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--type-detection` | `#257de0` | `#4b9bf0` | detection projects (badge square, card mark) |
| `--type-segmentation` | `#00a383` | `#1cc39f` | segmentation projects |
| `--type-classification` | `#6a4ce2` | `#9887ef` | classification projects |
| `--type-keypoints` | `#e0631f` | `#f08548` | keypoint (pose) projects |
| `--type-semantic` | `#008a17` | `#0aac23` | semantic segmentation projects |
| `--type-regression` | `#c93f7a` | `#e24d8b` | regression projects |

**Similarity groups**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--group-1` | `#257de0` | `#338ced` | similarity-map group 1 (= series-1) |
| `--group-2` | `#f47230` | `#e76624` | similarity-map group 2 (= series-2) |
| `--group-3` | `#00b894` | `#00a888` | similarity-map group 3 (= series-3) |
| `--group-4` | `#f2a600` | `#d28e05` | similarity-map group 4 (= series-4) |
| `--group-5` | `#ee7fac` | `#e24d8b` | similarity-map group 5 (= series-5) |
| `--group-6` | `#008a17` | `#0aac23` | similarity-map group 6 (= series-6) |
| `--group-7` | `#6a4ce2` | `#9887ef` | similarity-map group 7 (= series-7) |
| `--group-8` | `#ec4647` | `#eb6263` | similarity-map group 8 (= series-8) |
| `--group-9` | `#0b82a0` | `#3cc4dd` | similarity-map cluster 9 (= cat-9; clusters only, drawn groups take 1-8) |
| `--group-10` | `#8a5a2b` | `#cf9a62` | similarity-map cluster 10 (= cat-10; clusters only, drawn groups take 1-8) |
| `--group-11` | `#a63bb8` | `#d07be0` | similarity-map cluster 11 (= cat-11; clusters only, drawn groups take 1-8) |
| `--group-12` | `#5f6f0e` | `#b4c83a` | similarity-map cluster 12 (= cat-12; clusters only, drawn groups take 1-8) |
| `--group-none` | `#6a7185` | `#80879a` | images the similarity map left without a group |

**Classes in the viewer**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--cls-1` | `#2f6fd6` | `#5a9bf0` | class 1 in the viewer (= cat-1) |
| `--cls-2` | `#d4561a` | `#f2844a` | class 2 in the viewer (= cat-2) |
| `--cls-3` | `#00896e` | `#2cc9a4` | class 3 in the viewer (= cat-3) |
| `--cls-4` | `#a87300` | `#f0b43b` | class 4 in the viewer (= cat-4) |
| `--cls-5` | `#c9437e` | `#f08ab4` | class 5 in the viewer (= cat-5) |
| `--cls-6` | `#18802b` | `#4fc864` | class 6 in the viewer (= cat-6) |
| `--cls-7` | `#6a4ce2` | `#9887ef` | class 7 in the viewer (= cat-7) |
| `--cls-8` | `#d63a3b` | `#f2696a` | class 8 in the viewer (= cat-8) |
| `--cls-9` | `#0b82a0` | `#3cc4dd` | class 9 in the viewer (= cat-9) |
| `--cls-10` | `#8a5a2b` | `#cf9a62` | class 10 in the viewer (= cat-10) |
| `--cls-11` | `#a63bb8` | `#d07be0` | class 11 in the viewer (= cat-11) |
| `--cls-12` | `#5f6f0e` | `#b4c83a` | class 12 in the viewer (= cat-12) |
| `--class-ring` | `rgba(0, 0, 0, 0.2)` | `rgba(255, 255, 255, 0.25)` | inner 1 px edge of a class chip; from the 13th class the colour repeats and the chip has a dashed edge |
| `--cls-none` | `#4f5668` | `#c2c8d4` | a label whose class is not in the project |

**Marks on a photo and scrollers**

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--mark-edge` | `#ffffff` | `#ffffff` | the white edge of marks drawn on a photo |
| `--mark-ink` | `#0b0c11` | `#0b0c11` | dark ink of marks drawn on a photo |
| `--kp-left` | `#2f7de1` | `#2f7de1` | left-side points of a pose, on a photo |
| `--kp-right` | `#f07f1e` | `#f07f1e` | right-side points of a pose, on a photo |
| `--kp-middle` | `#ffffff` | `#ffffff` | middle points of a pose (the face, the spine), on a photo |
| `--scroll-edge` | `rgba(20, 30, 50, 0.22)` | `rgba(0, 0, 0, 0.7)` | shadow at the side of a sideways scroller with more to show |

### Primitives

Raw scales the roles are built from; a screen never uses them directly.

- **gray** (cool "graphite" greys, the neutrals of every role): `--gray-0` #ffffff, `--gray-25` #fafbfc, `--gray-50` #f4f5f8, `--gray-100` #eceef3, `--gray-150` #e4e7ee, `--gray-200` #d9dde6, `--gray-300` #c2c8d4, `--gray-400` #949bad, `--gray-500` #6a7185, `--gray-550` #616880, `--gray-600` #4f5668, `--gray-700` #373d4c, `--gray-800` #252a35, `--gray-850` #1b1f28, `--gray-900` #14171e, `--gray-925` #101218, `--gray-950` #0b0c11.
- **blue** (the one accent, the brand blue): `--blue-50` #eaf0fd, `--blue-100` #d3e0fb, `--blue-200` #9dc0ff, `--blue-300` #9bb9ff, `--blue-400` #7aa2ff, `--blue-500` #4a78e0, `--blue-600` #2457d6, `--blue-700` #1c47b5, `--blue-900` #18223a, `--blue-ink` #0b0f17.
- **lime** (signal: "running" in the sidebar of the dark theme only): `--lime-400` #b6f24a, `--lime-500` #8fd61c.
- **green** (success hues): `--green-500` #12a150, `--green-400` #3ccf7a, `--green-50` #e7f7ee, `--green-950` #0d2a1b.
- **amber** (warning hues): `--amber-600` #b26b00, `--amber-400` #f0b43b, `--amber-50` #fff5e0, `--amber-950` #2e2208.
- **red** (danger hues): `--red-600` #d42f3d, `--red-400` #ff6b72, `--red-50` #ffeced, `--red-950` #33121a.
- **cat** (the 12 colours of classes and series, fixed order, at least 3:1 on the surface and the canvas of each theme; the annotation canvas and the map use the dark variant): `--cat-1` #2f6fd6 / `--cat-1-dark` #5a9bf0, `--cat-2` #d4561a / `--cat-2-dark` #f2844a, `--cat-3` #00896e / `--cat-3-dark` #2cc9a4, `--cat-4` #a87300 / `--cat-4-dark` #f0b43b, `--cat-5` #c9437e / `--cat-5-dark` #f08ab4, `--cat-6` #18802b / `--cat-6-dark` #4fc864, `--cat-7` #6a4ce2 / `--cat-7-dark` #9887ef, `--cat-8` #d63a3b / `--cat-8-dark` #f2696a, `--cat-9` #0b82a0 / `--cat-9-dark` #3cc4dd, `--cat-10` #8a5a2b / `--cat-10-dark` #cf9a62, `--cat-11` #a63bb8 / `--cat-11-dark` #d07be0, `--cat-12` #5f6f0e / `--cat-12-dark` #b4c83a.

### Type

System fonts only: nothing is downloaded.

| Token | Value | Use |
| --- | --- | --- |
| `--font-sans` | `"Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, Roboto, "Helvetica Neue", Arial, sans-serif` | the interface |
| `--font-mono` | `"Cascadia Mono", "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace` | numbers, metrics, counts, ids, file names (tabular-nums) |
| `--text-2xs` | `11px` | axis legend |
| `--text-xs` | `12px` | meta, badge |
| `--text-sm` | `13px` | table, dense controls |
| `--text-md` | `14px` | body |
| `--text-lg` | `16px` | card title |
| `--text-xl` | `20px` | section title |
| `--text-2xl` | `24px` | page title |
| `--leading-tight` | `1.2` | titles and numbers |
| `--leading-normal` | `1.5` | body text |
| `--weight-regular` | `400` | body |
| `--weight-medium` | `500` | labels, tabs, buttons |
| `--weight-semibold` | `600` | titles, numbers |
| `--text-secondary` | `light-dark(var(--gray-600), #a8aebd)` |  |

### Space, radius, controls and layout

Space has a base of 4.

| Token | Value | Use |
| --- | --- | --- |
| `--space-1` | `4px` | icon gap |
| `--space-2` | `8px` | between controls |
| `--space-3` | `12px` | inside a tile, between cards |
| `--space-4` | `16px` | card padding (block) |
| `--space-5` | `20px` | card padding (inline) |
| `--space-6` | `24px` | between sections |
| `--space-8` | `32px` | between page blocks |
| `--space-10` | `40px` | larger gaps |
| `--radius-2xs` | `3px` | badge (a status or a type), the count of a chip |
| `--radius-xs` | `4px` | filter chip, checkbox |
| `--radius-sm` | `6px` | button, input |
| `--radius-md` | `8px` | menu, thumbnail, tile |
| `--radius-lg` | `12px` | card, panel |
| `--radius-xl` | `16px` | dialog |
| `--radius-full` | `999px` | chip, pill, switch |
| `--control-h-sm` | `28px` | small control |
| `--control-h` | `34px` | the one height of input, select and button |
| `--control-h-lg` | `40px` | big call to action |
| `--sidebar-w` | `248px` | width of the sidebar |
| `--topbar-h` | `52px` | height of the top bar (sticky toolbars sit under it) |
| `--measure` | `160ch` | the one cap of a description: it uses the width of its block and stops only on a very wide one |
| `--page-max` | `1840px` | widest page |
| `--gutter` | `clamp(0.75rem, 2.2vw, 2.5rem)` | page side padding, grows with the screen |

### Shadows, motion and layers

Shadows are layered and subtle in light; in dark the borders separate the surfaces and shadows are deeper. Motion is `ease-out` and switched off under `prefers-reduced-motion` (the durations become 0).

| Token | Value | Use |
| --- | --- | --- |
| `--ease-out` | `cubic-bezier(0.2, 0.8, 0.2, 1)` | entering, hover |
| `--dur-fast` | `120ms` | hover, press |
| `--dur-base` | `180ms` | open and close |
| `--dur-slow` | `280ms` | theme switch, drawer |
| `--z-sticky` | `10` | sticky headers and toolbars |
| `--z-sidebar` | `20` | the sidebar |
| `--z-overlay` | `40` | scrims and floating panels |
| `--z-dialog` | `50` | dialogs |
| `--z-toast` | `60` | toasts, above everything |
| `--shadow-xs` | `0 1px 2px light-dark(rgba(16, 18, 24, 0.06), rgba(0, 0, 0, 0.4))` | a control at rest |
| `--shadow-sm` | `0 1px 2px light-dark(rgba(16, 18, 24, 0.05), rgba(0, 0, 0, 0.4)), 0 1px 3px light-dark(rgba(16, 18, 24, 0.06), rgba(255, 255, 255, 0.02))` | a card, the active tab or tile |
| `--shadow-md` | `0 4px 12px -2px light-dark(rgba(16, 18, 24, 0.08), rgba(0, 0, 0, 0.55)), 0 2px 4px light-dark(rgba(16, 18, 24, 0.04), transparent)` | a raised card on hover, menus |
| `--shadow-lg` | `0 16px 40px -8px light-dark(rgba(16, 18, 24, 0.18), rgba(0, 0, 0, 0.7)), 0 4px 10px light-dark(rgba(16, 18, 24, 0.06), transparent)` | dialogs, the jobs bar |

### Components

Rules every screen follows (classes of `app.css`):

- **Buttons** (`.btn`): one primary (`.btn.primary`, solid accent with a 1 px inner light) per area; the others are outlined surfaces. `.btn.small` keeps the control height, `.btn.big` uses `--control-h-lg`. Destructive: `.btn.danger` (red text), `.btn.danger-outline` (red edge) and `.btn.quiet-danger` (text only, in menus and rows). Disabled sits on `--bg-sunken` with `--text-disabled`, never a faded label; an action that cannot run yet says why next to it.
- **Controls**: inputs, selects and buttons share `--control-h` (34 px) and line up on one row; the border darkens on hover and the focus ring is 3 px of `--border-focus` on every control. Checkboxes and radios use the accent; `.switch` and the segmented `.seg-opt` are drawn by the app, not the browser.
- **Folded panels**: every `details` shows the same caret before its summary, turning when open.
- **Cards** (`.card`): `--bg-surface`, `--border-default`, `--radius-lg`; a head with the title and its actions on the right. **Stat tiles** (`.stat-tile`) carry a mono number over a short label; the curation tiles (`.cur-tile`) add an icon on a status tint and a bar of their share, and act as filters (`aria-pressed`).
- **Tabs**: the step tabs (`.step-tab`) underline the chosen one in the accent and carry a mono count; they scroll sideways when they do not fit, fading out at the side that has more tabs (a bar that fits has no fade). The small view switch (`.tabs`/`.tab`) is a segmented pair.
- **Chips** (`.chip-btn`, `.act-chip`): filters of 28 px with a 4 px radius, a 3:1 border and a count in a small gray box; the chosen one is the accent tint with a check mark, a chip with no image is disabled; one radio group, so one Tab stop and the arrow keys move between them. Removable chips (`.chip`) sit on the accent tint with a ×.
- **Badges** (`.badge`): 20 px, `--radius-2xs`, a soft fill and no border, a dot or icon with the label. A status is never the colour alone: it always has an icon or a word. The annotation-type badge (`.task-badge`) shows the type icon in its `--type-*` colour and the name in the text colour.
- **Callouts and empty states**: `.callout` on the accent tint with an icon, one sentence and at most one primary; an empty list says what is missing and offers the next step.
- **Toasts** (`.toast`): 360 px at the bottom right, success, info, warning or error, with an icon and a 3 px bar in the colour of the kind; 5 s on screen, paused while hovered or focused; an action in a toast (Undo) is a small button.
- **Segmented controls** (`.seg`, `.pl-view`, `.lang-switch`): the options in one 3:1 border; the chosen one is `--bg-pressed`, heavier and has a check mark (the language of the top bar has none).
- **Tables**: a sticky head with `aria-sort`, numbers right-aligned in mono, the chosen row on the accent tint.
- **Thumbnails** (`.thumb`): the image on `--bg-media`, the name cut at its start so the end stays, a checkbox, and issue tags (`.tag`) that say the issue in words.
- **Colour follows the entity**: a class keeps its colour (`--cls-*`, `--series-*`) on every screen, whatever its rank; an annotation type keeps its `--type-*`; the accent stays for the interface.

### Shell and navigation

- The **sidebar** (`--sidebar-w`, `--shell-*`) holds the brand, the global places (projects, activity) and, inside a project, the block *Project*: the project switcher (the initial and the name of the open project; a popover with a search, the projects opened last and *All projects*; choosing one keeps the step), the overview and the steps in groups, each with its state and count. Its footer has *App settings* and "Recolher menu", which folds it into a column of icons (remembered), with the name in a tooltip.
- Up to 960 px the sidebar is a **drawer**: the menu button of the top bar opens it over a scrim; Esc, the scrim or choosing a place closes it.
- The **top bar** (`--topbar-h`, translucent, sticky) shows the breadcrumb (Projects / project / step; on a phone only the page itself), the search (`Ctrl K`), the language and the theme.
- Breakpoints: 1100 px (side columns drop under the content), 960 px (drawer), 760 px (two-column bodies stack) and 560 px (phone: tiles in two columns, dense paddings).

### Charts

- Series use `--series-1…8` in a fixed order, and a class keeps the same colour in every chart and table; sequential data (heat, density) uses `--chart-seq-1…4`; grid and axes use `--chart-grid` and `--chart-axis`.
- Axes have round ticks (`cv/chart_scale.js`); a first value far above the rest is left out of the scale, its point marked and the epochs said under the chart, so it does not flatten the curve.
- Line charts (`cv/line_chart.js`) have a crosshair and a tooltip with every series at the point (also with the arrow keys), a legend and labels at the end of the lines; the same run has the same colour as in its table.
- Histograms (Curation) draw bars in `--text-secondary`, the limits as dashed `--danger-text` lines, and an axis with the low, middle and high values; every chart has a text label (`aria-label`) with what it shows.
- The similarity map draws one dot per image in its group colour (`--group-*`, `--group-none` for no group) and the images of the chosen filter larger in `--text-primary` with a ring.


## Screens

Every page shares one frame: a **sidebar** on the left with *Projects*, *Activity*, on a project page the
project switcher and the project's steps, and in its footer *App settings* and *Collapse menu*; and a 52 px
**top bar** with the breadcrumb (text and links only), the queue (Alt+Q; a count of the heavy jobs and a dot
while one runs), the search, the language and the theme. The search (Ctrl K, or
Cmd K on a Mac) finds a project by its name, a step of the project on screen, a page or a command; each result
says what it is (project, step, page, command...) and a command shows its keys (not on a phone), and a line under
the list counts them. The arrows move, Enter opens; one Esc closes it, with text typed or not, as do *Close* and a
click outside. *Collapse menu* in the sidebar footer folds it into a 64 px column of icons whose names show in a
tooltip on hover or keyboard focus; the choice is kept in the browser (`localStorage`, `vl-sidebar`). Below
960 px the sidebar is a drawer opened by the menu button, always unfolded; the overlay, Esc, a step or a link,
and a panel that opens over the page (the queue, the search) close it.

1. **Projects** — the totals of the workspace (projects, images, annotated images), a search, type chips with
   counts, an order and a grid or list view (both kept for the session); then cards that fill the row: a cover
   of three images, name, `#id`, type, images, classes and current model, the six steps in the type's colour,
   the next step and a menu that opens any step. Below: the running jobs and the recent activity. Buttons
   *New project* and *Import project*.
2. **New project** — two columns: name and description (the id is automatic),
   then type as four cards with an icon and one line each (classification, detection,
   segmentation, keypoints) and classes (optional, can come from the annotations). Editing a project
   uses the same layout.
3. **Project page** — header (name, `#id`, type, edit, delete; the classes stay on one line with *See all*
   opening the full list); the six steps are rows of the sidebar in two groups (*Data*, *Model*), each with
   a marker (done, needs attention, in progress), a short number (active images, annotated images, images
   with problems, versions, trainings, models) and its status in a tooltip; the current step is highlighted.
   Above them, *Overview* (the page with no step in the address, or `#overview`): images, tasks, classes and
   the last change, one primary (*Continue* to the next step, *Add images* while empty) and the six steps as
   cards in the two groups, each with its state, its number and its summary. Under them, the *Data health*
   card (annotated images, coverage, objects, the rarest class and the objects per class in the class
   colours) and the *Curation* card (images per kind of problem), both from `GET /projects/{id}/summary`;
   then the *Dataset versions* card (the three newest versions with their split bar) and the *Models* card
   (the current model first, with its kind and validation metric), from the lists those steps read; and the
   *Training* card (the run going on or the last one, with a mini curve of its validation metric per epoch)
   and the *Recent activity* card (the newest jobs of the project).
   Texts and dialogs share one pattern (title with a close button, both staying in view, sticky footer,
   Cancel focused in destructive ones, touch targets of at least 36 px and 44 × 44 px on a phone, text of at
   least 12 px). The steps (the three below,
   then *Data split*, *Training* and *Models*, see [DATASETS.md](DATASETS.md) and
   [TRAINING.md](TRAINING.md); the *Annotations* step has its six tabs in two labelled groups, *View* (*Summary*,
   *Next images*) and *Bring in* (*Pre-annotate*, *Import*, *CVAT*, *FiftyOne*), which wrap instead of
   scrolling (one group per row, tabs as pills, under 560 px), see [PREANNOTATE.md](PREANNOTATE.md), [ACTIVE_LEARNING.md](ACTIVE_LEARNING.md),
   [SYNC.md](SYNC.md) and [ANNOTATION.md](ANNOTATION.md)). The first three:
   - **Images**: tabs *Gallery* and *Tasks and jobs*; the gallery has a tab per task (`.task-tabs`, every task first,
     hidden with one task), cards with their number of labels and a solid `.thumb-flag` for a curation issue, a side filter panel (status, classes
     with their colour, object size, objects per image, each value with its facet count from `GET /images`;
     groups combine with AND, values inside a group with OR) and a bar with the chips in use; under 760 px
     the panel opens from a *Filters* button above the grid; the thumbnails show the whole image
     (`object-fit: contain`) with the labels over it in the class colour (`.thumb-labels`, read as the
     cards come into view, four requests at a time), a size slider (hidden under 760 px) and a sort menu;
     selection with the checkbox on hover (always on touch screens), Shift+click for a range, arrows and
     space, and a sticky `.sel-bar` at the bottom with the actions on the selected images;
     the panel ends with the parts of the newest data split version (or of the one step 4 sent), one at a
     time, with their sizes in the version;
     drop zone for files, folders and .zip; upload
     in chunks with a progress bar and *Cancel*; result: added, duplicates, rejected with reasons;
     annotation files found in the upload lead to step 2; in a classification project, images in class folders
     get a preview of the classes and *Use folder names as classes* (see [IMPORT.md](IMPORT.md)). Paged grid of thumbnails;
     a click opens the image window (almost the whole screen: the image on `--bg-media` with the arrows on its
     edges, a 320 px side panel that scrolls, under the image below 760 px; the focus starts on the next image;
     zoom up to 8x in `.lb-view`, one transform on `.lb-zoom` that holds the image and its annotations, buttons in
     `.lb-zoom-bar`, see `cv/zoom.js`; keys: arrows, Esc, 0 to fit, + and -; the counter `.lb-position` in mono),
     which draws the image's annotations over it
     (read-only: class colours from the project's class list, legend with a checkbox per class that hides its
     objects, *Show annotations*, pre-annotations dashed with their
     score; one `GET .../labels` per image opened, docs/ANNOTATION.md); it also says the position ("9 of 105") and the Task of the image,
     and *Exclude from the dataset* / *Include again* (the exclude and restore calls) in Images and Curation.
   - **Annotations**: the tab *Summary* shows tiles (images annotated, annotations, classes with
     annotations, to review), the top classes with *Search class* and *Show all ({n})*. Tab
     *Import*: upload files or a .zip → validation report (it takes the place of the drop zone;
     with nothing usable it offers *Choose other files* or *Discard*): format,
     type found vs project type (clear sentence), images matched, classes (new ones marked), problems
     with examples; then the possible actions as buttons with one-line explanations
     (*Import*, *Change the type to {task} and import*, *Convert to {task} and import*,
     *Discard*); *Replace*, *Complete* (API mode `merge`) or *Add objects* (`add`) when the project already has annotations. When the project
     has video tasks, a *For task* selector matches files made for a video by frame number
     (docs/VIDEO.md, *Loading annotations of a video*).
   - **Curation**: once analysed, tiles under the actions (#865) count exact duplicates, near duplicates, blurry,
     dark or bright images, suspicious annotations and low uniqueness with a bar of their share (`issueTiles` in
     `cv/curation.js`, from `GET /curation` only, never the uniqueness poll; a count the server sends as null leaves
     its tile out). A tile is a toggle button that filters the grid: by its flag (`issue=dark,bright` for two), by
     `unique_below=0.3` for low uniqueness; the suspicious annotations have no grid filter and show as a plain card.
     While the grid shows the near duplicates, the duplicate groups (`duplicate_groups`) list their thumbnails, the
     image kept first with its reason (`keep_reasons`) and *Manter esta* on the others (`POST /curation/keep`). Below, the step
     tabs (`tabsView`, remembered per project): *Problems* (chips, grid), *Similarity map*, *Uniqueness* (and the
     video clips), *Distribution* (annotation distribution) and *Text search*. The problems take the whole width under the
     folded *Thresholds* panel (`details#cur-limits`); there is one map only, in Explore (#2251): with a problem chosen,
     *Show on the map* opens it with the images of that problem as the selection.
     The actions are at the top of the step: *Analyze images* (job), *Reset analysis*,
     *Open in FiftyOne*, *Bring exclusions from FiftyOne* (the last two, and the *Thresholds* panel, only after the analysis); then chips with
     counts per issue (one radio group: one Tab stop, arrow keys move between them; filter the
     grid; a chip whose count is 0 is disabled; *Only with issues* shows the flagged images first), histograms with an axis legend,
     each with the limits of its metric under it (brightness, contrast, sharpness) and a dashed line of them on the chart,
     thumbnails with issue tags and checkboxes, a compact selection row (*Select all (N)*, *Select suggested (N)*,
     *Exclude selected*, *Restore selected*, *Delete permanently* with confirmation; *Select suggested*
     needs the analysis); *Excluded* tab; the limits of each check in the panel of that check (a histogram with a line at the limit, a slider and how many images it finds; the blurry fraction and ceiling under *Advanced*; *Save limits*); saving them re-flags
     without measuring again; contradictory limits such as dark above bright are refused). *Reset analysis* forgets measures, flags and duplicate groups; *Open in
     FiftyOne* opens the saved view of the current filter. The issues are: blurry, dark, bright, low
     contrast, small, odd aspect ratio, grayscale, near duplicate. (Corrupt files are rejected at
     upload and never become images.)
4. **Activities** — a small pill in the bottom-right corner that says what is running ("2 running") or the
   latest finished activity. A success fades after a few seconds; a failure stays on the pill, red with its
   icon and word, until the person opens it, and has a × that dismisses it without opening the card. The pill
   opens the card with the running and recent jobs of the project: progress, *Stop*, result summary and
   *See result*; finished ones stay in its history (*Clear finished activities* empties it), and the ones the
   person closed stay closed in this browser.

## HTTP API

All under `/api`; the interactive documentation of the running service is at `/docs` and the schema at
`/openapi.json`. The routes are split by feature into `activelabel.web.projects_api`, `images_api`, `jobs_api`,
`annotations_api`, `curation_api` and `fiftyone_api` (shared dependencies in `api_common`), beside the other `*_api` modules.

### Errors

Every error body has `detail`, a readable English text. Errors the interface translates also carry a
stable `code` and the `params` the translated text needs:

```json
{"detail": "A project named 'Cats' already exists.", "code": "project_name_taken", "params": {"name": "Cats"}}
```

Status codes: 400 (rejected input), 404 (not found), 409 (conflict: a job of the project is running, or the
state changed since the person looked), 422 (the body or a parameter has the wrong shape: `code` is
`validation_error`, `detail` a readable text and `params.errors` one entry per wrong field, each with a code the
interface translates; `detail` stays the technical English text of the validator on purpose, for scripts and logs, and the interface shows the translated text built from `params.errors`), 409 for a damaged data file (`code: "file_damaged"`, `params.file`; the project
list itself survives one damaged project), 503 `fiftyone_unavailable` when the FiftyOne database did not answer,
501 `fiftyone_not_installed` when a feature needs FiftyOne and only the core is installed (`params.install` is the command that adds it; docs/DEVELOPMENT.md, *Light install*), and 500 `internal_error` for any other unexpected error (its traceback stays in the server log; the body never
carries the exception text, and the interface never shows a bare "HTTP 500"). Three answers (two 409, one 400) carry an object in `detail` with its own
`code` the interface acts on: `task_change_annotations` and `classes_in_use` (PATCH of a project) and `no_images_added` (a task created from files that add nothing, with
the upload `report`). The `code` values of the other errors are:

| Status | Codes |
| --- | --- |
| 400 | **Projects, tasks, text:** `project_name_empty`, `project_name_taken`, `project_name_too_long`, `description_too_long`, `class_name_has_comma`, `class_name_invalid`, `class_name_reserved`, `class_name_too_long`, `too_many_classes`, `type_invalid`, `task_name_empty`, `task_name_taken`, `task_name_too_long`, `job_size_invalid`, `control_characters`, `url_invalid`, `url_required`, `confirm_required`, `name_mismatch`, `no_images`, `all_images_excluded` (the project has images but every one is excluded; also from the data split instead of `nothing_to_split`; `count` says how many), `task_required`, `job_required`. **Labels of one image:** `labels_invalid` (docs/ANNOTATION.md). **Annotation files:** `annotation_format_unknown`, `annotation_unreadable`, `annotation_not_json` / `annotation_not_xml` (with `file`, `line`, `column`), `annotation_not_text`, `annotation_files_missing`, `annotation_zip_invalid`, `annotation_path_unsafe`, `annotation_too_large`, `staging_token_invalid`, `backup_name_invalid`, `backup_unreadable`, `annotations_not_convertible`, `video_task_required`. **Curation, scopes, tools, sync:** `unknown_thresholds`, `image_excluded`, `not_in_duplicate_group`, `curation_threshold_not_number`, `curation_threshold_range`, `curation_threshold_not_whole`, `curation_threshold_order` (`dark` above `bright`, or `blur_floor` above `blur_ceiling`), `scope_invalid`, `scope_unknown`, `issue_required`, `no_images_match`, `direction_invalid`, `resolution_invalid`, `tool_not_configured`, `tool_unsupported`, `tool_error`, `pull_first`, `fiftyone_not_opened`, `fiftyone_keypoints_not_editable`, `fiftyone_regression_not_editable`, `cvat_not_for_regression`, `values_not_regression`, `target_unknown`, `value_invalid`, `regression_not_supported_yet` (the import of a remote task outside any project as regression). **Videos:** `one_file_only`, `video_type_unsupported`, `video_unreadable`, `video_no_frames`, `video_too_many_frames`, `video_not_enough_disk`, `video_range_invalid`, `video_seconds_range`, `video_step_range`, `frame_out_of_range`, `frame_unreadable`. **Data split** (docs/DATASETS.md): `export_format_invalid`, `export_regression`, `export_coco_classification`, `export_empty`, `export_images_missing`, `dataset_required`, `not_whole_number`, `split_percentage_range`, `split_sum`, `split_incomplete`, `split_train_empty`, `split_unknown_part`, `kfold_range`, `kfold_test_too_big`, `kfold_too_few_groups`, `seed_range`, `background_not_bool`, `videos_mode`, `gap_not_number`, `gap_range`, `group_by_mode`, `balance_map_not_bool`, `balance_map_with_cluster`, `split_no_map`, `split_too_few_groups`, `tasks_not_list`, `nothing_to_split`, `no_usable_labels`, `note_too_long`, `part_unknown`, `fold_required`, `fold_not_found`, `version_has_no_folds`. **Training and models** (docs/TRAINING.md): `dataset_classes_removed`, `dataset_incomplete`, `dataset_images_missing`, `dataset_images_changed`, `dataset_no_validation`, `dataset_train_empty`, `dataset_wrong_type`, `dataset_not_number`, `licence_not_accepted`, `licence_not_confirmed`, `licence_not_found`, `public_model_wrong_type`, `public_model_no_export`, `format_invalid`, `device_invalid`, `device_unavailable`; the configuration checks `config_choose`, `config_invalid_yaml`, `config_not_mapping`, `config_params_not_mapping`, `config_unknown_options`, `model_unknown`, `model_wrong_type`, `model_no_pretrained`, `mode_invalid`, `start_invalid`, `start_in_params`, `metric_invalid`, `fold_invalid`, `fold_not_allowed`, `single_run_has_grid`, `single_run_has_models`, `segmentation_batch_size`; the grid checks `grid_needs_lists`, `grid_entry_not_list`, `grid_list_empty`, `grid_list_repeats`, `grid_too_big`, `param_fixed_and_grid`, `models_not_list`, `models_repeat`, `models_task_kind_mixed`; the hyperparameter checks `param_unknown`, `param_max`, `param_min`, `param_not_multiple`, `param_not_bool`, `param_not_choice`, `param_not_finite`, `param_not_number`, `param_not_whole`, `param_too_large`; the augmentation checks `augmentation_level_invalid`, `augmentations_not_list`, `augmentation_entry_invalid`, `augmentation_unknown`, `augmentation_repeated`, `augmentation_conflict`, `augmentation_param_unknown`, `augmentation_custom_needs_list`, `augmentation_list_needs_custom`, `augmentation_flip_pairs_required`, `augmentation_flip_pairs_invalid`; saving a run as a model `run_not_finished`, `run_already_saved`, `run_no_weights`, `run_dataset_deleted`; a public model's mapping `mapping_empty`, `mapping_unknown_category`, `mapping_unknown_class`. **Pre-annotation:** `model_kind_mismatch`, `model_not_in_catalogue`, `preannotation_kind_unsupported`, `threshold_range`, `no_images_for_choice`; the settings checks `option_unknown`, `option_range`, `option_not_number`, `option_not_whole`, `option_not_bool`, `class_not_in_model`, `no_class_selected`. **Also:** `url_has_credentials`, `run_not_resumable`, `resume_no_checkpoint`, `resume_config_changed`, `resume_composite` |
| 403 | `host_not_allowed` (a `Host` that is not this server: `127.0.0.1`, `localhost`, `[::1]`, the address it listens on or a name of `ACTIVELABEL_ALLOWED_HOSTS`, on its port; `params.host`), `origin_not_allowed` (a change, any method but GET/HEAD/OPTIONS, whose `Origin` or `Referer` is another site; `params.origin`). See "Calling the API from a script" in the README |
| 404 | `not_found` (an unknown address), `project_not_found`, `task_not_found`, `job_not_found`, `activity_not_found`, `backup_not_found`, `image_not_found`, `dataset_not_found`, `export_not_found`, `export_gone`, `run_not_found`, `child_not_found`, `model_not_found`, `public_model_not_found`, `public_model_no_weights`, `model_file_missing`, `download_unknown`, `preannotation_not_found`, `video_not_found`, `session_not_found`, `plan_not_found`, `staging_not_found`, `tool_unknown`, `not_linked` |
| 405 | `method_not_allowed` |
| other | `http_error` (any other plain HTTP status that has no code of its own) |
| 501 | `fiftyone_not_installed` (`params.install`) |
| 409 | `busy`, `busy_training`, `busy_labels`, `similarity_running`, `task_closed`, `labels_changed`, `classes_new`, `already_applied`, `already_discarded`, `annotations_changed`, `session_finished`, `dataset_part_empty`, `dataset_in_use`, `dataset_used_by_runs`, `export_not_ready`, `task_used_by_versions`, `run_running`, `run_config_damaged`, `model_in_use`, `model_file_in_use`, `export_running`, `preannotation_running`, `video_in_use`, `video_task_running` |

`tool_error` (400) is a failure of a remote tool (CVAT) that has no code of its own: `detail` is its message and `params` has
`tool` and `reason`. A failure with a code (`cvat_*`, see below) is answered with that code. `tool_unsupported` (400) is a session of a discontinued tool (docs/ANNOTATION.md).

Texts the interface does not know a code for are shown as the English `detail`.

A background job that fails also carries `error_code` and `error_params` next to its English `error` (the same
codes, `error.<code>` in the language files); its `result` is empty: tracebacks go to the log, not to the
interface. Failures of CVAT (`cvat_unreachable`, `cvat_login_failed`, `cvat_refused`, `cvat_plan_limit`,
`cvat_rate_limited`, `cvat_error`, `cvat_error_other` (a CVAT library error that fits no other code, with `reason`), `cvat_not_found`, `cvat_not_api`, `cvat_download_failed`,
`cvat_frames_mismatch`, `cvat_order_changed`, `cvat_image_not_registered`, `cvat_processing_failed`,
`cvat_processing_timeout`, `cvat_backup_failed`, `cvat_backup_timeout`, `cvat_backup_invalid`, `cvat_audit_unavailable`...), of the
synchronisation (`remote_gone`, `sync_remote_changed`, `sync_local_changed`, `sync_link_changed`,
`sync_task_has_new_images`, `sync_no_remote`, `plan_not_found`) and of the import (`cvat_config_missing`,
`cvat_url_invalid`, `cvat_no_images`, `cvat_already_imported` (409, with `project_id` and `name`), `cvat_item_not_found`, `import_kind_invalid`) have codes; an error of a tool without one is
sent as `tool_error` with `tool` and `reason`.

### Limits

| What | Limit |
| --- | --- |
| Project name | at most 100 characters, unique among projects |
| Project description | at most 2000 characters |
| Class name | at most 100 characters, not empty |
| Classes per project | at most 1000 |
| Task name | at most 100 characters, unique within the project |
| Images per job | a whole number from 1 to 100,000 |
| Names and text fields | no control characters (`control_characters`) |
| Frames taken from a video for one task | at most 20,000; the disk must have about twice the estimated size of the frames free (400 otherwise) |
| Image files | JPEG, PNG, BMP, TIFF or WebP, shortest side at least 8 px; the kind is decided by the content (a PNG sent as `photo.jpg` is stored as `.png`); a rejected file is listed with its reason (`empty`, `corrupt`, `too large`, `unsupported`, `high bit depth` (16-bit grey or 32-bit images, which would turn white in RGB; CMYK, palette and alpha images are converted), `too small`, `nested archive`) |
| Files in an uploaded archive | at most 100,000 entries and 20 GiB when expanded; larger ones are rejected with a reason |
| Annotation files kept aside before a decision | at most 1 GiB in all, removed after 24 hours and when the service starts |
| Tool address (CVAT) | must be `http://` or `https://` (`url_invalid`), without a user or password in it (`url_has_credentials`) |

Calls that change a project's data wait for its running jobs: they answer 409 "Wait for the running task
to finish, or cancel it" while an analysis, a synchronisation or another job of the project is queued or
running.

### Projects, images and jobs

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/projects` | | list of projects with counts |
| POST | `/projects` | `{name, description, task, classes, keypoint_names?, keypoint_flip_pairs?, keypoint_skeleton?, attributes?, segmentation_mode?}` (`segmentation_mode`: `instance` by default or `semantic`, segmentation projects only: 400 `segmentation_mode_invalid`, `segmentation_mode_wrong_task`; `task` is the project type: `classification`, `detection`, `segmentation`, `keypoints`; the keypoint fields are the schema in "Data on disk") | project |
| GET | `/projects/{id}` | | project + counts + step status |
| PATCH | `/projects/{id}` | any of `name, description, task, classes, keypoint_names, keypoint_flip_pairs, keypoint_skeleton, attributes, segmentation_mode` (bad attributes answer 400 `attribute_name_invalid`, `attribute_name_reserved`, `attribute_name_repeated`, `attribute_type_invalid`, `attribute_options_missing`, `attribute_option_invalid`, `attribute_default_invalid` or `too_many_attributes`; `keypoint_flip_pairs: null` makes the pairs undefined again; a schema that does not fit answers 400 `keypoint_name_invalid`, `keypoint_name_too_long`, `keypoint_name_repeated`, `too_many_keypoints`, `keypoint_pairs_invalid` or `keypoint_skeleton_invalid`); `annotations` (`convert`/`discard`) and `classes_action` (`remove_annotations`) answer a 409 (`task_change_annotations`, `classes_in_use`) | project (+ `annotations_result`, `classes_result`) |
| DELETE | `/projects/{id}` | `{confirm_name}` | `{deleted: id}` |
| POST | `/projects/{id}/images` | multipart `files` (images and/or .zip); creates a new task with the next automatic name ("Task <n>", docs/TASKS.md) | ingest report (+ `task`) |
| POST | `/projects/{id}/images/folder` | `{path}`; needs `ACTIVELABEL_IMPORT_ROOT` (400 otherwise), the path must be inside it; API only, the interface has no button for it | job (folder import) |
| GET | `/projects/{id}/images` | `status` (`active` default, `excluded`, `all`), `issue` (a flag, or `any` for every flagged image), `ids` (comma separated; the items keep this order unless `sort` or `similar_to`), `task`, `job` (needs `task`), `dataset`, `part` and `fold` (need `dataset`), `sort` (`uniqueness_desc` or `uniqueness_asc`, by the saved uniqueness, unscored images last; `name`, `added` (oldest first) or `objects` (most labels first)), `unique_below` (0..1: only scored images below it), `group` (a group of the similarity map; `-1` the images HDBSCAN left without one; #667), `similar_to` (an image: it and the `similar_count` images closest to it on the similarity map, 24 by default, nearest first, ahead of `sort`; #613), `text_query` (the description of the last text search: its best `text_count` images, 48 by default, best first; #624), `zero_shot` (a class: the images the last zero-shot classification suggested it for, most confident first), `annotated` (`yes`: at least one label, `no`), `classes` (comma separated: a label of any of them), `objects_min` and `objects_max` (labels per image, both included), `size` (comma separated `tiny`, `small`, `medium`, `large`, the box-area buckets of the distributions: a box of any of them); these four groups combine with AND, the values of a group with OR (#901), `facets` (`1`: also answer `facets`), `offset`, `limit` (60 by default, at most 500) | `{total, items}` (classification projects: each item has `classes`; regression projects: each item has `values`, the ones given or accepted by a person, and `suggested`, the predicted values to review, `{target: {value, model}}`, #712; a scored image has `uniqueness`; with `similar_to` each item has `distance`; with `text_query` each item has `text_score` (the cosine); an image with a zero-shot suggestion has `zero_shot: {label, confidence}`; an image held by a task has `task: {id, name}`; with `facets=1`, `facets: {annotated: {yes, no}, classes: {name: images}, objects: {"0", "1", "2-3", "4-10", "11+"}, size: {tiny, small, medium, large}, issue: {any}}`, each group counted among the images the other groups keep); 400 `image_filter_annotated`, `image_filter_size`, `image_filter_range`, 409 `similarity_map_needed`, 404 `image_not_on_map`, 409 `text_search_needed` |
| GET | `/projects/{id}/images/{image_id}/thumb` | | JPEG; 404 `image_file_missing` when the original is gone, 422 `image_file_unreadable` when it cannot be decoded |
| GET | `/projects/{id}/images/{image_id}/file` | | original file; 404 `image_file_missing` when it is gone |
| GET, PUT | `/projects/{id}/images/{image_id}/labels` (GET also feeds the image viewer's drawing) | PUT: `{labels, revision, add_classes?}` (docs/ANNOTATION.md) | `{labels, classes, keypoints, attributes, revision, tags}` / `{labels, revision, classes}` |
| PUT | `/projects/{id}/images/{image_id}/values` | `{values, revision}`: `{target: number}`, `null` clears a target, targets not named stay; a value set here replaces the predicted value of that target (#712); regression projects only; `revision` is the one the image list (or `GET .../labels`) gave, and a change made since is refused with 409 `labels_changed` | `{image_id, values, suggested, revision}` (`suggested`: the predicted values still to review, `{target: {value, model}}`) |
| POST | `/projects/{id}/images/exclude` | `{ids, reason}` | `{changed}` |
| POST | `/projects/{id}/images/restore` | `{ids}` | `{changed}` |
| GET | `/projects/{id}/integrity` | | read-only check (`activelabel/integrity.py`, also usable by a diagnostic package): `{ok, images, missing_files: [{id, name}], versions: [{version, not_in_project, missing_files}], orphan_annotations, point_count_mismatch, orphan_thumbnails}` (`point_count_mismatch`: image ids with a pose whose number of points is not the project's named points, #992); `ok` ignores stray thumbnails (cache only) |
| POST | `/projects/{id}/integrity/remove-missing` | `{confirm, delete_versions}` | removes the images whose file is gone, with their annotations: `{deleted, versions}` (the versions deleted); 400 `confirm_required`; 409 `missing_used_by_versions` while a split version uses them (as deleting a task, #875: `delete_versions: true` deletes those versions too), 409 `dataset_in_use` |
| POST | `/projects/{id}/integrity/remove-orphan-files` | `{confirm}` | deletes the files of `images/` that no image record points to (left when a program held a file open while its image was deleted, or by an incomplete import): `{removed, bytes, left}` (`left`: files still held open); 400 `confirm_required` |
| POST | `/projects/{id}/integrity/thumbnails` | | job `rebuild_thumbnails` (light): deletes the stray thumbnails and makes the missing ones; result `{removed, made, failed}` |
| POST | `/projects/{id}/images/delete` | `{ids, confirm: true}` | `{deleted}` |
| GET | `/projects/{id}/jobs` | | running and recent jobs, newest first |
| DELETE | `/projects/{id}/jobs` | | `{removed}`: the finished jobs leave the list |
| GET | `/jobs/{job_id}` | | the job (of any project; imports belong to project 0); `params` says what it is about (for example `{"number": 3}` for the run, export or pre-annotation it belongs to) |
| POST | `/jobs/{job_id}/cancel` | | the job after the request (404 `activity_not_found` for an unknown id). The one cancel route of the interface: a job of the runner (training run, pre-annotation, export, analysis, masks from boxes) is cancelled as from its own page, any other job is asked to stop. The routes `.../cancel` of each feature still work and answer that feature's state |

### Annotations and curation

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| POST | `/projects/{id}/annotations` | multipart `files`, optional `task` (video task id), `class_name` | validation report + `token` (+ `task`) |
| GET | `/projects/{id}/annotations/pending` | | `{report}`: the report of the last check not yet applied or discarded (kept in `staging/<token>.report.json`), or `null` |
| POST | `/projects/{id}/images/class-folders` | none; classification projects only (400 `class_folders_not_classification`) | `{found: false}` when the images are not in class folders, else `{found: true, split_folders}` plus the report of an annotation check (format `folders`) and its `token`, to apply (`merge`) or discard with the routes below (#568) |
| POST | `/projects/{id}/annotations/{token}/apply` | `{action, mode}` (`action`: `import`, `change_task_and_import`, `convert_and_import` or `discard`; `mode`: `replace` by default, `merge` or `add`) | import summary |
| DELETE | `/projects/{id}/annotations/{token}` | | discard staged files |
| GET | `/projects/{id}/annotations` | | summary of the ground truth (with `attribute_counts`: `{attribute: {value: labels}}`, a label without a value counted under the default) |
| GET | `/projects/{id}/annotations/backups` | | safety copies of the annotations, newest first: `name`, `created` (UTC), `images`, `labels`, `reason`, `valid` |
| POST | `/projects/{id}/annotations/backups/{name}/restore` | | makes that copy the annotations again (the current file is copied first; 409 while an activity runs; 400 `backup_name_invalid` / `backup_unreadable`, 404 `backup_not_found`) |
| POST | `/projects/{id}/curation/analyze` | `{recompute}` | job |
| GET | `/projects/{id}/curation` | | summary (counts, ids per issue, histograms, thresholds, `duplicate_of`) and, for the problem tiles (#865), `duplicate_groups` (`[{kept, images, reason}]`: one per group of the last analysis, `images` with the kept image first; `reason` is why it was kept, a stable code in the order of the rule: `objects` (more reviewed objects), `fewer_problems`, `area`, `sharpness`, `id` (a tie: the larger id), or `manual` when a person chose it), `keep_reasons` (`{code: {pt, en}}`: the text of each reason) and `counts`: `exact_duplicates` (extra copies with a perceptual hash at distance 0), `suspicious_annotations` (images the label check rates 0.5 or more; `null` when no label check was run) and `low_uniqueness` (images scored below 0.3; `null` when the uniqueness was never computed). The counts are read on the server from the saved analyses: the scores are not sent |
| POST | `/projects/{id}/curation/review` | `{ids, kept?}` | keeps the flagged images as they are (`kept` true, the default) or counts their problems again (false): their problems stop counting in `flagged`, `issues`, the `issue` filters, the suggestions and the project's `with_issues`, so the curation is done when every flagged image was kept or excluded; a problem the image gets later counts again; saved in `curation.json` (`reviewed`); answers the summary above and `changed` |
| POST | `/projects/{id}/curation/keep` | `{image}` | keeps this image of its duplicate group instead of the one the rule chose, flags the images again (no new measuring) and answers the summary above; the choice is saved in `curation.json` (`kept_by_hand`) and every analysis applies it again (404 `image_not_found`, 400 `image_excluded`, 400 `not_in_duplicate_group`) |
| GET | `/projects/{id}/summary` | | totals for the health cards (#902): `totals` (`images`, `active`, `excluded`, `measured`), `issues` (active images per issue), `annotated`, `without_annotations`, `coverage` (annotated / active), `boxes` and `classes` (`[{name, images, objects}]`, most objects first) |
| GET | `/projects/{id}/curation/distributions` | query `dataset`, `part` or `fold` (optional) | distribution of the annotations of the active images (#623): `classes` (`objects`, `images`), `objects_per_image` and `box_area` buckets (null for classification), `annotated`, `without_annotations`; with `dataset` only the images of that version, part or fold (400 `dataset_required`, `part_unknown`, `version_has_no_folds`; 404 `dataset_not_found`) |
| DELETE | `/projects/{id}/curation` | | `{reset}`: forgets measures, issues, hashes and duplicate groups; thresholds stay (409 while a job runs) |
| PUT | `/projects/{id}/curation/thresholds` | thresholds | summary (re-flagged) |
| GET | `/projects/{id}/curation/similarity/requirements` | | what the map needs before it is asked for (#664): `packages`, `missing` (what the training environment lacks), `install_needed`, `devices`, `images` (active) and `min_images`; the interface confirms the install with the training dialog's text. Query `model` (default `mobilenet_v3_small`; 400 `embedding_model_unknown`) sets the packages listed (DINOv2 adds `transformers`); `models` lists the embedding models (#627: `key`, `label`, `source`, `checkpoint`, `licence`, `size_mb`, `packages`, `default`; `mobilenet_v3_small`, `dinov2_small`, `dinov2_base`; DINOv3 is gated and not offered) and `default_model` the default. POST of the map takes `{device, model}` and answers 400 `similarity_too_few_images` below `min_images`, 400 `embedding_model_unknown` and 400 for a device this computer does not have; the model is kept as `backbone` in `similarity.json` and `similarity.npz`, a map of another model is replaced, and embeddings that disagree with the map's `backbone` (a computation that stopped half way) are refused as `similarity_map_needed` by the features that use them |
| GET | `/projects/{id}/curation/similarity/clustering` | | the regrouping of the map (`{}` before the first one): `status`, `method`, `groups`, `min_size`, `noise` (HDBSCAN images of no group), `fiftyone_error` |
| POST | `/projects/{id}/curation/similarity/clustering` | `{method: auto\|kmeans\|hdbscan, groups?, min_size?}` | the entry, queued (CPU lane; the points stay, the groups change); 409 `clustering_running` while one is queued or running, 409 `similarity_running` while the map is, 409 `similarity_map_needed` without a map, 400 `cluster_method_unknown`, `cluster_groups_range` (`min`, `max`) or `cluster_min_size_small` (`min`) |
| POST | `/projects/{id}/curation/similarity/clustering/cancel` | | the entry (the groups stay as they were) |
| GET | `/projects/{id}/curation/uniqueness` | `scores` (`false`: leave the scores out and answer `scored`, how many, to poll while it runs; #902) | the state of the uniqueness scoring (`{}` before the first one) with the `scores` (image id to 0..1) and `outdated` (the scored images differ from the active ones) |
| POST | `/projects/{id}/curation/uniqueness` | | the state, queued (CPU lane); 409 `uniqueness_running` while one is queued or running, 409 `similarity_map_needed` without the embeddings of the similarity map; the state has `other_model` when the map now was made with another model than the scores |
| POST | `/projects/{id}/curation/uniqueness/cancel` | | the state (the previous scores stay) |
| GET | `/projects/{id}/curation/text-search` | | `{available, search, zero_shot}` (#624): `available` is `{ready, reason, model, label, classes, template}` (`reason` `similarity_map_needed` or `text_model_needed` when the map is not made by an image-text model, `clip_vit_b32` or `siglip_base`; `classes` empty when the project cannot be classified); `search` the search (status, `asked`: what the job queued or running last was asked; the last result: `query`, `images`, the scores staying on the server and shown by the grid until a newer result is ready); `zero_shot` the classification (status, `asked`; the last result: `template`, `classes`, `summary`: `[{name, images, confidence}]`); each with `outdated` when the map's model changed since |
| POST | `/projects/{id}/curation/text-search` | `{query}` | the search, queued (CPU lane); the texts are embedded by the worker `embed_text.py` with the map's model, or read from `text_vectors.json` when asked before; 409 `text_search_running`, `similarity_running`, `similarity_map_needed`, `text_model_needed`, `text_environment_needed` (`missing` packages), 400 `text_query_empty`, `text_query_long` |
| POST | `/projects/{id}/curation/zero-shot` | `{template}` (`a photo of a {}.` by default) | the classification with the project's classes, queued (CPU lane); the suggestions go to `zero_shot.json`, never to the annotations; 409 as the search (`zero_shot_running`), 400 `zero_shot_needs_classes` (fewer than 2 classes, or regression), `zero_shot_template` |
| POST | `/projects/{id}/curation/text-search/cancel`, `/projects/{id}/curation/zero-shot/cancel` | | the state (the previous result stays) |
| GET | `/projects/{id}/curation/video` | `distance` (0 to 1, above 0: the distance between consecutive frames that ends a clip; default 0.1 on embeddings, 0.2 on hashes) | `{videos, scored}`; each video has `id`, `name`, `fps`, `frames`, `active`, `excluded`, `near_duplicates`, `uniqueness` (mean), `basis` (`embeddings`, `hash` or `none`: one clip), `distance`, `clips` (`index`, `image` of its first frame, `first`, `last`, `start`, `count`, `active`, `excluded`, `near_duplicates`, `uniqueness`) and `objects`: the clips with objects per class (`label`, `ids` of its frames, `image`, `first`, `last`, `start`, `count`, `objects`, `preannotations`) |
| GET | `/projects/{id}/curation/video/{video}` | `distance` | the video as above plus `frames_total` and `frames`: a row per frame in video order (`id`, `frame`, `time`, `status`, `uniqueness`, `issues`, `clip`); 404 `video_not_found` |
| POST | `/projects/{id}/curation/video/{video}/thin` | `{every (1..10000, default 2), clip (default: every clip), pick (`step`: the first of each block of `every`; `unique`: the most unique one), distance, apply, restore}` | `{keep, drop, changed}`. Without `apply` only counts (nothing changes). With `apply` the active frames that are not kept are excluded with the reason `video_thin`. With `restore` it brings back, instead, the frames excluded with that reason (`keep` counts them); frames excluded for another reason stay. 404 `video_clip_not_found` |
| POST | `/projects/{id}/curation/video/fiftyone` | `{view}` (`video - frames`, `video - clips with objects`, `video - clips - <class>`; empty: the whole dataset) | job `fiftyone`: refreshes the project's dataset and its video dataset (docs/VIDEO.md) and opens the App on the video dataset; result `{url, view, step}`; error `video_dataset_missing` when no stored video has frames |
| GET | `/projects/{id}/curation/mistakenness` | | the state of the label check (`{}` before the first one) with the `scores` (image id to `{mistakenness, missing, spurious, hardness}`; `hardness` only for a classification model, which also has `suggested`, `confidence` and `own`, the probability of the labeled class, shown as the reason of each suspect) |
| POST | `/projects/{id}/curation/mistakenness` | `{model, device = "auto"}` | the state, queued on the lane of the device; 404 `model_not_found`, 400 for a device this computer lacks or a model that cannot predict on the project, 409 `no_labelled_images`, 409 `mistakenness_running` while one is queued or running |
| GET | `/projects/{id}/curation/mistakenness/out-of-fold` | `model?` | `{model, available, folds, models}`: the model the check uses (the one given, else the best available one; `null`: the initial estimate) and whether cross-validation can judge each image by the model of the fold that left it out (on by default when `available`) |
| POST | `/projects/{id}/curation/mistakenness/cancel` | | the state (the previous scores stay; a running worker is killed) |
| GET | `/projects/{id}/models/{n}/evaluation` | | the evaluation of model n (only `active`, the model being evaluated now or null, before the first one): job fields (`status`, `phase`, `done`, `total`, `version`, `part`, `fold`, `error`) and, once done, the `result`: `kind`, `view`, `images`, `metrics` (detection and segmentation: `precision`, `recall`, `f1`, `map`, `tp`, `fp`, `fn`; classification: `accuracy`, `macro_f1`), `classes` (per-class `precision`, `recall`, `f1`, `support`), `confusion` (`classes`, `other`, `missing`, `matrix`), `worst` (at most 50 image ids), `fields`, `unreadable`, and `alerts` (`test_leaks`, as the runs have) when it was measured on the `test` part of a version whose test images are near-identical to others; 404 `model_not_found` |
| POST | `/projects/{id}/models/{n}/evaluation` | `{device = "auto", version?, part?, fold?}` | the entry, queued on the lane of the device; by default the version the model was trained on (the newest when it was deleted) and its `test` part (`val`, fold 0 of a K-fold version, when there is no test); on its own K-fold version a fold model only on its fold's `val` part (400 `evaluation_fold_only_own`) and a model of every fold only on a `test` part (400 `evaluation_needs_test_part`); 404 `model_not_found` or `dataset_not_found`; 400 for a device this computer lacks, a model that cannot predict on the project (`evaluation_model_unusable`), a keypoints or regression project (`evaluation_task_unsupported`), a segmentation project without `shapely` (`evaluation_needs_shapely`) or a part or fold that does not fit; 409 `evaluation_running` (one at a time in a project), `no_images_in_part`, `no_dataset_version`; 501 `fiftyone_not_installed` |
| POST | `/projects/{id}/models/{n}/evaluation/cancel` | | the entry (the previous result stays; a running worker is killed) |
| GET | `/projects/{id}/curation/runs` | | `{runs: [{type, key, timestamp, config, ours}]}`: the runs of the project's FiftyOne dataset (brain, evaluation, annotation and custom); empty before FiftyOne was used |
| DELETE | `/projects/{id}/curation/runs/{key}` | | the runs after the deletion; only the runs ActiveLabel records itself can be deleted (the sample fields they wrote stay); 404 `run_not_found` for another run or an unknown key |
| GET | `/projects/{id}/curation/suggested` | | ids |
| POST | `/projects/{id}/fiftyone` | `{view, task?, job?}` | job → `{url}` |
| POST | `/projects/{id}/fiftyone/pull-exclusions` | | `{excluded}` |

### Tasks, videos, datasets, training, models

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET, POST | `/projects/{id}/tasks` | see [TASKS.md](TASKS.md) | tasks / the new task |
| PATCH, DELETE | `/projects/{id}/tasks/{task_id}` | see [TASKS.md](TASKS.md) | task / `{deleted}` |
| POST | `/projects/{id}/tasks/{task_id}/images` | multipart `files` (open task only) | upload report |
| POST, GET | `/projects/{id}/videos` | multipart `file` (one video) | video properties / the list |
| DELETE | `/projects/{id}/videos/{video_id}` | | `{deleted}` (409 while a task uses it) |
| GET | `/projects/{id}/videos/{video_id}/frame` | `n` (frame number), `w` (width, 16 to 4096, 320 by default) | JPEG |
| POST | `/projects/{id}/videos/{video_id}/plan` | `{start, stop, step, every_seconds}` | how many frames the selection gives |
| POST | `/projects/{id}/tasks/from-video` | `{video, name, job_size, start, stop, step, every_seconds}` | job |
| GET, POST | `/projects/{id}/datasets`, `/datasets/preview` | see [DATASETS.md](DATASETS.md) | versions / preview / the new version |
| GET, DELETE | `/projects/{id}/datasets/{n}` | see [DATASETS.md](DATASETS.md) | version / `{deleted}` |
| POST | `/projects/{id}/datasets/{n}/export` | `{format, images}` (`yolo`/`coco`, images default true); see [DATASETS.md](DATASETS.md) | the job `dataset_export` that writes the zip (refusals answered before it starts) |
| GET | `/projects/{id}/datasets/{n}/export/{job}`, `/export/check` | -, `format` and `images` | the zip of a finished export job / what an export would hold (same refusals, nothing written) |
| GET | `/training/catalog` | `type`, `segmentation_mode` (`semantic` leaves out the instance models) | models with hyperparameter specs, selection metrics |
| GET | `/features` | | what is installed: `{fiftyone: {installed, version, install, provides}, training_environment: {exists, path, bytes, packages}}` (`install` is the command that adds FiftyOne; the light install, docs/DEVELOPMENT.md) |
| DELETE | `/training/environment` | `{confirm: true}` | removes the training environment (the next run installs what it needs again) and returns what `/features` returns; 404 `environment_not_found` when there is none, 400 `confirm_required` without the confirmation (also without a body), 409 `busy_training` while a training, pre-annotation, export or similarity map waits or runs; the warm workers of click-to-segment and text search are stopped first, and 409 `environment_in_use` (`path`) when part of the folder stays on disk |
| GET | `/training/environment` | | installed packages, the GPU found and `devices` (the device choices of this computer) |
| GET | `/training/augmentations` | `type` | augmentation levels and techniques (docs/TRAINING.md) |
| GET | `/training/licences` | | the licences to accept before a package is installed (Ultralytics, AGPL-3.0) and whether each was accepted; the Settings page lists them with the date |
| DELETE | `/training/licences/{id}` | | takes the acceptance back (404 `licence_not_found`): the package asks for it again before its next use |
| POST | `/training/licences/{id}/accept` | `{accept: true}` | the acceptance, recorded with its date |
| GET / POST | `/projects/{id}/runs` | POST: run configuration and optional `device` (docs/TRAINING.md) | runs (each with `model_number` and `has_weights`) / the new run, stored as `queued`; it starts as soon as no other heavy process is running |
| GET / DELETE | `/projects/{id}/runs/{n}` | DELETE: `{confirm: true}` (409 while running) | config, status, metrics, results / `{deleted}` |
| POST | `/projects/{id}/runs/{n}/cancel`, `/reproduce`, `/resume` | | the run / a new run with the same configuration (the screen's *Repeat* opens the filled dialog instead) / the failed or cancelled run queued again from its checkpoint |
| GET | `/projects/{id}/runs/{n}/log`, `/children/{c}` | `lines` (200 by default) | log tail / one child of a grid or all-folds run |
| GET, POST | `/projects/{id}/models` | see [TRAINING.md](TRAINING.md) | models / save a run |
| GET, PATCH, DELETE, POST | `/projects/{id}/models/{n}`, `/export`, `/download/{kind}`, `/models/public`, `/models/public-catalog` | see [TRAINING.md](TRAINING.md) | |
| POST, PATCH | `/projects/{id}/models/own`, `/models/{n}/own`, `/models/{n}/check`, `/models/{n}/check/cancel` | own models sent as a file or Hub id, their settings and check (#728): see [PREANNOTATE.md](PREANNOTATE.md) | the model card, with its `check` |
| GET, POST | `/projects/{id}/preannotations`, `/accept`, `/reject`, `/{n}/cancel` | see [PREANNOTATE.md](PREANNOTATE.md) (`/accept` and `/reject` take a task, some images and some classes or targets) | |
| GET, POST | `/projects/{id}/box-masks`, `/box-masks/cancel` | `{task}` or `{images}`, `model`, `device`; for a video task `video`, `first`, `frames` (#626): see [PREANNOTATE.md](PREANNOTATE.md), *Masks from boxes* | what is needed and the last job / the job, queued |
| GET, POST | `/projects/{id}/active-learning`, `/suggest`, `/rounds`, `/rounds/{n}`, `/review` | see [ACTIVE_LEARNING.md](ACTIVE_LEARNING.md) | the overview / the next images / a new round / one round / the review order |

### Annotation tools, sync and import

See [ANNOTATION.md](ANNOTATION.md) (`/annotation-tools`, `/projects/{id}/annotate`), [SYNC.md](SYNC.md)
(`/projects/{id}/links`, `/projects/{id}/sync/{tool}`, `/cvat/audit`) and [IMPORT.md](IMPORT.md) (`/import`).

### Work queue

All the work of the app waits in one global queue (`scheduler.py`) with a **lane** per device. Heavy
work goes to the lane of the device it computes on: training runs (a grid or all-folds run takes one
place for all its children), pre-annotations, the embeddings of the similarity map (`similarity`, on the
device chosen for it), the uniqueness of the images (`uniqueness`, `cpu`), the label check with a saved model (`mistakenness`, on the device chosen for it), the evaluation of a saved model (`evaluation`, on its device), the regrouping of the similarity map (`clustering`, `cpu`), the text search and zero-shot classification (`text_search`, `zero_shot`, `cpu`), ONNX and TorchScript exports (`cpu`), curation analyses (`cpu`) and video extractions (`cpu`). Light activities (import, sync, annotation transfer, FiftyOne) share the `light`
lane. A lane runs at most its limit of jobs at once: `ACTIVELABEL_QUEUE_CPU` for `cpu`,
`ACTIVELABEL_QUEUE_GPU` for each of `cuda:N` and `mps` (1 by default), `light` 2. Inside a device lane
the order is strict first come first served, whatever the project (no priority for short jobs: a position
never goes back and nothing waits for ever). On the `light` lane the jobs of different projects run side by
side (a CVAT sync of one project does not hold "Open in FiftyOne" of another), while the light jobs of one
project run one at a time and in order, because they read and write the same project data; a light job
whose project is busy lets the next projects' jobs go ahead of it (imports of new projects count as one
project). The FiftyOne App is shared, so its launches take turns inside the jobs. A light job does not wait
for the heavy jobs, and the heavy jobs keep one at a time per device. Cancelling a sync or import that waits
for CVAT (task data being processed, a task backup being made) stops it at once: the waits check the job's
cancel flag before each poll and wake up when it is set.

The waiting and running jobs are written to `<workspace>/queue.json` on every change. At start-up the
waiting ones are queued again in the same order (a job whose project, run, model or video is gone is
dropped); the ones that were running, and the waiting ones that nothing can queue again (a sync or an import,
for example), are logged and listed as `interrupted`: a training run is then `failed`
(`interrupted`) and can be resumed from its last checkpoint (docs/TRAINING.md), the others are asked again.
Before that, workers left running by an abrupt stop are stopped and their temporary folders removed
(`training/orphans.py`; docs/TRAINING.md, *Storage*); a worker whose server is still running is never touched.
A similarity map, a regrouping of it, a uniqueness scoring, a text search, a zero-shot classification, a label
check, a model evaluation, masks from boxes or the check of an own model is not queued again: one left queued or
running is shown as `interrupted` and is computed again from its button.

These eight analysis jobs share one lifecycle, `ToolJob` in `activelabel.curation.state_store`: the job's state
is an entry of a JSON state file, and every change that depends on it happens under that file's lock. Starting
checks "not queued or running", saves `queued` and puts the job in the queue as one step, so two starts at the
same time (two tabs, a repeated request) queue one job and the other gets HTTP 409 `<kind>_running`. Reading
the state (the page's polling) writes nothing while the queue knows the job; a job the queue no longer knows is
recorded as `interrupted` only once the lock is held, so a job being queued is never marked by mistake.

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/queue` | `project` (optional): only that project's items (the lanes still count every project) | the queue (below) |
| POST | `/queue/{job_id}/cancel` | | as `POST /jobs/{job_id}/cancel`, answering the queue of every project after cancelling |

```
{
  "limits": {"cpu": 1, "gpu": 1, "light": 2},
  "lanes": [{"device": "cpu", "limit": 1, "running": 1, "queued": 2}],
  "items": [{
    "id", "project_id", "project_name", "kind", "device", "params",
    "status": "running" | "queued",
    "position": 1,            // place in its lane, from 1 (null while running)
    "done", "total", "message", "created", "started",
    "eta_seconds": 120.5,     // running: estimated seconds left, from done/total (null when unknown;
                              // a training counts epochs over all its children)
    "wait_seconds": 120.5     // queued: estimated seconds before it starts (only on a lane of limit 1
                              // when every job ahead is running with a known estimate; else null)
  }],
  "interrupted": [{"id", "project_id", "project_name", "kind", "device", "params", "created", "started",
                   "status": "interrupted"}]
}
```

Running items come first, then the waiting ones in queue order. `kind` is `training`, `preannotate`,
`export`, `similarity`, `uniqueness`, `mistakenness`, `evaluation`, `clustering`, `text_search`, `zero_shot`, `analyze`, `video_task` or a light kind (`import_folder`, `sync_apply`...); `params` says what
it is about (`{"number": 3}` for a run or pre-annotation, `{"number", "format"}` for an export). The
`queue_position` the runs API gives for a waiting run is its `position` in its lane, read from the queue (it is not
stored in `run.json`).

## Tasks and jobs

Images are added as **tasks** (one upload = one task), each split into fixed-size **jobs**, as in CVAT.
Storage, endpoints (`/projects/{id}/tasks`), the `task`/`job` image filters and the CVAT mirror are
specified in [TASKS.md](TASKS.md); the code is `activelabel.tasks_store` and `activelabel.web.tasks_api`.
Dataset versions (`/projects/{id}/datasets`, preview/create/get/delete, and the `dataset`/`part`/`fold`
image filters) are specified in [DATASETS.md](DATASETS.md); the code is `activelabel.datasets` and
`activelabel.web.datasets_api`.

Training runs, saved models, ONNX and TorchScript export and pre-annotation (`/projects/{id}/runs`, `/models`,
`/preannotations`, `/training/*`) are specified in [TRAINING.md](TRAINING.md) and
[PREANNOTATE.md](PREANNOTATE.md); the code is `activelabel.training`, `activelabel.preannotate` and
`activelabel.web.training_api`, `models_api` and `preannotate_api`.
