# ActiveLabel — training and models

Steps **5 · Training** (*Treinamento*) and **6 · Models** (*Modelos*) of a project. A training run uses one
dataset version (docs/DATASETS.md), so it is always known which images and labels it saw; its
configuration is saved as YAML so it can be reproduced, on this or any other machine.

## Principles

- **Works on any machine, nothing to configure.** The device is chosen when a run starts, in the *Device*
  field of the *New run* dialog: *Automatic* (`auto`: a CUDA GPU when there is one, else Apple MPS, else the
  CPU), *CPU*, *GPU n* (`cuda:N`, one entry per NVIDIA GPU that `nvidia-smi` lists) or *Apple GPU (MPS)* (on a Mac
  with an Apple processor). The dialog only offers the devices of this computer, and the API refuses a device
  it does not have (400 `device_unavailable`, or `device_invalid` for a name that is not a device); the worker
  checks it once more with PyTorch before it trains. The choice is kept in `run.json` (`device_choice`), not in
  the configuration: no path, device or machine setting is stored there, so a configuration repeats on any
  computer. *Repeat* asks for the same device again.
- **Install only what is needed, when it is needed.** Before a run, ActiveLabel checks that the
  packages of the chosen model are present in the training environment and installs the missing
  ones (a visible step of the run, with progress), at tested versions (see *Pinned package versions*).
  PyTorch is installed with GPU support when an NVIDIA GPU is found (`nvidia-smi`) whose driver has a
  PyTorch CUDA build of the pinned version, otherwise the CPU build. Ultralytics (licence AGPL-3.0) is installed
  only when a YOLO model is chosen and the licence was accepted (see *Licences*). A CPU build of PyTorch
  (`+cpu`) left from a machine without a GPU is replaced by the GPU build (`--force-reinstall` of torch and
  torchvision) at the next run once a GPU with a supported CUDA is found; `GET /training/environment` says so
  with `build_mismatch` and the new-run dialog warns about it. Before the environment is created or anything is
  installed, the free space where it goes is compared with an estimate for the missing packages (several GB
  for PyTorch with CUDA); too little stops the run with `train_env_no_space` before any download.
