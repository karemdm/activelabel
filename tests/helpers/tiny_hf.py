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


def _towers():
    """Text and vision settings of a tiny image-text model (vocabulary of 100 tokens, 32-pixel images)."""
    text = {
        "hidden_size": 16,
        "intermediate_size": 16,
        "num_hidden_layers": 1,
        "num_attention_heads": 2,
        "vocab_size": 100,
        "max_position_embeddings": 16,
        "bos_token_id": 0,
        "eos_token_id": 2,
        "pad_token_id": 1,
    }
    vision = {
        "hidden_size": 16,
        "intermediate_size": 16,
        "num_hidden_layers": 1,
        "num_attention_heads": 2,
        "image_size": 32,
        "patch_size": 16,
    }
    return text, vision


def tiny_clip(hf):
    tf = hf.transformers
    text, vision = _towers()
    return tf.CLIPModel(tf.CLIPConfig(text_config=text, vision_config=vision, projection_dim=8))


def tiny_siglip(hf):
    tf = hf.transformers
    text, vision = _towers()
    return tf.SiglipModel(tf.SiglipConfig(text_config=text, vision_config=vision))


def tiny_clip_processor(hf):
    return hf.transformers.CLIPImageProcessor(
        size={"shortest_edge": 32}, crop_size={"height": 32, "width": 32}
    )


class TinyTokenizer:
    """Stands in for a Hub tokenizer: a text becomes 6 token ids from its characters, then the end token."""

    def __init__(self, torch):
        self.torch = torch
        self.calls = []

    def __call__(self, texts, padding=True, truncation=True, return_tensors="pt"):
        self.calls.append(padding)
        ids = [[3 + (ord(c) % 90) for c in (t + "      ")[:6]] + [2] for t in texts]
        return {
            "input_ids": self.torch.tensor(ids),
            "attention_mask": self.torch.ones(len(ids), 7, dtype=self.torch.long),
        }


