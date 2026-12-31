# Changelog

Notable changes, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the versions follow [Semantic Versioning](https://semver.org/).

The version of the package is read from the last git tag (`vMAJOR.MINOR.PATCH`), so there is no version
number to edit in the code; a build between two releases carries the number of the last tag. How a release
is made is in [RELEASING.md](RELEASING.md): move the "Unreleased" entries under the new version heading,
tag, and publish the draft release that the `release` workflow creates. The notes of each GitHub release are the
section of its version in this file.

## Unreleased

### Fixed

- A page asked from an offset above 2147483647 is refused with a 422 on every paged route, no longer a server error (#4156).

## 0.8.2 - 2026-12-30

### Added
- Curation: Explore and Curation are one screen, with a tile for each check, the panel of the chosen check, the similarity map and one grid; the images selected on the map fill the grid, and one bar of actions applies to the selection (Annotate, View images, Actions, Keep and a red Exclude). Images kept as they are are listed under *Kept*.
- Resume: a training (including grid, all-folds and replica runs), pre-annotation, analysis or video extraction cut by a restart goes on at the next start, and this can be turned off in Settings; a running training or pre-annotation can be paused from its row, its detail or the Activity and resumed from where it stopped; an interrupted pre-annotation keeps what it predicted; a similarity map and an evaluation cut short show *Retomar (N restantes)*.
- Command line: `activelabel import`, `export`, `train` and `preannotate` run a batch through the API and follow it to the end; the token is read from `--token-file` or `ACTIVELABEL_TOKEN`; a server on the network can speak HTTPS with `--ssl-certfile` and `--ssl-keyfile`.
- Annotator: the queue is a two-column grid of thumbnails; it opens on the first image to annotate; Fill holes (Shift+F), merging touching polygons (J), adjusting the box of a pose by its handles and fitting it again (Shift+B); in classification a trash and Delete take the class off the image; click-to-segment starts loading as the annotator opens.
- Annotations and import: the summary lists the tasks with their progress, a Labels panel and the classes under the goal of 10 images; a CSV of a classification project is read as classes per image; an annotation import is listed in the Activity.
- Training and models: each project type recommends a light model in New training; OWL-ViT, OWLv2 and Grounding DINO start from their calibrated confidence; a TorchScript export is checked against the PyTorch weights, like ONNX.
- Data versions: the export has an *Annotations only* option; versions, the pre-annotation history and the active-learning rounds are paged with the shared pager.
- Interface: Ctrl+K finds more screens, settings, actions and images by file name; one *Select all* / *Clear selection* button in Images, Curation and Explore; thumbnails show a placeholder until loaded; the Activity describes an evaluation and opens any training run on a click.

### Changed
- Performance: after a start, the project list, the version list, the summary and the image grid of a 50k-image project answer in a fraction of a second; imports of small images are several times faster; creating a data version, the export check and the leak check do less work; the batch commands load only an HTTP client.
- Storage: *Remove checkpoints* asks first and keeps the resume point of failed and canceled runs; deleting a task made from a video keeps the source video unless asked.

### Fixed
- Training: a cut download of pretrained weights goes on from where it stopped; YOLO segmentation labels of a center-cropped photo keep only the part of each polygon inside the crop.
- Curation and Explore: the map and evaluation show *Concluído* only after their saved parts are removed; texts that pointed to Explore name Curation.
- Annotator: a brush stroke beside the selected shape no longer splits it; messages no longer cover *Mark as complete* or *Accept*; SAM candidates, the decoder load and the cancel on leaving behave consistently.
- Accessibility: names cut short in the grid, filters and class bars show whole in a tip by keyboard; the checks of a split version, the shift of a target and the balance of a class can be reached by keyboard and read by screen readers.
- Language: one term per concept in Portuguese and English across the screens, messages and the command line.
- Many smaller fixes to layout, wording and flows of the gallery, tasks, datasets, Activity, Settings and the annotator.

## 0.8.1 - 2026-12-27

### Added
- Annotator, same layout as Continuous Learning: the annotator sits in the app shell with a state strip over the image and *Mark as complete*, status chips (including *No objects* and *Problems*) with counts, a queue that starts closed, a toolbar under the canvas, a tool column with Pan, brightness and contrast, copy and delete, and a review laid out in Classes, Shapes and Info tabs; an eye shows or hides each shape; the shortcuts help is grouped by area.
- Classification in the annotator has the same state strip and tool column as shapes, and class counts in images show in both modes.
- Training: compare runs with a paired bootstrap of the difference and McNemar's test; the ActiveLabel version of a run is shown and kept on its model; regression models export to ONNX and TorchScript and pre-annotate; YOLO follows the chosen augmentation and names what it cannot apply.
- Evaluation: the model evaluation shows the leak alert of its version and the normalized RMSE of a regression.
- Curation: flagged images can be kept as they are, so a curation is done when every flagged image was kept or excluded.
- Command line: a busy port is said before the start-up, in the interface language, and `activelabel --version` prints the version.

### Changed
- Performance: JPEG thumbnails decode at reduced scale, video frames are extracted by seeking near the range, and FiftyOne and scikit-learn load on first use; start-up reads each module once.
- Documentation: the JSDoc of the interface scripts and the install guides follow the code and the screen, with one spelling.
- Language: one term, one quote style and one menu-path symbol per concept in Portuguese and English; keypoints stay in English in Portuguese; no time or hardware promises in the texts.
- Layout: the heat maps, shortcuts dialog, annotation summary, storage actions, models and data split tables, version cards, and the pre-annotate dialog fit at 1024 px and wider; on a wide screen the Explore cluster list runs beside the map; checkboxes and radios follow the theme in dark mode.
- Accessibility: hints, units and axis values reach a 4.5:1 contrast, and the rename dialogs tie their error to the field.

### Fixed
- Security: a session id that is not a plain name never becomes a path; a CVAT link of another server is refused; request bodies and the similar-groups cut-off refuse NaN and Infinity; a YOLO TorchScript export no longer keeps local paths.
- Data: a project or task name already taken answers 409; a class rename or merge is checked under the project lock; a deleted project leaves the overview; the CVAT status and cluster summary caches are guarded by a lock.
- Data split and versions: a version is stale when annotated images exist outside it; images marked without objects are background and named the same everywhere; a video cut without frame times keeps one frame of gap; "Not annotated" means no annotation and no suggestion on every screen.
- Training and models: semantic segmentation ignores the pixels outside the photo; regression starts without augmentation; an own YOLO segmentation model merges candidates before keeping the best 300; Grad-CAM refuses a regression model by its task kind; missing export formats are named.
- Pre-annotation and review: the first run of a public model says it is downloading the weights; Start is off when the model already looked at the choice; an image with every suggestion rejected is not counted as reviewed; one click of *Segment by click* is one object.
- Curation: the label check follows a map being computed and names models as every screen does; a failed process shows a translated sentence in Activity, with the English output in the details; the Explore search no longer names an empty model for a provisional map.
- Many smaller fixes to layout, wording and flows of the annotator, evaluation, Import and settings.

## 0.8.0 - 2026-12-25

### Added
- Install with one `pip` command and no git or account: ActiveLabel is not on PyPI, and the command installs the wheel that each GitHub release carries (`pip install https://github.com/karemdm/activelabel/releases/download/v0.8.0/activelabel-0.8.0-py3-none-any.whl`; `"activelabel[fiftyone] @ <URL>"` adds FiftyOne). The release workflow checks the file name of the wheel.
- Annotator (#1448, #1454, #1480): a full-screen annotator at `/projects/{id}/annotate` with a layered canvas (zoom, pan,
  pinch, fit), a queue, revision-checked saving with undo, and scoped hotkeys with a class picker (search, recents,
  number keys). It edits boxes, polygons and keypoints (Select, Box, Polygon and Point tools), and classification.
- Annotator, click to segment (#1666, #2444, #2482): SAM 2.1 Tiny and MobileSAM run in the training environment;
  one click segments an object, and the same click refines a selected model suggestion.
- Annotator, brush and eraser (#2469) for segmentation; polygon snapping and refusal of self-crossing outlines (#2283).
- Annotator, attributes and conflicts (#1667, #1668, #2471, #2476): object attributes in the Shapes panel, and a
  conflict dialog on save when the image changed elsewhere.
- Annotator, panel and keys (#2239, #2256, #2078, #1498): side panel tabs, a resizable divider and full screen; the
  view keys and position field of Continuous Learning; one-key shortcuts that can be turned off in Settings; classes
  suggested from labelled neighbours.
- Annotator queue (#1484, #1491, #1730, #2427): the *Annotate in the app* tab lists tasks, jobs and progress, paged,
  folded and filterable, with *Continue*; a round of active learning opens its own queue; the annotator has a task
  picker and a job picker. A Label | Review control switches the mode.
- Pre-annotation review (#1472, #1879, #2478): accept, reject or change the class of predictions in the annotator;
  reject under a threshold, and each suggestion shows its origin (model, network, dataset version).
- Pre-annotation (#1909, #1979, #1881, #1883, #2024): run one job, a task or all tasks with the counts of the choice, or
  the images selected in the Gallery; a repeated run skips the images the same model already predicted; saved models
  that cannot pre-annotate say why; the history shows duration, device and the log of each run (#1888).
- Curation, map (#1465, #1521, #1524, #1527, #2417, #2393): an Explore step with the similarity map, search, similar
  images and uniqueness; select points with a box, a lasso or a cluster; a gallery of a cluster with Tag, Exclude and
  class on the marked images; drawn groups that keep their images; zoom and pan, and cluster outlines with numbers.
- Curation, label check (#1212, #1213, #1223, #1231, #1327): a label check with its own NumPy scores (no FiftyOne Brain)
  for classification and objects, out of fold or without a trained model, in a *Label check* tab; the suspicious labels
  are listed, and every suggestion shown can be accepted at once with one Undo (#2399).
- Curation (#1441, #1753, #2436): the first round picks the most typical images of the clusters; similar images are
  grouped around a centre; a task scope picker sits at the top of the step.
- Gallery and Images (#1506, #1442, #1746, #2411): search by file name; a class bar with preview, conflict list and
  one-step undo; one class picker with search and counts; *Open in annotator* for every type the annotator labels.
- Projects (#1455, #1456, #1501, #1517, #1986): one *New project* menu (blank, CVAT, package, example), a project settings
  page with General, Classes, CVAT, Integrity and Delete sections, one CVAT connection in Settings, a projects list
  paged and searched on the server, and an Activity page with the queue, history and a top-bar indicator (#1444, #1450).
- Classes and import (#1511, #2198, #2205): merge two classes; map the classes (and regression columns, #1823) of
  imported annotations to the project's classes.
- Trash (#2203, #2212, #2466): deleting a project moves it to a Trash in Settings that restores or deletes for good,
  with Undo; the Trash has search, pages and bulk actions.
- Training (#1243, #1247, #1256, #1255, #1251, #1278): random search, replicas with a mean and 95 % interval, a bootstrap
  interval of the test metric, a version that starts from a previous one, a review of each run and an augmentation
  preview in the new-run dialog; the run detail has its own address and a Log view (#2353, #1969).
- Evaluation (#1258, #1273, #1833): per-target regression evaluation, worst images by OKS for keypoints, and a choice of
  version and part with the worst images and what the model said.
- Models and export (#1240, #1246, #1230, #1232, #1282, #1298, #1283): download and import a model package, export a whole
  project as one zip and import it back, predict a batch with a saved model to a CSV, Grad-CAM heat maps, and an
  ONNX export checked against PyTorch and timed. Polygons with holes export as COCO RLE (#2334).
- Settings (#1141, #1239): accepted licences with a way to revoke them; an optional cache of pretrained weights and an
  offline mode (`ACTIVELABEL_OFFLINE`).
- Pre-annotation with YOLO (#2487, #2494): models trained with Ultralytics pre-annotate, are evaluated, run the
  label check and can be made current, like the torchvision ones.
- First steps (#2484, #2490, #2492, #2493, #2495): the Overview checklist is numbered, empty states and notes say the
  next step, and the terms cluster, round, task/job and split version are explained.

### Changed
- Performance (#2181, #2462, #2472, #2171, #2180): the annotator opens with the first 100 images; each page and project
  step loads only its own modules; static files are cached for a year and the version, import map and texts are
  computed once.
- Performance (#1996, #2012, #2179, #2049, #2069, #2028, #2173): saving one image, importing in batches, bulk class
  changes, and the project reads of the light routes copy and re-serialise only what changed.
- Performance (#1790, #1791, #1796, #1804, #1942, #2008, #2177): lists of models, runs, tasks, classes and the map
  gallery are read a page at a time; curation answers and polling are smaller; the overview reads a brief catalog.
- Interface (#1439, #1471, #1473, #1475, #1478, #1490): a 12-colour class palette with light and dark variants; tasks,
  data split versions, models, runs and storage are tables with their details unfolded under the row.
- Interface (#1157, #2132, #2354): every tab inside a step has its own address, one empty state in every screen, and
  numbers in the interface font with tabular digits.
- Interface (#2434, #1884, #2380): the name is typed only to delete for good; the delete-project dialog counts what goes
  with the project; forms ask before closing with changes.
- CI (#2095, #2099, #2135, #2138, #2145, #2236): Playwright flows also run on Firefox and WebKit; scheduled performance
  and YOLO smoke runs; JS coverage floors; Python 3.13 in the matrix; one main run at a time with an issue when main
  is red; a release runs the whole CI first and needs a tag on main.

### Removed
- Open-vocabulary pre-annotation no longer offers YOLO-World (#1207) and the video curation no longer thins frames (#1208).

### Fixed
- The message that asks for FiftyOne (the 501 answer, `/api/features`, the jobs and the buttons) shows a command that works without PyPI: it points at the wheel of the running version (#2605).
- Annotator (#2491, #2496): the SAM download dialog starts the download as soon as it is confirmed, and Undo and Redo
  show their shortcuts.
- Accessibility (#2098, #2114, #1159, #1161): readable breadcrumb at 200 % zoom, reduced motion, accessible names for
  tools, file inputs and the lightbox, one heading per step, side menu contrast and touch targets, and tested keyboard
  paths.
- Language (#2041, #2168, #2402, #2484): one Portuguese term per concept with a glossary test, a switched language
  redraws shared words, numbers and open screens, and the texts explain clusters, rounds, tasks and versions to a
  first-time user.
- Data safety (#1999, #2371, #1876, #2204): every write checks that the project is idle, restoring a safety copy never
  deletes that copy, and delete confirmations open once and name the versions they leave incomplete.
- Layout (#1974, #2467, #2308, #2481): columns and cards fit at laptop and phone widths, and menus open on top of the
  page without shifting it.
- Many smaller fixes to import previews, training, curation, the map and the Gallery, listed in the release notes.

## 0.7.0 - 2026-12-07

### Changed
- Image window (#864): the keys 0 (fit), + and - zoom the image, the buttons name their keys, and the counter
  "N of M" is in the mono font.
- Image window (#864): zoom up to 8 times with the wheel, a pinch or the -, + and *Fit* buttons; the annotations
  follow the image and a zoomed image is dragged to move it. The arrow keys and Esc keep working.
- Image window (#864): it takes almost the whole screen, with the image on the media colour, large arrows on
  its edges and a side panel of 320 px (under the image on a phone); each class of *Annotations* has a checkbox
  that shows or hides its objects; the focus starts on the next image (or Close).
- Gallery (#863): a side panel filters the images by status (annotated, not annotated, with a curation
  issue), class, object size and objects per image, each value with the number of images the server counts;
  the filters in use show as chips with ×, with the number of results. On a phone the panel opens from a
  *Filters* button.
- Gallery (#863): the labels show over the thumbnails in the colour of their class, read as the cards come
  into view (an *Annotations* button turns them off); the thumbnails show the whole image, and a slider sets
  their size; the images sort by project order, oldest first, name or most objects.
- Gallery (#863): images can be selected (a checkbox on hover, Shift+click for a range, space on the card in
  focus; the arrow keys move between the cards). A bar at the bottom offers *Select all*, *Edit in FiftyOne*
  and *Exclude selected*.
- Gallery (#863): a tab per task (every task first) with its number of images takes the place of the task
  list; each card says how many labels its image has (with a dot per class in a classification project) and a
  solid flag marks an image with a curation issue.
- Gallery (#863): the side panel has the parts of the newest data split version (train, validation and test,
  or the folds), each with its number of images, to show one part; a part sent from *Data split* shows there too.
- Curation, *Select all (N)* (#855): the ids of the whole filter come in one request (`ids_only` on the image
  list) instead of one request per page, and an answer that arrives after the filter changed is dropped.
- Components page (#869): `docs/design/instrument/index.html` draws every component with the app's own
  widgets and stylesheets, light and dark side by side, and a test keeps its classes in step with `app.css`.
- Saving labels (#1009): a big project saves a label several times faster, with the same file: the labels are
  copied and written field by field instead of generically, and the JSON is encoded in one go.
- Image list (#1009): a page of a big project no longer builds every image record again, and the facts of the
  labels behind the filters and facets are worked out once per version of the labels, not on every page.
- Labels after a save (#1009): the app keeps the labels it has just written instead of reading the file again, so
  the first page after a save no longer waits for the whole file to be parsed.
- New project (#996): a keypoints project asks for its point names and a regression project for at least one
  target on the form, and the server refuses to create either without them (`keypoint_names_required`,
  `regression_targets_required`).
- Image viewer (#851): Next and Previous (and the arrow keys) go on past the page of the grid, over the whole filter,
  reading the neighbour page when needed; closing the viewer takes the grid to the page of the last image shown,
  with focus on its thumbnail.
- Dialogs (#868): 16 px corners, and every foot reads *Cancel* then the primary, on the right. The new task
  dialog keeps *Create* in its foot from the start, off until the files or the frames are chosen; chosen files
  wait for it, so the name can still be typed after them.
- Annotation check (#1032): a CVAT file with boxes, polygons and points follows the project's type and
  reports the shapes left out with their count; a regression target the project lacks is a warning with its
  name instead of a class found.

### Added
- Curation API for the decision groups (#865): `GET .../curation` lists each duplicate group with the image kept and
  why (`objects`, `fewer_problems`, `area`, `sharpness`, `id` or `manual`, with its text in pt and en) and the counts of
  exact duplicates, suspicious annotations and low uniqueness, read on the server without the uniqueness scores.
  `POST .../curation/keep` keeps another image of a group; the choice stays through new analyses.
- The Curation step shows the result first (#865): once analysed, tiles under the actions count the exact
  duplicates, the near duplicates, the blurry images, the dark or bright ones, the suspicious annotations (after a
  label check) and the low-uniqueness images (after the uniqueness), each with its share of the images; a tile
  filters the grid (pressed again, it shows every image). With the near duplicates, each duplicate group shows which
  image stays and why, and *Manter esta* keeps another one. The image list takes several flags at once
  (`issue=dark,bright`). Below them, tabs split the step: *Problemas* (the
  filters and the images), *Mapa de semelhança*, *Unicidade*, *Distribuição* and *Busca por texto*. Beside the
  problems, a compact similarity map marks the images of the chosen filter, and the thresholds (the histograms with
  their limits, then the others) fold into a *Limites* panel instead of the *Outros limites* button.
- New project (#986): a segmentation project chooses its mode on the form with the same two cards as
  Editar, *Cada objeto separado* by default, and the mode goes with the creation; another type sends none.
- The new-run dialog follows the segmentation mode (#986): a semantic project offers only the semantic
  families, with no *Tipo* field; an instance project opens on *Tipo* Instância with the instance families, and the
  semantic ones appear only after *Tipo* changes to Semântica, with a note that the mask is made from the objects.
  Family, metrics and tiles follow the *Tipo*; the two kinds are never in one list.
- The annotation tools follow the segmentation mode (#986): a semantic project hides *Máscaras a partir das
  caixas*, and its FiftyOne hint speaks of polygons only, without boxes.
- The Editar dialog of a segmentation project chooses its mode with two cards (#986): *Cada objeto separado*
  (instance) or *Regiões por classe* (semantic). When saved instance models stop the change to semantic, the reason
  shows under the cards and the dialog stays open; going back to instance shows a note before saving and a warning
  after it that overlapping objects become regions by class.
- A runs table in the Training step (#866): number, name and tags, status with the progress of a running one,
  model, best result (a star on the best when every run has the same metric), duration and note, sorted by any
  column from its head (also by keyboard, with `aria-sort`), filtered by text and by tags, with *Exportar CSV*;
  the cards stay one click away. The details of a run show its name, tags and note and edit them in place (the
  server's limits are shown under the form when passed), and the curves export their epochs with *Exportar CSV*.
  The curves have round ticks, a crosshair and a tooltip with every line at the epoch under the pointer (also with
  the arrow keys once the chart has the focus), and sit in one column on a phone. Above the runs, a stats strip
  gives the best result, the number of runs (running and failed among them) and the total training time. The
  first three runs chosen for the comparison get their curves side by side, each run in its own colour (also beside
  its checkbox) with its number at the end of the line, and *Exportar CSV* saves the series shown.
- A connection warning (#868): while the server cannot be reached, one warning at the top of the page says so
  and tries again (or at once with *Try now*), instead of an error at every read; the screens read again as soon
  as it answers, and the job queue says it could not be read instead of "nothing running".
- Overview cards for data health and curation (#861): annotated images, coverage (images marked without
  objects count, as in *Annotations*), objects per annotated image, the rarest class and the objects (images
  in classification) per class in the class colours; and the images with each kind of problem. Both read
  `GET /projects/{id}/summary` once per change of the project's counts, and a project without images keeps
  one way on, *Add images*.
- Overview cards for the dataset versions and the models (#861): the three newest versions with their
  images and split bar (train, validation and test, or the folds), and the current model first, then the
  newest, with its kind and validation metric. Both follow the lists the *Data split* and *Models* steps
  already read, with no extra request.
- Overview cards for training and recent activity (#861): the run going on (or the last one) with its state,
  model, best validation value and a mini curve of that metric per epoch, and the three newest jobs of the
  project with their state and time, following the job polls.
- Job queue in the Instrument look (#867): the panel is a table with the job and its project, the status,
  the progress and the time (how long a job has run and about how long it still needs, or about when a
  waiting one starts). On a phone each job becomes a block with one labelled line per column.
- **Settings page** (#867), in the sidebar: language and theme (light, dark or the system's), *Installed parts*
  (no longer a dialog of the home page) and the workspace tools, *Download diagnostics* and *Check integrity*,
  which checks every project in turn and opens the *Integrity* tab of a project with problems.
- Annotations in the Instrument look (#867): the six tabs come in two labelled groups, *View* (Summary, Next

-- **`GET /api/projects/{id}/summary`** (#902): the totals of a project's health cards in one answer: images,
  active images per issue, annotated images and coverage, boxes, and images and objects per class. The
  cards themselves come with the dashboard redesign.

 Annotations in the Instrument look (#867): the six tabs come in two labelled groups, *View* (Summary, Next
  images) and *Bring in* (Pre-annotate, Import, CVAT, FiftyOne). On a phone each group is a row of pills, so
  the open tab is always in view with no scrollbar. The import report and its result count in stat tiles
  instead of label…value lines.
- Data split in the Instrument look (#867): each part has its series colour (train, validation, test and up
  to six folds), the same in the stacked bar, the legend and the class balance, and every version card has a
  closed *Class balance in each part* with its rarest classes first.
- Models in the Instrument look (#867): each card says its kind in a chip next to its number (*Trained*,
  *Public* or *Own*), and the metric value leads the card in mono.

- **Project overview** (#861). A project opens on its overview: images, tasks, classes and the last change,
  one way on (*Continue* to the next step, or *Add images* while the project is empty) and the six steps in two
  groups, each with its state, its number and its summary, leading to the step. The links to a step
  (`#images` … `#models`) open that step as before; the overview is also `#overview` and the first item of the
  steps in the sidebar. Folded, the sidebar's tooltip on a step now gives its state too ("Models · No model").
- **Filters and facets in the image list API** (#901). `GET /api/projects/{id}/images` takes `annotated`
  (`yes`/`no`), `classes`, `objects_min`/`objects_max` and `size` (`tiny`, `small`, `medium`, `large`, the
  box-area buckets of the distributions), combined with AND, the values of one filter with OR, and sorts by
  `name`, `added` or `objects`. With `facets=1` it also answers the images per value of each filter among the
  images the other filters keep, so a gallery can show counts that match the server without reading every
  page. Without these parameters the answer is unchanged. The gallery controls come with the gallery
  redesign.

- **A light answer to poll the uniqueness scoring** (#902). `GET .../curation/uniqueness?scores=false` answers
  the state without the score of every image (`scored` says how many), and the check against the active
  images now runs only once the scoring is done. Without the parameter the answer is unchanged.

- **An access token when the server listens on the network** (#903). `serve --host` with an address other
  than loopback used to let any machine of the network read and change everything. It now makes a token for
  each run and prints the address to open with it; the first visit turns it into an `HttpOnly`,
  `SameSite=Strict` cookie, and a request from another machine without it gets HTTP 401 `token_required`.
  Requests from this computer, and a server on `127.0.0.1`, are unchanged.
- **A size limit for uploads, and a free-space check before one is written** (#903). A wrong file used to
  fill the disk before any check of its content ran. A request body above `ACTIVELABEL_MAX_UPLOAD_MB`
  (20480 MB by default) now gets HTTP 413 `body_too_large`, and one larger than the free space of the
  workspace or of the temporary folder (keeping 512 MB free) gets HTTP 507 `not_enough_disk`, both before the
  body is read.

- **Projects list: cards, filters and activity** (#862). Each project is a card with a cover of three of its
  images, its type, images, classes and current model, its six steps in the colour of the type, the next step
  and a menu that opens any step. Above the cards: the totals of the workspace, a search that ignores accents,
  type chips with counts, an order and a grid or list view kept for the session. Below them: the running jobs
  (with a way to the queue panel) and the recent activity of the projects.

- **Active learning: a share of the batch for images without detections** (#883). With a detection, keypoint
  or instance run, *Next images* can reserve 10, 20 or 30 % of the batch for images where the model found no
  candidate at all: they score 0 with every strategy and were never suggested. They are spread by the chosen
  diversity method. The default is *None*, so batches do not change unless the share is chosen; the round keeps
  the share.

- **AP by object size** (#886). Detection, instance and keypoint runs record the box AP50 and AP50-95 of tiny,
  small, medium and large objects (the buckets of the box sizes chart), with their object counts, measured as
  COCO's area ranges; the run detail shows them as *By object size*, with a dash for a size without objects.
  Existing numbers do not change; older runs have no such line.

### Changed
- One blocked state (#868): Training without a dataset version, Pre-annotate without a model, CVAT without a
  connection and an annotations summary with nothing show the step's title and a callout with what is missing
  and the way there. Toasts stack at the bottom right above the activity strip, never over it, and a new task
  is confirmed by its result card only.
- Curation polls the uniqueness with its light answer (`?scores=false`, #902): the count of scored images is
  all the screen needs, as the grid sorts and filters on the server. The similarity map draws an even sample
  of 20 000 images above that size, so it stays quick with tens of thousands of images.

- **Opening a thumbnail or an image file no longer rebuilds every record of the project** (#902). Reading
  one image used to build one record per image of the manifest; a page of 240 thumbnails of a project with
  50 000 images built 12 million. The parsed manifest now keeps an index by id, valid while the file is the
  same, and one image builds one record. The file format is unchanged.

- **`annotations.json` and `tasks.json` are written compact, and the safety copies have a size limit**
  (#902). Each edit rewrites the whole file, and indented JSON is about five times slower to write; the
  files are now written without indentation (the content is the same, and indented files of older versions
  still load). The safety copies of `annotations.json` keep the newest 20 and now also at most 512 MB together
  (`MAX_BACKUP_BYTES`), always keeping the newest one.

- **The image list reads tasks and curation results again only when their files change** (#902). Each page
  of the gallery used to parse `tasks.json` and the uniqueness, similarity-map and zero-shot files again, and
  to build every image record only to find images in no task. These reads are now kept while the file keeps
  its modification time and size, and the image ids come straight from the manifest.

- **Training: a warning when rebalanced sampling and inverse class weights are both on** (#884). For
  classification and semantic segmentation, `sampling` `balanced` or `repeat_factor` together with
  `class_weights=inverse` favours the rare classes twice. The new-run dialog now says so (for a grid, how many
  trainings combine them) and the worker records a `double_compensation` warning on the run and in its log.
  Nothing is refused and no number changes.

- **Active learning: object entropy is the default for detection, keypoints and instances** (#883). The
  default strategy was *Mean box confidence*, which only looked at the objects kept at the run's minimum
  confidence: an image with one object at 0.95 and five candidates at 0.45 scored 0.05, and no image could score
  above `1 -` the threshold. *Object entropy* takes the highest binary entropy over every candidate kept in the
  summary (down to half the minimum confidence), so that image now scores 0.99 and ranks before an image with
  only sure objects (0.29). The batches suggested by default change for these kinds; *Mean box confidence* is
  still offered and gives the same numbers as before. The strategy used is returned with the suggestion and kept
  in each round, so past rounds stay as they were.

- **App shell with a sidebar** (closes #860). Every page has a sidebar with *Projects*, the job queue and the
  six steps of the project on screen (each with its state and a short number), and a top bar with the
  breadcrumb, a Ctrl K search over projects and steps, the language and the theme. *Collapse menu* folds the
  sidebar into a column of icons with a tooltip on each name, and the browser remembers the choice. Below
  960 px the sidebar is a drawer opened by the menu button. The horizontal step bar is gone; addresses, step
  rules and the API do not change.

- **Instrument visual system** (closes #859). Colours, type, space, radius and control heights come from one
  token file, `web/static/tokens.css`, with light and dark values that also follow the system theme. One accent
  marks actions, selection and focus on every page; the task type keeps its colour on its badge and cards. Fonts
  are the system ones (nothing is downloaded). Buttons, fields and selects share one 34 px height, a disabled
  control stays readable, danger buttons stay red on hover, and every drop zone has the same look. A test fails
  on a hex colour outside the token file.

### Fixed
- K-fold (#1050): K starts at 5 or at the most folds the images allow, whichever is less; the green sum line shows
  only for a valid K; the shares of the parts add up to 100 (4, 1 and 1 images show 66/17/17, not 67/17/17).
  When the leftover points cannot cover a group of equal counts, the shares can fall short of 100, and the
  preview and the version list then say *Valores arredondados* / *Rounded values*.
- Upload (#1052): a text file that is not YOLO labels (notes, a README) is listed as rejected with the reason
  "not an image or an annotation file" instead of being dropped, so the report adds up; the video reason names
  the Video tab, as the tab is called.
- FiftyOne plugins (#1055): the *ActiveLabel* operators write in English when `ACTIVELABEL_LANG` is not set, as the
  app does; `pt` (or `pt-BR`) gives Portuguese, and any other value English.
- Training (#1045): the stats strip and the metric column of the runs table name the metric the runs were set
  up with, not the default of the model, and show three decimals on every row. *Comparação dos treinos* says
  there are no final results to compare when the chosen runs have none, instead of a table with only its header.
- Excluded images (#1049): when every image is excluded, the gallery says so and offers *Ver excluídas*; the toast
  after excluding has the same action, which opens the Excluded tab. Curation's analysis and the data split say
  that all images are excluded (`all_images_excluded`) instead of that there are none.
- The overview's *Recent activity* card and the activity strip see a job started elsewhere (another tab, the
  API) or one that ended between two reads: each read of the job queue reads the project's jobs once when
  nothing is being followed (#861).
- The integrity check lists the images with a pose whose number of points is not the project's
  (`point_count_mismatch`), and the Settings table counts them among the problems (#992).
- Links built from a saved or received address (a CVAT or FiftyOne address, a job result, a session link, the
  CVAT item of a task's menu) open only http(s) addresses (#903): a `javascript:` or `data:` address becomes a
  disabled link, and the FiftyOne tab never goes to one. One helper, `safeHref` in `shell/dom.js`, decides.

- Form dialogs no longer lose what was typed (#852): with something changed, Esc, the X and the browser's Back ask
  *Discard your changes?* (*Keep editing* has the focus and keeps the text), and leaving the page asks too. A
  dialog with nothing changed closes at once, as before. It covers *Edit project*, *New task*, *Set up* CVAT or
  FiftyOne, *Add a public model*, *Send a model trained elsewhere* and a model's settings.

- **GoogLeNet and Inception V3 train from pretrained weights** (#993). "Transfer" and "finetune" stopped
  at the start: the weights include the auxiliary heads, so the network is now built with them and the heads
  are removed afterwards.
- **Training no longer stops when the last batch holds a single image** (#998). Classification, detection
  (instance and keypoints too) and regression now drop that batch in training, as segmentation already did,
  through one shared rule; a batch of one image that still happens (a training part of one image, a batch size of 1)
  fails with `single_image_batch` instead of an uncoded PyTorch message.
- **Poses are checked against the project's named points** (#992). The import check, the import, the
  dataset split and the integrity check compared the poses only with each other, so a file of 4 points per
  pose went into a project of 3 named points without a warning. A pose project with named points now
  expects one point per name: the import check reports `keypoints_schema_mismatch` and leaves those poses
  out, the split leaves them out with `keypoints_count_mismatch`, and the integrity check lists their images
  in `point_count_mismatch` (the report is then not `ok`).
- **Deleting a project twice at once answers 404, not 500** (#989). Of two `DELETE /api/projects/{id}`
  sent together (a double click, two tabs), the one that found the project already gone answered
  `internal_error`; it now answers 404 `project_not_found`, as for an unknown project.
- **Paths too long for Windows fail with a code, and the run folders are shorter** (#991). A training
  environment folder past the length Windows takes (the `%LOCALAPPDATA%` fallback can be long too), an
  install that Windows refused for a long path and a download that failed with `WinError 206` (or
  `WinError 3` on a path past 248 characters) now fail with `path_too_long`, translated, instead of an
  English message with the whole path. A run's temporary folder is now `r<number>` (no random letters)
  with one-letter cache folders, which takes about 20 characters off the path of downloaded weights.
- **A saved CVAT or FiftyOne address that is not http(s) no longer reaches the page** (#903). Saving already
  refused it, but a `tools.json` from an older version or edited by hand could hold a `javascript:` or `data:`
  address, and the links to CVAT tasks and jobs were built from it. Such an address now reads as empty: the
  tool shows as not set up until a valid address is saved again.
- **Reading the task list no longer saves anything** (#903). It used to close the tasks of an upload cut off
  (no chunk for 30 minutes) while answering the GET, and a GET skips the Origin check. The list now shows
  such a task closed and incomplete without saving it; the next chunk of that task or the next CVAT plan
  saves it so. A test walks every GET and HEAD route and fails if one calls a function that changes saved
  data or starts work, or answers 201, 202 or 204.

- **FiftyOne shows as near duplicates only the images curation flagged** (#910). The `duplicate_of` field and
  the *near duplicates* view read the whole chained group, so the far end of a chain (A~B~C, C far from the kept
  A) appeared as a duplicate it was never suggested as. They now show only the images flagged `near_duplicate`;
  the data split still keeps the whole group in one part. Existing projects need no new analysis: the change shows
  at the next refresh of the FiftyOne dataset.

- **Regression with several targets: selection by the normalised error** (#885). The best epoch, early
  stopping and the ranking of a grid used the plain mean of RMSE or MAE over the targets, in their units, so a
  target of large scale decided alone. With two targets or more they now use `rmse_norm` / `mae_norm`, the mean
  of each target's error divided by its standard deviation in the training part, and `results.json` records the
  choice in `selection`. A multi-target run can pick another best epoch and a grid another order than before;
  the `rmse`, `mae` and `r2` numbers themselves do not change, nor anything with one target or with R². Older
  runs, without `selection`, keep their ranking.

- **Keypoint mAP: a tolerance per point that does not depend on their number** (#878). The OKS gave every
  point the tolerance σ = 1/K, so with few points a prediction 20 % of the box side off still matched at every
  threshold (OKS 0.98 with 2 points) and the keypoint mAP of projects with different skeletons could not be
  compared. Each point now has its own σ: the keypoint schema's optional `sigmas`, COCO's 17 values for the COCO
  body, otherwise 0.07; the scale is 0.53 × the box area, as in COCO and Ultralytics. The `kp_map50` and
  `kp_map50_95` of new keypoint runs (torchvision and YOLO) are therefore lower than before, most of all with
  few points. `results.json` records the convention under `oks`; older results have none and stay readable.
- **The comparison keeps old keypoint mAPs apart** (#878). A keypoint mAP measured with the old tolerance
  (1/K for every point) is tagged *old convention* in the comparison of models and of runs and, next to newer
  ones, is not highlighted as the best of the keypoint rows; a warning also appears when newer runs used
  different point tolerances. The saved results do not change.
- **YOLO mAP is the COCO mAP of the other workers** (#882). Ultralytics' own validation interpolates and
  matches its own way and keeps 300 detections per image, so a YOLO model and a torchvision one were ranked
  by different rules. Once a YOLO run ends, its best weights are scored again on the validation and test parts
  by the evaluator the detection worker uses (`coco_metrics.DetectionEvaluation`: confidence 0, at most 100
  detections per image). The `map50`, `map50_95`, `mask_*` and `kp_*` of new YOLO runs are therefore usually a
  little lower than Ultralytics' for the same weights, and YOLO runs now have curves and a confusion matrix of
  objects from the same code. Ultralytics' numbers of the best epoch stay in `val.ultralytics`, and the epochs
  and the choice of the best one still follow them. Old results are read as they are; they have no
  `map_source`.
- **The comparison marks a YOLO mAP from Ultralytics** (#882). A YOLO run or model scored by Ultralytics' own
  validation (before the shared COCO evaluation) is tagged *Ultralytics mAP* in the comparison of models and
  of runs, and a warning appears when the chosen columns mix it with COCO mAPs. Nothing changes in the saved
  results.
- **Boxes to masks keeps the drawn box** (#879). The object gets the outline SAM made and keeps the box a
  person drew, instead of taking the box of the outline (which was one pixel smaller and moved with the mask).
- **An object in several parts is one object in YOLO** (#880). The YOLO worker and the YOLO export wrote one
  line per ring, so an object in several parts became several instances there, but one in the other workers
  and the COCO export. Its rings are now joined into one polygon (a zero-width cut between the closest
  points). For YOLO segmentation models trained from now on on such objects the ground truth has fewer
  instances: their mask mAP is not comparable to that of earlier versions trained on the same data.
- **One pixel convention for polygons** (#879). Polygons made from masks (SAM, segmentation models) now follow
  the pixel edges, like those of CVAT and COCO, instead of the centres of the border pixels, and the training
  workers fill a polygon as pycocotools does instead of with PIL. Before, the mask of a drawn polygon came out
  one pixel larger on each side in training (a 10 × 10 square trained as 11 × 11) and a mask turned into a
  polygon one pixel smaller (10 × 10 became 9 × 9). Segmentation models trained from now on see masks one
  pixel tighter around drawn polygons; their mask mAP is not comparable to that of earlier versions trained on
  the same data. Saved polygons and results are read as before.
- Plurals with one item (#1051): the counts of Curation, the histograms, the similarity map, the active learning
  and text search results, the masks, the class mapping and the other screens read the singular form for 1
  (for example "1 image measured", "up to 1 image per bin") in both languages.

## 0.6.2 - 2026-12-05

### Added

- **Download diagnostics** (closes #849). *Installed parts* has a button that downloads a zip with the server log,
  the versions, `format.json`, `queue.json`, the jobs, the integrity check of every project and, from the training
  environment, `install.log`, `env.json`, `pip freeze` and the device data. Passwords, tokens and the home folder
  are left out, the home folder also in its Windows short form (the keyring is never read). The install log of the training environment now moves to
  `install.log.1` when it passes 2 MB instead of growing with every install.

- **Server log in the workspace** (#849). The server writes `<workspace>/logs/activelabel.log` (5 MB, four older
  parts kept): the messages of ActiveLabel, the traceback of a failed job or of an unexpected error, and the
  access log, so they stay after the console window is closed. The access log now keeps only the requests that
  change data and the answers with an error, without the polling of the interface.
- **Errors of the interface in the server log** (#849). An unhandled error of the page (a script error or a rejected
  promise) is sent to the server and written to its log, with the page, the place in the script and the stack.

- **Importing annotations: the "Add objects" mode** (closes #873). Images without annotations get everything from
  the file; annotated images keep theirs and get the objects of the file that they do not have, skipping the same
  class at the same place (IoU of 0.95 or more for boxes and polygons, points within a small distance). The check
  shows how many objects enter and how many are skipped as already there (`addition`); the API value is `add`, and a
  safety copy is made first.

### Fixed
- **Deleting a project is all or nothing.** The folder is renamed first and removed afterwards; if Windows keeps a
  file open, the rest is removed at the next start instead of leaving a half-empty project and an error (#850).
- **No leftover video copy after a failed import.** When a CVAT video could not be registered, its temporary
  `.upload-*` copy stayed in the project's `videos` folder; it is now removed (#850).
- **Jobs that a restart cannot queue again are no longer dropped silently.** A waiting job of a kind with no way to
  resume (a sync, an import) is written to the log and listed as `interrupted` in the work queue (#850).
- **A finished job never shows its end time empty.** The end time is now recorded before the status turns to done,
  failed or cancelled, so a poll that sees the final status always finds both (#850).
- **`--open` waits for the server.** The browser opened before the migrations and the server were ready, so the
  first page could be "connection refused"; it now opens once the server accepts connections (#850).
- **Red buttons keep their color on hover.** The hover style of plain buttons turned the text of a delete button
  white on a light background, so the button almost disappeared under the mouse.

- **Exporting a data split version runs as an activity with progress** (closes #848). *Export* checks the version
  first and says why it cannot be exported (for example images gone from the project) before anything starts; then
  the export shows the images written in the activity panel, can be cancelled, and the zip downloads when it
  ends. The API is `POST /api/projects/{id}/datasets/{n}/export` (a `dataset_export` job) and
  `GET .../export/{job}` for the zip, kept for a few hours; the synchronous `GET .../export?format=` is gone.
- **A failed export of a data split version leaves no file behind** (part of #848). The zip is written in
  `<workspace>/tmp/exports` (emptied when the server starts) instead of the system's temporary folder, and any
  error while it is written (an unreadable image, a full disk) removes it.
- **A workspace written by a newer version is no longer opened** (closes #846). `activelabel serve` stops with a
  message naming the workspace and both format versions, instead of reading it and dropping the newer fields at
  its first write.
- **One server per workspace** (part of #846). `activelabel serve` holds an exclusive lock on
  `<workspace>/server.lock` while it runs; a second server on the same workspace stops with a message that names
  the workspace and the address and process id of the server already using it, instead of overwriting its files.
- **Deleting a task no longer breaks the data split versions that use its images** (#875). The deletion is refused
  (409 `task_used_by_versions`) while a version holds images of the task; the dialog names the versions, the images
  affected, and the training runs and models linked to them, and offers *Delete the task and the versions*. Runs and
  models are kept; a version used by an unfinished run still blocks it.
- **A starting server no longer stops the workers of another running server** (part of #846). The marker of a
  worker also records the server that started it; at start-up, only workers whose server has ended are stopped,
  and the temporary folder of a server that is still running is kept.
- **Importing annotations: the "Merge" mode is now "Complete", and says what it does** (part of #873). It fills
  only images that have no annotations; annotated images keep theirs. The check shows how many annotated images
  are kept and how many annotations of the file will not enter (`completion`); the API value stays `merge`. A .zip
  sent in *New task* that holds annotation files is kept for step 2, which opens on its report instead of asking
  for the same file again.
- **Importing YOLO or COCO now keeps the class order of the file** (#876). A project with no classes adopts the
  `names` of `data.yaml` (ids 0, 1, ...) or the `categories` of the COCO file (by `category_id`) in that order,
  instead of the order the labels use them; a project that has classes keeps them and gets the new ones in the
  file's order. When the ids of the file and the order of the project differ, the import summary lists each id and
  the class it became (`class_map`).

- **Near duplicates (#874).** The image kept from a group is now chosen by one rule: the annotated one (more
  reviewed objects) first, then the one with fewer problems (grayscale, blurry, dark, bright, low contrast),
  then the larger area, the sharper and the id; an annotated original is no longer suggested for deletion in
  favour of an unannotated grayscale copy. Only the images within the near-duplicate limit of the kept one are
  suggested for deletion, so the far end of a chain (A~B~C) is not; the whole group still stays together in
  the data split.

## 0.6.1 - 2026-12-04

### Fixed

- **Thumbnails on Windows.** Saving a thumbnail now retries while another request is serving the same file,
  instead of failing the request (#850).
- **The server failed every request with opentelemetry-api 1.46.0.** That release breaks FastAPI (`get_logger()`
  TypeError); the dependency is now held below 1.46 (`opentelemetry-api<1.46`).
- Curation and analysis jobs (#810): two starts at the same time (two tabs, a repeated request) queued the same
  analysis twice, and a status poll while a job was being queued could mark it `interrupted`. The eight analysis
  jobs now share one lifecycle that checks and queues under the state file's lock.
- Cancelling from an activity list (`POST /api/jobs/{id}/cancel`) now also cancels a training run, pre-annotation,
  export or analysis of the global queue, as its own page does; the queue panel uses this one route (#810).

### Changed

- The training runner is split by job (#159): exports in `training/export.py`, predictions in
  `training/prediction.py`, and the worker scripts, `RunnerError` and the one process loop shared by training,
  export and prediction in `training/processes.py`; `runner.py` keeps the queue, training, grids and recovery.
- The screens that ask the server again and again while something runs (activities, queue, training, models, pre-annotation, box masks, similarity map, uniqueness, text search, video import, import from another tool) now share one `poll()` helper: it never has two requests in flight, pauses while the browser tab is hidden and reads once when the person comes back, and stops when the work is over, the screen is gone or the server keeps failing (#154).
- CI: on a pull request, Windows runs only the tests of files, paths, processes and the command line (about 3 minutes instead of 10); main still runs everything on Linux and Windows.

### Added

- **Models and sizes in a grid (#730).** A grid can vary the model and its size as one more dimension, beside
  the hyperparameters. Before it starts, the plan of the run tells how many trainings it holds, the limit, the
  weights to download and the expected time, and the count of trainings stays in view beside *Start*.
- **Own YOLO segmentation and oriented-box models, and more ONNX layouts (#728).** An Ultralytics `.pt` of
  segmentation pre-annotates with masks that become polygons, and one of oriented boxes (OBB) with a four-point
  polygon per object; its kind of task is read from the network class its pickle names, without unpickling it.
  An OBB model needs a segmentation project: elsewhere it is refused with a clear message
  (`own_model_obb_project`). An ONNX file is now read by the layout of its outputs: an Ultralytics export, a raw
  YOLO output (with mask prototypes for segmentation), a torchvision-style detector such as an ActiveLabel export
  (boxes, labels, scores, masks or keypoints), or one output of a classifier or of semantic segmentation; another
  layout is refused with the list of these. A failed check of an own model shows its translated reason.

- **Public segmentation models for pre-annotation (#728).** A segmentation project can add Mask R-CNN ResNet-50 v2
  (torchvision, COCO 2017) for one mask per object, or a semantic network of the training catalogue with the
  weights torchvision trained on COCO with the 20 Pascal VOC categories: LR-ASPP MobileNetV3, DeepLabV3
  MobileNetV3 and DeepLabV3 ResNet-50. The categories are mapped to the project's classes in the same editor, the
  dialog shows the mask mAP or the mIoU and the licence, and the masks become polygons of the project's classes.

- **Public classification models for pre-annotation (#728).** A classification project can add an ImageNet-1k
  network of the training catalogue without training: MobileNetV3 Large, ResNet-50 and EfficientNetV2-S of
  torchvision, EfficientNet B0, ConvNeXt T and ViT B/16 of timm. Its 1000 categories are mapped to the project's
  classes in the same editor, which now has a search field per class when a model has many categories; the dialog
  shows the licence of the code and the ImageNet terms before the model is added. The label checks of a mapped
  classification model compare its labels only (its outputs are not the project's classes).
- **Fewer clicks to edit from FiftyOne, and a point editor for keypoints (#807).** An image sent from the gallery's
  image window to the FiftyOne App comes back by itself: returning to the ActiveLabel tab applies its edits, with
  *Undo* in the message (a box or a polygon takes 4 clicks instead of 5, an undo 1 instead of 3). The App opens on
  that image also when it was just started. Keypoints, which the FiftyOne App does not edit, are edited in the
  image window (*Edit points*: drag a point, set it visible, hidden or not labeled; each change is saved at once,
  with *Undo*), reached from the App's image window in one click (*Editar no ActiveLabel*); the App shows the new
  points when the person comes back to it.

- **FiftyOne video views and clips with objects (#628).** The stored videos are published to FiftyOne as a video
  dataset (`<project dataset>-videos`) built from the frames already extracted and their labels, with the saved views
  *video - frames* (`to_frames`), *video - clips with objects* and *video - clips - <class>* (`to_clips`). The
  *Videos* block of the Curation step lists the clips with objects of each class (consecutive active frames with
  labels or pre-annotations) and opens their frames in the gallery or the clips in FiftyOne.
### Changed

- **Step bar on phones and Delete out of the project header (#817).** On a phone (up to 560 px) the project step bar
  shows the six steps as numbered buttons in two cards side by side, with no sideways scroll, and one line under it
  names the current step ("Step 3 of 6 · Curation"); every step button keeps its accessible name. The destructive
  *Delete* button left the project header, where a tap could reach it by mistake: it is now in a *Danger zone* at
  the end of the *Edit* dialog and still asks for the project name before deleting.
- **Shared error, status and empty states (#816).** `errorState`, `statusBadge` and `emptyState` live in the shared
  widgets module and use the colour tokens in light and dark. The home page, the project page, the import page, the
  sync dialog, the features dialog and the job lists use them instead of their own copies, so a failure looks
  and is announced (alert role) the same everywhere.

### Fixed

- **A grid downloaded the pretrained weights once per child (#732).** Every child of a grid or all-folds run now
  works in the run's temporary folder and its download caches, so the weights are downloaded once per run and
  deleted with the folder at the end.
- **A model saved from a grid had the grid's configuration (#732).** It now gets the configuration of the best
  child, whose weights it holds (its `config.yaml`, model and start), so pre-annotation and export use the values
  the weights were trained with; the grid's own configuration is kept as `grid.yaml`.
- **A NaN metric could be chosen as the best of a grid (#732).** A child whose selection metric is NaN or infinite
  (a training that diverged) now counts as having no value: its combination ranks last, shows "—" and is never
  the best.
- **The queue's time left of a training was wrong (#732).** A training job reported the steps of one epoch, then
  the epoch, against a total of steps, and a grid started again from zero at each child. Its progress now counts
  epochs over the whole run (every child added up; a child that stops early, by `patience` or a failure, leaves its
  untrained epochs out), so the queue shows "done / total" epochs and a time left that holds for the whole grid.
- **A failure that repeats in every child no longer fails a grid child by child (#732).** Images missing or
  changed on disk, a device that is not there, pretrained weights that cannot be downloaded (new code
  `weights_download_failed`, for example without internet), a child that cannot be prepared, or the first two
  children failing with the same code now stop the grid early: the run fails with that code, `run.json` records
  `stopped_at` and the children left get the status `skipped`. Out of GPU memory never stops a grid.
- **A cancelled grid lost its ranking and left the weights of every child on disk (#732).** A cancelled grid (or
  one that stopped early) now ranks the children that finished (`results.json` with `partial: true`; only a
  combination whose children all ended can be the best) and keeps the best one's weights in the run's folder,
  deleting the others. During a grid only the weights of the best child so far and of the combination in
  progress stay on disk, instead of `best.pt` and `last.pt` of every child until the end.
- **`annotations.json` is cached by modification time (#809).** The ground truth is parsed once while the file keeps
  its modification time and size (small bounded cache, thread-safe, cleared on every write of the app); the home page
  counts and the image grid pages no longer re-read it for every project and page.
- **Light jobs of different projects no longer wait for each other; CVAT waits can be cancelled (#813).** A
  CVAT sync, import or "Open in FiftyOne" of one project no longer waits for a long CVAT operation of another
  project: light jobs of different projects run side by side (two at a time), while those of the same project
  still run one at a time and in order, and heavy work (training, pre-annotation, analyses) keeps one job at a
  time per device. Cancelling a job that waits for CVAT to process uploaded images or to make a task backup
  now stops it within moments instead of after the whole wait.
- **Workers left running after a crash (#812).** When ActiveLabel stops abruptly, its training, export and
  pre-annotation workers may keep running. At the next start they are now found (by the `worker.json` each one
  writes in its temporary folder, with its process id and start time, or by their working folder) and stopped
  before their temporary folder is removed, on Windows, Linux and macOS, so resuming a run no longer puts two
  workers on the same GPU; a worker that cannot be stopped keeps its folder and is logged.
- **Queueing a tool after a long session (#811).** Queueing a tool job (such as the similarity map) no longer
  fails with an internal error when an earlier finished tool job has already dropped off the list of the last 50
  jobs.
- **CVAT task backups are streamed to disk (#815).** The backup that holds the original video of a CVAT video task is
  downloaded in chunks into a temporary file instead of being loaded whole into memory, so a large video no longer
  needs as much RAM as its size; the temporary file is removed on success, error and cancel.
- **The similarity map no longer freezes with many images (#814).** The map is drawn on a canvas (one dot per
  image, coloured by group, light and dark) instead of one SVG node per image, and the page reads the points once
  per map (again after a regrouping) instead of on every poll: while a map computes, only its state is asked for
  (`GET .../curation/similarity?points=0`, which also returns `points_count` and `points_version`).
- **Objects of several parts in CVAT tracks (#649).** Polygon tracks of one class sharing a CVAT group are read as
  one object per frame, with the smallest track id of the group, instead of one object per part; writing it back
  puts each part into its own track, a part added here starts a new track in the group (it used to be dropped) and
  a part removed here hides its track on that frame. A loose part of an older project that was also moved in CVAT
  before it was grouped is still recognised while its box overlaps the part by more than half and another part is
  unchanged: the object is taken with the moved part and grouped by the next sync.
- **Search text of each class for open-vocabulary models (#625).** With OWL-ViT, OWLv2, Grounding DINO or
  YOLO-World, the settings of *Pre-annotate* have a text per chosen class, the class name by default (for example
  `traffic light` → `a traffic light on a pole`), and a class may have several texts, separated by commas or
  lines. The score of a class is the best of its texts and the objects are labelled with the class, never with the
  text. The texts are checked (empty, too long, too many), sent with the run and recorded in it, and saved with the
  model so its next run starts from them.

## 0.6.0 - 2026-12-01

### Added

- **SAM masks propagated through a video (#626).** In a Task made from a video, *Masks from boxes* follows the
  objects instead: the frames of the chosen range (first frame and a frame limit, 300 by default) that have boxes
  without an outline are the key frames, each box is the prompt of its object (its track id; a box without one
  gets a new track id), and the SAM 2.1 video predictor (`Sam2VideoModel` in `transformers`, streaming the frames)
  propagates the masks through the next frames of the range. Each frame gets a reviewable suggestion per object with
  its track id; a frame where the track already has an object (a person's mask) or that a person reviewed as empty
  is left as it is. Same job, button, queue lane and cancel as the masks of images; the API takes `video`, `first`
  and `frames`.
- **Instance masks from boxes with SAM 2.1 (#626).** In a segmentation project, *Annotations → Pre-annotate →
  Masks from boxes* (*Máscaras a partir das caixas*) turns every box without an outline, drawn by a person or
  suggested by a model, into a mask suggestion: SAM 2.1 small or base+ (Meta, Apache-2.0, through `transformers`)
  segments each box, the outline becomes polygons with the score SAM gives its mask, and the object waits for
  review like any pre-annotation. Objects with an outline are never touched, and a box that changed during the job
  is left as it is. The job runs in the training environment (installed on first use, after a confirmation) in the
  queue, with its cancel button; the weights are downloaded only when the job starts and removed when it ends. API:
  `GET`/`POST /api/projects/{id}/box-masks`, `POST /api/projects/{id}/box-masks/cancel`.
- **Open-vocabulary pre-annotation with OWL-ViT, OWLv2 and Grounding DINO (#625).** Three new public models
  (Hugging Face `transformers`, Apache-2.0 weights) find the project's classes by their names, as typed, with no
  training and no mapping: add one in *Models → Add a public model* and pre-annotate as usual. The chosen classes
  are the text queries, the minimum confidence filters the boxes, and the review, the confidence summary,
  test-time augmentation and tiles work as with the other detectors. The weights are downloaded from the Hugging
  Face Hub only when a run starts, into its temporary folder; `transformers` is installed in the training
  environment on first use.
- **Open-vocabulary pre-annotation with YOLO-World (#625).** YOLO-World S and M (Ultralytics) join the public
  models that find the project's classes by name: the chosen classes are encoded once with CLIP and the model
  then runs like a YOLO detector, with test-time augmentation and tiles. Ultralytics is AGPL-3.0, so adding one
  (and pre-annotating with it) asks for the same licence acceptance as the YOLO models of training; `ultralytics`
  and its CLIP package are installed in the training environment on first use, and the weights and the CLIP
  text encoder are downloaded into the run's temporary folder.
- **Tiles for large images with small objects (#331).** Detection and instance segmentation models can train
  and predict on overlapping square tiles (SAHI-style, no new package): objects of a few pixels keep their
  pixels instead of vanishing when a large photo is resized. Training: the model settings *Tile size (px)*,
  *Tile overlap* and *Smallest visible share in a tile* (*Tamanho do tile (px)*, *Sobreposição dos tiles*,
  *Menor fração visível no tile*; 0 = whole images, the default) cut the dataset version into tiles before the
  worker reads it, for every family (torchvision, Hugging Face, YOLO); boxes and polygons are clipped to each
  tile and pieces below the visible share are left out; the training keeps every tile with an object and as
  many empty ones, validation and test every tile. The run records `tiling` (*What the training used* shows it)
  and the saved model keeps it on its card. Pre-annotation: the settings *Tiles (px)*, *Tile overlap* and *Also
  the whole image* (*Tiles (px)*, *Sobreposição dos tiles*, *Também a imagem inteira*) run the model on each
  tile, take the boxes and masks back to the image and merge them class by class: a piece of an object cut by a
  tile edge joins the box another tile saw whole, so an object on a border is not duplicated. A model trained on
  tiles pre-annotates and is evaluated on the same tiles by default (the evaluation result says so). Keypoint,
  classification, semantic segmentation and regression models refuse tiles (`tiles_kind_unsupported`). With
  test-time augmentation each tile is also flipped. Off by default; older runs, models and evaluations are
  unchanged.
- **Text search and zero-shot classification in the curation (#624).** The similarity map can be made with an
  image-text model, OpenCLIP ViT-B/32 (LAION, MIT) or SigLIP base (Apache-2.0), which also reads text. With such a
  map, *Search by description* ranks the images by a short sentence ("a person partly hidden") and the grid of the
  Curation step shows the best ones; *Classify without training* suggests one of the project's classes for each image
  from a sentence per class (`a photo of a {}.`), with its confidence. The suggestions are kept apart from the
  annotations (`zero_shot.json`), never written over them; the grid filters by suggested class, most confident first,
  and the card and the image window show the suggestion. Both are CPU jobs of the global queue: the texts are read
  in the training environment (the weights are downloaded only when you start one) and kept, so asking again needs
  no model; without the packages of the model a clear message says to compute the map again. In FiftyOne the search
  goes to the field `text_search` and the saved view *curation - text search*, the suggestions to the field
  `zero_shot` (a classification with its confidence) and the saved view *curation - zero-shot*, both recorded as runs.

### Changed

- **One primary button per screen, with the next step (#336).** Each screen has a single filled button, its next
  action, and the others are outlined: *Add images* in the Gallery (opens *New task*); *Review N pre-annotated* in
  the Annotations summary (the *To review* tile opens it too); *Exclude suggested (N)* in Curation, with *Reset
  analysis* moved to the "…" menu and the similarity map's button outlined; *Train with this version* only on the
  newest version while the project has no run; *Save as model* only on the newest finished run not saved yet, and
  *Resume* outlined; in a run's ranking the curves shown are marked by a *Shown* label instead of a filled button;
  *Pre-annotate with this one* only on the current model; in the FiftyOne tab either *Edit in FiftyOne* or the next
  step of a waiting edit session, at the size of the other buttons. A *Next step* line with an outlined button leads
  from the Annotations summary to Curation and from Curation to the data split.
- CI and the release smoke tests run on Linux and Windows only; the macOS jobs were removed because they kept runs waiting.

### Fixed

- An error message in a dialog (for example *Edit* of the project) no longer covers the dialog's buttons: messages
  appear in a strip under the buttons, inside the dialog, on a computer and on a phone (#790).

## 0.5.0 - 2026-11-30

### Fixed

- Going back or forward in the browser no longer shows an old page running old JavaScript after an update: pages are
  fetched again and every imported module has the current version in its address (#752).
- The gallery filter chip no longer repeats the word "task" ("Filter: Task 1" instead of "Filter: task Task 1").

### Added

- **Label attributes, per class (#702).** A project defines attributes for its labels in *Edit* (name, type text,
  number, yes/no or a list of options, a default, the classes that have them and whether a CVAT track may change
  them from frame to frame). Labels keep the values that differ from the default (`attributes` in
  `annotations.json`; older labels have none and read as the defaults). The values are edited in the FiftyOne App's
  edit panel and come back with *Bring back* (the review counts *attributes changed* apart from edits), go to CVAT
  as label attributes and back on sync (immutable ones on the track, mutable ones on keyframes), are kept when a
  label is edited in ActiveLabel, are shown per object in the image window and counted per value in the
  *Annotations* summary. Imports take them from CVAT XML, COCO `attributes` and CVAT projects; the COCO export of a
  dataset version writes them. The pre-annotation's model and confidence stay apart.
- **Next images: the active-learning cycle (#149).** A new tab of *Annotations* ranks the images nobody annotated
  by the uncertainty of a pre-annotation run (entropy, margin or least confidence for classification; mean or
  lowest box confidence or count disagreement for detection, keypoints and instance segmentation; pixel confidence
  for semantic segmentation) and spreads the batch over the embeddings of the similarity map (k-center greedy or
  balanced k-means groups), or uses diversity alone for the first round. *Start round in Images* or *in FiftyOne*
  opens the batch and keeps it as a round; *Assisted review* opens the pre-annotations to review from the least
  confident; *Rounds* shows each round with the model used and the model saved after it, with the change of the
  metric. Pre-annotation runs now keep the confidence of each image (`preannotations/p<N>.signals.json`); the
  gallery keeps the order of the ids it is given. See [docs/ACTIVE_LEARNING.md](docs/ACTIVE_LEARNING.md).
- **Test-time augmentation in pre-annotation and evaluation (#325).** An optional *Test-time augmentation (TTA)*
  (*Aumento de dados na previsão (TTA)*) setting of a pre-annotation, and a *TTA (mirror)* choice next to
  *Evaluate* on a model card: the model also predicts on the mirror image of every image and the two answers are
  merged per kind of task — the probabilities averaged (classification), the boxes, masks and keypoints flipped
  back and joined by weighted boxes fusion (detection, instance segmentation, keypoints, with the project's
  left/right pairs swapping the points; a keypoint model without the pairs is refused with
  `tta_needs_flip_pairs`), the logits of each pixel averaged (semantic segmentation). A YOLO detection
  checkpoint sent as an own model uses Ultralytics' own `augment=True` (flips and scales). Off by default; it
  takes about twice as long. The run and the evaluation record it; older ones are read as without it. The
  confidence summary of each image (active learning, #149) is computed from the merged answer.

## 0.4.0 - 2026-11-29

### Added

- **Pre-annotate with your own model (#728).** *Models → Send your own model* adds a model trained elsewhere — the
  bridge for models trained outside ActiveLabel, for example in a separate research project: a PyTorch checkpoint
  or `state_dict` of an architecture of the catalogue (`.pt`, `.pth`, `.ckpt`, `.safetensors`), a YOLO `.pt` of
  Ultralytics (detection, pose, classification), an `.onnx` file (an Ultralytics export, or a classifier or
  semantic segmentation network with one output) or a Hugging Face model (a zip of its folder or a Hub id). The
  person declares its licence and source; a check on 4 images of the project reads what the files say (kind of
  task, categories, input size, architecture) and runs the model, and the settings complete the rest (kind,
  architecture, categories, input size and normalisation, and the mapping of its categories to the project's
  classes, with the editor of the public models). Only a model checked with its current settings, with a mapping
  and a licence, pre-annotates. The file is untrusted: the app never unpickles it (it reads bytes, JSON and zip
  listings, with size limits and checked zip paths), and the training environment opens it with
  `torch.load(weights_only=True)` (Ultralytics: only network layer classes allowed), safetensors, onnxruntime
  (now pinned) or `transformers` without remote code.
- **Keypoint names, left/right pairs and skeleton in the project (#315).** A keypoints project stores the name of
  each point, the pairs that swap places when an image is mirrored and the skeleton lines, set in the project's
  *Edit* dialog (with a suggestion of pairs from names such as `left_eye`/`right_eye`) and read from COCO
  (`keypoints`, `skeleton`), YOLO (`flip_idx`) and the skeleton label of a CVAT project. The exports write them
  (COCO names and 1-based `skeleton`, YOLO `flip_idx`), a dataset version freezes them, and the horizontal flip of
  the data augmentation uses the pairs by default (the per-training pairs still override them; the keypoint
  presets flip once the pairs are defined; the dialog warns when they are not). The image viewer draws the skeleton
  and names the points. Projects made before have no schema and keep working as they were.

- **Video frames in Curation: clips, timeline and thinning (#628).** For a project with video tasks, Curation
  has a *Videos* block: the frames of each video are cut into **clips** (runs of consecutive frames that look
  alike, from the similarity map's embeddings, else from the perceptual hashes, with an adjustable distance), with
  per-video and per-clip statistics (frames, excluded, near duplicates, mean uniqueness) and a timeline strip
  coloured by each frame's uniqueness. *Keep 1 frame in every N* (the first of each block, or the most unique one)
  excludes the rest of one clip or of every clip in a single confirmed action, with the reason `video_thin`, and
  *Restore* brings back only the frames that thinning excluded. API: `GET /curation/video`,
  `GET /curation/video/{video}` and `POST /curation/video/{video}/thin` (a preview without `apply`). FiftyOne's
  `to_frames`/`to_clips` views are not used: the frames already are images with their own scores.
- **Pre-annotate the values of a regression project (#712).** A saved regression model fills the values of the
  images without values, in the same run, queue and history as the other pre-annotations (no confidence: only the
  targets to write are chosen). A predicted value is kept with the model that made it and no score, so it counts
  as a pre-annotation: on the Images screen each one shows dashed with its model, with accept and reject buttons,
  and clicking it edits it. *To review* offers *Review in Images*, *Accept as they are* and *Reject* per task
  (new `POST /preannotations/reject`; accept and reject also take some images and some classes or targets). A
  value given by a person is never replaced; a dataset version and FiftyOne use only reviewed values.

### Fixed

- **Image window: position, Task and exclusion (#339).** The window says "9 of 105" (among the images of the
  filter, across pages) and the Task of the image (the image list now returns `task`), and offers *Exclude from the
  dataset* / *Include again* in Images and Curation with the existing exclude and restore calls. The lines between
  keypoints are still out: the project stores no skeleton.
- **New-task job size and missing project (#342).** A wrong *Images per job* (negative, text, above 100,000) is
  said under the field instead of in a toast that goes away; a project address that never existed says "Project not
  found" with the likely causes instead of "no longer exists".
- **Curation limits next to the histograms (#340).** The limits of brightness, contrast and sharpness sit under
  their histogram, with a dashed line on the chart; one *Apply thresholds* button (on once a limit changes);
  the rest are under *Other thresholds*. Before the analysis only *Analyze images* and *Open in FiftyOne* show.
  The filters are one radio group (one Tab stop; arrow keys, Home and End move between them), and the selection
  buttons say what they select with the count (*Select all (N)*, *Select suggested (N)*).
- **A K-fold value says which one it is (#257).** The run card labels its headline value as the mean over the
  folds; the model card shows the validation value of the best fold (where the weights come from) labelled as
  such, with the mean beside it; a comparison with a K-fold column tags it *best fold* and explains it.
- **Objects of several parts in CVAT (#649).** A project sent before the parts of an object were grouped has them
  in CVAT as loose polygons: the next sync recognises them as the object the project has (it no longer shows
  as a difference or splits the object) and groups them in CVAT. A group that exists in CVAT is kept when the
  object is written back, so a part added here joins it and a group made by hand, with other shapes, stays whole.

## 0.3.0 - 2026-11-29

### Added

- **Leaks between the parts and group split (#609).** Every split preview and every version carries a leak
  report: near-identical images that fall in different parts or folds, found by file content, by the perceptual
  hash and by the embeddings of the similarity map (each image against its nearest neighbours in the other
  parts, the idea of FiftyOne's `compute_leaky_splits`), with Curation's thresholds. The preview and the version
  card show the pairs per pair of parts and *See the pairs* opens them side by side. The split can also keep the
  images of one Task or of one group of the similarity map in the same part (`group_by`, with train/val/test and
  K-fold, classes balanced as far as whole groups allow, `split_too_few_groups` when there are not enough groups),
  or spread the map groups over the parts like classes (`balance_map`). The grouping and the report are frozen in
  the version. The drift warning of a version now names the real cause of the moved proportions.
- **Regression run details (#713).** The results of a regression run show a table per target (RMSE, MAE, R²,
  images and the range of the real values) and a predicted × actual chart per target with the line of a perfect
  prediction, drawn from the `per_target` and `points` the worker already writes (runs without `points` show
  the table only). The epoch charts leave a first epoch far above the rest (more than five times the median)
  out of the scale, so a curve that starts at an RMSE of 900 is no longer flat; a note names the epochs above it.
  A flat curve (a constant learning rate) is drawn in a band around its value instead of below zero.
- **ONNX and TorchScript of smp and SegFormer checked (#661).** A SegFormer of the transformers family is saved
  and exported through the segmentation worker as the app does: the ONNX file opens in ONNX Runtime, its outputs
  match PyTorch's and its metadata (`resize`, `image_size`, `mean`, `std`) is right, in both formats. An smp U-Net
  is checked the same way where segmentation-models-pytorch is installed.
- **ONNX and TorchScript for every kind of model (#326).** Detection, instance segmentation and keypoint models
  (torchvision, and DETR, RT-DETR and Mask2Former of transformers) now export to ONNX, and every model but
  regression also to TorchScript (*Export TorchScript* on the model card, `{"format": "torchscript"}`,
  `download/torchscript`). A detector takes one 3×S×S image (values 0..1) and gives `boxes`, `labels`, `scores`
  and, by kind, `masks` or `keypoints` and `keypoints_scores`, with a dynamic number of detections that is 0 when
  nothing is found; the metadata (ONNX properties, the TorchScript extra file `activelabel.json`) has the resize
  policy, the input size, the normalisation, the task and the output names. YOLO models are exported by
  Ultralytics itself. The model card and the catalogue say which formats each model has (`export_formats`); a
  kind that cannot be exported is refused when queued (`export_not_available`). Tests compare PyTorch with the
  TorchScript file and with ONNX Runtime, with and without objects (0.01, and 0.1 pixel for boxes and
  keypoints, at most). Mask2Former's boxes from masks are computed without a Python loop, so the traced graph
  is right for any image.
- **DINOv2 embeddings for the similarity map (#627).** *Compute map* has a *Model* list next to the device: the small
  torchvision network (default, BSD-3-Clause) or DINOv2 small or base from Hugging Face (Apache-2.0; the class token
  is the embedding), each with its licence and download size. The weights are downloaded into the temporary folder
  of the computation, and `transformers` is installed in the training environment on first use. The map records its
  `backbone`: a map made with another model is replaced, never mixed (embeddings that disagree with the map are
  refused, and uniqueness scores of another model ask to be computed again). The same embeddings serve *Show
  similar*, near duplicates and uniqueness. DINOv3 is not offered: its weights are gated. `GET .../similarity/requirements`
  lists `models` and takes `model`; `POST .../similarity` takes `{device, model}`.
- **Edit and accept pre-annotations in the FiftyOne App (#701).** Pre-annotations go to their own field,
  `predictions`, next to `ground_truth`, with their confidence and the same label schema, so they are moved,
  resized, relabelled or deleted with the mouse. *Aceitar pré-anotações* (image window) and *Aceitar
  pré-anotações da vista* (grid) move them to `ground_truth`: the selected ones, those of the image or of the
  view, from a minimum confidence, optionally discarding the rest, with an undo in the App. The pull reads both
  fields (accepted labels come back reviewed, the others stay pre-annotations), the fingerprint covers both, and
  the review counts the accepted pre-annotations (`accepted` in the summary, a new figure on the review card).
  `annotations.json` keeps its format.
- **Edits not in the project yet (#700).** The FiftyOne tab and the project header say "N images edited in
  FiftyOne, not in the project yet" while the App holds edits that were not brought back, with *Review and send*
  (to the session that holds them) and a count on each session card; an applied session edited again gets *Bring
  the edits*. `GET /projects/{id}/annotate` also returns `edited_count` and `edited` (by session). The count is
  cheap: one database fingerprint of the session images (`edit_stamp`), and the samples are read, with the same
  `edited_images` the pull uses, only when something was saved since the last count. The page refreshes it when
  it opens and when you come back to the window.
- **Curves by confidence threshold (#322).** Detection, instance and keypoint runs (torchvision, transformers and
  YOLO) write precision × recall and F1 × confidence curves of each class to the validation and test results
  (`curves` in `results.json`, 101 confidences from 0 to 1), and the run detail draws them with a class picker and
  the same numbers as a table. Older runs load as before, without the charts.
- **Suggested confidence threshold (#323).** The validation of those runs suggests the confidence of the best F1
  (`suggested_threshold` for the mean of the classes, `suggested_thresholds` per class), marked on the F1 chart and
  kept on the card of the saved model; pre-annotation with that model starts from it (*Suggested by the training's
  validation*) and the person can still change it. Older models keep the default of their kind.
- **Confusion matrix of objects (#324).** Detection, instance and keypoint runs (torchvision and transformers)
  write a confusion matrix of objects to the validation and test results (`confusion`: detections at the suggested
  threshold paired with the objects at IoU 0.5, also across classes, with a *(none)* row and column for false
  positives and misses), in the format of the FiftyOne evaluation of a saved model, and the run detail shows it with
  the same table.
- **Export a dataset version in YOLO and COCO (#234).** Each version in *Data split* has *Export* (*Exportar*):
  a zip with the images and the labels of the version, split as it is (train / val / test, or a group per fold with
  a `data_fold_<n>.yaml` each), from `GET /projects/{id}/datasets/{n}/export?format=yolo|coco`. Detection,
  segmentation and keypoints go in both formats; classification as class folders (YOLO); regression is refused with
  a coded error, and so is classification in COCO. Importing the zip's labels back gives the same annotations.

- **Images and classes from folders in one step (#568).** In a classification project, a folder or a .zip of
  images with one sub-folder per class (the folder name is the class) sent in *New task* now ends with a
  preview of the classes found (how many images each one labels, which are new and which already exist in the
  project, any problem of the check) and *Use folder names as classes* labels the images, with no second upload
  in *Import annotations*. Images that already have a class keep it; `train`, `val`, `test` (and `training`,
  `valid`, `validation`, `testing`) folders are never classes, they are left out and listed, so
  `train/cat/a.jpg` and `cat/train/a.jpg` are both `cat`; empty folders add no class. The check is
  `POST /api/projects/{id}/images/class-folders`; it reuses the parser of the class folders and the annotation
  apply, and the images are still streamed in chunks as before.
- **The image viewer shows the annotations (#339).** The window of an image (*Images* and *Curation*) draws its
  annotations over it, read-only: boxes, polygons and masks, keypoints (hidden points hollow) and, for classification,
  the class in the corner, each in the colour of its class (the place of the class in the project's list, the same in
  every image, light and dark) with its name. The panel lists the classes with how many (text, for screen readers), has
  *Show annotations* (remembered) and marks pre-annotations, not reviewed yet, as dashed with their confidence. One
  request per image opened (`GET /projects/{id}/images/{image_id}/labels`); on a phone the image takes the whole width.
- **Gradient accumulation (#319).** The training option `accumulate` (1 to 64, default 1) adds up the gradients of
  that many batches before each optimizer step, so a small batch that fits a CPU or a small GPU trains like a batch
  `accumulate` times larger; the learning rate schedule counts optimizer steps. The run's details show the
  effective batch (`setup.effective_batch` in `run.json`). Ultralytics YOLO maps it to its nominal batch `nbs`
  (1 keeps Ultralytics' own, 64). Runs made before the option still resume.
- **Weight EMA and gradient clipping (#330).** `ema` (off by default) keeps a moving average of the weights after
  every optimizer step: the validation, the choice of the best epoch, `best.pt` (the saved model) and the test part
  use it, and `last.pt` keeps it for a resume. `grad_clip` (0 = off) scales the gradients down to that norm before
  each step. Ultralytics YOLO does both by itself, so its models do not offer the two options.
- **Class-balanced sampling (#328).** The model option `sampling` draws the training images `uniform` (default),
  `balanced` (every class about as often) or by `repeat_factor` (LVIS: images with a rare class repeated), in
  classification, detection, instance, keypoint and semantic segmentation models (not regression, not YOLO). Only
  the training part is drawn this way; the choice is in the training log and in `setup` of `run.json`.
- **Reproducibility record and "Repeat" (#327).** The `deterministic` option asks PyTorch for deterministic
  algorithms (Ultralytics' own `deterministic`, on by default there); every data loader process is seeded from the
  run's seed; and the worker records the seed, the mode and the software (Python, PyTorch, CUDA, cuDNN, NumPy,
  system) in `setup.reproducibility`, shown with the dataset version under *Reproducibility* in the run's
  details. *Repeat* (*Repetir*, formerly *Reproduzir*) now opens the new-training dialog filled with the run's
  configuration (model, start, mode, metric, values or grid lists, augmentation list, dataset version and fold,
  device) instead of starting a run at once; the `/reproduce` route is unchanged.

### Fixed

- **Import from CVAT (#709).** A project, or a task of a project, no longer needs FiftyOne to be imported (only a
  task outside any project does, and only that one gets the `fiftyone_not_installed` refusal); a task of a project
  that is already in ActiveLabel is refused at once with `cvat_already_imported` (409) instead of failing inside the
  job; and `images_rejected` of a project import now counts the frames that are not readable images (with a warning)
  instead of always being 0.
- **Augmentation list on a phone (#524).** In the *New training* dialog the setting of each technique (for
  example *Minimum*) sat beside its label with no space, because a general label rule overrode the stacked layout;
  the label is now above the field, and the list has less padding at 390 px.
- **Quality-alert badge (#341).** The badge on a training card is a button that opens that run's details at the
  alerts list (it was a tooltip that touch and keyboard users could not reach).
- **Curation filters and limits (#340).** A filter with no image (count 0) is disabled instead of opening an
  empty grid, and contradictory limits (*dark* above *bright*, *always blurry* above *only if below*) are
  refused with a clear message, in the form and in the server (`curation_threshold_order`); a project that
  saved such a pair before gets the defaults for both.
- **Data split form (#544).** Percentages and the seed are whole numbers: `70.5` or `1.7` is refused with a
  message instead of being cut to 70 and 1 behind the field's back; the seed field has its 0 to 4294967295 limits
  and the note field the 1000 characters the server accepts (it stopped at 500); "1 fold" is singular, and an
  empty K no longer shows "? folds". The New training dialog shows the split each version really got.
- **Phone layout of the project and the split (#337).** At 390 px the project buttons (*Edit*, *Delete*) share the
  width in two columns instead of wrapping to the right edge, the class balance of a split with many folds scrolls inside
  the dialog (with the same shadow at the edge as the tables) instead of widening it, and the split table uses
  tighter cells and a narrower first column, so more folds fit before it scrolls. The step bar already stacks on a
  phone, so the group title is no longer cut.
- **Long names (#338).** The image window breaks a long name after `_`, `-`, `.` and `/` (and shows the whole name as a
  tooltip) instead of in the middle of the frame number; the model list of *Pre-annotate* is short
  (`m1 (Current) · name`, so a narrow list does not cut off "Current") and the result of the chosen model, such as its
  mAP50-95, is said under it.
- **New task and Pre-annotate (#342).** A cancelled *New task* form opens empty again; a name the server rejects (one
  that is taken, empty, too long) is said once, under the name field, which is marked invalid, instead of three stacked
  messages, and the chosen files wait for another name. *Pre-annotate* with no saved model sends the person to
  Training, not to Models, when the catalogue has no public model for the project type.
- **Finished video task (#264).** The job that makes a task from a video ends at "n of n" frames, not "n-1 of n". The
  other items of #264 already worked: the 404 page for unknown addresses, the names of a repeated image (kept as
  aliases for importing annotations) and the translated suggestions (cão to dog) in the mapping of a public model.

- **Renaming a class now reaches the saved models (#521).** A class renamed in CVAT (or by its letter case) was
  renamed in the labels and pre-annotations but not in the class list of the saved models, so a model stopped
  writing it. The models (their `classes`, or the `mapping` of a public one), the training runs and the
  pre-annotation runs follow the new name; a model keeps the names it was trained with (`trained_classes`) and its
  card says which classes were renamed. Dataset versions stay frozen.

### Changed

- **The training job runs the optional-package tests (development, #761).** The CI job *training workers* also
  installs the pinned Ultralytics, transformers, onnx and segmentation-models-pytorch (and onnxruntime), so
  the tests that used to skip without them now run, and the job fails when a test is skipped for any of these
  packages. The YOLO worker test that still expected the removed backbone-factor warning (#666) now checks that
  it is not sent by default and is sent only for an old configuration that has the factor.
- **Faster checks (development).** The commit hook runs only the tests of the changed files (the CI still runs the
  whole suite), and the CI training job runs only the test files that need PyTorch, timm or scikit-learn.
- **Models comparison warns about different splits (#257).** When the chosen models were trained on different
  dataset versions, the comparison table shows a warning naming the versions (their validation split and fold are
  not the same, so the values are not directly comparable).
- **Python 3.12 or newer.** ActiveLabel now needs Python 3.12 (it was 3.10), the version it is developed
  and tested on; the CI no longer runs a Python 3.10 job.

### Removed

- **The plan for language models (LLM and VLM).** ActiveLabel stays a computer-vision tool: `docs/FUTURE-LLM.md` is
  gone.

## 0.2.0 - 2026-11-28

### Added

- **Distributions of the annotations (#623).** *Curation* shows *Distribution of the annotations* (objects and images
  per class, images by number of objects, box sizes by share of the image) from
  `GET /projects/{id}/curation/distributions`; the split preview draws the class balance of every part as bars; and
  the FiftyOne App gets the saved workspace *ActiveLabel: distribuições* (grid, Histograms and, with the similarity
  map, Embeddings), saved when the App is opened and never made the default.
- **Near duplicates from the similarity map (#608).** A new similarity map keeps the pairs of images whose
  embeddings are almost the same (cosine distance up to 0.1) and the curation adds them to its near duplicates:
  crops, brightness changes and neighbouring video frames the perceptual hash misses. The threshold is
  *embedding_distance* under *Thresholds* (default 0.02, 0 turns it off); the issues are flagged again when a map is
  ready. Identical files were already one image (images are stored by content), so #622 needs nothing more.
- **Edits go to the project from the App in one click (#706, #703).** *Enviar ao ActiveLabel* is also a button of the
  image window (no dialog). It applies the edits at once when nothing needs a look (no unreadable shape, conflict or
  unknown class) and says what changed; otherwise, or with *Revisar antes de aplicar* on (FiftyOne tab), the review
  opens as before. An applied session card has *Desfazer*. Fixing one box takes 5 clicks instead of 10.
- **Show similar images (#613).** With a similarity map, *Show similar* (*Mostrar parecidas*) in an image's window in
  Curation keeps that image and the 24 closest to it in the grid, nearest first, with the difference shown in the
  window; *Show all* clears it. `GET /projects/{id}/images` takes `similar_to` (and `similar_count`). The FiftyOne
  App gets the similarity index `activelabel_similar` (scikit-learn backend over the saved embeddings, no PyTorch), so
  its *sort by similarity* works.
- **Edit one image in FiftyOne from its window (#706).** Clicking an image in the *Images* gallery shows *Edit in
  FiftyOne*: it sends that image and the App opens straight on it, ready to edit (fewer clicks for the common case).
- **"Enviar ao ActiveLabel" inside the FiftyOne App (#703).** A FiftyOne plugin operator, loaded by the App that
  ActiveLabel starts (for that process only; nothing is written to `~/.fiftyone`), reads the edits of the open
  edit session back and opens the ActiveLabel review. It works only for ActiveLabel datasets, calls only the local
  server recorded in `dataset.info`, and says in the App when that server is not reachable (docs/ANNOTATION.md).
- **Evaluate a saved model in FiftyOne (#611).** *Evaluate* on a model card in *Models* predicts the test part of
  the dataset version the model was trained on (the validation part without a test one) in the global queue and
  lets FiftyOne compare it with the labels (`evaluate_detections` with mAP, or `evaluate_classifications`, under
  the evaluation key `eval_m<N>`, which the App's *Model Evaluation* panel lists). The card shows the main
  metrics, the metrics of each class, the confusion matrix, *See the worst images* (they filter *Images*) and
  *Open in FiftyOne*. API: `GET/POST /api/projects/{id}/models/{n}/evaluation` and `.../evaluation/cancel`
  (docs/TRAINING.md, *Models*). On its own K-fold version a fold model is evaluated only on its fold's validation
  part, and a model trained on every fold only on a test part; public models can be evaluated too. The evaluation
  has a worker of its own, so cancelling it never stops a label check. Deleting a model removes its evaluation
  (entry, FiftyOne fields, evaluation, run and view), and is refused while it is being evaluated. Evaluating
  polygons (with mAP: predicted polygons carry their score) needs `shapely`, now part of the `fiftyone` extra.

### Changed

- **Portuguese texts keep the technical terms in English (#222).** *frame*, *grid*, *batch*, *epoch*, *seed*,
  *fine-tuning*, *dataset* and *download* stay as they are in the English interface, so the same words appear in
  both languages. The Portuguese texts no longer say *quadro* or *época* for them. A test fails when a Portuguese
  text holds a common English word, or an English text a common Portuguese word.

## 0.1.0 - 2026-11-27

The first release.

### Added

- **Uniqueness and regrouping in the Curation step (#667).** *Compute uniqueness* (progress, Cancel, disabled with
  its reason until the similarity map exists) scores the images; the grid sorts by it (most unique or most repeated
  first), keeps only the images below a value to find near-repeated ones, shows the value on the card and in the
  image detail, and a notice says when the scores are outdated. *Regroup* on the map opens a dialog (*Automatic*,
  *Number of groups*, *Groups of any size* with the *Smallest group*) with progress and Cancel; the images HDBSCAN
  leaves without a group are drawn in a neutral colour and have their own *No group* filter. `GET
  /projects/{id}/images` gained `sort`, `unique_below` and `group`, and each scored image has `uniqueness`
  (README, docs/DESIGN.md, docs/GUIA.pt-BR.md).
- Regression projects: the Images screen shows the values of each image and lets you edit one by clicking it (#619).
- **Editing in FiftyOne is one click (#699).** The *FiftyOne* tab has one *Edit in FiftyOne* button that sends the
  images chosen (all, by default; the choice is folded under *Choose images*) and opens the App; *Open in
  FiftyOne (view only)* stays in *Curation* and in a keypoints project. Sending the same images again reuses the
  open session; the session card has one *Review and apply* that reads the changes and shows the difference (applying
  stays a separate step); the App shows only `ground_truth`, keeps the internal fields in a collapsed group, and
  reloads itself after the dataset is refreshed, so F5 is not needed (docs/ANNOTATION.md).
- **Light install.** `pip install activelabel` is the core (projects, images, curation, annotations, tasks,
  videos, CVAT synchronisation, datasets, training and pre-annotation); `pip install "activelabel[fiftyone]"`
  (or `[all]`) adds the FiftyOne App, its annotation tool, the import of CVAT projects and the similarity map
  in the App, which answer HTTP 501 `fiftyone_not_installed` without it. `GET /api/features` tells what is
  installed and `DELETE /api/training/environment` removes the training environment (docs/DEVELOPMENT.md,
  *Light install*).
- **YOLO26 sizes.** The YOLO26 models show their parameters and file size in the catalogue, like YOLO11 and YOLOv8.

- **Projects, images and tasks.** Projects of type classification, detection, segmentation or keypoints;
  images uploaded as files, a folder, a .zip or a video; tasks and jobs inside a project as in CVAT, with
  long videos cut into time-distant segments when needed (docs/TASKS.md, docs/VIDEO.md).
- **Regression projects** (#619). A number per image and target (for example age or a count): targets
  instead of classes, values imported from CSV or JSON and edited in ActiveLabel, shown in FiftyOne as a float
  field per target (view only), split into versions balanced by bins of the values (docs/IMPORT.md,
  docs/ANNOTATION.md, docs/DATASETS.md) and trained with the torchvision and timm networks and a regression
  head, the MSE, MAE or Huber loss and the RMSE, MAE and R² metrics, where the lowest error is the best
  (docs/TRAINING.md). Pre-annotation comes next.
- **YOLO training (Ultralytics).** YOLO26, YOLO11 and YOLOv8 (sizes n to x) detection, segmentation, pose and
  classification models train with their own worker once the AGPL-3.0 licence of Ultralytics is accepted; the acceptance is kept with its date in
  the workspace settings, and nothing is installed or trained before it (docs/TRAINING.md, *Licences*).
- **Import.** Annotation files in COCO, YOLO (also pose), Pascal VOC, CVAT and MOT, class folders as
  classification labels, and whole CVAT projects with their tasks and jobs, with a report of what was
  left out and why (shapes, rotated boxes, videos kept as images); a CVAT project already in ActiveLabel
  or without images cannot be imported again (docs/IMPORT.md).
- **Annotation and review.** Edit sessions in the FiftyOne App, reviewed before they are applied;
  synchronisation with CVAT by project, task or job in the chosen direction, sending only differences,
  following renamed classes, tasks and the project name both ways, the last edit session on each task
  card, reading skeletons as poses, plus a read-only audit of the server's tasks and a guard that refuses a CVAT task outside a project (docs/SYNC.md).
- **Curation.** Brightness, contrast, sharpness, size and near-duplicate checks with adjustable limits,
  reversible exclusion and the same filters in FiftyOne.
- **Dataset versions.** Train/validation/test and K-fold splits that bring rare classes into every part,
  video-aware splits with a safety gap, and warnings for labels left out, empty parts and labels changed
  after a version (docs/DATASETS.md).
- **Training.** A separate training environment installed on demand (CPU, NVIDIA GPU or Apple silicon)
  with pinned, tested package versions; classification (all 80 torchvision networks and 102 timm networks, grouped by architecture), detection, instance, semantic (torchvision and Segmentation Models, smp)
  and keypoint models, and Hugging Face transformers models (SegFormer, DETR, RT-DETR, Mask2Former); grid search and K-fold runs; data augmentation choices; the device (automatic, CPU,
  GPU or Apple MPS), the resize policy, learning rate schedules with warmup, mixed precision and a batch
  that is halved when the GPU runs out of memory; resume of a failed or cancelled run from its checkpoint;
  warnings and failures of a run shown by code in the interface language; metrics such as mAP, OKS mAP,
  mask mAP and PCK (docs/TRAINING.md).
- **Models and pre-annotation.** Saved models with PyTorch and ONNX weights, public pretrained models with
  a class mapping, and pre-annotation of new images for review, also with segmentation models
  (docs/PREANNOTATE.md).
- **Interface.** A step bar grouped in Dados and Modelo, Portuguese and English texts, API errors with
  stable codes that the interface translates, light and dark colours, a phone layout with 44 px touch
  targets, and an activity pill for running jobs (docs/DESIGN.md).
- **Local server guard.** The server answers only calls made to its own address and refuses changes that
  come from another site (403 `host_not_allowed`, `origin_not_allowed`); `ACTIVELABEL_ALLOWED_HOSTS` adds
  names; scripts that send no `Origin` keep working (README).
- **Quality and releases.** Tests that mirror the source tree with coverage of 80% or more; CI on Linux and
  Windows, and on macOS after a merge, from a path with accents and spaces; JavaScript and Playwright tests; a nightly run
  against a real CVAT; a wheel check in a clean environment; one version source (the git tag) and a
  release workflow that creates a draft release (RELEASING.md).
- **Format version of the stored data.** JSON files carry `format_version`; older files are read as they are,
  and a migration at start-up copies the files first, only adds fields and can run again safely
  (docs/DESIGN.md, *Format version*).
- **Editing the labels of one image.** `GET` and `PUT /projects/{id}/images/{image_id}/labels` read and
  replace the labels of an image with a revision check (409 `labels_changed`), the checks of an import
  (400 `labels_invalid`) and new classes added only on request (409 `classes_new`); the edit is sent to CVAT
  at the next comparison and shown in FiftyOne (#588, docs/ANNOTATION.md).
- **A box moved far in FiftyOne is an edit.** Brought-back labels are paired with the project label they
  were written from by the id FiftyOne keeps (`activelabel_label_refs`), so a box or polygon moved far, resized
  or reclassified counts as *edited* in the review and on apply, not as *added* plus *removed* (#588). The
- **Tags in the review.** The summary of a brought-back session shows the tags gained and lost, and the
  images that changed them show a `Tags +n −m` chip (#588).
- **Tags from FiftyOne.** Sample tags and label tags made in the App come back with *Bring annotations
  back*, are counted in the review (`tags: {added, removed}`) and are kept in the project (`tags.json`,
  the labels' `tags`), and written back into FiftyOne (#588). The stored format is now version 2 (new
  optional keys only: nothing is rewritten and older code ignores them).

### Changed

- The segmentation colour is a raspberry rose, clearly apart from the violet of detection; a test keeps every pair of task colours 38 degrees or more apart in hue (#619).
- Regression projects no longer sync with CVAT (it keeps no number per image); in FiftyOne they are view-only, and values are edited in ActiveLabel (#619).
- **Import name.** The name typed in the import form stays only in ActiveLabel: the first comparison no
  longer offers it as a rename of the CVAT project (the link records both names) (#695).
- **Import report.** The report card of an imported project uses the whole width and its summary cells line
  up (label above value, all to the left) (#695).
- **CVAT: project deleted there.** The CVAT tab says what to do there (unlink, or compare again to create the
  project) and no longer links to the deleted project (#695).
- **CVAT: task deleted there.** The review of a task deleted in CVAT names the task next to "Images to remove", and
  the task list stops offering "Open in CVAT" for it right after the comparison (the cached state is dropped).

- **Open in CVAT and in FiftyOne** moved from the project header into the CVAT and FiftyOne tabs of
  Annotations; the menu of each task keeps its own (#602).

### Fixed

- **Regrouping refusals in the person's language (#667).** A refused regrouping has its own code
  (`cluster_method_unknown`, `cluster_groups_range`, `cluster_min_size_small`) with a pt/en text, instead of
  `cluster_invalid` with an English reason; *Compute uniqueness* is a secondary button, so Curation keeps one
  primary action (#340).

- **The steps of the project page keep the same spacing whatever their text.** Each card (data, model) is a grid of three equal columns, so a long summary (for example the annotations count) no longer pushes a step to a second row; the summary wraps inside its own cell (two lines, then an ellipsis, with the full text in a tooltip) and both cards have the same height. Under 900 px the two cards stack, and on a phone the steps stack in one column, with no sideways scroll.
- **The FiftyOne App opens an image ready to edit.** Clicking an image in the App started by ActiveLabel
  opened it in *Explore*, where boxes are only shown (hover shows class and id) and nothing can be dragged;
  editing needed the *Annotate* tab, which the App remembers per dataset and browser, so each new project
  started in *Explore* again. ActiveLabel's App plugin `@activelabel/annotate` now switches the image window
  to *Annotate* for every editable dataset: a click selects a box or polygon, and dragging moves it, its
  corners or its points (docs/ANNOTATION.md, *How to edit in the App*).
- **The App's edit panel shows only the class and the tags.** `confidence`, `index`, `mask_path` and the free
  `attributes` are left out of the label schema of `ground_truth`; their values stay on the labels (#706).
- **Delete several labels at once in the App, and undo it.** A trash button in the image window (*Apagar
  rótulos*) lists the boxes and polygons of the image with tick boxes and deletes the ticked ones; the button
  next to it (*Desfazer a remoção*) puts them back. Outside the image window it works on the labels selected in
  the App (#706).
- **After a deletion the App selects again.** The App kept its drawing tool on after a label was deleted, so the
  next click on the image drew a new box; the ActiveLabel plugin now picks the select tool again after *Delete*,
  *Backspace* or *Delete label* (#706).
- **How to edit is on screen.** The card of an open FiftyOne session says, in one line, how to select, move,
  resize, relabel, delete, undo and draw with the mouse (#706).
- **The Annotate-mode plugin fails quietly.** If a later FiftyOne App lacks the hook it uses, the plugin writes
  one console warning and the App works as usual (images open in *Explore*); ActiveLabel logs a warning when the
  installed FiftyOne is not the version the plugin was checked with (`fiftyone_plugin.VERIFIED_FIFTYONE`, 1.22.1),
  and a test fails until an upgrade is checked again (#706).

- **Class field and IME (#637).** The Enter and comma that confirm a character in an input method (Japanese,
  Chinese, Korean) no longer add a half-typed class.
- **The API refuses what the form could not type (#637).** Creating or changing a project with a class name that has
  a comma (`a,b`) or that is `background` / `__background__` answers HTTP 400 `class_name_has_comma` or
  `class_name_reserved`; a project that already has such a name keeps it.
- **A taken project name stays marked (#637).** In the new-project form the message stays under the name field,
  the field is marked as invalid and focused, until the name is edited; it was only a toast that faded.
- **Repeated class names are no longer dropped silently (#637).** Pasting or typing a name already in the list
  (in any case) leaves it out and a note under the field says which names were not added; the example text
  of the field hides once there is a chip.
- **The report of an annotation check (#651).** The report kept for a reload now lives beside the staging folder
  (`staging/<token>.report.json`), so a file sent with that name, in any folder, is no longer lost or taken for
  the report.
- **A pending report tells whether the project has annotations now (#651).** `GET /annotations/pending` reads
  `has_annotations` again instead of returning the value of the moment of the check.
- **A README sent with the images is not taken for annotations (#651).** In the images step, a `.txt` counts as
  an annotation file only when it has YOLO lines, and README, LICENSE and similar files never do, so the
  "looks like annotations" notice no longer appears for them.
- **Sending a project to FiftyOne.** The progress bar of *Open in FiftyOne* and *Edit in FiftyOne* now advances
  (images written to the dataset, then the App; the activity pill also names the stage), and the App really
  opens: the tab is opened at the click and taken to the App when the job ends, instead of a window opened
  after the wait, which browsers block (and the old "blocked" notice appeared even when the tab had opened).
  Sending images to an edit session opens the App too. If the browser gives no tab, the address stays on
  screen as a link; if the job fails, the reason is shown. The first port of the App can be set with
  `ACTIVELABEL_FIFTYONE_PORT` (default 5161).

### Removed

- **Label Studio support.** Importing a project from Label Studio, its synchronisation, its edit sessions
  and reading its JSON export are gone. A workspace made before keeps its data: an old link, an
  imported-from record or a session of that tool is shown as belonging to a **discontinued tool**
  ("Linked to a discontinued tool", "Imported from a discontinued tool"); a link can only be **unlinked**
  and a session can only be **closed**, which changes nothing in that tool.
- **CVAT edit sessions.** Review in CVAT goes only through the synchronisation of the linked project
  (docs/SYNC.md); the *FiftyOne* tab keeps the edit sessions (docs/ANNOTATION.md). Old CVAT sessions can
  only be closed.
