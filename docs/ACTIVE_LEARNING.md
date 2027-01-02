# ActiveLabel — active learning: the next images to annotate

The cycle is *pre-annotate → choose the next images → annotate → train again*. The choice is made in
**Annotations → Next images** (*Anotações → Próximas imagens*), one tab with three parts:

1. **Next images to annotate**: ranks the images nobody annotated yet by how unsure a model was about them
   (*uncertainty*) and picks a batch that is not redundant (*diversity*). *Start round in Images* or *Start round
   in FiftyOne* keeps the batch as a **round** and opens it: the Images gallery filtered to the batch (in the
   order of the ranking), or a FiftyOne edit session of those images (not for keypoints or regression projects,
   which the App cannot edit).
2. **Assisted review**: the images whose pre-annotations wait for review, opened in Images from the least
   confident one (the label most likely to be wrong first).
3. **Rounds**: each round with the model that chose its images (and its metric then), how many of its images are
   annotated now, and the model saved after it with its metric and the change (green when better; for a metric
   where lower is better, such as RMSE, a lower value counts as better).

## What is ranked

The *pool* is every active image that no person annotated: without labels, or with only pre-annotations waiting
for review. Images reviewed as empty count as annotated.

## Uncertainty

The uncertainty comes from a **pre-annotation run**. While a run predicts, the worker sends with each image a
small summary of the model's confidence, kept in `preannotations/p<N>.signals.json` (next to the run's log) with
each chunk of labels the run writes, so a run that stops keeps those of the images it wrote. Its images are those of the run (its task and scope); a run made before this summary existed
has none and has to run again. Every value goes from 0 (the model is sure) to 1 (as unsure as it gets). A run
with test-time augmentation (docs/PREANNOTATE.md, #325) summarises the merged answer of the image and its mirror
image: averaged probabilities and pixel confidences, fused boxes (an object only one view found counts with half
its score, so the two views disagreeing raises the uncertainty).

| Kind of model | Strategy | Uncertainty |
| --- | --- | --- |
| Classification | Entropy (default) | entropy of the class probabilities divided by `log(number of classes)` |
| | Margin | `1 - (p1 - p2)`: the two most likely classes are close |
| | Least confidence | `1 - p1`: even the chosen class is not likely |
| Detection, keypoints, instance segmentation | Object entropy (default) | the highest binary entropy `-(p log2 p + (1-p) log2(1-p))` over every candidate object, also those below the run's minimum confidence: 1 for an object at 0.5, 0.29 at 0.95 or 0.05 |
| | Mean box confidence | `1 -` the mean confidence of the objects kept at the run's minimum confidence |
| | Lowest box confidence | `1 -` the confidence of the most doubtful object kept |
| | Count disagreement | share of objects whose existence depends on the threshold: counted from half the run's minimum confidence (loose) and from halfway between it and 1 (strict), `(loose - strict) / loose` |
| Semantic segmentation | Mean pixel confidence | `1 -` the mean over the pixels of the highest class probability |
| Regression | — | no confidence: only diversity can choose |

For detection the summary keeps the candidate objects down to half the run's minimum confidence (after the class
choice, overlap removal and the most detections, like the labels), so it also sees the objects the model
hesitated about. An image where the run kept no object but saw weaker candidates is as unsure as its best
candidate is weak; an image without any candidate scores 0.

When to use each detection strategy:

- **Object entropy** (default): the image holds at least one object the model hesitates about, even below the
  threshold, whatever the sure objects around it. It is not capped at `1 -` the minimum confidence, so images
  with weak candidates are not hidden behind images with one middling object.
- **Mean box confidence**: the objects the run keeps are, on the whole, weak. Candidates below the threshold only
  count when the run kept no object, so the uncertainty stays at most `1 -` the minimum confidence. It was the
  default before *Object entropy*; a project that wants its earlier batches back chooses it.
- **Lowest box confidence**: the single most doubtful kept object matters (a rare class, a costly error).
- **Count disagreement**: how many objects there are is in doubt (crowds, small objects).

The strategy used is returned with each suggestion and kept in the round.

