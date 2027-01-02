# ActiveLabel — dataset versions (split)

Step **4 · Data split** (*Divisão dos dados*) of a project. A *dataset version* is a frozen choice of images and labels split
into train / validation / test (or K folds plus a test part). Every training (step 5, docs/TRAINING.md) points to
one version, so it is always known exactly which images and labels it used.

## Creating a version

The person chooses:

| Option | Default | Meaning |
| --- | --- | --- |
| Tasks | all | which tasks of the project go in (active images only) |
| Split | train 70 / val 20 / test 10 | percentages of images, summing to 100; val or test may be 0 |
| K-fold | off | instead of one train/val split: K folds (2–10) of the non-test part; the test part stays apart (its percentage is the only one asked; the rest is shared by the folds). K cannot be larger than the number of groups the folds can hold: the preview says the largest K the data allow (`max_kfold`) and the form limits the field to it |
| Background images | off | include active images without annotations (negatives for detection / segmentation); classification never has them |
| Videos | auto | `auto`: videos stay whole when there are enough of them for the proportions and for every class; otherwise the videos that block it are cut into spaced segments (see below); `whole`: a video always stays in one part |
| Safety gap | on, 0.5 s | `gap_seconds` (0 to 3600): the least gap around the val/test segments of a cut video; it grows per video (see below); 0 keeps every frame. In the form it is a switch (on by default) with a field for the seconds; off sends 0 |
| Groups | only videos and near duplicates | `group_by`: `none`, `task` (the images of one task stay in one part) or `cluster` (the images of one group of the similarity map stay in one part); see *Group split* |
| Spread the map groups | off | `balance_map`: every group of the similarity map is balanced across the parts like a class (not with `group_by: cluster`) |
| Seed | 42 | a whole number from 0 to 4294967295; the same options and seed always give the same split |
| Note | — | free text kept with the version |

Before creating, a **preview** shows per part: images, background images, objects per class, and
warnings. Nothing is saved until the person confirms.

## Rules of the split

- **Groups stay together** (no leakage): frames of the same video (`ImageRecord.video`) and images
  that curation found to be near duplicates (`duplicate_of` in `curation.json`, linked transitively: it lists the whole group, also the chained images
  that curation does not flag; FiftyOne's `duplicate_of` field and *near duplicates* view show only the flagged
  ones, #910)
  form one group, and a group goes whole to one part. Without curation analysis the near-duplicate
  rule cannot apply: the preview says so.
- **Videos: whole when possible, spaced segments otherwise** (`videos: "auto"`, the default). The
  split is first tried with every video whole. It is tried again with some videos cut when a requested
  part (val/test, or a fold) ends up empty or with less than half of its share (the videos bigger than
  the smallest such target are cut), or when a class is missing from a requested part (the videos
  holding such a class are cut); the cut split is kept only if it is better: first no part too small,
  then fewer (part, class) pairs missing. So with many videos they stay whole, with one or two videos
  (or a class found in too few videos) those videos are cut, and short clips that are not needed stay
  whole. Videos with fewer than 4 frames never cut. A cut video is split into **contiguous segments**
  in frame order (`ImageRecord.frame`, then `time`): about `classes / smallest share` segments (so the
  smallest part can hold one segment per class of the video), at least 10 and at most 20, of 2 to 30
  frames. For every cut video, each part other than train gets its share of the video's segments (no
  more than it still needs); slot *k* of *q* aims at the centre of the *k*-th of *q* equal cells of
  the timeline (beginning, middle and end, never one contiguous end). A segment holding the last frames
  of a class train lacks is never taken; a segment holding a class a part still lacks is preferred over
  the aimed position; then segments not next to one already taken. Each chosen segment's part follows
  the class stratification, never the part of a neighbour. If a part still lacks a class that at least
  as many segments as parts hold, it gets one more segment with that class (its share of the video
  grows a little). Train gets the rest. With K-fold all segments are shared among the folds (and test),
  neighbouring segments going to different parts. Near-duplicate links between frames of the *same*
  cut video are ignored for grouping (they size the gap instead); links to other videos or images still
  group. `videos: "whole"` never cuts.
