"""Active learning: which images to annotate next (see docs/ACTIVE_LEARNING.md).

- :mod:`.uncertainty`: how unsure a model was about an image, from the confidence summary a pre-annotation run
  keeps of each image (:mod:`.signals`), with the strategies that fit each kind of model;
- :mod:`.diversity`: picks that are not alike, on the embeddings of the similarity map (typical images of
  the map's clusters, k-center greedy and cluster-balanced sampling);
- :mod:`.suggest`: the images still to annotate, ranked and spread out, and the review order of the
  pre-annotations;
- :mod:`.rounds`: the rounds started, kept to show the progress of the model from round to round.
"""