**Images without detections.** An image where the run saw no candidate at all scores 0 with every strategy, so
the ranking never reaches it, although such images are often what the model misses: an object it never learned,
a new scene, a false negative. For detection, keypoint and instance runs, *Images without detections* reserves
10, 20 or 30 % of the batch for them (at least one image when a share is chosen; *None* by default). They are
picked by the same diversity method among themselves, k-center also counting the images already picked, and come
last in the batch; when the other candidates are too few, more of them fill it. The suggestion returns
`empty_share` (the share used) and `empty` (how many images of the batch have no detection), and the round keeps
the share.

## Diversity

The most uncertain images are often alike (the same hard scene many times). Diversity spreads the batch over the
**embeddings of the similarity map** (Curation), so it needs the map; without it only *None* is offered.

- **k-center** (default): the *core-set* choice. Each pick is the image farthest from everything already annotated
  and everything picked before it, so the batch covers the parts of the data the annotations do not cover yet.
- **Balanced groups**: the candidates are split by k-means into as many groups as images to pick, and each group
  gives its most uncertain image (without uncertainty, the one closest to the centre of the group).
- **None**: the most uncertain images, even if alike.

With a run, diversity chooses among the **3 × N** most uncertain candidates (N = the images wanted): the batch
stays uncertain and becomes varied. Without a run (*None: diversity only*), it chooses among the whole pool, which
suits the first round, before any model exists. Either way, a batch has at most one image of each group of near
duplicates found in Curation (with a run, the most uncertain of them). Embeddings with more than 50 dimensions are
reduced with PCA first; k-means and PCA use a fixed seed, so the same choice gives the same batch. Diversity
places only the images on the map (with an embedding; for the typical images of the clusters, also in a cluster):
with a run, an image it cannot place (imported after the map, or left out of every cluster) keeps the seat the
ranking alone gives it, so the most uncertain images are never dropped, and the result says how many images are
not on the map yet. When fewer candidates have embeddings than wanted, the ranking fills the batch. A batch has at
most 500 images (they are opened by their ids).

## Rounds

`<project>/active_learning.json` keeps each round: number, time, the run, model, its metric and value at that time,
strategy, diversity and the images. Starting the same batch twice in a row is one round. The *model after* a round
is the newest model saved after it started and before the next round started; the change of the metric between
the two shows whether the round helped.

## What is not done yet

- Making a new **Task** of a batch: in ActiveLabel, as in CVAT, an image belongs to exactly one task and the
  images of a task are fixed, so a batch is opened by its ids (Images, FiftyOne) instead. To annotate a batch in
  CVAT, upload those images as a new task.
- Uncertainty from several models (committee disagreement) or from test-time augmentation, and expected-error
  strategies: they need more inference runs per image.
- Training automatically after a round: the round history shows the model saved after each round, but training
  stays a step the person starts.

## HTTP API

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/projects/{id}/active-learning` | | `pool`, `annotated`, `runs` (finished runs with confidences: `number`, `model`, `model_label`, `task_name`, `finished`, `kind`, `strategies`, `scored`), `embeddings`, `methods`, `default_count`, `max_count`, `review` (images waiting for review), `rounds` (newest first, with `size`, `annotated`, `after` and `lower_is_better`) |
| POST | `/api/projects/{id}/active-learning/suggest` | `{run, strategy, diversity, count, empty_share}` (`run` null: diversity only; empty `strategy`: the default of the run's kind; `empty_share` 0..1, default 0) | `{items: [{id, name, uncertainty}], pool, candidates, kind, strategy, empty_share, empty, off_map}` (`off_map`: images still to annotate that the map does not have yet); 404 `al_run_not_found`, 409 `similarity_map_needed`, 400 `al_strategy_invalid`, `al_diversity_invalid`, `al_count_invalid`, `al_empty_share_invalid`, `al_needs_scores`, `al_nothing_to_suggest` |
| POST | `/api/projects/{id}/active-learning/rounds` | `{images, run, strategy, diversity, empty_share}` | `{round, new}`; 400 `al_images_invalid`, 404 `al_run_not_found` |
| GET | `/api/projects/{id}/active-learning/rounds/{n}` | | the round with its images; 404 `al_round_not_found` |
| GET | `/api/projects/{id}/active-learning/review` | | `{items: [{id, confidence}]}`, the least confident first (images without a confidence last) |

The code is in `activelabel/active_learning/` (`uncertainty`, `diversity`, `signals`, `suggest`, `rounds`) and
`activelabel/web/active_learning_api.py`; the summaries are made by `training/workers/predict.py`.