- **Safety gap**: for a cut video, train frames (with K-fold: fold frames) within the video's gap of a
  frame of a val/test (with K-fold: test) segment are left out of the version, and so are val frames
  within the gap of a test segment. The gap of each cut video (`videos[].gap_seconds`) is the largest
  of: `gap_seconds`; one frame interval (median time between consecutive frames, so a sparse video
  still loses its direct neighbours); the longest time between two frames of the video that curation
  found to be near duplicates; but no more than a tenth of the video's duration (unless `gap_seconds`
  asks for more). Then, for every video, the gap shrinks a frame interval at a time (never below one)
  until it leaves out at most a tenth of the video's frames, so a short clip cut into many segments
  keeps the split asked for. `gap_seconds: 0` turns the gap off. Time is `ImageRecord.time`, or `frame / fps`; if
  a frame of the video has neither, its gap is one frame in frame order (the frames directly next to a
  protected segment are left out; `gap_seconds` stays 0). The distance is inclusive. Between folds
  there is no gap. Left-out frames are counted per video and in `stats.gap`.
- **Residual leakage**: segments of one video are in training and in validation/test even with the
  gap: the scene, the objects and the light are the same, so the scores measure frames of videos the
  model has seen, not new videos, and tend to be optimistic. Whenever a video is cut the warning
  `video_parts_shared` says so ("Scores may be optimistic: parts of the same video are in training and in validation/test"). To measure
  generalisation to new videos, record more videos and use `videos: "whole"`.
- **Stratified by class**: groups are assigned one by one, rarest classes first. A group goes first
  to a part that has none of its rarest class yet, so a class with at least as many groups as parts is
  in every part (3 images of a class give 1/1/1 with 70/20/10, not 2/1/0: its share then differs from
  the requested one); then to the part that is
  furthest below its target for that class (iterative stratification for multi-label data), then to
  the part furthest below its image target; ties are broken with the seeded random generator.
  Everything is deterministic for the same options and seed.
  Classification uses the image class; detection/segmentation/keypoints the classes of its objects.