- **Separate environment.** Training packages live in their own Python environment managed by
  ActiveLabel (`<workspace>/training/env`, or a short folder under `%LOCALAPPDATA%` on Windows when
  the path is long), so ActiveLabel itself stays light and free of version conflicts. When that folder is
  too long as well, or Windows refuses a path as too long while installing or downloading (`WinError 206`),
  the run fails with `path_too_long` (#991): move the workspace to a shorter path or turn on long paths in
  Windows.
- **Downloads are temporary.** Pretrained weights, the `spec.json` of the run and
  any other download go to a temporary folder of the job (`<workspace>/training/tmp`, `r<number>` for a
  training run): the worker's `TORCH_HOME` (torchvision, `t`), `HF_HOME` and `HF_HUB_CACHE` (timm, Hugging
  Face, both `h`, so the weights sit at `h/models--...`), `XDG_CACHE_HOME`, `YOLO_CONFIG_DIR` and its
  working folder (where Ultralytics saves its weights) all point inside it. The folder is removed when the
  training run or pre-annotation ends (finished, failed or cancelled), and the job records what it had
  downloaded in `downloads` (`run.json`, or the pre-annotation run): `{files: [{name, bytes}], bytes,
  deleted}`. The trained weights (`best.pt`, `last.pt`) are written to the run's own folder and stay;
  caches outside ActiveLabel are never read nor removed. The price is that every run, pre-annotation and
  resumed run (#321) downloads its pretrained weights again (from tens to a few hundred MB, depending on
  the model). Folders left by a process that was killed are removed when ActiveLabel starts. Only the
  run's results stay. A `torch.hub` download (torchvision weights) cut short is the exception: its bytes go
  to `<workspace>/training/downloads/<file>.part` (`weights-cache/parts` with the cache on), and the next
  download asks the server only for the rest (an HTTP range; the whole file when the server does not answer
  ranges); the file is checked against the hash in its name before it is moved into place (#3437).
- **One heavy job per device.** Training runs, pre-annotations (docs/PREANNOTATE.md), the embeddings of
  the similarity map, its regrouping, uniqueness scores, text searches and zero-shot classifications, label checks and evaluations with a saved model, ONNX exports, Grad-CAM heat maps (always in the CPU lane: their worker computes on the CPU), curation analyses and video extractions of every
  project wait in one global queue with a lane per
  device (`cpu`, `cuda:0`, `cuda:1`..., `mps`): by default one job at a time on each GPU and one on the
  CPU (`ACTIVELABEL_QUEUE_GPU`, `ACTIVELABEL_QUEUE_CPU`), first come first served inside a lane. A run
  on `cuda:0` and an export (CPU) may run together; two runs on `cuda:0` never do. A run with device
  `auto` takes the lane of the device the worker will pick (the first NVIDIA GPU, else the Apple GPU,
  else the CPU). A run with device `cpu` does not see the GPUs (`CUDA_VISIBLE_DEVICES=-1`): PyTorch's
  optimizers would otherwise open the GPU at every step and take memory from the run on `cuda:0`. The
  queue survives a restart (docs/DESIGN.md, *Work queue*).

## Model catalogue

| Type (project) | Family | Models | Packages |
| --- | --- | --- | --- |
| Classification | timm | 102 networks, by architecture: ResNet, ResNeXt, RegNetY, DenseNet, MobileNetV3/V4, EfficientNet B0–B7 and V2, GhostNet, MobileViT and V2, ConvNeXt and V2, NFNet, ViT, DeiT, Swin, BEiT, EVA-02, CaiT, CoAtNet, MaxViT, FastViT | torch, torchvision, timm |
| Classification | torchvision | every torchvision classification network (80), by architecture: ResNet 18–152, ResNeXt, Wide ResNet, DenseNet, VGG (with and without BN), MobileNet V2/V3, EfficientNet B0–B7 and V2 S/M/L, RegNetX/RegNetY, ConvNeXt T–L, ViT B/L/H, Swin and Swin V2 T/S/B, MaxViT-T, ShuffleNet V2, SqueezeNet, MNASNet, GoogLeNet, Inception V3, AlexNet | torch, torchvision |
| Detection | torchvision | Faster R-CNN (ResNet-50 FPN, MobileNetV3), RetinaNet, SSDlite, FCOS | torch, torchvision |
| Detection | ultralytics (AGPL-3.0, after accepting the licence) | YOLO26 (proposed first), YOLO11, YOLOv8; sizes n s m l x | ultralytics |
| Segmentation (semantic) | torchvision | DeepLabV3 (ResNet-50, MobileNetV3), FCN, LR-ASPP | torch, torchvision |
| Segmentation (semantic) | transformers (Hugging Face, Apache-2.0) | SegFormer (transformers) B0–B5 (nvidia/mit-b0 to b5) | torch, torchvision, transformers |
| Segmentation (semantic) | smp (Segmentation Models, segmentation_models_pytorch, MIT) | U-Net, U-Net++, DeepLabV3+, FPN, PSPNet, LinkNet, MA-Net, PAN, UPerNet on ResNet-34/50 or MobileNetV2; SegFormer (smp) on MiT-B0/B1/B2 | torch, torchvision, segmentation-models-pytorch |
| Detection | transformers (Hugging Face, Apache-2.0) | DETR ResNet-50/101; RT-DETR R18/R34/R50/R101 | torch, torchvision, transformers |
| Segmentation (instance) | transformers (Hugging Face, Apache-2.0) | Mask2Former Swin-T/S/B (COCO instance checkpoints) | torch, torchvision, transformers |
| Segmentation (instance) | torchvision / ultralytics | Mask R-CNN ResNet-50 FPN; YOLO26/11/v8-seg n–x | torch, torchvision / ultralytics |
| Keypoints | torchvision / ultralytics | Keypoint R-CNN; YOLO26/11/v8-pose n–x | torch, torchvision / ultralytics |

**segmentation_models_pytorch (#606).** The `smp` family puts a decoder (the architecture: U-Net, U-Net++,
DeepLabV3+, FPN, PSPNet, LinkNet, MA-Net, PAN, UPerNet, SegFormer) on an ImageNet encoder (the variant:
ResNet-34, ResNet-50, MobileNetV2; SegFormer on its Mix Transformers MiT-B0 to B2). Ids are
`smp_<decoder>_<encoder>` and smp builds them as `<decoder>:<encoder>`. The package is installed, at its pinned
version, by the first run that uses it. The semantic segmentation worker trains them like torchvision's: same
data, masks, losses (class weights, Dice), metrics, checkpoints, pre-annotation and ONNX; the encoder plays the
backbone (frozen in `transfer`, `backbone_lr_factor` in `finetune`) and the decoder with its segmentation head
the classifier. smp refuses sides that are not a multiple of the encoder's output stride (32 for these encoders;
16 for DeepLabV3+ and PAN, which dilate it), so the form and the server ask for a multiple of 32 (`multiples`,
#671), which suits all of them, and the worker checks it again;
the dialog keeps at least 128 pixels (an old limit of PAN, not checked by smp itself); 512 by default.
The dialog calls the family *Segmentation Models (smp)*, and its SegFormers *SegFormer (smp)*, apart from the
*SegFormer (transformers)* of the Hugging Face family (#671). Their size (`params_m`) is unknown: smp publishes
the size of its encoders, not of whole models.

**Hugging Face transformers (#606).** The `transformers` family has SegFormer B0 to B5 (semantic segmentation,
encoders `nvidia/mit-b0` to `b5`), DETR ResNet-50/101 and RT-DETR R18/R34/R50/R101 (detection) and Mask2Former
Swin-T/S/B (instance segmentation, COCO instance checkpoints; 47.5, 68.8 and 107 million parameters, from the
Hub's model pages and the Mask2Former paper). Ids are `hf_<architecture>_<checkpoint name>`
(for example `hf_detr_detr_resnet_50`) and are built as `<architecture>:<checkpoint>` from the Hugging Face
Hub; the checkpoints are public and not gated. The downloads go to the run's temporary folder (`HF_HOME`) and
the Hub's telemetry is off. They train with the workers that already exist, `segmentation.py` for SegFormer and
`detection.py` for DETR, RT-DETR and Mask2Former, so metrics, checkpoints and pre-annotation are the same;
they export to ONNX and TorchScript like the torchvision models (see Export, below). Images are normalised with the ImageNet mean and standard deviation and
padded to a multiple of 32. In fine-tuning the whole encoder trains (`trainable_backbone_layers` is fixed at
5 for them). Defaults: AdamW, learning rate 1e-4 (detectors) or 6e-5 (SegFormer), batch 4. `transformers` is
pinned at 5.23.0 and installed by the first run that uses it.

**Architecture and variant (#618).** Each model of the catalogue has an `arch` (the architecture or
generation the dialog groups by: `ResNet`, `EfficientNet`, `Faster R-CNN`...) and a `variant` (its size inside
the architecture: `18`, `B3`, `ResNet-50 FPN`...); the ids do not change, so older runs stay valid. Two
families can have a network of the same name (timm's and torchvision's EfficientNet-B0): the family is shown
first, timm keeps its ids (`efficientnet_b0`) and torchvision's EfficientNet B0–B7 have ids `tv_efficientnet_b0`…
while the worker still builds them by their torchvision name (`library_name`). The catalogue
API (`GET /api/training/catalog`) also gives `params_m` (parameters in millions, of the network with its
original ImageNet or COCO head) and `file_mb` (the size of the weights file: the official one when known, else about four bytes per parameter) and
`experimental`. Each classification network has its own defaults: the input size of its pretrained weights
(EfficientNet B0 224 up to B7 600, EfficientNetV2 384/480, Inception V3 299, RegNetY-128GF 384, ViT-H/14 518,
Swin V2 256, the others 224), a fixed size where its weights only take one (ViT, MaxViT), a smallest size where
its pooling needs it (Inception V3 75, AlexNet 64), a lower learning rate for transformers and ConvNeXt, and a
smaller batch for the largest networks (4 above 100 M parameters, 2 above 300 M). The dialog lists the models of
a family grouped by architecture.

**timm (#617).** The timm classifiers come from the default pretrained configuration of each network in the
pinned timm (`_TIMM_CLASSIFIERS` in `catalog.py`): the weights are the first pretrained tag of the name, the
default input size is the one of those weights, and transformers (ViT, DeiT, Swin, BEiT, EVA-02, CaiT, CoAtNet,
MaxViT) keep it fixed. A network both libraries have keeps its torchvision id and gets `timm_<name>` in timm
(`timm_resnet50`); `efficientnet_b0` and `efficientnet_b3` stay timm's, as older runs used them. Images are
normalised with the mean and standard deviation the weights expect (timm's `pretrained_cfg`: ImageNet,
Inception or CLIP values; ImageNet for torchvision), and the saved model records them for pre-annotation and
ONNX.

In a segmentation project the dialog asks the catalogue for the project's mode
(`/training/catalog?type=segmentation&segmentation_mode=...`, #986). A semantic project gets only semantic models
and no *Type* field; an instance project has a *Type* field above the family (*Instance* first, then *Semantic*,
with a one-line note that the mask is made from the objects), and the family list, the architectures, the
metrics and the tile options hold only the models of the type chosen.

The new-run dialog chooses the model in three fields (#632): the **family** (*Model family* / *Família do
modelo*), then its **architecture** and then its **variant**, named in the family's own words: Ultralytics
*Generation* and *Size* (YOLO26, YOLO11, YOLOv8; n, s, m, l, x), torchvision and timm *Architecture* and
*Variant* (ResNet 18-152, EfficientNet B0-B7...). The task is not a choice: it comes from the project type and
is said in the line that names the model (*Ultralytics YOLO26 m · Detection*, with the model id as its
tooltip). A short list of variants (up to eight, short names) is a row of buttons, a radio group moved with
the arrow keys (two rows of up to four on a phone), with the parameters and file size of the chosen one and
"faster ... more accurate" at its ends when the variants grow; a longer list is a select. The family proposes
its default architecture (YOLO26) in the size that suits the computer (`default_size` of
`/training/environment`: n without a GPU, s on a small GPU, m from 8 GB) until the person picks a model.
Another size of the same architecture keeps every value the person set and says nothing (unless a value has
to go back to its default); another architecture or family keeps the values that still apply and says, in
one line, what went back to its default (#312). Changing the generation keeps the size (YOLO11 m to YOLO26 m). Every screen names a catalogue model the same way, its architecture and variant with a
space ("ResNet 18", "EfficientNet B5", "YOLO26 m"), whatever its family. When the run would train on the CPU (the
device is CPU, or automatic on a computer without a GPU) and the model has 100 M parameters or more, the dialog
warns before it starts (#668). Only the families with a model for the project type are listed (timm, for instance,
has no segmentation model, so a segmentation project does not show it). YOLO/Ultralytics models train with their own worker (`workers/yolo.py`) once the
AGPL-3.0 licence is accepted (*Licences* below). Until then the family stays disabled in the dialog, and its hint
offers *Read and accept the AGPL-3.0 licence…*: a window says in plain words what the licence asks, links to its
text and accepts it only after an explicit checkbox; the family can then be chosen.

The catalogue is data (`training/catalog.py`): each model lists its family, packages, input size,
and its hyperparameters with type, default, limits, choices and a one-line help. The screen builds
its form from it, so adding a model does not change the interface.

A model can have **its own defaults and limits** for the common hyperparameters, and the form and the API
check a value against them: ViT-B/16 only takes an image size of 224 (its position embeddings are fixed) and
SSDlite320 only 320; the transformers (ConvNeXt-T, ViT-B/16, Swin-T) start at a learning rate of 0.0001; the
torchvision detectors, instance segmentation and keypoint models start with SGD, learning rate 0.005, batch size
4, weight decay 0.0005, a one-epoch warmup and the `letterbox` resize (SSDlite320 uses `stretch`); the
semantic segmentation models start with learning rate 0.0001 and batch size 4. A model can also ask for a **multiple** (`multiples`, for example an image
size that is a multiple of 32 for a network that halves it five times): the catalogue gives it to the form with
the parameter (`multiple`), and both the form and the server refuse other values (`param_not_multiple`).

**Regression (#619).** A regression project (one or more numbers per image, its *targets*) trains the
classification networks of torchvision and timm with one output per target instead of one per class. They have
ids of their own, `reg_<classifier id>` (for example `reg_resnet18`), because a catalogue entry has one kind of
task, which decides its worker, metrics and parameters; they are built and optimised like the classifiers (the
same start modes, learning rates and `backbone_lr_factor`). The worker is `regression.py`:

- the items of the spec are `{"path", "values"}`, one number per target, `null` where the image has no value of
  it (an image without any value is left out); a missing value does not count in the loss nor in the metrics;
- the targets are normalised with the mean and standard deviation of the training part, kept in the checkpoint
  (`target_mean`, `target_std`), so targets of very different scales weigh alike; the metrics use real values;
- the loss (`loss`) is `mse` (default), `mae` or `huber` (`huber_delta`, in standard deviations of the target);
- the augmentations are flips, rotation, colour, blur and grey; no crop (it can cut what is counted), no mixup,
  cutmix or erasing. Each one can change some targets (a flip changes position and direction, colour changes
  brightness and colour, rotation an angle, blur sharpness), so the level starts at `none`; the form says what
  each technique changes and warns when one is chosen (#2846);
- the selection metric is RMSE (default), MAE or R²: RMSE and MAE are better lower (see *Selection*);
- with more than one target, RMSE and MAE select through their **normalised** mean (#885): each target's error is
  divided by its standard deviation in the training part, then averaged (`rmse_norm`, `mae_norm`; per target
  `nrmse`, `nmae`). The plain mean in real units lets a target of large scale (a mass in grams) hide a small one
  (an age in years), although the loss weighs them alike. The best epoch, early stopping, the learning rate on
  plateau and the ranking of a grid use it; `results.json` says which value chose in `selection`, the run's best
  value and the table per target stay in real units, and the run detail says when the normalised error was used.
  With one target, and with R² (already without unit), nothing changes.

A saved regression model pre-annotates the values of the images (#712, docs/PREANNOTATE.md): the prediction worker
(`predict.py`) rebuilds the network with `classification.build_model`, reads the photo as in the evaluation (the
resize policy of the weights) and gives each output back in the target's units with `target_mean` and
`target_std` of the checkpoint. A predicted value is stored with the `model` that made it and no `score`, and is
reviewed on the Images screen; a value given by a person is never replaced.

In the details of a run, each part of the results (validation, test) of a regression run shows *Scores per target*:
a table with RMSE, MAE, R², the images with a value and the range of the real values of each target (taken from
the sample of `points`), and a predicted × actual chart per target (actual on the x axis, predicted on the y axis,
the same range on both, with the dashed line of a perfect prediction). Up to 12 charts are drawn; the table lists
every target. A run written before `points` existed has no charts, only the table. In every epoch chart, values
more than five times the median of the curve (typically the first epoch of a run from scratch) are left out of the
scale, drawn on the top edge with an open dot, and a note under the chart names their epochs and the largest value.

## A run

Options chosen on the screen and saved in `config.yaml`:

| Group | Options |
| --- | --- |
| Data | dataset version; for K-fold versions, all folds or one fold |
| Model | model; start: **transfer learning** (pretrained, backbone frozen, only the head trains) / **fine-tuning** (pretrained, everything trains; backbone learning rate × factor) / **from scratch** |
| Mode | **single run**, **grid search** (lists of values for some hyperparameters, and optionally several models: every combination is a run; at most 50, see *Models as a grid dimension*). The values are separated by commas (`0.01, 0.001`); in Portuguese, where the comma is the decimal sign, by `;` or a comma followed by a space (`0,01; 0,001`), and a list of whole numbers by any comma. Thousands may be grouped the way the language writes them (`1.000` in Portuguese, `1,000` in English; `0.001` stays a decimal), and `0,1,0,2` in Portuguese is answered with the separator to use |
| Hyperparameters | from the catalogue: epochs, batch size, gradient accumulation, learning rate, optimizer (SGD, Adam, AdamW), weight decay, gradient clipping, weight EMA, scheduler and warmup epochs, image size, resize policy, augmentation level (see below), early stopping patience, mixed precision, seed, deterministic mode, the backbone rate factor (fine-tuning only), and model-specific ones (label smoothing, class weights, class-balanced sampling, loss and focal gamma, trainable backbone layers, score threshold, tiles of large images) |
| Device | *Automatic*, *CPU*, *GPU n* or *Apple GPU (MPS)*: where this run trains (see *Principles*); not part of the saved configuration |
| Selection | metric that chooses the best epoch / best run, per type: classification accuracy (default) or macro F1; detection, instance segmentation and keypoints mAP50-95 (default) or mAP50; semantic segmentation mIoU (default) or pixel accuracy. Higher is better, except for the error metrics (RMSE and MAE, `catalog.LOWER_IS_BETTER`): the best epoch, the plateau schedule, the ranking of a grid and the comparison then take the lowest value (the spec says `lower_is_better`). Two epochs with the same value: the later one is kept only when its tie-breaker is higher (the PCK@0.1 for keypoints; the mean over the validation objects of their best box IoU, or mask IoU for instances, with a prediction of their class; for semantic segmentation the mean probability given to the right class; for YOLO the lower validation box loss), and patience counts from it |

**Resize policy.** A photo becomes the square input of the network (`image_size`) by one of three rules, the
`resize` hyperparameter: **stretch** (both sides scaled to the square, the proportions change), **letterbox** (the
longer side fits, bands of a neutral grey fill the rest, nothing is cut) or **centre crop** (`center_crop`: the
shorter side fits, the edges are cut). Every model has the same rule in training, in evaluation on the validation
and test parts, in pre-annotation (docs/PREANNOTATE.md) and in the ONNX file, which keeps it in its metadata
(`resize`, `image_size`, `mean`, `std`) because the photo is resized outside the graph. Boxes, masks and
keypoints go through the same transformation into the network and back to the photo, so predictions come back
in the photo's own coordinates. The policy is saved with the weights (and on the model card); a model saved
before the policy existed is read as it was trained (stretched for classification and segmentation, the photo as
it is for detection). In semantic segmentation the letterbox bands, and the corners a rotation uncovers, are
marked "ignore" in the mask (255, the loss's `ignore_index`): they count in no class, neither in the loss, the
class weights nor the metrics (#2847); objects that a centre crop cuts away entirely are dropped from the target.
The default is `stretch`, and `letterbox` for the torchvision detectors, instance segmentation and keypoint
models.

**Learning rate schedule and warmup.** The `scheduler` is one of: `none` (constant), `cosine` (half a cosine
down to 0), `step` (divided by 10 at every third of the epochs), `onecycle` (rises over the first 30 % of the
steps, then falls; it has its own ramp, so `warmup_epochs` is not used with it) or `plateau` (divided by 10 when
the selection metric on validation has not improved for 2 epochs). `warmup_epochs` (0 to 50, default 0; 1 for
the torchvision detectors) raises the rate linearly from almost 0 to the full value over that many epochs, which
steadies fine-tuning and detectors started from COCO weights. The warmup cannot be longer than the
training (`warmup_epochs` above `epochs` is refused with `warmup_exceeds_epochs`), and an early stopping
`patience` (0 = off) must be below `epochs` (else `patience_exceeds_epochs`: it could never stop the run); in a
grid search every combination counts. Runs saved before this rule still resume as they were. All workers (classification, detection,
instance segmentation, keypoints, semantic segmentation) apply the same schedule, set step by step; the rate at
the end of each epoch is kept as `lr` in `metrics.jsonl`.

**Class imbalance.** When one class has far more examples (or pixels) than the others, a plain cross-entropy can
settle for the common class: a semantic model that only predicts the background shows an mIoU of 0 and a high pixel
accuracy. Two model-specific hyperparameters, both off by default, counter it:

- `class_weights`: `none` (default) or `inverse`. With `inverse` each class weighs the inverse of its frequency in
  the **training** part (images per class in classification, pixels per class in semantic segmentation, the
  background included), scaled to a mean of 1 and capped so that the heaviest class weighs at most 10 times the
  lightest. The weights used are written to the training log.
- `loss`: classification takes `cross_entropy` (default) or `focal` (cross-entropy that counts easy examples less;
  `focal_gamma`, 0 to 5, default 2, sets how much, and is read only with `focal`); semantic segmentation takes
  `cross_entropy` (default), `dice` (one minus the mean Dice overlap of the classes) or `cross_entropy_dice` (the
  two added). The class weights also apply to the focal and Dice terms.

When a semantic model only predicts the background, try `class_weights=inverse` and `loss=cross_entropy_dice`;
when a classifier ignores its rare classes, try `class_weights=inverse` (and `focal` if the rare classes are also
the hard ones). Both change the loss values, so compare runs by the selection metric, not by the loss. Instance
segmentation, detection, keypoint and YOLO models do not have these options.

**Class-balanced sampling (#328).** With few images of a class, drawing those images more often often works better
than only weighing the loss, in detection too. The model option `sampling` (classification, detection, instance,
keypoint and semantic segmentation models; not regression, not YOLO, whose trainer has no sampler) decides how the
**training** part is drawn; validation and test are never resampled:

- `uniform` (default): every image once per epoch, shuffled.
- `balanced`: an image weighs the inverse of the number of training images of its rarest class (images without any
  object count as one more class), so every class comes up about as often.
- `repeat_factor` (LVIS): a class present in a share `f` of the training images below 0.1 gets the factor
  `sqrt(0.1 / f)`; an image takes the factor of its rarest class, 1 for the others.

With `balanced` and `repeat_factor` an epoch draws as many images as the part has, with replacement and with the
run's seeded generator (so the order is the same for the same seed, and a resume restores it): the number of
batches, and so the learning rate schedule, does not change. The training log says the choice and how much more
often the heaviest image is drawn than the lightest; `setup.sampling` in `run.json` keeps it. Check the rare
classes with the per-class metrics.

`balanced` or `repeat_factor` and `class_weights=inverse` each correct the imbalance on their own; together they
correct it twice (#884). With 900 and 100 images, `balanced` already shows the two classes 50/50 and the 9x weight
still multiplies the rare one, so the model leans towards it and its probabilities are no longer calibrated. The
combination is allowed, but the new-run dialog says so (for a grid, how many of its trainings combine them) and the
worker writes a `double_compensation` warning in the training log and on the run. Choose one of the two unless the
rare classes are meant to be favoured.

**Tiles of large images (#331).** Aerial or inspection photos with objects of a few pixels lose them when the
photo is resized to the input size. Every detection and instance segmentation model, of every family
(torchvision, Hugging Face, YOLO), has three model settings, off by default:

- `tile_size` (0 to 4096, a multiple of 32; 0 = whole images): the side of the square tiles. Best near the
  model's input size (`image_size`), so a tile is barely resized.
- `tile_overlap` (0 to 0.5, default 0.2): the share of a tile the next one covers again, so an object on a border
  is whole in one of them.
- `tile_min_visible` (0 to 1, default 0.25): an object cut by a tile stays in it when at least this share of its
  area is inside; smaller pieces (slivers) are left out of that tile.

With `tile_size` above 0, ActiveLabel cuts the dataset version before the worker starts (`training/tiling.py`):
tiles advance by `tile_size * (1 - tile_overlap)` and the last one of a row or column is moved back to end on the
edge, so every tile is whole (a photo smaller than a tile on a side has one tile on that side, as large as the
photo). The crops are written to the run's temporary folder (removed when the run ends), with the EXIF rotation
applied; boxes are clipped to the tile and polygons clipped to it (Sutherland-Hodgman), and a piece less than a
pixel wide or high is dropped. The **training** part keeps every tile with an object and as many tiles without one
(at least one per photo), drawn with the run's seed; **validation and test** keep every tile, so the metrics also
count false detections on the background. The worker trains on the tiles like on any photo, so the curves and
metrics of the run are those of tiles; *Evaluate* on the saved model measures whole images predicted by tiles.
When no tile of the training or validation part keeps an object the run fails with `tiles_no_objects` (larger
tiles or a smaller visible share help); an image that cannot be read, with `tiles_unreadable_image`. A model of
another kind refuses the settings (`tiles_kind_unsupported`). The settings can be a grid list like any
hyperparameter. `run.json` records `tiling` (`size`, `overlap`, `min_visible`, and `photos` and `tiles` per part;
in a grid, on each child), *What the training used* shows it, and a model saved from the run keeps it on its card
(`tiling` in `model.json`): pre-annotation and evaluation then start from the same tiles (docs/PREANNOTATE.md).
Runs saved before the settings existed resume as they were (at their defaults the settings stay out of the
`digest`).

**Reproducibility (#327).** The seed (`seed`) seeds Python, NumPy and PyTorch, the generator that shuffles or
draws the training images, and every data loader process (each seeds `random` and NumPy from the torch seed the
loader gives it, `options.seed_worker`), so the augmentations repeat too. On a GPU the torchvision, timm,
transformers and segmentation-models workers load with 4 processes, opened once for the whole training
(`persistent_workers`: new ones at every epoch cost seconds on Windows); on the CPU they load in the training
process itself. `deterministic` (off by default) also
asks PyTorch for deterministic algorithms (`torch.use_deterministic_algorithms` with `warn_only`, deterministic
cuDNN without benchmark, the cuBLAS workspace on CUDA): two runs with the same configuration on the same computer
and software then give the same metrics. On the CPU training already repeats with the same seed; on a GPU the
mode is slower, and an operation without a deterministic version warns in the log instead of failing. YOLO maps
it to Ultralytics' own `deterministic`, which is on by default there (the catalogue keeps that default). The
worker records `setup.reproducibility` in `run.json`: `seed`, `deterministic`, `loader_seeds`, `python`,
`platform`, `torch`, `cuda`, `cudnn` and `numpy`; with the packages, the ActiveLabel version, the `digest` and
`config.yaml` (dataset version and its fingerprint, augmentation techniques) it is what a run needs to be repeated.
The run's details show it under *Reproducibility* (*Reprodutibilidade*), and *Repeat* starts from it.

**Mixed precision and batch size.** `amp` (`auto`, `on`, `off`; default `auto`) trains in float16 with a gradient
scaler on a CUDA GPU, which is faster and lighter; `auto` and `on` use it on CUDA only, and the CPU and Apple
GPUs always train in full precision (asking for `on` there adds a warning, not an error). Evaluation passes stay
in full precision. A loss that is not finite stops the run with a text that suggests turning `amp` off or lowering
the learning rate. What was really used is recorded in `run.json` (`setup`: `device`, `amp`, `batch_size`) and shown in the
run's details (*What the training used* / *O que o treino usou*, with the batch asked for when it was halved), next
to the curves of the loss, the score and the learning rate of each epoch. On a
CUDA GPU the worker first tries one training step with the batch size asked for: when the GPU runs out of memory
the batch is **halved**, again and again, down to the smallest batch the model accepts (1 image, or 2 for semantic
segmentation), and each halving is a warning saying which batch size the training went on with (`warnings` in
`run.json`, and a `warning:` line in the log). If not even the smallest batch fits, the run fails with a text that
suggests a smaller image size or the CPU. The CPU and MPS are not probed.

**Last batch of one image (#998).** Batch norm cannot train on a single image, so when the training part
would end an epoch with a batch of one image (5 images in batches of 4), the classification, detection
(instance and keypoints too), regression and segmentation workers drop that batch; the image is drawn again in
another epoch, since the training part is shuffled. Validation and test keep every image. A batch of one image
that still happens (a training part of one image, or a batch size of 1 on a network with batch norm) fails with
`single_image_batch`.

**Gradient accumulation (#319).** `accumulate` (1 to 64, default 1) is the number of batches whose gradients add
up before each optimizer step: the **effective batch** is `batch_size` × `accumulate`, with the memory of one batch,
which steadies batch statistics and the updates when only 2 to 8 images fit. Each loss is divided by the batches
of its group, so the step is the one of the larger batch; a last, shorter group at the end of an epoch is a step
too. The learning rate schedule (warmup included) counts optimizer steps, not batches. The worker records
`accumulate` and `effective_batch` in `setup`, and the run's details show the effective batch when it differs
from the batch. A run made before the option existed resumes as it was: options added later count in the
`digest` only when they differ from the model's default (`runner.LATER_OPTIONS`).

**Weight EMA and gradient clipping (#330).** Two cheap ways to steady short trainings with little data, both off
by default. `ema` keeps an exponential moving average of the weights, updated after every optimizer step with a
decay of `min(0.999, (1 + n) / (10 + n))` after `n` steps (so the average follows the first, fast-changing
weights); floating-point buffers such as batch-norm statistics are averaged too. With it on, the validation of
each epoch, the choice of the best epoch, `best.pt` (the model that is saved and exported) and the test part use
the averaged weights; `last.pt` keeps the training weights and the average (`resume.ema`), so a resumed run goes
on with both. `grad_clip` (0 to 100, 0 = off) scales the gradients down so that their global norm is at most that
value before each step (after unscaling them with mixed precision). Both are recorded in `setup` and shown in the
run's details. Ultralytics always keeps an EMA and clips at a norm of 10 by itself, so the YOLO models do not
offer the two options (an older configuration that has them is accepted and they are dropped).

**Resume, warnings and failures.** A failed or cancelled single run that kept a checkpoint (`checkpoint_epoch` in
`run.json` and its `last.pt`) shows **Resume** (*Retomar*): it goes on from that epoch with the same number and
settings (`POST /api/projects/{id}/runs/{n}/resume`); it is refused when the configuration or the data changed since,
and grid and all-folds runs cannot be resumed by hand yet. The card and the details of a run show its warnings and its failure
in the interface language, by their codes (`tr.warn.*`, `error.*`); a run made before the codes keeps the text it has.

**Data augmentation.** The `augmentation` level (default `light`; `none` for regression) is a preset (`none`, `light`, `standard`,
`strong`) or `custom`. Each preset is a list of techniques for the model's kind of task (the same techniques the
workers applied before they could be chosen); `custom` takes the list from the `augmentations` option of the
configuration, `[{"name", "params"}]`, checked against the catalogue (`training/augmentations.py`,
`GET /api/training/augmentations?type=`: levels, and per kind of task the techniques with their settings and the
list of each preset). A technique may be given once, and RandAugment and TrivialAugment cannot be used together.
Techniques: classification — random resized crop, horizontal and vertical flip, rotation, RandAugment or
TrivialAugment, colour jitter, blur, greyscale, random erasing, mixup and cutmix; detection and instance
segmentation — flips, rotation, zoom (scale jitter), shift, colour jitter, blur, greyscale; keypoints — the
same without the vertical flip; semantic segmentation — the same as detection plus random resized crop.
Geometric techniques move boxes, masks and keypoints with the image; a horizontal flip of keypoints needs the
left/right `flip_pairs`. The default pairs are the project's (its keypoint schema, docs/DESIGN.md, frozen in the
dataset version): a flip that gives no `flip_pairs` takes them, a flip that gives its own keeps them (an empty
list when no point has a mirror twin), and without either the run is refused (`augmentation_flip_pairs_required`).
The keypoint presets include the flip only when the project has defined its pairs (without them their `light`
varies brightness and contrast slightly instead, so it is not the same as `none`; `GET /api/training/augmentations`
takes `project_id` to answer the presets with the project's pairs). The runner resolves the level into `spec.json` (`augmentations`) and records it in `run.json`;
the worker applies exactly that list, in catalogue order, to the training images only, and writes it to the log.
Configurations made before techniques could be chosen have no list and keep their preset.

In the *New run* dialog the level is a choice and, under it, **Augmentation techniques** lists the techniques of
the chosen level with their settings (chance, angle, zoom range and so on, each with a hint) and a one-line
description; ticking or unticking a technique or changing a setting makes the level *Custom*, and choosing a
preset again reloads its list (for keypoints, a *Left-right pairs* field takes the points that swap places in a
mirror image, such as `0-1, 2-3`, starting from the project's pairs; when the project has not defined them, the
dialog says so before the flip is turned on). In a grid search, *Custom* cannot be compared with other levels: choose it
alone, or compare only presets.

There is no label conversion step. The runner writes a `spec.json` in the run's temporary folder (absolute
image paths, class indexes and the labels of each part, plus the model and hyperparameters); the worker
process reads it and builds the targets in memory (class indexes, torchvision targets, masks drawn from
polygons for semantic segmentation). A version needs images in the training and validation parts that
have labels (docs/DATASETS.md).

Each kind of model trains on **one shape** of the labels: a box for detection, polygons (three or more
points) for instance segmentation, polygons for semantic segmentation (a box stands in for a polygon only
there), and points for keypoints, all with the same number of points. The geometry is the truth: the box of
an instance comes from its polygons (a stored box that disagrees is not used, so box and mask match), and a
pose box is the stored box grown to hold every visible point. Polygons follow the pixel-edge convention of CVAT and
COCO (pixel *i* covers *i* to *i* + 1): a pixel belongs to the mask when its centre is inside a ring, so a
square with edges on 50 and 60 gives 10 × 10 pixels, the mask pycocotools draws. A label of another class or without
that shape is left out of the spec; a version whose images have labels but none usable for the model is
refused when the run starts, with a text that asks for a new version (a new version leaves such labels out
and says so, docs/DATASETS.md). A run is also refused (400 `dataset_classes_removed`) when its version has
classes the project no longer has.

The *New run* dialog keeps the hyperparameters closed behind one line that says whether they are the
*default values* or how many differ (*+{n}*), and tells which packages the first run installs when the
training environment lacks them.

**Switching the model in the dialog.** The values the person has changed are kept when the new model has the
same hyperparameter and accepts the value (within its limits); a value it does not accept, or one the person did
not touch, takes the new model's default. A line under the model says what changed: *Switching to {model}:* then,
for example, *learning rate now 0.0001 (default)*, *image size back to 224 (640 does not suit this model)*,
*{p}: new parameter*, *{p}: does not apply*, *kept: epochs, seed*, and *same hyperparameters and defaults* when
nothing differs (at most four changes are listed, then *+N*). The selection metric and the start (transfer,
fine-tuning, from scratch) are reset in the same way when the new model does not have the chosen one.

During the run: phases (`environment`, `preparing`, `training`, `evaluating`), epoch progress,
loss and validation metric per epoch (live curves), cancel. At the end the test part (if the
version has one) is evaluated with the best epoch.

Besides the selection metric, the results of a keypoint model carry the object-keypoint-similarity mAP
(`kp_map50`, `kp_map50_95`, as in COCO: the tolerance of each point is described under *Metrics*) and
PCK@0.1; those of an instance
segmentation model carry the mask mAP (`mask_map50`, `mask_map50_95`). The default selection metric of both is
that own mAP (`kp_map50_95`, `mask_map50_95`): a model is ranked by what it draws; the box mAP can still be
chosen.

A grid search or a run over *all folds* of a K-fold version trains several **children**, one after
another in the same place of the queue (never two at once, on the run's device) and the same temporary folder: every child works in it and uses its download caches, so the pretrained
weights are downloaded once per run and reused by the next children (they are deleted with the folder when
the run ends). Children are ordered by grid combination, then fold; at most 50
trainings per run (models × combinations × folds). In the work queue the job of the run counts **epochs** over every
child (`done` / `total` of `/api/queue`), so its time left covers the whole run; a child that stops before its
last epoch (`patience`, a failure) takes the epochs it did not train out of the total. A child that fails is recorded and the others go on; the
run fails only if every child fails, or when the failure would repeat in every child: then the grid **stops
early**. It stops at a child whose preparation fails (its spec or tiles), at a failure with a systematic code
(images missing or changed on disk, `dataset_images_missing` / `dataset_images_changed`; a device that is not
there, `device_unavailable` / `device_invalid`; the pretrained weights that cannot be downloaded, for example
without internet, `weights_download_failed`), and when the first two children fail with the same code. A
failure without a code or out of GPU memory (`out_of_memory`: another batch size or model may fit) never stops
it. The children left get the status `skipped` (never started, not failed), `run.json` records `stopped_at`
(the child that stopped it) and the run fails with that child's code and message. At the end the combinations are ranked by the mean of the
selection metric on validation over their folds (± standard deviation); a value that is not a finite number
(NaN or infinity, from a training that diverged) counts as missing, shown as "—", so it ranks last and is never
the best. The best fold of the best
combination is the run's result: its curves, results and weights are copied to the run's folder, and
the other children keep their curves and results but no weights. The weights do not pile up during the run
either: after each child only those of the best child so far (among the combinations whose children all
ended) and of the combination in progress stay on disk. A run that is **cancelled**, or a grid that stopped
early, still ranks the children that finished: `results.json` gets the ranking with `partial: true`, and its
best (only a combination whose children all ended, done or failed, can be the best; there may be none) is
copied to the run's folder like a finished run's, while every other child's weights are deleted. The ranking value (the mean over folds)
is the run's headline value; the weights of a model saved from such a run are those of the best fold,
not an average. So the run card shows the headline value labelled *mean over the folds*, while the
validation values of its results, of the model card (*best fold*, with the mean beside it) and of the
comparison tables are those of the best fold; the table says so. The screen shows the ranking (or,
while running, every child with its status) and the curves of any child.

## Metrics

How every score is computed (`training/workers/`, `training/runner.py`). Validated against
scikit-learn (classification, segmentation) and pycocotools `COCOeval` (box, mask and keypoint AP) on random
cases, and against hand-computed examples (`tests/activelabel/training/test_metrics_validation.py`).

| Metric | Definition | Conventions |
|---|---|---|
| Accuracy (classification) | correct / images | all classes |
| Precision, recall, F1 per class | TP/(TP+FP), TP/(TP+FN), 2PR/(P+R) | 0 when the denominator is 0 (no error); `support` = true images of the class |
| Macro F1 | unweighted mean of the per-class F1 | over the classes present in the truth **or** the predictions (as scikit-learn); a class absent from both is left out |
| Confusion matrix | `matrix[true][predicted]` | image counts (classification), pixel counts (segmentation, index 0 = background), object counts (detection, instances, keypoints: `confusion`, the background last, see below) |
| IoU, Dice per class (segmentation) | TP/(TP+FP+FN), 2TP/(2TP+FP+FN) | from one confusion matrix summed over all images of the part (not a mean of per-image scores) |
| mIoU, mean Dice | mean over the object classes | the background is left out of the means (reported as `background_iou`); a class absent from truth and prediction is left out |
| Pixel accuracy | correct pixels / pixels | background included |
| AP, mAP50, mAP50-95 (box, mask) | COCO: detections ranked by score over the whole part; greedy match, per image, to the unmatched object of the class with the highest IoU ≥ t; precision made monotone; mean of the precision at 101 recall points (0, 0.01 … 1; 0 beyond the last recall reached) | mAP50 at IoU 0.50 (required among the thresholds), mAP50-95 the mean over 0.50:0.05:0.95; mean over the classes with ground truth in the part. Every detection the model returns is used (up to 100 per image): `score_thresh` only limits what a saved model shows or pre-annotates |
| Keypoint mAP (`kp_map50`, `kp_map50_95`) | AP as above with OKS instead of IoU: OKS = mean over the labelled points of exp(−d² / (2·s²·(2σ)²)) | s² = 0.53 × the area of the object's box (COCO's ratio of a person's outline to its box, also Ultralytics'); σ per point (#878): the `sigmas` of the keypoint schema when it has one per point, COCO's 17 values when the points are COCO's body (`nose`, `left_eye` … `right_ankle`, in that order), otherwise 0.07 for every point, whatever their number; `results.json` keeps them as `oks: {sigmas, area_factor}`. A pose without any labelled point is ignored (not counted, and a detection on it is neither a hit nor a miss), as COCO does. Results without `oks` were measured with σ = 1/K and s² = the whole box area: their keypoint mAP is higher, the more so the fewer the points (a point 20 % of the box side off had OKS 0.98 with 2 points; it is now 0.15), and is not comparable with newer runs |
| PCK@0.1 | labelled points within 0.1 × the longer side of the object's box / labelled points | predictions with score ≥ 0.5 are paired with objects of the same class at box IoU ≥ 0.5 (greedy by score); the points of an unpaired object count as wrong |
| MAE, RMSE, R² (regression) | per target: mean absolute error, root of the mean squared error, 1 − squared error / total variance, over the images with a value of the target | `mae`, `rmse` and `r2` are the means over the targets that have values; `mae_norm` and `rmse_norm` the means of each target's error divided by its standard deviation in the training part (the selection with several targets, #885); R² is 0 when the real values of a target do not vary; `per_target` has each target's scores, `nmae`, `nrmse` and `count`; `points` keeps up to 2000 `[real, predicted]` pairs over the targets for the charts |
| K-fold mean ± std | mean of the per-fold validation values and their **population** standard deviation (ddof = 0) | not a pooled metric over all folds; folds have about the same size |

Segmentation metrics are measured on the images resized to the run's `image_size` by the run's resize policy
(both sides for `stretch`), not at their original resolution, so every image weighs the same number of pixels;
with `letterbox` the added bands are left out (they are not part of the photo). Box and mask IoU between an image's detections and its objects
is a matrix of size (detections × objects): an image with no objects or no detections gives an empty matrix, so
its detections are false positives and its objects misses, and a mask pair whose union is empty has IoU 0. For
instance segmentation the box of an object is the extent of its polygons, and for a pose the stored box grown to
hold every visible point, so box, mask and keypoints agree. No metric is rounded in the
results; the interface rounds only for display. A part without images gives 0 for every metric.

### One evaluation for every family (YOLO included)

Box, mask and keypoint mAP, curves and the confusion matrix come from one evaluator,
`training/workers/coco_metrics.py` (`DetectionEvaluation`), for the torchvision and transformers worker and
for the YOLO worker (#882). Ultralytics' own validation is not COCO's: it interpolates the precision on its
own grid, matches every IoU threshold at once and keeps up to 300 detections per image, so its mAP of the
same model is usually a little higher and cannot be ranked with the others. The YOLO worker therefore keeps
Ultralytics' numbers for its epochs (the `epoch` events, the curve of the run and the choice of the best
epoch), and once training ends scores the best weights again on the validation and test parts: each photo is
predicted with confidence 0 and at most 100 detections (full-resolution masks), its objects are those of the
label files (masks filled with the pixel-edge convention above), and the numbers come from
`DetectionEvaluation`. `results.json` then has `map_source: "coco"` and, in `val`, Ultralytics' numbers of the
best epoch under `ultralytics`. YOLO runs made before this have no `map_source`: their mAP is Ultralytics'
(the comparison marks it).

### AP by object size

Detection, instance and keypoint runs (torchvision, transformers and YOLO) also write `by_size` to the `val`
and `test` parts (#886): the box AP50 and AP50-95 of the objects of each size, with how many objects there are.

```json
"by_size": {"tiny": {"map50": 0.41, "map50_95": 0.18, "objects": 37},
            "small": {"...": "..."}, "medium": {"...": "..."},
            "large": {"map50": null, "map50_95": null, "objects": 0}}
```

The sizes are those of the box sizes chart (`curation/distributions.py`, `AREA_BUCKETS`): the area of the box
relative to the photo, under 1 % (`tiny`), 1 to 5 % (`small`), 5 to 25 % (`medium`) and 25 % or more
(`large`). The photo is the one the model sees without the bands `letterbox` adds (the whole input with
`stretch` and `center_crop`). Each size is measured as COCO's `areaRng`: the objects of other sizes are ignored,
and so is a detection of another size that matches nothing; the mean is over the classes with objects of that
size. A size without objects has `null` (the run detail shows a dash, not 0). It is validated against
pycocotools `COCOeval` with the same ranges. The run detail shows it as *By object size* (*Por tamanho de
objeto*). Older runs have no `by_size`.

### Curves by confidence threshold

Detection, instance segmentation and keypoint runs (torchvision, transformers and YOLO) add `curves` to the
`val` and `test` parts of `results.json`, from the evaluation pass the run already does (#322):

```json
"curves": {
  "iou": 0.5, "match": "box",
  "confidence": [0.0, 0.01, 0.02, "...", 1.0],
  "classes": {"cat": {"precision": ["..."], "recall": ["..."], "f1": ["..."], "support": 12}},
  "all": {"precision": ["..."], "recall": ["..."], "f1": ["..."]}
}
```

For each class with ground truth in the part, `precision`, `recall` and `f1` are those of the detections whose
confidence is at least each value of `confidence` (101 values, 0 to 1, so at most 101 points per curve and
class; 4 decimals). A detection is right when it matches an object of its class at IoU 0.5 with the same greedy
matching as mAP50, by box IoU (`match: "box"`, detection and keypoints) or mask IoU (`"mask"`, instance
segmentation). Where no detection is that confident precision is 1 and recall 0, as in scikit-learn and
Ultralytics. `all` is the mean of the classes' curves. The detection worker computes them in
`training/workers/curves.py` (numpy only), for YOLO too (runs made before #882 have Ultralytics' own
curves, `p_curve`, `r_curve` and `f1_curve` sampled at the same 101 confidences). The run detail
draws precision × recall and F1 × confidence with a class picker (*All classes (mean)* first, then the classes
with the most objects) and the same numbers as a table (*Show as a table*: every 0.1 of confidence). Runs made
before this have no `curves` and show no charts.

The validation part also has the **suggested confidence threshold** (#323): `suggested_threshold`, the
confidence where the F1 of `all` is highest, and `suggested_thresholds`, the same for each class (a class
whose F1 is 0 everywhere has none). F1 is flat between two detections' scores, so the middle of the first run
of the highest values is taken (2 decimals). The test part has no suggestion of its own: it is measured at the
validation's. The F1 chart marks it, and saving the run as a model copies both onto the card (`model.json`),
where pre-annotation takes `suggested_threshold` as its default confidence (docs/PREANNOTATE.md). Older runs and
models have none and keep the default of their kind.

### Confusion matrix of objects

Detection, instance and keypoint runs (torchvision, transformers and YOLO) also write a `confusion` to each
part (#324):

```json
"confusion": {"classes": ["cat", "dog"], "other": false, "missing": true,
              "matrix": [[9, 1, 2], [0, 7, 1], [3, 0, 0]], "iou": 0.5, "threshold": 0.42}
```

Real class in rows, predicted in columns, the background (*(none)*) last: its row counts the detections that
found nothing (false positives), its column the objects nobody found (misses). Only the detections with a
confidence of at least `threshold` count: the validation's suggested threshold, in the test part too (0.25, the
default of a pre-annotation, when the validation suggests none). They are paired with the objects at IoU 0.5 or
more (box IoU, mask IoU for instances: as the curves), the most confident detection first, with a free object
of its own class when there is one, otherwise with one of another class, so the off-diagonal cells are the
classes the model swaps. It is computed in `training/workers/curves.py` (`image_pairs`,
`ConfusionAccumulator`) during the evaluation the run already does.

The format is the one of the evaluation of a saved model in FiftyOne (#611, `curation/evaluation_fiftyone.py`),
and the run detail draws it with the same table. The two answer different questions: the run's matrix is
computed by the worker at training time, on the run's validation and test parts as they were split, without
FiftyOne, and lets a detection pair with an object of another class; the evaluation in FiftyOne runs later on a
saved model, against the labels as they are now, with FiftyOne's own per-class matching (a box of the wrong
class is a false positive plus a miss, never an off-diagonal cell) and keeps only the 20 most frequent classes.
Classification and semantic segmentation keep their `confusion_matrix` (images, pixels). YOLO runs made
before #882 have no matrix of objects.

## Quality alerts

When a run ends, `training/quality.py` reads its `results.json` and `metrics.jsonl` and stores `alerts` (a list of
`{code, params}`) in `run.json`; the run card shows a warning badge with their number and the run details list them
(texts `tr.alert.<code>` in `i18n/`). They are warnings only: saving the run as a model stays allowed. A finished
run made before the alerts gets them when it is listed (from its results; the validation-size check needs the
dataset version and is only done at the end of a run). For a grid or all-folds run the alerts are those of the
best child, whose results and curves are the run's own. Like every output of the tool, they are a hint for a person
to review, not a validated verdict. On the run's card the alerts are a badge ("2 quality alerts", a button): it opens the
run's *Details* at the alerts list, so the texts are reachable by click, touch and keyboard (they were only a tooltip).
The thresholds are named constants in the module.

| Code | When | What to try |
|---|---|---|
| `metric_zero` | the selection metric is 0, NaN or empty | check that the labels match the task, train more epochs, lower the learning rate, start from pretrained weights |
| `only_background` | segmentation: mIoU below 0.01 while the pixel accuracy is at least 0.5 | the model predicts only background: more epochs, a higher learning rate for the head, more or larger objects, class weights or Dice loss if the run offers them |
| `single_class` | classification: one class takes at least 95% of the predicted images | balance the classes (more images of the others), lower the learning rate, check the labels |
| `class_zero` | a class has score 0 (recall, AP50 or IoU) while the mean of the classes is above 0 (not with `single_class`, which already explains it) | add examples of that class and check its labels |
| `class_far_below` | a class scores under half the mean of the classes, and the mean is above 0.2 (at most 5 classes named) | same: more and cleaner examples of that class |
| `val_worse_than_train` | at the best epoch the validation loss is at least 2 times the training loss and at least 0.1 higher | overfitting: more data or augmentation, a smaller model, early stopping (patience) |
| `few_val_images` | fewer than 10 images in the validation part (or fold) | make a version with a larger validation part, or use K-fold |
| `few_val_per_class` | classification: a class with fewer than 2 validation images | the score of that class is not reliable: add images or change the split |

## Storage

`<project>/runs/r<N>/` (numbers never reused):

| File | What |
| --- | --- |
| `config.yaml` | everything needed to repeat the run (dataset version and its fingerprint, model, start, mode, hyperparameters including the resize policy, scheduler and mixed-precision choice, the list of augmentation techniques of a `custom` level, seed) — no device or path |
| `run.json` | `name` (up to 80 characters), `note` (500) and `tags` (up to 10 of 30 characters; a run made before them has them empty), status, times, the device asked for (`device_choice`) and the one found (`device`: PyTorch, CUDA and MPS availability, GPU name), `setup` (`device`, `amp`, `batch_size` the training really used), `warnings` (for example a halved batch), `resize`, the augmentation techniques applied, package versions, ActiveLabel version, child runs (grid / folds) |
| `metrics.jsonl` | one line per epoch: losses and validation metrics |
| `results.json` | best epoch, validation and test metrics (confusion matrix, per-class metrics and the curves by confidence threshold when the type has them) |
| `best.pt`, `last.pt` | weights (of the best child for grid / all folds). When the run is saved as a model both leave the run: `best.pt` **moves** to the model and `last.pt` is removed |
| `log.txt` | output of the training process (every child, each after a `== c<k>: … ==` line) |
| `c<k>/` | a child of a grid / all-folds run: `config.yaml` (single mode, one fold), `metrics.jsonl`, `results.json` |

For a grid / all-folds run, `run.json` lists `children` (`id`, `combo`, `fold`, `model`, `values`, `status`,
`best`, `error`, `error_code`), `trainings`, `current` (the child training now), `best_child` and, when the grid
stopped early, `stopped_at`; `results.json`
adds `ranking` (`rank`, `combo`, `values`, `model`, `params_m`, `children`, `scores`, `mean`, `std`, `complete`, `closed`: every
child of the combination done or failed), `best_combo`, `best_child`, `best_value`, `folds`, `metric` and, for a
cancelled run or a grid that stopped early, `partial: true`.

**Models as a grid dimension.** A grid can also vary the model: the option `models` lists catalogue ids (for
example YOLO generations × sizes n/s/m/l/x, several timm architectures, or smp decoder × encoder pairs) that
do the same kind of task, and every combination of the grid lists is trained with each of them (`model` is
then the first one; a configuration without `models` has one model, as before). A grid with two or more
models needs no list of values. Each model keeps its own defaults for what the configuration leaves out (a
large YOLO keeps its small batch); every fixed value and grid value is checked against every model, and the
error names the model. The licences of all the models must be accepted. The run trains, for each combination
of values, the models from the smallest (`params_m`) to the largest, so a run cancelled half way has tried
every model; the weights of each model are downloaded once per run. A child's `values` has `model` when the
grid varies it, and its entry always has `model`; the ranking rows have `model` and `params_m`. A model saved
from such a run takes the configuration of its best child, so it is the model that child trained.

**Before a run starts.** `POST /api/projects/{id}/training/plan` takes the body of a new run and creates
nothing: it answers `count` (the trainings the selection makes), `combinations`, `folds`, `factors` (each
dimension with two values or more, in the order the run trains them: `model`, the grid names, `fold`, each
`{name, count, values}`, whose counts multiply to `count`), `max` and `warn_at` (50 and 40), `level` (`ok`,
`warn` from 40, `over` above 50), `valid` and `error` (`{code, message, params}` of the first problem, the one
creating the run would answer), `licences` (`{id, name, accepted}` of the licences the models need),
`download_mb` (the pretrained weights, once per model; 0 when every training starts from scratch), `epochs`
(planned over every training: an upper bound, since `patience` may stop a training earlier) and `estimate`.
The count is read from the selection even when it is not valid, so the dialog can say how far it is over the
limit. The estimate is a range (`seconds`, `seconds_low`, `seconds_high`) from the finished trainings of the
project: each gives the median time of its epochs per training image at a 224 px image (time grows with the
number of images and with the image area), and a planned training takes epochs × that rate × its images ×
its area, plus about ten seconds of start-up. `basis` is `history` when every model has finished trainings
of its own, `similar` when some only have others of the same kind of task (scaled by their number of
parameters, with a wider range), and `runs` the number of trainings it is based on; without any, the
estimate is `null`. It leaves out installing the training environment and downloading weights.

*Repeat* (*Repetir*) opens the *New training* dialog filled with the run's `config.yaml` (model, start, mode,
metric, fixed values or grid lists, the custom augmentation list, dataset version and fold, and the device of the
run when this computer has it): it can be started as it is or changed first. When the dataset version was deleted
the newest one is proposed, and a model that left the catalogue (or waits for its licence) is said; both in a line
at the top of the dialog. `POST /api/projects/{id}/runs/{n}/reproduce` still starts a new run with the same
`config.yaml` at once, for scripts (409 when the file of the run is missing or damaged). A run whose `config.yaml` cannot be read still appears in the list, with a
`config_error` instead of its configuration, and can be deleted. `config_error` is a stable code
(`config_missing` or `config_damaged`) with a plain `config_message`; the detail, which may name a path,
only goes to the server log.

**Cancel** kills the worker process: the run gets the status `cancelled` and keeps its partial curves
(`metrics.jsonl`) and its log, but not usable results (a grid or all-folds run: the partial ranking of the
children that finished, above), and it cannot be saved as a model (only a finished run can). Deleting a run that is running answers **409** ("cancel it before deleting"). A run
that was running when ActiveLabel stopped, closed normally (Ctrl+C) or not, ends as failed (`interrupted`) and
can be resumed from its last checkpoint; queued runs, pre-annotations and exports go back in line in their old order.
With resuming after a restart on (Settings), it goes on by itself at the next start; a grid, all-folds or
replica run keeps the trainings that finished, the one that was cut goes on from its checkpoint and the others
follow. It goes on by itself again only if it moved on since the last time.
A worker that stops by itself fails its run only after a few seconds: when the whole process tree of the
server is stopped, the worker can end an instant before the server, and its run must still count as cut by
the stop.
When ActiveLabel stopped abruptly (a crash, a closed console, a process killed from the task manager), its
workers may still be running: each worker writes `worker.json` (process id and start time, and the same for
the server that started it) in its temporary folder, and at the next start the workers found by that file or
working inside the folder are stopped, with everything they started, before the folder is removed. So a
resumed run never shares its device (GPU memory) or its run folder with an older worker. A worker that cannot
be stopped is logged and its folder is kept. A folder whose server is still running is not an orphan: its
workers are left alone and the folder is kept.

## Models (step 6)

A finished run is **saved as a model** (button *Save as model* (*Salvar como modelo*) on the run; it is
disabled, with a note, when the run has no weights any more — see below): `<project>/models/m<N>/`
holds its best weights (`best.pt`, **moved** from the run, so the weights exist once and a saved run
has no `best.pt` any more; the run keeps its curves, results and log), `config.yaml`, `results.json` and a card, `model.json` (run and
best child, model, dataset version and fingerprint, start, selection metric and value, the classes in
the order of the network's outputs, the number of points of a keypoint model, device and package
versions, size, note, exports, and the `suggested_threshold` and `suggested_thresholds` of the
validation when the run has them). A grid or all-folds run is saved with the configuration of its best child,
the one its weights were trained with: the child's `config.yaml` (single mode, one fold) and its model and start
on the card; the run's own configuration, with the grid's lists, is kept beside it as `grid.yaml`. Numbers are
never reused, a run is saved at most once, and saving removes the run's `last.pt`. The save dialog asks which
weights to keep: the PyTorch weights always, and also ONNX (every kind of model but
regression), which is then queued right after saving.

- **Public models**: *Add a public model* (*Adicionar modelo público*) adds a pretrained torchvision
  model (COCO) without local training, with a mapping from its categories to the project's classes;
  only to pre-annotate. It has no weights stored here, so it has no download and no ONNX export (the
  API answers 404 and 400). Only detection and keypoint projects have public models today; for any other
  project type the *Add a public model* button is hidden and an empty step says to save a finished training run
  (there are no public models for this project type yet). See docs/PREANNOTATE.md (Public models).
- **Own models** (#728): *Send your own model* (*Enviar modelo próprio*) adds a model trained elsewhere — the
  bridge for models trained outside ActiveLabel, for example in a separate research project: a PyTorch checkpoint
  or `state_dict` of an architecture of the catalogue (`.pt`, `.pth`, `.ckpt`, `.safetensors`), a YOLO `.pt` of
  Ultralytics, an `.onnx` file, or a Hugging Face model (a zip of its folder, or a Hub id). The card keeps its
  format, the declared licence and source, what its files told (`detected`) and the person's settings (kind of
  task, architecture, categories, input, mapping), and a check on 4 images of the project (`check`) must work
  before it pre-annotates. The file is untrusted: the app never unpickles it, and the training environment opens
  it with `torch.load(weights_only=True)`, safetensors, onnxruntime or `transformers` without remote code. It has
  no download, no export and no comparison. See docs/PREANNOTATE.md (Your own model).
- **Current model**: one model of the project is marked current (`models/current.json`, button *Make
  current*); the first
  saved model becomes current. Later steps use it to pre-annotate new tasks (see docs/PREANNOTATE.md), which are reviewed (in
  CVAT), go into a new dataset version and a new training: the loop that improves the model.
- **Renaming a class** (#521). The class list of a saved model is the names of its network's outputs, so when a
  class of the project is renamed (in CVAT, see docs/SYNC.md, or by its letter case in the project's classes) the
  name at that position of the model's `classes` is changed too and the weights keep working: the pre-annotation
  writes the new name. The card then keeps `trained_classes` (the names it was trained with, never changed
  again) and the model card shows *Classes renamed since training: gato → felino*. The `mapping` of a public
  model (its categories to project classes) follows the new name. The `classes` of the training runs and of the
  pre-annotation runs follow it as well. Dataset versions are frozen copies and keep the names they were made
  with, and so do the results of a finished run: a model trained from an old version after the rename comes out
  with the old name, which the pre-annotation screen marks as a class the project no longer has (make a new
  version). Evaluations and FiftyOne fields made earlier are not rewritten: run them again.
- **Model card** (step 6): short by design. It shows the number of classes (*{n} classes*, with a link to
  see them all) and the actions of the model; *Pre-annotate with this one* (*Pré-anotar com este*) opens
  the *Pre-annotate* tab of *Annotations* with that model chosen. The step does not need images in the
  project (a public model needs none), and an empty step offers its action: save a finished run or add a
  public model. In the dialog of a public model the mapping is summarised as *{n} of {total} project
  classes linked to a model category* (*Review* opens the choices).
- **Comparison**: tick the models to compare (the box on each card, or *Select all* in the bar above the
  list, which says how many are chosen); with two or more, a table shows one row per metric, grouped as
  validation, test, the main per-class metric and size, with the best value of each row highlighted. The
  classes with 0 in every chosen model are folded under one line. When the chosen models were trained on
  different dataset versions (#257) a warning names the versions: their validation split (and fold) differ, so
  the values are not directly comparable. A YOLO run or model scored before the shared COCO evaluation
  (#882; its results have no `map_source`) has its mAP from Ultralytics' own validation: its column is tagged
  *Ultralytics mAP* (*mAP da Ultralytics*), and a warning says so when the table mixes it with mAPs of the
  COCO evaluation (see *Metrics*). A keypoint mAP measured before the tolerance per point (#878; its results
  have no `oks`) is tagged *old convention* (*convenção antiga*): next to newer ones it is left out of the best
  of the keypoint rows and a warning says why, and a warning also appears when newer ones used different
  tolerances. The Training step compares finished runs the same way.
- A saved model whose architecture this version no longer offers is listed as *unavailable*
  (*indisponível*) and cannot pre-annotate (it can still be deleted).
- **Evaluation in FiftyOne** (#611): *Evaluate* (*Avaliar*) on a model card predicts the *test* part of the
  dataset version the model was trained on (the *validation* part when the version has no test part; the
  newest version when that one was deleted or the model is public) with the saved model, and FiftyOne
  compares the predictions with your labels. On the K-fold version it was trained on, a model of one fold is
  evaluated only on the validation part of its own fold (the only images it never saw;
  `evaluation_fold_only_own` otherwise), and a model trained on every fold only on a test part
  (`evaluation_needs_test_part` when the version has none). Public models can be evaluated too. It is a job of the global queue (device lane, cancellable, one
  at a time in a project) with three phases: *environment*, *predicting* (the prediction worker, under a
  name of its own so that cancelling an evaluation never stops a label check; a detector keeps every
  detection, as in its training run (`EVAL_SCORE_THRESH` in `workers/scores.py`), so a barely trained model is not left
  with none, and the other kinds a low confidence of 0.05 so that the doubtful predictions count; the result keeps the
  confidence used and the panel shows it) and *fiftyone*. Only the
  active images of the part that a person reviewed are evaluated (an image reviewed with no objects counts);
  the API can also choose the version, part and fold. *TTA (mirror)* (*TTA (espelhar)*) next to the button,
  or `tta: true` in the API, evaluates with test-time augmentation (#325, off by default: the model also
  predicts on the mirror image of every image and the answers are merged as in a pre-annotation, see
  docs/PREANNOTATE.md; about twice as long); the entry and the result keep `tta`, and the result line says
  *with TTA*. A model trained on tiles (#331) predicts on tiles of the same size and overlap; the result keeps
  `tiles` (the tile size, 0 for whole images) and its line says *on tiles of N px*. The predictions go to the field `eval_m<N>` of the
  project's FiftyOne dataset (`eval_m<N>_pred` for a classification, because FiftyOne's own `eval_m<N>` is
  there the field that says whether the image was right), and FiftyOne runs `evaluate_detections` (with the
  mean average precision; polygons are compared as polylines by their IoU, which needs `shapely`) or
  `evaluate_classifications` under the evaluation key `eval_m<N>`, which also writes `eval_m<N>_tp`, `_fp`
  and `_fn` per image. The evaluation is registered as a FiftyOne run (the App's *Model Evaluation* panel
  lists it; ActiveLabel also records `activelabel_evaluation_m<N>`) and the saved view `evaluation m<N>`
  holds the images evaluated. The card then shows, across the row: the main metrics (detection and
  segmentation: precision, recall, F1, mAP; classification: accuracy and macro F1), the metrics of each
  class, the confusion matrix (the 20 most frequent classes; the others are summed in *(other classes)*; for
  objects the *(none)* row and column are the objects invented and the objects missed), *See the worst
  images* (up to 50: the most false positives and misses, or the wrong classifications the model was most
  sure of), which filters *Images* to them, and *Open in FiftyOne*, which opens the App on the evaluated
  images: there open the *Model Evaluation* panel (the **+** beside the sample tabs) and choose `eval_m<N>`
  to see the matrix and compare two models. Keypoints and regression models cannot be evaluated here
  (`evaluation_task_unsupported`); without FiftyOne the answer is 501 `fiftyone_not_installed`. The state of
  each model is kept in `evaluations.json` (a cancelled or failed evaluation leaves the previous result);
  the labels are never changed. The evaluation compares with the project's labels as they are now, which may
  differ from the version's snapshot if you edited them after freezing it.
- **Deleting** a model (after confirmation) is refused with 409 while an export of it, a
  pre-annotation or an evaluation that uses it is queued or running. Its evaluation goes with it: the entry
  of `evaluations.json` and, in FiftyOne, the fields `eval_m<N>*`, the evaluation, the run and the view. The weights live in the model (they were moved from the
  run), so the run it came from stays in Training with its curves and results but **cannot be saved as a model
  again**: the runs list says `has_weights: false` for it, and its *Save as model* button is disabled with the
  note *The weights of this run went with the deleted model... To have a model, train again* (also right after
  the deletion, before the list is reloaded). Saving such a run through the API answers `run_no_weights`. A
  saved run answers `run_already_saved`; an unfinished or cancelled one `run_not_finished`.
- **Downloads**: the PyTorch weights (`.pt`, a dict with `state_dict`, `classes`, `model`, `family`,
  `image_size`, `resize` and, for classification and segmentation, `mean`/`std`).
- **Export** (#326, #661): each model card has *Export ONNX* and *Export TorchScript* for classification,
  regression, semantic segmentation, detection, instance segmentation and keypoint models of every family
  (torchvision, timm, smp, transformers, Ultralytics). The export is queued on the CPU lane of
  the global queue; the `onnx` package is installed in the training environment on the first ONNX export
  (TorchScript needs only PyTorch). The network is rebuilt without its pretrained weights (a transformers
  model reads its configuration from the Hugging Face Hub, as in training), the saved weights are loaded and
  the file is written next to them (`model.onnx`, `model.torchscript`), then offered for download. Each file is
  then compared with PyTorch on one validation image of the model's version (one with labels first, so a
  detector has objects to find) and timed; the card says *checked*, shows the difference above the tolerance,
  or says it was *not checked* when the check could not run or a detector found nothing on both sides.
  - **ONNX**: TorchScript-based exporter, opset 17, checked with `onnx.checker`. Its metadata has `resize`,
    `image_size`, `mean` and `std` (JSON lists, empty when the network normalises the image itself), `task`
    and `outputs`.
  - **TorchScript**: the network traced with `torch.jit.trace` on an example input; load it with
    `torch.jit.load` (no ActiveLabel code needed). The same metadata is the extra file `activelabel.json`
    (`torch.jit.load(path, _extra_files={"activelabel.json": ""})`). PyTorch marks TorchScript as deprecated
    in favour of `torch.export`; it still loads and runs, and ONNX is the format for other runtimes.
  - **Input**: the photo is fitted to the S×S input of the training outside the graph, by the training's
    resize policy (stretch, letterbox or centre crop, in the metadata). Classification, regression and semantic
    segmentation take `images` (N×3×S×S, normalised with `mean` and `std`; the batch size is dynamic).
    Detection, instance and keypoint models take one image `image` (3×S×S, RGB values 0..1: the network
    normalises it).
  - **Outputs**: classification `logits` (N×classes); regression `values` (N×targets, in the units of the
    targets: the normalisation learned in training is undone inside the graph); semantic segmentation
    `logits` (N×(classes+1)×S×S, class 0 is the background). Detectors: `boxes` (K×4, `x1, y1, x2, y2` in pixels of the S×S input),
    `labels` (K, int64, 1 is the first class), `scores` (K, best first); instance models add `masks`
    (K×1×S×S probabilities, inside above 0.5); keypoint models add `keypoints` (K×P×3: `x`, `y`,
    visibility) and `keypoints_scores` (K×P). K, the number of detections, is a dynamic axis: it changes with
    the image and is 0 when nothing is found. Only detections scoring at least the training's `score_thresh`
    are kept (at most 100); filter higher by `scores` as needed.
  - **Ultralytics (YOLO)**: exported by Ultralytics itself (`YOLO.export`, opset 17, batch 1, fixed size, not
    simplified; automatic installs of Ultralytics are off). Input `images` (1×3×S×S, RGB 0..1, letterboxed);
    the outputs are Ultralytics' own for the model (see Ultralytics' export documentation; the file's
    metadata, written by Ultralytics, has the class names and the input size). The AGPL-3.0 licence of
    Ultralytics also covers what you build with these files (Licences, below). Not run here against the real
    package: the tests use a fake Ultralytics.
  - **Checked**: `tests/activelabel/training/workers/test_export_onnx.py` exports small networks of each
    family with random weights and compares PyTorch with the TorchScript file and with ONNX Runtime, on an
    image where the network finds objects and on one where it finds none; the largest differences accepted
    are 0.01 for logits, scores and mask probabilities and 0.1 pixel for boxes and keypoints. Measured with
    ONNX Runtime: below 1e-5 for classification, segmentation, DETR and RT-DETR; for the torchvision
    detectors below 1e-4 for scores, a few thousandths for Mask R-CNN mask probabilities and Keypoint R-CNN
    points and up to a few hundredths of a pixel for boxes (the random box regressions of the tests magnify
    rounding). TorchScript gives PyTorch's values. Images without objects give K = 0 in both formats.
    Mask2Former's deformable attention gets its sampling grids cast to float32 in the ONNX file (the exporter
    leaves them float64, which ONNX Runtime cannot run). SegFormer (transformers) is also exported from a saved
    checkpoint through the segmentation worker and its metadata checked (#661); smp models are checked the
    same way when segmentation-models-pytorch is installed in the test environment. The ONNX checks need
    `onnx` and `onnxruntime` in the test environment and are skipped without them.

## Licences

Ultralytics is licensed AGPL-3.0, a copyleft licence that asks more than the other training packages
(PyTorch, torchvision and timm are BSD or Apache; transformers is Apache-2.0): software that uses Ultralytics and is distributed, or
offered to others as a network service, must be offered under the AGPL with its source. Using it privately to
train models does not by itself trigger that, but whoever accepts takes responsibility for how the trained
models and any service built on them are used. Read the licence text before accepting
(<https://www.gnu.org/licenses/agpl-3.0.html>) and ask your organisation when in doubt.

The weights of the `transformers` models have their own licences. DETR and RT-DETR are Apache-2.0; SegFormer
(NVIDIA) and Mask2Former (Meta) are listed as "other" on the Hub: read the licence before commercial use. The
catalogue `notes` of those models say so.

Because of this, ActiveLabel does not install or use Ultralytics until the licence is accepted:

- The acceptance is kept with its date in the workspace settings, `<workspace>/settings.json`, under
  `licences.ultralytics` (`accepted_at`, `name`). Accepting again keeps the first date.
- `GET /api/training/licences` lists the licences and whether each was accepted; `POST
  /api/training/licences/ultralytics/accept` with `{"accept": true}` records the acceptance (without
  `accept: true` it answers 400 `licence_not_confirmed`; an unknown licence 404 `licence_not_found`).
  `GET /api/training/environment?model=<id>` also tells `licence` and `licence_accepted` for that model.
- Creating a run with a YOLO model before the acceptance is refused with 400 `licence_not_accepted` (params
  `licence` and `name`). The environment never installs the package either: `TrainingEnvironment.ensure`
  raises the same error before anything is created or installed, so no other path can bypass the check.
  Models of the other families need no acceptance.

## YOLO runs

**Generations, sizes and tasks (#632).** YOLO26 (proposed first), YOLO11 and YOLOv8, each in sizes n, s, m, l and
x, for detection, instance segmentation (`-seg`), pose (`-pose`) and classification (`-cls`): every one of them has
official pretrained weights in the pinned Ultralytics (release `v8.4.0` of `ultralytics/assets`). YOLO12 is not
offered. Oriented boxes (`-obb`) exist too but wait for a project type of their own. In the catalogue `arch` is
the generation and `variant` the size; the task comes from the project type. Each size has its own batch (n and
s 16, m 8, l and x 4) and the input is 640 pixels (224 for classification). The size proposed first follows the
computer (`default_size` of `GET /api/training/environment`): `n` without a GPU, `s` on a GPU under 8 GB, `m` from
8 GB (the GPU memory is read with `nvidia-smi`). `params_m` is given for YOLO26, YOLO11 and YOLOv8 (Ultralytics'
tables).

A classification model gets one folder per class in each part (named by the class index, so Ultralytics numbers
the classes as the project does) and reports the scores of the classification worker (accuracy, macro F1, per
class, confusion matrix) from Ultralytics' confusion matrix; `mosaic` has no effect on it.

The worker `workers/yolo.py` runs in the training environment, reads the same `spec.json` and writes the same
events, metrics, `best.pt`, `last.pt` and `results.json` as the other workers, so the screens, the metrics
and *Save as model* work as they do for them. The pinned `ultralytics` version is the one of
`PINNED_VERSIONS`. How the run options become Ultralytics options:

- **Data.** The images of the version are linked (or copied) into a temporary Ultralytics dataset with one
  label file each (boxes; polygons for `-seg`; boxes and points for `-pose`), removed when the training ends.
  An object in several parts is one line (its rings joined by a zero-width cut between their closest points),
  so it is one instance, as in the torchvision and transformers workers and the COCO export.
- **Resize.** `letterbox` is what Ultralytics does itself; `stretch` and `center_crop` fit the photos and their
  labels to the square input first, as the other workers do.
- **Start.** `transfer` loads the COCO weights and freezes the backbone (10 layers; 9 for a YOLOv8 classifier,
  whose tenth layer is its head), `finetune` trains all,
  `scratch` builds the network from its `.yaml`. Ultralytics downloads the pretrained weights to the run's
  temporary folder, and its own telemetry (`sync`) is turned off.
- **Device and precision.** The device the run asked for (`cuda:N` becomes the GPU index); mixed precision on
  CUDA only (`amp`), with the same warning on the CPU. Ultralytics does not halve the batch on its own: a GPU
  out of memory fails with `out_of_memory`.
- **Optimizer, schedule, warmup.** `sgd`, `adam` and `adamw`, `lr`, `weight_decay` and `warmup_epochs` map
  directly. The `none` and `cosine` schedules map to `lrf` and `cos_lr`; `step`, `onecycle` and `plateau` do
  not exist in Ultralytics, so the YOLO models offer only `none` and `cosine` (the catalogue narrows their
  choices; any other value is refused with `param_not_choice`). A run stored before that falls back to the
  linear decay of Ultralytics (warning `yolo_scheduler_unsupported`).
  `backbone_lr_factor` has no counterpart (one learning rate for the whole network), so the YOLO models do not
  offer it (the catalogue's `without`): an older configuration that still has it is accepted and the factor is
  dropped (the worker's `yolo_backbone_lr_ignored` warning remains for a spec written before this).
- **Gradient accumulation.** Ultralytics accumulates by itself up to a nominal batch `nbs` (64): it steps
  every `round(nbs / batch)` batches. `accumulate` 1 keeps that; above 1, `nbs` becomes `batch` × `accumulate`, so
  it steps every `accumulate` batches like the other workers. The effective batch recorded in `setup` is the one
  Ultralytics uses in both cases.
- **Augmentation.** The resolved techniques become Ultralytics hyperparameters: `hflip` and `vflip`
  (`fliplr`, `flipud`), `rotation` (`degrees`), `scale_jitter` (`scale`), `translate` and `color_jitter`
  (`hsv_h`, `hsv_s`, `hsv_v`; contrast has no counterpart); every other augmentation of Ultralytics is off.
  `blur` and `grayscale` cannot be applied (warning `yolo_technique_unsupported`). Mosaic is the model's own
  `mosaic` and `close_mosaic` options (four images in one; off for the last epochs), not a technique of the
  list, because only Ultralytics can apply it.
- **Selection and patience.** The best epoch is chosen by the run's selection metric (`map50_95` or `map50`
  of the boxes; of the masks or the keypoints for instance and pose runs), not by the fitness of Ultralytics: `best.pt` is a copy of the checkpoint of that epoch, and
  patience stops the training by the same metric. A tie of that metric goes to the epoch with the lower
  validation box loss (Ultralytics' `1 - CIoU`). Instance runs also report the mask mAP, pose runs the
  keypoint mAP.
- **EMA and gradient clipping.** Built into Ultralytics' trainer (an EMA of the weights, which is what it
  saves, and a gradient norm clipped at 10): the YOLO models do not offer `ema` and `grad_clip`.
- **Resume.** `last.pt` is the checkpoint of Ultralytics (optimizer, EMA, learning rate schedule);
  `yolo_state.json` keeps the best epoch and the digest of the run. A failed or cancelled run resumes after its
  last epoch.
- **Export.** ONNX and TorchScript are made by Ultralytics' own exporter (Export, above).
- **Predictions.** Pre-annotation, evaluation and the label check run the saved `best.pt` with the engine of a
  YOLO file sent as an own model (docs/PREANNOTATE.md).

A smoke test with the real package is `tests/smoke/yolo_smoke.py` (not run by pytest): it trains a tiny model
from scratch and checks the events and files.

## Pinned package versions

A new release of PyTorch or timm must not change results or break a first install (#160), so the training
packages are installed at fixed, tested versions: `PINNED_VERSIONS` in
`src/activelabel/training/environment.py` (torch, torchvision, timm, segmentation-models-pytorch, transformers, onnx,
onnxruntime, for own ONNX models, and ultralytics). A package that
is already in the training environment at another version is installed again at the pinned one, as the
same visible step of the run. A requirement written with its own specifier (`timm>=1.0`) is left as it is.
The versions actually used are recorded in each run's `run.json`.

`CUDA_TAGS` in the same module lists the PyTorch CUDA builds (`cu130`, `cu126`, ...) that have the pinned
torch and torchvision; a driver older than the oldest one gets the CPU build (update the NVIDIA driver to
train on the GPU).

To update the versions:

1. Pick a torch release and its matching torchvision (the pairs are listed in the torchvision README), and
   check that the pair exists for every supported Python on the CPU index, on each CUDA index you keep and
   on PyPI for macOS, for example
   `pip index versions torch --index-url https://download.pytorch.org/whl/cu126 --python-version 3.12`.
2. Edit `PINNED_VERSIONS` and, when the CUDA builds of that release changed, `CUDA_TAGS` (newest first).
   Pick timm, onnx and ultralytics versions released after that torch.
3. Open a pull request. The CI job *training workers* installs exactly the pinned versions (read from the
   module) and fails if a training test is skipped; also run one short training on a GPU machine.
4. Note the change in CHANGELOG.md: results of new runs may differ from older ones.

## HTTP API (summary)

| Method | Path | What |
| --- | --- | --- |
| GET | `/api/queue?project=` | the global work queue: running and waiting jobs of every project (or of one), with lane, position and estimates (docs/DESIGN.md, *Work queue*) |
| POST | `/api/jobs/{job_id}/cancel` | cancel a waiting or running job of any kind; answers the job (`/api/queue/{job_id}/cancel` does the same and answers the queue) |
| GET | `/api/training/catalog?type=detection` | models and hyperparameter specs; `grid`: `{max, warn_at}` |
| POST | `/api/projects/{id}/training/plan` | what a run would make, without creating it (see *Before a run starts*) |
| GET | `/api/training/augmentations?type=` | augmentation levels and, per kind of task, the techniques with their settings and the list of each preset |
| GET | `/api/training/licences` | the licences to accept before a package is installed (`ultralytics`: AGPL-3.0) and whether each was accepted, with its date |
| POST | `/api/training/licences/{id}/accept` | `{"accept": true}`: record the acceptance in the workspace settings |
| GET | `/api/training/environment` | installed packages, the GPU found and `devices` (the device choices of this computer: `auto`, `cpu`, `cuda:N`, `mps`); with `?model=<id>` also `missing` (packages that model needs) and `install_needed`, which the *New run* dialog uses to say that the first run installs packages |
| GET/POST | `/api/projects/{id}/runs` | list (each run has `model_number`, the saved model made from it, and `has_weights`) / create (queued job): the configuration plus an optional `device` (default `auto`) |
| GET | `/api/projects/{id}/runs/{n}` | config, status, metrics per epoch (of the child training now, while a grid runs), results |
| PATCH | `/api/projects/{id}/runs/{n}` | `name`, `note`, `tags` (any of them, in any status; errors `run_name_too_long`, `run_note_too_long`, `run_tags_invalid`, `run_tag_too_long`, `run_tags_too_many`, `run_text_invalid`, `run_labels_missing`) | the run |
| GET | `/api/projects/{id}/runs.csv`, `/runs/{n}/metrics.csv` | `lang` (`pt` or `en`; else the language cookie or browser; `child` for a child's metrics) | the runs table (name, tags, note, status, times, duration in seconds, main configuration, data version and fingerprint, final metric of validation and test, device) / the epochs of one run, as CSV: UTF-8 with BOM, `;` and decimal comma in Portuguese, `,` and point in English |
| GET | `/api/projects/{id}/runs/{n}/children/{c}` | one child of a grid / all-folds run |
| GET | `/api/projects/{id}/runs/{n}/log?lines=200` | last lines of the log |
| POST | `/api/projects/{id}/runs/{n}/cancel`, `/reproduce`, `/resume` | cancel (a queued or running run) / new run with the same configuration at once (the screen's *Repeat* opens the dialog instead) / resume a failed or cancelled single run from its checkpoint |
| DELETE | `/api/projects/{id}/runs/{n}` | after confirmation |
| GET/POST | `/api/projects/{id}/models` | list (with results and the current model) / save a run (`{run, note}`) |
| GET | `/api/projects/{id}/models/public-catalog` | public pretrained models for the project type, with a suggested mapping |
| POST | `/api/projects/{id}/models/public` | add a public model (`{public, mapping, note}`) |
| POST | `/api/projects/{id}/models/own` | add an own model (multipart: `file` or `hub`, `label`, `licence`, `origin`, `note`) and queue its check (docs/PREANNOTATE.md, *Your own model*) |
| PATCH | `/api/projects/{id}/models/{n}/own` | its settings (`task_kind`, `model`, `categories`, `input`, `num_keypoints`, `mapping`, `label`, `licence`, `origin`); a change of how it runs sets its check back to `pending` |
| POST | `/api/projects/{id}/models/{n}/check`, `.../check/cancel` | queue the check of an own model (4 images of the project) / cancel it |
| GET/PATCH/DELETE | `/api/projects/{id}/models/{n}` | card and results / note, `current` / delete (after confirmation) |
| POST | `/api/projects/{id}/models/{n}/export` | queue an export (`{"format": "onnx"}` or `"torchscript"`; `export_not_available` for a kind that cannot be exported) |
| GET/POST | `/api/projects/{id}/models/{n}/evaluation`, `.../evaluation/cancel` | the evaluation in FiftyOne: state and result / queue it (`{device, version?, part?, fold?}`) / cancel (docs/DESIGN.md has the answers and errors) |
| GET | `/api/projects/{id}/models/{n}/download/{pytorch\|onnx\|torchscript}` | the weights or the export as a file |

## Status

Done: catalogue, training environment, runner, YOLO models in the training dialog after the licence is accepted, resume of a run, classification, detection, semantic segmentation,
instance segmentation (Mask R-CNN) and keypoints (torchvision), grid search and all folds, the step 5 screen (Treinamento), and step 6
(Modelos) with save, current model, comparison, download and ONNX and TorchScript export of every kind.

Pre-annotation works with classification, detection, keypoint, instance segmentation, semantic
segmentation and regression models (docs/PREANNOTATE.md).

## Image orientation

The workers apply the EXIF orientation of each photo when they load it (training, evaluation and
pre-annotation), so a photo stored rotated is seen upright, as in the gallery and in the annotation tools.
