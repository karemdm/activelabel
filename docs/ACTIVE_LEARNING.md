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
small summary of the model's confidence, kept in `preannotations/p<N>.signals.json` (next to the run's log) when
the run ends well. Its images are those of the run (its task and scope); a run made before this summary existed
has none and has to run again. Every value goes from 0 (the model is sure) to 1 (as unsure as it gets). A run
with test-time augmentation (docs/PREANNOTATE.md, #325) summarises the merged answer of the image and its mirror
image: averaged probabilities and pixel confidences, fused boxes (an object only one view found counts with half
its score, so the two views disagreeing raises the uncertainty).

| Kind of model | Strategy | Uncertainty |
| --- | --- | --- |
| Classification | Entropy (default) | entropy of the class probabilities divided by `log(number of classes)` |
| | Margin | `1 - (p1 - p2)`: the two most likely classes are close |
| | Least confidence | `1 - p1`: even the chosen class is not likely |
| Detection, keypoints, instance segmentation | Mean box confidence (default) | `1 -` the mean confidence of the objects kept at the run's minimum confidence |
| | Lowest box confidence | `1 -` the confidence of the most doubtful object kept |
| | Count disagreement | share of objects whose existence depends on the threshold: counted from half the run's minimum confidence (loose) and from halfway between it and 1 (strict), `(loose - strict) / loose` |
| Semantic segmentation | Mean pixel confidence | `1 -` the mean over the pixels of the highest class probability |
| Regression | — | no confidence: only diversity can choose |

For detection the summary keeps the candidate objects down to half the run's minimum confidence (after the class
choice, overlap removal and the most detections, like the labels), so it also sees the objects the model
hesitated about. An image where the run kept no object but saw weaker candidates is as unsure as its best
candidate is weak; an image without any candidate scores 0.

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
suits the first round, before any model exists. Embeddings with more than 50 dimensions are reduced with PCA
first; k-means and PCA use a fixed seed, so the same choice gives the same batch. When fewer candidates have
embeddings than wanted, the ranking fills the batch. A batch has at most 500 images (they are opened by their ids).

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
| POST | `/api/projects/{id}/active-learning/suggest` | `{run, strategy, diversity, count}` (`run` null: diversity only; empty `strategy`: the default of the run's kind) | `{items: [{id, name, uncertainty}], pool, candidates, kind, strategy}`; 404 `al_run_not_found`, 409 `similarity_map_needed`, 400 `al_strategy_invalid`, `al_diversity_invalid`, `al_count_invalid`, `al_needs_scores`, `al_nothing_to_suggest` |
| POST | `/api/projects/{id}/active-learning/rounds` | `{images, run, strategy, diversity}` | `{round, new}`; 400 `al_images_invalid`, 404 `al_run_not_found` |
| GET | `/api/projects/{id}/active-learning/rounds/{n}` | | the round with its images; 404 `al_round_not_found` |
| GET | `/api/projects/{id}/active-learning/review` | | `{items: [{id, confidence}]}`, the least confident first (images without a confidence last) |

The code is in `activelabel/active_learning/` (`uncertainty`, `diversity`, `signals`, `suggest`, `rounds`) and
`activelabel/web/active_learning_api.py`; the summaries are made by `training/workers/predict.py`.