def tiny_sam2(hf, side=128):
    """A SAM 2.1 network and processor for images of ``side`` pixels (side a multiple of 64)."""
    tf = hf.transformers
    backbone = tf.Sam2HieraDetConfig(
        hidden_size=8,
        image_size=[side, side],
        blocks_per_stage=[1, 1, 2, 1],
        embed_dim_per_stage=[8, 16, 32, 64],
        num_attention_heads_per_stage=[1, 1, 1, 1],
        window_size_per_stage=[4, 4, 4, 4],
        global_attention_blocks=[3],
    )
    vision = tf.Sam2VisionConfig(
        backbone_config=backbone,
        backbone_channel_list=[64, 32, 16, 8],
        backbone_feature_sizes=[[side // 4] * 2, [side // 8] * 2, [side // 16] * 2],
        fpn_hidden_size=32,
    )
    config = tf.Sam2Config(
        vision_config=vision,
        prompt_encoder_config=tf.Sam2PromptEncoderConfig(hidden_size=32, image_size=side, patch_size=16),
        mask_decoder_config=tf.Sam2MaskDecoderConfig(
            hidden_size=32, mlp_dim=64, num_attention_heads=2, iou_head_hidden_dim=32
        ),
    )
    images = tf.Sam2ImageProcessor(
        size={"height": side, "width": side}, mask_size={"height": side // 4, "width": side // 4}
    )
    return tf.Sam2Model(config), tf.Sam2Processor(image_processor=images, target_size=side)


#: Letters and the dot, the only text the tiny tokenizers of the open-vocabulary models read.
LETTERS = "abcdefghijklmnopqrstuvwxyz."


def tiny_owl(hf, arch="owlvit"):
    """A tiny OWL-ViT (``owlvit``) or OWLv2 (``owlv2``) with its processor: 32-pixel input, 2x2 patches."""
    tf = hf.transformers
    vocab = {}
    for c in LETTERS:
        vocab[c] = len(vocab)
        vocab[c + "</w>"] = len(vocab)
    # OWL ignores a query whose first id is 0, and CLIP pools the text at the highest id: specials go last
    bos, eos = len(vocab), len(vocab) + 1
    vocab.update({"<|startoftext|>": bos, "<|endoftext|>": eos})
    tokenizer = tf.CLIPTokenizer(vocab=vocab, merges=[])
    tokenizer.model_max_length = 16
    name = {"owlvit": "OwlViT", "owlv2": "Owlv2"}[arch]
    layers = {"hidden_size": 16, "intermediate_size": 32, "num_hidden_layers": 1, "num_attention_heads": 2}
    text = {
        **layers,
        "vocab_size": len(vocab),
        "max_position_embeddings": 16,
        "bos_token_id": bos,
        "eos_token_id": eos,
    }
    config = getattr(tf, f"{name}Config")(
        text_config=text, vision_config={**layers, "image_size": 32, "patch_size": 16}, projection_dim=16
    )
    square = {"height": 32, "width": 32}
    if arch == "owlvit":
        images = tf.OwlViTImageProcessor(size=square, crop_size=square)
    else:
        images = tf.Owlv2ImageProcessor(size=square)
    processor = getattr(tf, f"{name}Processor")(image_processor=images, tokenizer=tokenizer)
    model = getattr(tf, f"{name}ForObjectDetection")(config).eval()
    for (
        param
    ) in model.box_head.dense2.parameters():  # random box heads give empty boxes: use the patch priors
        param.data.zero_()
    return model, processor


def tiny_grounding_dino(hf, max_text_len=32):
    """A tiny Grounding DINO and its processor; the BERT vocabulary keeps the ids of [CLS], [SEP] and dot."""
    tf = hf.transformers
    words = ["[PAD]", *(f"[unused{i}]" for i in range(99)), "[UNK]", "[CLS]", "[SEP]", "[MASK]"]
    words += [f"filler{i}" for i in range(1012 - len(words))] + [".", *LETTERS[:-1], "cat", "dog"]
    tokenizer = tf.BertTokenizer(vocab={w: i for i, w in enumerate(words)})
    backbone = tf.ResNetConfig(
        embedding_size=8,
        hidden_sizes=[8, 16, 16, 16],
        depths=[1, 1, 1, 1],
        out_features=["stage2", "stage3", "stage4"],
    )
    text = tf.BertConfig(
        vocab_size=len(words),
        hidden_size=32,
        num_hidden_layers=1,
        num_attention_heads=2,
        intermediate_size=32,
        max_position_embeddings=64,
    )
    config = tf.GroundingDinoConfig(
        backbone_config=backbone,
        text_config=text,
        use_timm_backbone=False,
        use_pretrained_backbone=False,
        d_model=32,
        num_queries=6,
        encoder_layers=1,
        decoder_layers=2,
        encoder_ffn_dim=16,
        decoder_ffn_dim=16,
        encoder_attention_heads=2,
        decoder_attention_heads=2,
        num_feature_levels=3,
        encoder_n_points=1,
        decoder_n_points=1,
        max_text_len=max_text_len,
    )
    images = tf.GroundingDinoImageProcessor(size={"shortest_edge": 32, "longest_edge": 64})
    processor = tf.GroundingDinoProcessor(image_processor=images, tokenizer=tokenizer)
    return tf.GroundingDinoForObjectDetection(config).eval(), processor


def tiny_sam2_video(hf, side=128):
    """A SAM 2.1 video predictor and processor for frames of ``side`` pixels (side a multiple of 64).

    The memory of the video model is 64 channels wide whatever the configuration, and its object pointers are
    split into pieces of that width: the hidden size is 128 (two pieces).
    """
    tf = hf.transformers
    backbone = tf.Sam2HieraDetConfig(
        hidden_size=8,
        image_size=[side, side],
        blocks_per_stage=[1, 1, 2, 1],
        embed_dim_per_stage=[8, 16, 32, 64],
        num_attention_heads_per_stage=[1, 1, 1, 1],
        window_size_per_stage=[4, 4, 4, 4],
        global_attention_blocks=[3],
    )
    vision = tf.Sam2VisionConfig(
        backbone_config=backbone,
        backbone_channel_list=[64, 32, 16, 8],
        backbone_feature_sizes=[[side // 4] * 2, [side // 8] * 2, [side // 16] * 2],
        fpn_hidden_size=128,
    )
    config = tf.Sam2VideoConfig(
        vision_config=vision,
        image_size=side,
        prompt_encoder_config=tf.Sam2VideoPromptEncoderConfig(
            hidden_size=128, image_size=side, patch_size=16
        ),
        mask_decoder_config=tf.Sam2VideoMaskDecoderConfig(
            hidden_size=128, mlp_dim=64, num_attention_heads=2, iou_head_hidden_dim=32
        ),
        memory_attention_hidden_size=128,
        memory_attention_num_layers=1,
        memory_attention_feed_forward_hidden_size=32,
        memory_attention_rope_feat_sizes=[side // 16, side // 16],
        memory_encoder_hidden_size=128,
        mask_downsampler_embed_dim=128,
        memory_fuser_embed_dim=128,
        memory_fuser_intermediate_dim=32,
    )
    images = tf.Sam2ImageProcessor(
        size={"height": side, "width": side}, mask_size={"height": side // 4, "width": side // 4}
    )
    videos = tf.Sam2VideoVideoProcessor(size={"height": side, "width": side})
    processor = tf.Sam2VideoProcessor(image_processor=images, video_processor=videos, target_size=side)
    return tf.Sam2VideoModel(config), processor
