# ActiveLabel — pre-annotation with a model

The loop that improves a model with new data: a saved model (step 6) suggests labels for new images,
a person reviews them in CVAT or FiftyOne, the reviewed images go into a new version of the data split
and a new training. In a regression project the model suggests the **values** of the images, reviewed on the
Images screen ([Regression: predicted values](#regression-predicted-values)).

The label check of the curation (possible label errors and hard images, README) reuses this prediction worker on
the images that have labels, with the raw outputs (`logits`) for a classification model.

Everything happens in one place: **Annotations → Pre-annotate** (*Anotações → Pré-anotar*), in the order
of the work. The model must
be one of the project's models (step 6, docs/TRAINING.md): a training saved as a model, a
[public pretrained model](#public-models) added without any local training, or [your own model](#your-own-model)
trained elsewhere and checked here.

1. **Pre-annotate with a model** (*Pré-anotar com um modelo*): model (the current one by default; only the
   models that can pre-annotate this project are listed, and a model saved with an architecture this version no
   longer offers is shown disabled as *unavailable*; each entry is short, `m1 (Current) · name`, and the result of the
   chosen model, such as its mAP50-95, is said in a line under the list), task (*All tasks* by default when the project has several, the only task otherwise; the images selected in the
   gallery are one more choice of this list), which images (*Not annotated* or *Not reviewed*, that is, pre-annotated and not reviewed;
   each with its count, and a choice with no image is disabled) and the device; one button, which says how many
   images it will pre-annotate. Above the button, one folded line, *Pre-annotation settings* (*Ajustes da
   pré-anotação*), says what differs from the defaults (for example `2 of 6 classes · NMS IoU 0.6 · +1`, marked
   *changed*) or `default`; opened, it shows the classes and the parameters (see *Settings* below). A run that is queued or running (the first run of a public model says while it downloads its weights) is shown
   on the same screen with its progress and a stop button. When it ends with nothing written because the model
   was never sure enough, the screen says so and suggests a lower confidence.
   If the project has no model at all, the tab says *To pre-annotate, save a trained model or add a public model
   in Models* with a button to the Models step; when the catalogue has no public model for the project type, it
   says to train a model and save it, with a button to Training (as the Models step does). If it has models but none can pre-annotate this project (they
   make another kind of label, or are YOLO models, which are not supported yet), the tab says that it needs a
   model that makes the same kind of label as the project.
2. **To review** (*Para revisar*): per task, how many images have pre-annotations that nobody reviewed
   yet, with *Review in CVAT* (opens the CVAT tab with that task chosen), *Review in FiftyOne* (opens
   the FiftyOne tab with "Pre-annotated, not reviewed" chosen) and *Accept as they are*
   (*Aceitar como estão*).
3. **History** (*Histórico*): every run with model, task, the settings it used (one line), result and
   *Repeat with these settings* (fills the form with that run's model, task, images and settings; it does not
   start by itself).

## Rules

- A pre-annotation is a label with a `score` (the model's confidence) and the `model` that made it
  (`m1`…). A predicted regression value has no confidence: it is a value with only its `model`
  ([below](#regression-predicted-values)).
- It **never replaces a label made by a person**. *Not annotated* fills only images that are not annotated (an image reviewed as having no objects is annotated);
  *Pre-annotated, not reviewed* redoes only images whose labels are all pre-annotations (for example with a better
  model). An image a person labelled while the run was going is left as it is.
- It **never trains a model by accident**: a dataset version ignores pre-annotations (labels with a score or a
  model), so an image with only pre-annotations counts as unlabelled until it is reviewed.
- **Reviewed** means: the labels came back from CVAT (sync) or were accepted in FiftyOne (edit session, see
  below), or the person chose *Accept as they are* (labels kept, score and model removed). Sync compares labels by
  class and geometry only, so accepting does not send anything to CVAT by itself.
- In FiftyOne the pre-annotations are in their own field, `predictions`, next to the reviewed labels in
  `ground_truth` (#701): the App draws them in another colour with their confidence (`confidence`; the model
  in `activelabel_model`), to filter the doubtful ones first. They are edited with the mouse like any label,
  and *Aceitar pré-anotações* moves them to `ground_truth` (the selected ones, those of the image or of the
  whole view, from a minimum confidence), with an undo in the App. Brought back to the project, the ones in
  `ground_truth` are reviewed and the ones left in `predictions` stay pre-annotations; the review counts the
  accepted ones. See [ANNOTATION.md](ANNOTATION.md#pre-annotations-in-the-app-701).
- **Reviewed** in FiftyOne therefore means accepted (or drawn) in `ground_truth`, not merely touched: an
  edited pre-annotation left in `predictions` is still a pre-annotation.

## Settings

**Classes.** By default a run writes every class of the model that the project has. The settings list them (a
trained model: the project's classes at its training; a public model: the project classes its categories are
mapped to) with *All*, *None* and *Invert* and a count (`3 of 80 used`); up to 12 classes are chips, more get a
search and a list (at most 100 at a time, the chosen ones first). Classes the project no longer has are listed
apart and cannot be chosen. With no class chosen the screen says so and the start button is disabled. A class
that was not chosen is never written: the model process drops it (like a category the project does not use) and
ActiveLabel drops it again when writing (`counts.dropped_unchosen`). For classification, an image whose most
likely class was not chosen stays without a label (the second class is never written in its place).

**Parameters.** Each kind of model describes its own (the API sends them with each model: name, type, default,
range, step and `basic` or `advanced`); a parameter that does not apply to the model is not shown. The basic ones
are shown first, the others under *More settings*. Each field shows its default, is marked when changed and has
*Restore*; *Restore defaults* clears them all. A value out of range opens the settings, says *Use a value between
X and Y* and disables the start button.

| Parameter | Kinds | Default (range) | What it does |
| --- | --- | --- | --- |
| `confidence` (minimum confidence) | all but regression | 0.25 (0.001–0.999) | detections, segments and classes below it are left out; a classified image below it stays without a label |
| `margin` | classification | 0 (0–0.9) | no label when the two most likely classes are closer than this |
| `nms_iou` | detection, keypoints, instance | 0.5 (0.05–0.95) | boxes of a class overlapping more than this become one |
| `max_detections` | detection, keypoints, instance | 100 (1–1000) | the most confident objects kept per image |
| `class_agnostic_nms` | detection, keypoints, instance | no | the NMS also merges boxes of different classes |
| `min_size` | detection, keypoints, instance | 0 (0–0.5) | objects whose shorter side is below this share of the image's are left out |
| `mask_threshold` | instance | 0.5 (0.1–0.9) | pixels with a higher mask probability are inside the object |
| `tta` (test-time augmentation) | all but regression | no | the model also predicts on the mirror image of each image and the answers are merged (see *Test-time augmentation*); about twice as long |
| `tile_size` (tiles) | detection, instance | 0 = off; a model trained on tiles: the training's (0-4096) | the model runs on overlapping square tiles of this many pixels and the answers are merged (see *Tiles*); about as many times longer as there are tiles |
| `tile_overlap` | detection, instance | 0.2; a model trained on tiles: the training's (0-0.5) | the share of a tile the next one covers again |
| `tile_full_image` | detection, instance | yes | with tiles, the model also runs on the whole image |
| `min_region` | instance, semantic | 0.0002 (0–0.05) | mask regions smaller than this share of the image are noise |
| `simplify` | instance, semantic | 0.004 (0–0.05) | outline simplification, as a share of its perimeter (at least one pixel) |

A regression model has no parameter: it gives one value per target, with no confidence to filter by; its
settings only choose the targets to write. The confidence
default follows the model kind (a reviewer corrects a few extra boxes faster than drawing missing ones), except
for a model whose validation suggested a threshold (#323: detection, instance and keypoint models trained since
then; `suggested_threshold` on its card, the confidence of the best F1, see docs/TRAINING.md): its confidence
starts there, the form says *Suggested by the training's validation* (*Sugerido pela validação do treino*), and
the person can still change it. Models
trained on few images give low scores: when a run finds nothing, the screen says so and suggests a lower
confidence. A detection model is allowed to return candidates down to the confidence even when its own
`score_thresh` hyperparameter (docs/TRAINING.md) is higher, and its NMS and objects per image follow the settings;
the metrics of a training run do not depend on either. Keypoint models have no point-level settings: the
visibility torchvision gives its points is not a probability.

The settings of each model are remembered in this browser (per project). Each run stores the values it used
(`options`, every parameter of the kind, and `classes`), so it can be repeated exactly; a run stored before the
settings existed is repeated with its `threshold` and the defaults.

**Test-time augmentation** (`tta`, #325). Off by default. With it every image is run twice, as it is and
flipped left to right, and the second answer is taken back to the image before the two are merged, the way the
kind of model allows:

| Kind | Merge |
| --- | --- |
| classification | the probabilities (and the logits a label check reads) are averaged |
| detection, instance segmentation | the boxes are flipped back and joined by weighted boxes fusion: boxes of a class that overlap more than the NMS IoU become one, its corners averaged with the scores as weights and its score the mean over the two views (an object only one view found keeps half its score, so the confidence then filters it more); the masks are flipped back and joined by a weighted vote |
| keypoints | as detection, and the points are flipped back and swapped with the project's **left/right pairs** (a flipped left wrist is a right one) before they are averaged: without the pairs the run is refused (`tta_needs_flip_pairs`; a schema whose pairs are defined as empty, no point with a twin, is fine) |
| semantic segmentation | the logits of each pixel are flipped back and averaged before the class of the pixel is chosen |

Every family that pre-annotates supports it (torchvision, timm, segmentation_models_pytorch, Hugging Face,
public models and own models). A YOLO detection checkpoint sent as an own model uses Ultralytics' own
`augment=True` instead (flips and scales, merged by Ultralytics before the NMS); a YOLO pose or classification
checkpoint, an end-to-end YOLO head and a YOLO ONNX export are flipped by ActiveLabel as above. Several scales are
not offered for the other models: torchvision detectors resize every photo to their own size, and a classifier
or segmentation network sees the size it was trained with. Regression models have no test-time augmentation.
The confidence summary each image keeps for active learning (`p<N>.signals.json`, see
[ACTIVE_LEARNING.md](ACTIVE_LEARNING.md)) is computed from the merged answer: the averaged probabilities or pixel
confidences, and the fused boxes with their scores (an object only one view found counts with half its score).

**Tiles** (`tile_size`, #331). Off by default. For large images with small objects: the image is cut into
overlapping square tiles (the grid of the training, docs/TRAINING.md: tiles advance by
`tile_size * (1 - tile_overlap)`, the last one moved back to end on the edge), the model runs on each tile as on
a photo, and its boxes and masks are taken back to the image. With `tile_full_image` (on by default) it also runs
on the whole image, which finds the large objects the tiles cut; an image no larger than a tile is run once. The
answers are merged class by class (across classes with `class_agnostic_nms`), best score first
(`training/workers/tiles.py`): a box that touches a side of its tile inside the image was **cut** by the tile.
Whole boxes go first and become one when their IoU is above `nms_iou`; a cut box is compared with the boxes of
other tiles by the intersection over the smaller box, so a piece lying inside a whole box of its class is dropped
(an object on the border of two tiles is not duplicated), and two pieces of an object no tile saw whole become
their union. Boxes of the same tile are always compared by IoU, so two objects cut by the same side stay two. Masks
stay in their tiles until the objects are chosen and are then drawn on the image. The usual confidence, NMS,
smallest object and objects per image apply to the merged answer, and the confidence summary of active learning
is computed from it. Keep some overlap: without it no tile sees an object on a border whole, and only the
whole-image pass can join its pieces.

Detection and instance segmentation models of every family that pre-annotates support tiles (torchvision,
Hugging Face, public and own models); a keypoint, classification, semantic segmentation or regression model
refuses them (`tiles_kind_unsupported`). A model trained on tiles (`tiling` on its card) starts from the tile
size and overlap of its training, and the form says *The model was trained on these tiles* (*O modelo foi
treinado nestes tiles*); 0 turns them off for a run. With test-time augmentation each tile is also flipped and
fused before the tiles are merged, so a run takes about twice as many passes as there are tiles. The evaluation
of a saved model (docs/TRAINING.md) uses the tiles of its training.

## Regression: predicted values

A regression model (docs/TRAINING.md) fills the values of a regression project with the same run, queue and
history as the other kinds. The network gives one output per target, normalised during training with the mean
and standard deviation of the training part (both kept with the weights); the worker turns each output back
into the target's units (`output × std + mean`). A value that is not a finite number is not written.

- **How a predicted value is told apart.** A value has no confidence, so it is stored as the `value` of its
  target with only the `model` that made it (`m1`…) and no `score`: a label with a score **or** a model is a
  pre-annotation. Accepting it removes the model; it then counts like a value typed by a person.
- **Which images.** *Without values* fills the images that have no value at all; *Not reviewed* redoes the
  images that still have a predicted value. An image that has some values typed by a person and none predicted
  is not touched (its missing values are typed on the Images screen).
- **Never over a person's value.** A run writes a value only for the targets that have no value given or
  accepted by a person; a redo replaces only the predicted values (the ones kept are counted in
  `counts.kept_reviewed`). The settings choose the targets to write (all by default). Typing a value in a cell
  is the person's choice: it replaces the suggestion of that target.
- **Review.** On the Images screen every card shows each suggested value apart (dashed, in the accent colour,
  with the model's name) and two small buttons: accept (the value is kept as it is) and reject (the suggestion
  goes). Clicking the value edits it, starting from the suggestion; Enter saves the person's value. The image
  window lists the suggested values apart from the values. Under *To review* each task has *Review suggestions*
  (*Revisar sugestões*, the gallery filtered by that task), *Accept as they are* (every suggested value of the
  task) and *Reject* (*Rejeitar*: every suggestion of the task; the values people gave stay). An image left with
  no value after a rejection is again an image without values.
- A regression image is **waiting for review while any of its values is a prediction**: it is counted *a
  revisar*, not *anotada*, until every suggestion is accepted, rejected or replaced. A dataset version uses only
  the values people gave or accepted, so a suggestion never trains a model. FiftyOne shows only those values
  too.
- CVAT has no place for a number per image, so there is no review in CVAT (as for every regression project).

## How it runs

A run waits in the global queue on the lane of its device (one heavy job per device at a time, docs/DESIGN.md) and uses the training
environment; model packages that are missing are installed first (a visible step of the run). The network is rebuilt from the model's configuration, the
weights are loaded, and each image is processed as in the model's evaluation: the **resize policy** saved with
the weights (`stretch`, `letterbox` or `center_crop`, docs/TRAINING.md) brings the photo to the model's input size
(ImageNet normalisation for classification and segmentation, values 0 to 1 for detection), and boxes, keypoints
and masks are taken back to the photo with the same policy, so they come back in the photo's own coordinates. A
model saved before the policy was recorded is read as it was trained: stretched for classification and
segmentation, the photo as it is (resized inside the network) for detection, like a public model. Labels are
written only when the run ends; a cancelled or failed run writes nothing.

**Device.** The run works on the device it was asked for: `auto` (a CUDA GPU when there is one, else Apple MPS,
else the CPU), `cpu`, `cuda:N` or `mps`. The API takes it as `device` (default `auto`; a device the computer does
not have is refused with 400 `device_unavailable`, a name that is not a device with `device_invalid`) and the run
keeps it; the *Pre-annotate* screen offers the same list as the training dialog (*Device* / *Dispositivo*: the
devices of the training environment, *Automatic* first). An image that cannot be read
is skipped and counted (`counts.unreadable`). A run interrupted by a restart ends as failed with the
error `interrupted`; it can be started again. Logs:
`<project>/preannotations/p<N>.log`; runs: `<project>/preannotations.json`. A run that ends well also keeps the
confidence of each image (`<project>/preannotations/p<N>.signals.json`), which ranks the next images to annotate
([ACTIVE_LEARNING.md](ACTIVE_LEARNING.md)).

Supported: classification, detection, keypoints, **regression** (the values of the targets, see below),
**instance segmentation and semantic segmentation**
(torchvision; semantic segmentation also with the segmentation_models_pytorch family; Hugging Face transformers: SegFormer, DETR, RT-DETR
and Mask2Former). A segmentation model predicts masks; the worker (which has no OpenCV) sends each mask as a
run-length code of at most a fixed size on its longer side, and ActiveLabel turns it into polygons: the
outer outline of every region along the pixel edges, as in CVAT and COCO (holes are not kept), regions smaller than `min_region` of the image (0.02 % by
default) are dropped as noise, and each outline is simplified (Douglas-Peucker, tolerance `simplify` of its
perimeter, 0.4 % by default, at least one pixel). An instance gives one object with all its regions as rings; the mask of a whole class from a
semantic model becomes one object per region. Every polygon object also gets its bounding box. A YOLO
(Ultralytics) model trained here runs as a YOLO file sent as an own model does (*Your own model*).

What is written is checked when the run ends:

- Only labels of the project's **current classes** and with the **shape its type needs** are written; the
  others are counted, not written (`counts.dropped_class`, `counts.dropped_geometry`, and
  `counts.dropped_unchosen` for classes not chosen for the run; the model's classes that
  the project no longer has are listed in `counts.removed_classes`). A model whose classes are all gone from the
  project is refused (the run fails with a plain text).
- An image in which the model finds nothing is counted (`counts.empty`) and left without labels; with *Not
  reviewed*, its old pre-annotations are removed and nothing replaces them.
- A keypoint model must find the same number of points per object as the labels of the project
  (`num_keypoints` on the model card); otherwise the run is refused with a text that names both numbers.
- If the project's type or classes changed while the model was running, **nothing is written** and the run
  fails with a text that says to run it again (changing them waits for runs that already started, but a
  run can be queued first).

## Public models

A project can pre-annotate before it has any training: **Models → Add a public model** (*Modelos →
Adicionar modelo público*) adds a
model already trained by others as the next model (`m<N>`), like a saved one. It is meant for a first
round of labels to review, not to replace a model trained on the project's own images.

- **Catalogue** (`activelabel.training.public_models`): torchvision models trained on COCO 2017.
  Detection projects: Faster R-CNN MobileNetV3, RetinaNet ResNet-50 v2 and Faster R-CNN ResNet-50
  v2 (80 categories); keypoint projects: Keypoint R-CNN ResNet-50 (person, 17 body points). The
  dialog shows the COCO box mAP and the download size of each. There are no public models for
  regression projects: for them the *Add a public model* button is hidden, and an empty
  *Models* step says there is no public model for the project type (and offers training instead).
- **Segmentation** (#728): **Mask R-CNN ResNet-50 v2** (torchvision, COCO 2017, the 80 categories) gives one mask
  per object, run like the detectors (tiles and test-time augmentation work as for a trained instance model); the
  dialog shows its COCO mask mAP with the box mAP. For masks by class, the torchvision semantic networks of the
  training catalogue with the weights torchvision trained on a subset of COCO 2017 with the **20 Pascal VOC
  categories** (`person`, `car`, `cat`, `dog`, `diningtable`, `tvmonitor`...): LR-ASPP MobileNetV3 (light),
  DeepLabV3 MobileNetV3 (medium) and DeepLabV3 ResNet-50 (strong); the dialog shows the mIoU torchvision reports
  for them. The photo is letterboxed to the catalogue's input side (its shape kept) with the ImageNet
  normalisation; the background and the categories not mapped are left out, and every region of a mapped
  category becomes a polygon of its class, as with a trained segmentation model (see *Settings*). Masks from the
  boxes already drawn are another tool: *Masks from boxes (SAM 2.1)* below. The run needs `torch` and
  `torchvision` and downloads the weights into its temporary folder.
- **Classification** (#728): networks of the training catalogue (docs/TRAINING.md) with their ImageNet-1k weights
  and classifier as published, so they answer with one of the **1000 ImageNet categories** (`goldfish`, `tabby`,
  `pickup`...). torchvision: MobileNetV3 Large (light), ResNet-50 (medium) and EfficientNetV2-S (strong, 384 px
  input); timm: EfficientNet B0, ConvNeXt T and ViT B/16 (light, medium, strong; the default ImageNet-1k weights of
  timm). The dialog shows the ImageNet top-1 accuracy torchvision reports (torchvision ones) and the download size.
  Each image gets the project class of its most likely category when it reaches the minimum confidence and the
  margin; when that category is not mapped the image stays without a label (the next category is never written
  in its place), as with a trained classifier. The photo is centre-cropped to the network's input (the shorter side
  fits), as ImageNet is evaluated, with the normalisation of the weights (timm says its own). The run needs
  `torch` and `torchvision` (and `timm` for the timm networks) and downloads the weights into its temporary folder.
  The *label checks* (mistakenness, hardness) of such a model compare its labels only: its outputs are the 1000
  categories, not the project's classes.
- **Open vocabulary** (#625): for detection projects the catalogue also has OWL-ViT B/32, OWLv2 B/16 and
  Grounding DINO Tiny (Hugging Face `transformers`). They have no categories: they look for the project's classes
  by their names, as typed, so they are added **without a mapping** and always use the project's *current*
  classes (a class added later is looked for too). In *Pre-annotate* the classes chosen for the run are the text
  queries (the others are not even looked for). OWL-ViT and OWLv2 score each query on its own; Grounding DINO
  reads them as one text, `"class one. class two."`, and scores a class by the best of its tokens (it reads at
  most 256 tokens: with many classes, pre-annotate fewer at a time). English names work best; an open-vocabulary
  model has its own scale of scores, so each starts from the confidence calibrated for it (best F1 on COCO 128:
  0.1 for OWL-ViT, 0.25 for OWLv2, 0.3 for Grounding DINO), shown in the form as the suggested value. Test-time
  augmentation and tiles work as with any detector. Each run downloads the checkpoint from the Hugging Face Hub
  into its temporary folder (removed at the end) and needs `torch`, `torchvision` and `transformers` in the
  training environment (installed first when missing; `transformers` needs Python 3.11 or newer, and the run
  says so otherwise). The dialog shows the download size instead of a COCO mAP.
- **Search text of each class** (#625): with an open-vocabulary model, the settings of *Pre-annotate* have a
  text per chosen class, the class name by default. Edit it to describe what to find (`traffic light` →
  `a traffic light on a pole`); several texts for one class go separated by commas or lines (at most 10 texts
  of 200 characters each; an empty text is refused). The model looks for every text, the score of a class is
  the best of its texts, and the objects found are always labelled with the **class**, never with the text.
  The texts are sent with the run (`prompts` of `POST /api/projects/{id}/preannotations`: per class, a string or
  a list; refused with `prompt_empty`, `prompt_too_long` or `prompt_too_many`), recorded in it (`prompts`, shown
  in the history and reused by *Repeat with these settings*) and saved on the model's card, so the next run of
  that model starts from them (a renamed class starts again from its name). Grounding DINO's limit of 256 tokens
  counts every text.
- **YOLO-World** (#625): YOLO-World S and M (v2, Ultralytics) are open-vocabulary too. Each run encodes the
  chosen classes once with the CLIP ViT-B/32 text encoder and then runs a YOLO detector with one category per
  class (letterbox to 640 px), so it is much faster per image than the transformers models. Ultralytics' own
  test-time augmentation does nothing for YOLO-World, so TTA flips the image here, as for the other
  open-vocabulary models; tiles work as with any detector. Ultralytics is licensed **AGPL-3.0**: like the YOLO
  models of training (docs/TRAINING.md), YOLO-World can be added, and can pre-annotate, only once that licence
  was accepted in the workspace; the *Add a public model* dialog says so and opens the same acceptance before
  adding it. The run installs `ultralytics` and Ultralytics' CLIP package in the training environment when
  missing, and downloads the YOLO-World weights and the CLIP weights (about 340 MB) into its temporary folder.
- **Mapping**: for each class of the project, the category of the model that stands for it
  (suggested when the names match, ignoring case, accents, `_` and `-`, or when a class is the Portuguese
  name of a COCO category, also in the plural: `gato` or `gatos` for `cat`, `pessoa` for `person`, `cachorro` or
  `cão` for `dog`, `carro` for `car`; a name that matches exactly wins over a translation). The dialog opens
  with the suggestion filled in and shows *N of M project classes linked to a model category*; *Review* opens the
  choices: per class, its categories as chips, each with a × to remove it, a list with *Add* for one more
  (choosing in the list adds nothing by itself) and *Clear*. No Ctrl or Cmd is needed; none chosen leaves the
  class out; several may name one class (`truck` and `car` → `car`). A category already given to another class
  is listed but disabled, with that class's name. With many categories (the 1000 of ImageNet) each class has a
  search field: the list shows only the categories that contain the text (ignoring case and accents), at most 50
  at a time, with the first free one chosen, and Enter in the field adds it. Categories not mapped are ignored.
  Through the API the
  mapping is
  `{category: class}`; a category can go to one class only.
- **Weights**: nothing is stored in the project (`model.json` only, with `source: "public"`, the
  catalogue id and the mapping). Each pre-annotation run downloads the weights from the torchvision
  servers into the run's temporary folder, removed at the end (what was downloaded is recorded in the
  run's `downloads`, docs/TRAINING.md); it needs `torch` and `torchvision`
  in the training environment (installed first when missing) and an internet connection.
- In the mapping dialog, a category of the model can go to only one class (the dialog says which classes
  chose it twice and does not save until that is fixed), and at least one class must be linked.
- A public model has no training results, no downloads and no ONNX export, and is left out of the
  comparison table. It can be the current model, renamed (note) and deleted like any other.
- **Licence**: torchvision code is BSD-3; the weights were trained on COCO 2017. Check the terms of
  the weights and of COCO before using the labels in a product. OWL-ViT, OWLv2 and Grounding DINO (code and
  weights) are under the Apache-2.0 licence; YOLO-World (code and weights) under the AGPL-3.0 of Ultralytics,
  and its CLIP text encoder under the MIT licence. The classification networks: torchvision code is BSD-3 and
  timm code Apache-2.0 (the licence of timm weights is on their Hugging Face model card); all were trained on
  ImageNet-1k, whose terms of access are for non-commercial research and education: check them before a
  commercial use. The segmentation models: torchvision code is BSD-3; Mask R-CNN was trained on COCO 2017 and
  the semantic networks on a subset of it with the Pascal VOC categories: check the terms of COCO before using
  the labels in a product. The dialog shows the licence of the chosen model before it is added.

API: `GET /api/projects/{id}/models/public-catalog` (models for the project type, with the suggested
mapping, and the project's classes; a classification or semantic segmentation entry also has its `family`,
`torchvision` or `timm`, a classification one `top1`, a semantic one `miou` and Mask R-CNN `mask_map`); `POST /api/projects/{id}/models/public` with
`{public, mapping, note}` (404 for an unknown model; 400 when it does not fit the project type, the
mapping is empty, or names a category or class that does not exist; an open-vocabulary model ignores the
mapping, its card has `open_vocabulary: true`, and a project without classes gets
`open_vocabulary_no_classes`). Each catalogue entry has the `licence` it needs accepted (`null` for none;
YOLO-World: the Ultralytics licence with its `accepted` state); adding such a model, or starting a
pre-annotation with it, before the licence was accepted gets 400 `licence_not_accepted`
(`POST /api/training/licences/ultralytics/accept` accepts it). For a project type without public
models the catalogue answer has an empty `models` list.

## Your own model

A model trained somewhere else (for example in a separate research project, in a notebook or by a colleague) can
pre-annotate too: **Models → Send your own model** (*Modelos → Enviar modelo próprio*, #728). This is the bridge
for models trained outside ActiveLabel: the weights become the next model of the project (`m<N>`, `source:
"own"`), and once a check on a few images of the project worked, it pre-annotates, evaluates and checks labels
like a model trained here.

**What can be sent** (one file of at most 2 GB, or a Hugging Face Hub id):

| Format | File | Kinds of task | What ActiveLabel reads in it |
| --- | --- | --- | --- |
| PyTorch checkpoint | `.pt`, `.pth`, `.ckpt` or `.safetensors`: a `state_dict`, `{"state_dict": ...}` (also `model_state_dict`, `model`, `ema`) or a `best.pt` saved by ActiveLabel, of an architecture of the catalogue (torchvision, timm, segmentation-models-pytorch) | classification, detection, keypoints, instance and semantic segmentation | a checkpoint saved by ActiveLabel names its architecture, classes, input size and normalisation; a bare `state_dict` only tells the number of outputs of its head (and the points of a keypoint head): the architecture and the categories are chosen in the settings |
| YOLO from Ultralytics | `.pt` (YOLOv8, YOLO11, YOLO26) | detection, keypoints, classification, instance segmentation, oriented boxes (OBB) | the kind of task (from the network class its pickle names, already at upload), the categories (`names`) and the input size |
| ONNX | `.onnx`, read by the layout of its outputs (below) | detection, keypoints, classification, instance and semantic segmentation, oriented boxes | the metadata of an Ultralytics export (task, categories, input size) or of an ActiveLabel export (input size, resize policy, normalisation); the fixed input side and the number of outputs of the others |
| Hugging Face | a `.zip` of the model folder (`config.json`, `preprocessor_config.json`, `.safetensors` weights) or a Hub id such as `organisation/model` | classification (`…ForImageClassification`), detection (`…ForObjectDetection`), semantic segmentation (`…ForSemanticSegmentation`) | `architectures`, `id2label` and the image processor (size, mean and standard deviation) |

**ONNX layouts.** The worker tells the layout by the outputs, and refuses any other one with the list of these:

- an **Ultralytics export**: its metadata names the task (detect, pose, classify, segment, obb), the categories
  and the input side;
- a **raw YOLO output** without that metadata: `(1, 4 + C, anchors)` (centre, width, height and one score per
  category), or `(1, n, 6)` rows of an end-to-end head; with a second output `(1, k, h, w)` of mask prototypes it
  is instance segmentation (`k` mask coefficients after the scores, usually 32). The shape tells the number of
  categories (listed in the settings); keypoints or oriented boxes are chosen as the kind in the settings
  (`3` columns per point, or the angle as the last column);
- a **torchvision-style detector**, as ActiveLabel exports it (docs/TRAINING.md): outputs named `boxes`, `labels`
  (from 1) and `scores`, plus `masks` `(K, 1, H, W)` for instance segmentation or `keypoints` `(K, P, 3)`; unnamed
  outputs are told apart by their shapes. The image goes in with values 0..1 (the network normalises it) unless
  the metadata gives a normalisation;
- one `(N, C)` output of classification scores, or one `(N, C, H, W)` of semantic segmentation.

**Segmentation and oriented boxes.** A YOLO segmentation model keeps its best 300 candidates, draws each mask
from its coefficients and the prototypes (sigmoid, cut to the box) and the masks become polygons like any instance
model's (`mask_threshold`, `min_region` and `simplify` apply). An oriented-box (OBB) model gives a centre, a size
and an angle per object: each becomes a **four-point polygon** with its bounding box. A project has no rotated-box
shape, so an OBB model needs a **segmentation** project: elsewhere the upload is refused at once
(`own_model_obb_project`), and so are its check and its pre-annotation if the kind is set otherwise. Oriented boxes
are merged by the non-maximum suppression of their bounding boxes and are not run with test-time augmentation nor
by tiles.

Not supported yet: Hugging Face weights that are not
safetensors (`pytorch_model.bin`), architectures outside the catalogue sent as a bare `state_dict` (send them as
ONNX), models with their own code (`trust_remote_code`) and regression.

**The flow.**

1. *Send your own model*: a file, or a Hugging Face Hub id; a name, the **licence** of the weights and their
   **source** (who trained them, on what data), as the person declares them. The licence is needed before the
   model pre-annotates; ActiveLabel does not check it.
2. The **check** starts by itself (a job of the global queue, *own_check*): the training environment opens the
   model, says what its files hold (kept as `detected` on the card: kind of task, categories, input, architecture,
   number of outputs) and runs it on 4 images of the project with its own category names. The card shows *Checked
   on 4 images: N labels found · cat 3, dog 1*, or what is still missing (*choose the architecture, the
   categories*), or why it failed (for example *the weights do not match mobilenet_v3_small with 3 categories*).
   Nothing is written to the annotations.
3. **Settings** (*Configurações*): what the files said is filled in; the person corrects or completes the kind of
   task (only those the format and the project take; when only one fits it is chosen), the architecture (a
   checkpoint: the catalogue's torchvision, timm and segmentation-models-pytorch networks of that kind), the
   categories in the order of the outputs (one per line; a torchvision detector's without the background), the
   points per object of a keypoint model, the input (side of the square, resize policy, mean and standard
   deviation; Ultralytics prepares images itself and a Hugging Face detector uses its image processor), the
   **mapping** of the categories to the project's classes (the same editor as a public model, with the names that
   match suggested) and the licence and source. Changing how the model runs (format, architecture, kind,
   categories, input, points) asks for a new check; the mapping, the licence and the note do not.
4. When the check of the current settings worked, a category is mapped and a licence is given, the card offers
   *Pre-annotate with this one* and *Evaluate*; until then the pre-annotation screen does not list it (the API
   answers `own_model_not_ready` with the `blocker`: `settings`, `check`, `mapping` or `licence`).

**Safety.** An uploaded file is untrusted, and it is never unpickled nor run in the app's process:

- the app reads only bytes, JSON and zip listings: the kind of a `.pt` is told by searching its pickle bytes for
  Ultralytics module names, a `.safetensors` file by its JSON header, a Hugging Face folder by its `config.json`
  and `preprocessor_config.json`;
- uploads are limited to 2 GB and written in chunks (the partial file is removed); a zip may hold at most 200
  files and 4 GB once extracted, and every entry is checked before anything is written: no absolute path, drive
  or `..`, no link, and only `.json`, `.txt`, `.md` and `.safetensors` files (no code and no pickled weights);
- the training environment opens PyTorch files with `torch.load(weights_only=True)` (tensors and plain values
  only; a file that holds Python objects is refused with a readable message) and `.safetensors` with
  safetensors; an Ultralytics checkpoint holds the network object, so the names it needs are listed first and
  only network layer classes of `ultralytics.nn` and `torch.nn` (and numpy's scalar types) are allowed — any other
  name, a function for example, refuses the file — before it is opened with `weights_only=True`; ONNX runs in
  onnxruntime without custom operator libraries, on the GPU only when the installed onnxruntime has the CUDA
  provider (the training environment installs the CPU package), otherwise on the CPU, and the run history says
  "ran on the CPU" next to the device that was chosen; Hugging Face models are loaded
  with `use_safetensors=True` and `trust_remote_code=False`, so no code of the folder or of the Hub runs;
- the worker runs with Ultralytics offline (`YOLO_OFFLINE`, `YOLO_AUTOINSTALL=false`), and a Hub model is
  downloaded into the temporary folder of each use, removed at the end, like a public model.

The file stays in the model's folder (`weights.pt`, `weights.safetensors`, `model.onnx` or `hf/`) and is removed
with the model; it is not offered for download (`own_model_no_download`: the person has the original) nor
exported. A YOLO model needs Ultralytics in the training environment, which is installed only after its AGPL-3.0
licence was accepted (docs/TRAINING.md, *Licences*); ONNX models install `onnxruntime` and Hugging Face models
`transformers` on their first use.

API (docs/TRAINING.md has the table): `POST /api/projects/{id}/models/own` (multipart: `file` or `hub`, `label`,
`licence`, `origin`, `note`; the check is queued when the project has images), `PATCH
/api/projects/{id}/models/{n}/own` (`task_kind`, `model`, `categories`, `input`, `num_keypoints`, `mapping`,
`label`, `licence`, `origin`), `POST /api/projects/{id}/models/{n}/check` and `.../check/cancel`. The list of
models adds to an own model its `check`, `settings` (filled from what the files told), `blocker`, `kinds` and
`suggested` mapping. Errors: `own_model_file_type`, `own_model_too_large`, `own_model_empty`,
`own_model_unreadable`, `own_model_zip_unsafe`, `own_model_zip_file_type`, `own_model_zip_too_many`,
`own_model_zip_too_large`, `own_model_zip_not_hf`, `own_model_hub_id`, `own_model_no_file`, `own_model_kind`,
`own_model_architecture`, `own_model_categories`, `own_model_input_size`, `own_model_normalisation`,
`own_model_resize`, `own_model_keypoints`, `mapping_unknown_category`, `mapping_unknown_class` (400),
`own_check_running` (409), `own_check_no_images`, `own_check_refused`, `own_model_not_own`.

## Masks from boxes (SAM 2.1)

In a segmentation project an object can have a box and no outline yet: a rectangle drawn by a person (in CVAT,
FiftyOne or the files imported) or a box suggested by a model. **Annotations → Pre-annotate → Masks from boxes**
(*Máscaras a partir das caixas*, #626) gives each of these boxes a mask with SAM 2.1 (Meta, Apache-2.0, run with
`transformers`): choose the task and the model, *SAM 2.1 small* (about 185 MB of weights, the default) or
*SAM 2.1 base+* (about 325 MB, finer edges, slower on a CPU), and *Make masks*.

- Each box is the prompt of one object; the mask comes back as polygons (as the masks of a segmentation model,
  see *Settings*), with the score SAM gives its mask (its predicted IoU) as `score` and the SAM model
  (`sam2.1-small`, `sam2.1-base`) as `model`. The box drawn stays as it was (the outline only adds the mask; on a
  video, the frames after a key frame get the box of their mask). Class, track and attributes stay.
- The object is then a pre-annotation: reviewed in CVAT, in FiftyOne or with *Accept as they are*. *Reject* removes
  the object, its box included.
- An object with an outline is never touched (a person's mask is never replaced). A box moved, re-classed,
  outlined or deleted while the job ran is left as it is, and so is a box whose mask has no region; the result
  counts them. Cancelling or a failure writes nothing.
- The job runs in the training environment (torch, torchvision and transformers; the screen asks before installing
  what is missing), in the global queue (one heavy job per device) with its cancel button. The weights are downloaded
  into the job's temporary folder when it starts and removed when it ends, like every download of a run.

| Method | Path | What |
| --- | --- | --- |
| GET | `/api/projects/{id}/box-masks` | `{models, default_model, tasks, packages, missing, install_needed, devices, job}`: the SAM models (`key`, `label`, `checkpoint`, `licence`, `size_mb`), the images and boxes without an outline per task, the packages the training environment lacks and the last job |
| POST | `/api/projects/{id}/box-masks` | start: `{task}` or `{images: [ids]}` (neither: every image of the project), `model` (`sam2.1-small` when omitted) and `device` (`auto`). Answer: the job, queued |
| POST | `/api/projects/{id}/box-masks/cancel` | cancel a queued or running job |

The job (`box_masks.json`) has `status`, `phase` (`environment`, `masks`, `saving`), `done`/`total` and, when done,
`result` with `images`, `objects` (masks written), `empty` (boxes with no mask found), `changed` (boxes that changed
during the job) and `unreadable`. Errors: 400 `box_masks_needs_segmentation` (a project of another type),
`no_boxes_to_segment`, `sam_model_unknown` and the device errors; 404 `task_not_found`; 409 `box_masks_running`.

### In a video: masks propagated through the frames

When the chosen task was made from a video, the block shows its range, *First frame* and *Frames (limit)* (300 by
default), and SAM follows the objects through the frames instead of segmenting each box alone (the SAM 2.1 video
predictor, `Sam2VideoModel` in `transformers`; same models and weights):

- The frames of the range that have boxes without an outline are the **key frames**; the work starts at the first
  of them. Each box is the prompt of the object of its **track id**; a box without a track gets a new track id (after
  the largest of the project), written on its mask and on the masks of the next frames. A later box of the same
  track is a new prompt for it (SAM corrects the object from there; the class is the last box's).
- The frames are read one by one (streaming): only the memory SAM looks back on is kept, so a long range does not
  fill the memory. An object SAM no longer sees on a frame gets nothing there.
- Each frame gets a pre-annotation per object: its class, polygons, track id, the probability SAM gives that the
  object is there as `score` and the SAM model as `model`. On a key frame it replaces the box (unless the box changed
  during the job); on the other frames it is added, except where the **track already has an object** (a person's
  mask stays as it is, and so does any other object of that track) and on a frame a person reviewed as having no
  objects. These are counted as `kept`.
- POST takes `{"task": id, "video": true, "first": 1, "frames": 300}` (`first` is the position of the first frame in
  the task, `frames` the largest number of frames of the range); the overview has `video` and `frames` per task and
  the defaults `video_frames` and `max_frames`. The job has `video: true` and counts frames in `done`/`total` and in
  `result.images`. Errors: 400 `task_not_video` (no task, or a task not made from a video) and
  `no_boxes_to_segment` (no box without an outline in the range).

## HTTP API

| Method | Path | What |
| --- | --- | --- |
| GET | `/api/projects/{id}/preannotations` | models that can pre-annotate (each with `classes`: `[{name, in_project}]`, `options`: its parameters, see *Settings*, where the confidence has `suggested` when its default is the model's suggestion, and `suggested_threshold`: that suggestion or null), tasks with counts (images, unlabeled, unreviewed), runs |
| POST | `/api/projects/{id}/preannotations` | start: `{model, task, scope: "unlabeled"\|"unreviewed", device, options, classes}`; `options` omitted or partial: the defaults of the model's kind (the confidence: the model's suggested threshold when it has one); `classes` omitted: every class of the model the project has; `device` is `auto` when omitted, see *Device*. The run keeps `options` (every parameter), `classes` and `threshold` (the confidence) |
| POST | `/api/projects/{id}/preannotations/{n}/cancel` | cancel a queued or running run |
| POST | `/api/projects/{id}/preannotations/accept` | accept the pre-annotations of a task (`{task}`), of every task (`{}`) or of some images (`{images: [ids]}`); `classes` (optional) accepts only those classes, the targets of a regression project. `min_score` (0–1) accepts only those with a score of at least it, narrowed by `job`, `round` and `model`, and `dry_run` only counts. Answer `{images, labels, skipped, backup}`: the images that changed, the pre-annotations accepted, the images left alone with their reason and the safety copy |
| POST | `/api/projects/{id}/preannotations/reject` | remove pre-annotations, with the same body as accept; the labels people made or accepted stay, and an image left with no label is again an image without labels. `max_score` removes only those with a score under it, with the same narrowing and `dry_run`. Same answer as accept (`labels`: the pre-annotations removed) |

Errors (each with a `code`, docs/DESIGN.md): 404 for an unknown model, run or task (`model_not_found`,
`preannotation_not_found`, `task_not_found`); 400 for a model that is not in this version's catalogue
(`model_not_in_catalogue`), whose labels the project does not use (`model_kind_mismatch`) or whose kind
cannot pre-annotate (`preannotation_kind_unsupported`: today only the YOLO family trained here, whatever its task),
an own model that is not ready (`own_model_not_ready`, with its `blocker`), a threshold outside
0.001–0.999 (`threshold_range`), a setting the model's kind does not have (`option_unknown`) or with a wrong
value (`option_range`, `option_not_number`, `option_not_whole`, `option_not_bool`, each with the `option`), a
class the model cannot write into the project (`class_not_in_model`) or no class chosen (`no_class_selected`), a test-time augmentation of a keypoint model without the project's left/right pairs (`tta_needs_flip_pairs`), tiles for a model that is not a detector or an instance segmentation model (`tiles_kind_unsupported`), a device that is not valid or not on this computer (`device_invalid`,
`device_unavailable`), an unknown scope (`scope_invalid`) or no image to fill
(`no_images_for_choice`); 409 when the same task and scope are already being pre-annotated
(`preannotation_running`). The result of a run has `counts` with `images`, `objects`, `skipped`,
`unreadable`, `empty`, `dropped_class`, `dropped_unchosen`, `dropped_geometry`, `kept_reviewed` (regression:
predicted values not written because a person's value of that target is there) and `removed_classes`. A
regression run has no `threshold` (null) and its `options` are empty.

Edit sessions accept the image scope `preannotated` (images whose labels are all pre-annotations).

## Counts

Images whose labels are all pre-annotations (regression: with any predicted value) are counted apart, as *a
revisar*, in the step bar, the task progress and the annotation summary; "anotadas" counts reviewed images only. An image listed with no
labels was reviewed as empty (a background image) and is never pre-annotated again.

## Writes

Every change to `annotations.json` (applying a review or a sync, pre-annotation, accept, deleting images,
imports) holds the same lock, so one never loses another's change. A cancel that arrives while the labels
are being written does not stop that last step; the run ends as done.
