"""Tiny Hugging Face networks built from configurations (nothing is downloaded), for the worker tests.

Each builder takes the ``hf_models`` worker module (its ``transformers``) and the number of labels.
"""


def tiny_detr(hf, labels=2):
    tf = hf.transformers
    backbone = tf.ResNetConfig(
        embedding_size=8, hidden_sizes=[8, 16, 16, 16], depths=[1, 1, 1, 1], out_features=["stage4"]
    )
    config = tf.DetrConfig(
        backbone_config=backbone,
        num_queries=5,
        d_model=16,
        encoder_layers=1,
        decoder_layers=1,
        encoder_ffn_dim=16,
        decoder_ffn_dim=16,
        encoder_attention_heads=2,
        decoder_attention_heads=2,
        num_labels=labels,
    )
    return tf.DetrForObjectDetection(config)


def tiny_rtdetr(hf, labels=2):
    tf = hf.transformers
    backbone = tf.RTDetrResNetConfig(
        embedding_size=8,
        hidden_sizes=[8, 16, 16, 16],
        depths=[1, 1, 1, 1],
        out_features=["stage2", "stage3", "stage4"],
    )
    config = tf.RTDetrConfig(
        num_labels=labels,
        num_queries=5,
        d_model=16,
        encoder_hidden_dim=16,
        decoder_layers=1,
        backbone_config=backbone,
        encoder_in_channels=[16, 16, 16],
        decoder_in_channels=[16, 16, 16],
        num_feature_levels=3,
        encoder_ffn_dim=16,
        decoder_ffn_dim=16,
        encoder_attention_heads=2,
        decoder_attention_heads=2,
    )
    return tf.RTDetrForObjectDetection(config)


def tiny_mask2former(hf, labels=2):
    tf = hf.transformers
    swin = tf.SwinConfig(
        embed_dim=32,
        depths=[1, 1, 1, 1],
        num_heads=[1, 1, 1, 1],
        out_features=["stage1", "stage2", "stage3", "stage4"],
        image_size=64,
        window_size=2,
    )
    config = tf.Mask2FormerConfig(
        num_labels=labels,
        num_queries=5,
        hidden_dim=32,
        mask_feature_size=32,
        feature_size=32,
        encoder_layers=1,
        decoder_layers=2,
        dim_feedforward=16,
        num_attention_heads=2,
        encoder_feedforward_dim=16,
        backbone_config=swin,
    )
    return tf.Mask2FormerForUniversalSegmentation(config)


def tiny_segformer(hf, labels=3):
    tf = hf.transformers
    config = tf.SegformerConfig(
        num_labels=labels,
        hidden_sizes=[8, 16, 16, 16],
        depths=[1, 1, 1, 1],
        num_attention_heads=[1, 1, 1, 1],
        decoder_hidden_size=16,
    )
    return tf.SegformerForSemanticSegmentation(config)