- **Regression projects** (#619) are stratified by **bins** of the values instead of classes: the values of the
  first target (the first of the project's targets that has values) are cut into up to 5 quantile bins (about
  as many values in each, and at least 10: a few images make fewer bins, so tiny bins do not pull the parts away
  from the proportions asked for; equal values share a bin, so fewer bins when there are fewer distinct values),
  and the
  bins are spread over the parts like classes, so every part gets low, middle and high values. K-fold works the
  same way. Only images with values are split (there is no background), and an image keeps the first value of
  each target.
- **Information** `video_split` (not a problem): a video that was cut and whose segments went to two or
  more parts is reported with its name, the number of segments, the parts that use spread segments and the
  frames left out as a gap. It is shown in a neutral style, not as a warning.
- **Warnings** (never errors), each with a `code`:
  - `class_missing`: a class absent from a part that should have images (`part`, `class`, plus `available`:
    how many images of the whole split have the class, and `avoidable`: whether that is at least the number of
    parts asked to have images, so the class could have been in every part);
  - `video_parts_shared`: some videos were cut, their segments are on both sides (`videos`: how many);
  - `few_images`: a part with very few images (fewer than 5);
  - `ratio_drift`: a part whose real share is more than 5 percentage points from the requested one
    (`expected`, `actual`, in %);
  - `group_too_big`: a group larger than a part's target when the part's share is also more than 5 points off
    (it only matters when it moved the proportions); `cause` says why the
    group is big: `video` (frames of one video that stay whole) or `duplicates` (near-identical images
    kept together), and the interface words the warning accordingly ("Whole videos stay together: the
    real split is ..." or "Near-identical images stay together: the real split is ...");
  - `labels_without_geometry`, `keypoints_count_mismatch` and `multiple_classes`: labels left out of the
    version, see *Labels that are left out*;
  - `no_curation`: curation was not analysed, so the near-duplicate rule could not apply;
  - `classes_unused`: classes of the project that no chosen image has (`classes`): the model cannot learn them;
    in a regression project, targets without any value;
  - `target_constant` (regression): every value of a target is the same (`target`, `value`): a model cannot
    learn anything from it;
  - `video_split`: information, not a problem (see above).
- Excluded images and images of tasks not chosen never enter.
- **Pre-annotations are ignored**: labels with a `score` (made by a model, docs/PREANNOTATE.md) are
  not copied into a version, so an image that only has pre-annotations counts as having no labels
  until a person reviews it.
- **Labels that are left out.** The version keeps, in its label copy, only labels a model of the project's
  type can use (the same check as the import of annotation files): labels **without the shape of the
  type** (a box project does not take a label with no box, a segmentation project one with no polygon, and
  so on) are left out and counted (`labels_without_geometry`); in a keypoints project the labels whose
  number of points differs from the most common one (`expected`) are left out
  (`keypoints_count_mismatch`); in a classification project an image with more than one class keeps only
  the first (`multiple_classes`). Each warning carries `count` and up to five `examples` (image ids). If
  nothing is usable at all the preview and the creation answer 400 `no_usable_labels`.
- **A version that cannot train is refused.** A hold-out split whose training part or whose validation
  part (when it was asked to have images) ended up empty, because there are too few images or groups of
  images for the proportions, is refused with **409 `dataset_part_empty`** (`params.parts`); send
  `allow_empty: true` with the options to save it anyway. A training percentage of 0 is a 400
  (`split_train_empty`). A version with validation at 0 can still be created on purpose, but a training
  run on it fails ("make a version with validation"); with K-fold, each fold is a validation part. An empty
  test part or fold is not refused and is listed in the preview (`empty_parts`).

Known limitation: with K-fold on split videos, the safety gap only protects the test part. Frames of
neighbouring segments can land in different folds, and no frames are left out between folds.

## Group split

Frames of a video and near duplicates always stay together (above). Two more ways of keeping images together
(`group_by`, #609) let validation and test measure images unlike the ones the model trained on:

- `task`: the images of one task form one group (an image in two tasks joins them);
- `cluster`: the images of one group of the similarity map (Curation) form one group. The frames of a video all
  take the group of most of its frames, so a video never glues map groups together; an image that is not on the
  map, or that HDBSCAN left out of every group, follows no group (warning `map_incomplete`, with `images`).

The groups are placed by the same stratification as the others, so the classes stay as balanced as whole groups
allow, with train/val/test and with K-fold. With a group mode videos are never cut (a task or a map group holds
whole videos) and the `videos` option has no effect. A split that cannot give every requested part a group is
refused with `split_too_few_groups` (`params.groups`, `params.parts`); with K-fold, fewer groups than folds is
`kfold_too_few_groups`, as before. When whole groups move the proportions, the drift warning says why
(`group_too_big` with `cause: "task"` or `"cluster"`).

`balance_map: true` does the opposite with the map: each map group (a kind of scene) is added to what the split
balances, so every part gets its share of it, like a class. Both map options need a similarity map
(`split_no_map` otherwise); the preview gives the number of map groups (`map_groups`, 0 without a map) and the
form disables the map options when there is none. Keeping map groups together and spreading them at once is
refused (`balance_map_with_cluster`).

## Leaks between the parts

Every preview and every version carries a **leak report** (`leaks`, #609): the near-identical images that sit in
different parts (or folds), which make the metrics optimistic. It uses what Curation already knows, with its
thresholds, so "near-identical" means the same as a near duplicate of the curation
(`activelabel/curation/leaks.py`):

- `exact`: the same file content (SHA-256 of the files; only files of the same size are read). Ids of images are
  content hashes, but identical video frames are stored apart, so this still finds repeated frames;
- `phash`: perceptual hashes within `phash_distance` bits (images measured by Curation);
- `map`: embeddings of the similarity map within `embedding_distance` (cosine), each image against its nearest
  neighbours in the other parts. This is the idea of FiftyOne's `compute_leaky_splits`, run on the saved
  embeddings, so the preview needs neither FiftyOne nor its database and recomputes in a moment on every change.

Because near duplicates stay together, pairs come from frames of a cut video that outlive the safety gap, from
images added after Curation ran, or from a project never analysed. The report:

```json
{"checked": ["exact", "phash", "map"], "unchecked": {"phash": 0, "map": 12},
 "thresholds": {"phash_distance": 6, "embedding_distance": 0.02},
 "pairs": 3, "images": 5, "by_kind": {"exact": 0, "phash": 2, "map": 1},
 "by_parts": [{"parts": ["train", "val"], "pairs": 3}],
 "examples": [{"a": "<id>", "b": "<id>", "parts": ["train", "val"], "kind": "phash", "distance": 2,
               "video": true}]}
```

`checked` lists the ways that ran (`exact` always; `phash` when some image was measured; `map` when there is a
map and `embedding_distance` is above 0), `unchecked` how many images each of the other two could not compare.
A pair found several ways is counted once, with the strongest kind (`exact`, then `phash`, then `map`).
`examples` keeps up to 100 pairs (exact ones first, then by distance); `video` is true for two frames of the
same video. Parts are `train`, `val`, `test` and `fold<N>` (0-based). When there are pairs, the warning
`split_leaks` (`pairs`, `images`) is added too.

The preview and the card of a version show the report as an alert with the pairs per pair of parts and
**See the pairs** (*Ver os pares*), a dialog with each pair side by side (thumbnails, part, how it was found and
the distance). With no pair the preview says so and lists what was compared (with a hint to run Curation or
compute the map when a way could not run); the card then has a *no leakage* badge. Versions made before the
check have `leaks: null`.

## Reading the preview

The class table of the preview has one row per class (*Images per class* in classification, *Objects per class*
otherwise) and one column per part or fold. The rarest classes come first: a class missing from a part that
has images goes before all the others, then classes by total count (smallest first), so the classes at risk
are never hidden behind *Show all classes* (the table shows 8 rows until it is opened). Each cell gives the
count and, small beside it, the share of that class that sits in the part (the cells of a row add up to
about 100 %); a 0 in a part that has images is marked with a warning icon and a hidden text for screen readers
("class missing from this part"), not only with a colour. A part that has no images at all is said once as
*{part} ended up with no images* instead of one "class missing" per class.

A "class missing" warning also says how many images have the class and whether it could have been in every
part: *Only N images have it, but it could be in every part: try another seed or other proportions* when
`avoidable` is true, *Only N images have it: it cannot be in every part* when it is false (`available` is
below the number of parts asked to have images). When several classes miss from the same part they are listed
in one warning, with a summary for the group. The drift warnings (`ratio_drift` and `group_too_big`) are shown
as one line with the real split, for example 64/27/9.

## Safety gap switch

In the new-version form (under *Advanced*), dropping the frames at the border between parts of the same video
is a switch, on by default (recommended: **Descartar frames na fronteira entre partes do mesmo vídeo**), with
a field for the minimum seconds (the gap grows by itself to the frame interval and to the reach of the video's
near-duplicates). With the switch on, the field must be more than 0 and at most 3600. Off sends
`gap_seconds: 0` (no frame is dropped) and the form warns that validation and test may then contain frames
almost identical to training ones, so the metrics will be optimistic. *New version from this one* restores the
switch from the version's options (0 = off).

When parts of a cut video share training and validation/test, the warning `video_parts_shared` ("scores may be
optimistic: parts of the same video are in training and in validation/test", in Portuguese *Métricas podem ser
otimistas...*) is shown prominently
(an alert on the preview and on the version card, not among the small badges), and the preview's video line
says the gap used (`videos[].gap_seconds`, *Gap used: N s*).

## Storage

`<project>/datasets/v<N>.json` (N = 1, 2, …, never reused), immutable once written:

```json
{"version": 3, "created": "<iso>", "note": "…", "type": "detection", "classes": ["car", "person"],
 "options": {"tasks": [1, 2], "split": {"train": 70, "val": 20, "test": 10}, "kfold": null,
             "background": false, "seed": 42, "videos": "auto", "gap_seconds": 0.5,
             "group_by": "none", "balance_map": false},
 "parts": {"train": ["<image id>", …], "val": […], "test": […]},
 "folds": null,
 "labels": {"<image id>": [<label>, …]},
 "stats": {"train": {"images": 140, "background": 0, "objects": {"car": 300, "person": 120}}, …},
 "warnings": [{"code": "class_missing", "part": "test", "class": "bike"},
              {"code": "video_split", "video": "<id>", "name": "clip.mp4", "segments": 10,
               "parts": ["val", "test"], "gap": 6}],
 "videos": [{"video": "<id>", "name": "clip.mp4", "frames": 50, "split": true, "gap": 6, "gap_seconds": 0.5,
             "segments": [{"part": "train", "first_frame": 0, "last_frame": 4},
                          {"part": "val", "first_frame": 5, "last_frame": 9}, …]}],
 "leaks": {"checked": ["exact", "phash"], "pairs": 0, …},
 "fingerprint": "<sha256 of the parts, folds and labels>"}
```

With K-fold, `parts` has only `test`, and `folds` is a list of K lists of image ids (fold *i* is the
validation part of run *i*; the other folds are its training part). Its `stats` is `{test, folds: [...]}`
(one entry per fold, as for a part), plus `gap` (frames left out) when a video was split.

`labels` is a copy of the annotations at creation time: editing annotations later does not change a
version. The images themselves are not copied (they never change; an image deleted from the project
makes the version *incomplete*, shown on its card).

### Images or labels changed after a version

A version keeps its images and labels on purpose, so training stays reproducible. To make sure nobody trains on
an old state without knowing, the summary of every version carries
`stale: {changed_images, added, removed, excluded, restored, outside}`: the usable human labels of the version's images
today, compared per image (by hash) with the copy in the version, and the images left out or put back since.
`changed_images` counts images whose labels differ, `added` images that had none and have some now, `removed`
images that had some and have none, `excluded` images of the version that are excluded now, and `restored`
images that were excluded when the version was made (kept in `excluded_at_creation`) and are active now, and `outside`
active images with usable labels that the version does not have (imported later, or left out for having no labels and annotated since). An
image deleted from the project is not counted here: it makes the version *incomplete*. Predictions (labels
with a score) do not count. All zeros means the version is current. The result is cached per version and
recomputed only when `annotations.json` or the image list (`images.json`) changes.

The version card shows a warning (icon and text, not only colour) with the number of images (the sum of the
five counts): *Images or labels changed after this version (N images) — create a new version to train with them*
(*Imagens ou rótulos mudaram depois desta versão...*), and a *New version from this one* button that opens the
new-version form with this version's options (tasks, split or K-fold, background, seed, videos mode and gap).
The *New run* dialog shows a similar warning under the version chosen ("training uses the old labels"). Neither
blocks training. A version that was just created has all zeros.

## HTTP API

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/projects/{id}/datasets?limit=&offset=` | | `{versions: [summary], total}` (newest first; without `limit` every version; `limit` is 1 to 200) |
| POST | `/api/projects/{id}/datasets/group-csv` | `{text}` | `{token, images}`: the CSV of groups read once; the options then send `group_csv_upload: token` (400 `group_csv_expired` once the server no longer has it), or `group_csv_version: n` to keep the groups of version n |
| POST | `/api/projects/{id}/datasets/preview` | options | `{type, options, sizes, stats, warnings, duplicates_analysed, videos, empty_parts, groups, max_kfold, leaks, map_groups}` (nothing saved); `empty_parts`: parts asked to have images that have none (`train`, `val`, `test`, or `fold`); `max_kfold`: the largest K the images allow (at most 10; below 2 K-fold is not possible) |
| POST | `/api/projects/{id}/datasets` | options + `note` + `allow_empty` (default false) | the new version (summary); 409 `dataset_part_empty` when the training or validation part would be empty |
| GET | `/api/projects/{id}/datasets/{n}` | | the version without the label copy |
| GET | `/api/projects/{id}/datasets/{n}/runs` | | `{active: {runs, count}, finished: {runs, count}}`: the training runs that use the version (the first five numbers and the count) |
| DELETE | `/api/projects/{id}/datasets/{n}` | `{confirm: true, confirm_runs?}` | `{deleted: true}`; 400 `confirm_required` without `confirm`; 409 `dataset_in_use` while a queued or running training run uses the version (cancel it first); 409 `dataset_used_by_runs` (with `params.runs`) when finished runs used it, because they could not be repeated afterwards (saved models keep working): send `confirm_runs: true` to delete anyway |
| POST | `/api/projects/{id}/datasets/{n}/export` | `{format, images}`: `format` (`yolo` or `coco`), `images` (default `true`) | the job (kind `dataset_export`) that writes the zip (see *Export*); 400 with the codes of *Errors* before any job starts |
| GET | `/api/projects/{id}/datasets/{n}/export/{job}` | - | the zip of a finished export job; 409 `export_not_ready` before, 404 `export_gone` once removed, 404 `export_not_found` for another job |
| GET | `/api/projects/{id}/datasets/{n}/export/check?format=yolo` | same query | `{format, type, images, groups, size_bytes}`: what the zip would hold, with the same refusals; nothing is written |
| GET | `/api/projects/{id}/images?dataset=n&part=train` | | images of a part (also `fold=i`) |

Summary: `{version, created, note, type, classes, options, sizes: {train, val, test} or {test, folds: [...]},
stats, warnings, videos, leaks, incomplete, stale}`; its `options` count the images of a CSV of groups
(`group_csv_images`) instead of listing them. Options accepted:
`tasks, split, kfold, background, seed, videos, gap_seconds, group_by, balance_map` (plus `note` on create). Segments of a
folded version carry `{"part": "fold", "fold": n}`.

## Export (YOLO, COCO, CSV, MOT, CVAT for video)

A version can be taken to other tools as a zip: the images and the labels of the version (the label copy it
froze, so pre-annotations are not in it), split as the version is. The version card has *Exportar versão* (*Export version*)
with one button per format. The server checks the version first and says why it cannot be exported (for
example `export_images_missing` when images of the version left the project); otherwise an export job starts. It
shows the images written in the activity panel and can be cancelled; when it ends, the browser downloads
`<project>-v<N>-<format>.zip`. The zip is written in `<workspace>/tmp/exports` and stays downloadable for a few
hours (it is removed when a later export starts, and when the server starts); a failed or cancelled export leaves
nothing there. `images=false` leaves the image files out (labels only).

Each part is a *group* (`train`, `val`, `test`; the empty ones are left out). A K-fold version has a group per
fold (`fold_1`...) and `test`.

| Task | YOLO | COCO |
| --- | --- | --- |
| Detection | `images/<group>/`, `labels/<group>/<image>.txt` (`class cx cy w h`), `data.yaml` | `images/<group>/`, `annotations/instances_<group>.json` (boxes in pixels) |
| Segmentation | the same, one line per polygon ring (`class x1 y1 x2 y2 ...`) | the same, with `segmentation` and `area` |
| Keypoints | the same, `class cx cy w h x y v ...`, `kpt_shape: [n, 3]` and, when the pairs are defined, `flip_idx` | the same, with `keypoints` (x, y, v in pixels) and the `skeleton` (1-based) |
| Classification | `<group>/<class>/<image>`, the folders YOLO classification reads | refused (`export_coco_classification`) |
| Regression | refused (`export_regression`) | refused (`export_regression`) |

- **K-fold in YOLO**: one `data_fold_<n>.yaml` per fold: fold *n* is the validation part, the other folds are
  training (a list of folders) and `test` is the test part. The images are written once.
- **Names**: an image keeps the name it was uploaded with (sub-folders included, accents and spaces too); a
  character that Windows refuses (`< > : " \ | ? *`) becomes `_`, `..` parts are dropped, and two images that
  would share a name (ignoring case and extension) in one folder get the first characters of their id added.
  Classes become folder names the same way in classification, so a class called `a/b` is the folder `a_b`.
- **What is not kept**: score, track (kept by MOT and CVAT for video), tags and the model of a label. A segmentation object with several
  rings stays one YOLO object: its rings are joined into one polygon by a zero-width cut between their closest
  points, as Ultralytics does when it converts COCO (importing it again gives one object with that polygon). YOLO classification has no
  class list: the classes are the folders. A pose export uses the keypoint schema frozen in the version
  (docs/DESIGN.md): the COCO categories carry its point names and skeleton, and a YOLO `data.yaml` its `flip_idx`
  (the left/right pairs; omitted while they are undefined). A version made before the schema, or one whose schema
  names another number of points than the labels have, is exported as before: points named `kp1`..., no skeleton,
  no `flip_idx`.
- **Round trip**: importing the labels of the zip back (docs/IMPORT.md) gives the same annotations (coordinates
  to six decimals), per task and format; the tests do it.
- **Tracks of a video** (detection): `mot` and `cvat_video` write one folder per video whose frames are in the
  version, with every such frame in the order of the video and the track of each box; the parts do not apply.
  MOT is `<video>/img1/000121.jpg...`, `<video>/gt/gt.txt` (`frame,id,left,top,width,height,conf,class,visibility`,
  `id` -1 for a box without a track, `conf` 1 for every box: MOT cannot mark a box filled by interpolation and
  reads `conf` 0 as an ignored region), `<video>/gt/labels.txt` and
  `<video>/seqinfo.ini`; CVAT for video 1.1 is `<video>/annotations.xml` (one `<track>` per track, a box without a
  track in the `<image>` of its frame; a track ends with `outside="1"` on the next frame of the video in the
  project, a frame the version left out included, and starts again with a keyframe) and
  `<video>/images/frame_000120.jpg...`. The frames keep their number in
  the video (MOT from 1), so importing the files into a video task of the same video (docs/IMPORT.md) gives the
  same frames, boxes and tracks. Refused: `export_tracks_detection` (another task), `export_no_video` (no frame
  of a video in the version).
- Refused (400): `export_format_invalid`, `export_regression`, `export_coco_classification`, `export_empty` (the
  version has no images) and `export_images_missing` (`params.count`: images of the version that were deleted
  from the project, for the image files to go in the zip).

## Errors

Split options are checked with a code the interface translates (400): `not_whole_number` (a decimal or a
boolean where a whole number is needed), `split_percentage_range` (outside 0–100), `split_sum` (without
K-fold the parts must add up to 100), `split_incomplete` (some parts given, others left out so the total is
not 100; `params.parts` names the missing ones), `split_unknown_part`, `split_train_empty`, `kfold_range`
(K outside 2–10), `kfold_test_too_big` (test above 90 % with K-fold, the same limit as the interface), `kfold_too_few_groups` (fewer groups of
images than folds), `seed_range` (outside 0–4294967295), `background_not_bool`, `videos_mode`,
`gap_not_number`, `gap_range` (outside 0–3600 s), `group_by_mode`, `balance_map_not_bool`,
`balance_map_with_cluster`, `split_no_map`, `split_too_few_groups` (see *Group split*), `tasks_not_list`, `task_not_found`, `nothing_to_split`,
`no_usable_labels`, `note_too_long`; when reading a version's images: `part_unknown`, `fold_required`,
`fold_not_found`, `version_has_no_folds`; when exporting: `export_format_invalid`, `export_regression`,
`export_coco_classification`, `export_tracks_detection`, `export_no_video`, `export_empty`, `export_images_missing`
(`params.count`). Every answer has `{detail, code, params}`. 404 `dataset_not_found`;
409 `dataset_part_empty`, `dataset_in_use` and `dataset_used_by_runs` are described above.

## Interface

Step 4 shows the versions as cards (number, date, project type, note, the requested split such as
"Requested: 70 / 20 / 10 %" or "5 folds + test", the parts as a bar with the real sizes, warnings). The
warnings of a card are **grouped** under one line such as "5 warnings: missing classes (2) · balance (1) · few
images (1) · labels (1)" (groups: missing classes, balance, few images, labels, other), that opens the
list; the badges name the cause (for example "{n} labels without shape", "{n} images with several
classes", "{n} labels with another number of points", "Real split 64/27/9"). `video_parts_shared`, the stale
warning and an *Incomplete* badge (some image of the version was deleted from the project) are shown apart
from the badges.

Each card has buttons to see the images of each part in the image grid (as a filter), *Train with this version*
(*Treinar com esta versão*), which opens the *New run* dialog with the version chosen (it is disabled for an
incomplete version and for one whose training part has no images, with the reason written on the card), and a
delete button. Below them, *Export version* (*Exportar versão*) has a button per format the version's task can have (YOLO and COCO;
only YOLO for classification; none for regression), see *Export*.

The *New version* form has: tasks, split percentages as number inputs (no sliders; editing one adjusts the
others so the total stays 100) or K-fold with its test percentage, a background switch (not offered for
classification), *Groups* (*Grupos*: what stays in the same part, and the switch that spreads the map
groups over the parts), a note (up to 1000 characters), and under *Advanced*: seed, videos mode (**Dividir em trechos distantes quando
necessário**, "cut into distant segments when needed" = `auto`; **Manter sempre inteiros**, "always keep whole" =
`whole`) and the safety gap. The *New training* dialog shows next to each version the split it really got (for example 60/28/12 %), which can differ from what was asked when groups of images stay together. The live preview below it
shows the part bar, the class table, the warnings and the `video_split` information in a neutral style (a small
neutral badge "video in N segments" on the version card). A form that cannot be sent says why (no task chosen,
a percentage that is not a whole number from 0 to 100 (70.5 is refused, not cut to 70), a total different from 100, a seed that is not a whole number from 0 to 4294967295, a gap of 0 with the
switch on, K above the largest the data allow).

When a hold-out version would have no training or no validation images, the preview says so and offers a
checkbox, *Create it anyway (this version cannot be used to train)*, which sends `allow_empty: true`.

Deleting a version asks for confirmation. When training runs that have not finished use it, the server refuses
(`dataset_in_use`) and the interface shows its text; when finished runs used it, the interface asks again
(*Delete version vN anyway?*, naming the runs, "Saved models keep working") and only then deletes it.

Deleting a task whose images a version holds is refused until the versions are deleted too (see docs/TASKS.md);
deleting single images from the *Images* step still leaves the version with those images missing, which the
version shows as removed images.

A version holds only image ids and a copy of the labels in the internal format. It is not converted to
any model format: the training runner writes a `spec.json` (image paths and targets) for the worker,
which builds the model's targets in memory (docs/TRAINING.md).
