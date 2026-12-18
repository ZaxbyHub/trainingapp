"""Build TrainingApp's Ettin scorer offline from pinned upstream files (#413).

Usage: python export-ettin.py SNAPSHOT NEW_OUTPUT_DIR
The input encoder is already INT8. Keep the small trained head in float32.
Use Python 3.11+, onnx 1.23.2, numpy 2.4.6 and safetensors 0.7.0.
"""
import argparse
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper
from safetensors.numpy import load

# cross-encoder/ettin-reranker-32m-v1 @ b33e5ceb5110773ea9cf5e00c9bedc83a8c2afdd
SHA256 = {
    "onnx/model_quint8_avx2.onnx": "7ca231b98dc591122774127865a293aae90b9a2ccb148afe8c2587d03703f8d0",
    "2_Dense/model.safetensors": "ae4d8431b8ed8afeda16dd51608c4cb7e0f810724a91423dbbb867c047285000",
    "3_LayerNorm/model.safetensors": "3e8b5ae0d2716b538d0cdd8664bef438f20a09a1b79654fc09f19560197d3274",
    "4_Dense/model.safetensors": "03aa39279659756a52fb02cd569b97f2d1fb0d8036ab74d45c4736f358389e01",
    "config.json": "a851a8c90dda8258ab60841d26cd68b69ce2e7950cf26cf7e61c8d30f9487cb9",
    "tokenizer.json": "28c5e078e4c52aa37cf0e6de1a212878f3dbd58dd1c70466298efe0b6b86db35",
    "tokenizer_config.json": "2b85302525d8c528a9e1fbaea2733472bd00d4755eae881441c8c52b90e2d600",
}


def build(source, dest):
    def read(name):
        data = (source / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != SHA256[name]:
            raise ValueError(f"Unexpected upstream Ettin file: {name}")
        return data

    model = onnx.load_from_string(read("onnx/model_quint8_avx2.onnx"))
    dense, norm, final = [
        load(read(f"{part}/model.safetensors"))
        for part in ("2_Dense", "3_LayerNorm", "4_Dense")
    ]
    graph = model.graph

    def const(name, value):
        graph.initializer.append(numpy_helper.from_array(np.asarray(value), name))

    def op(kind, output, *inputs, **kwargs):
        graph.node.append(helper.make_node(kind, inputs, [output], name=output, **kwargs))

    # Sentence Transformers 1_Pooling uses CLS, despite the base model's
    # classifier_pooling default. Reproduce modules 2 through 4 explicitly.
    const("cls_index", np.int64(0))
    const("dense_weight", dense["linear.weight"].T)
    const("sqrt_two", np.float32(np.sqrt(2)))
    const("one", np.float32(1))
    const("half", np.float32(0.5))
    const("norm_scale", norm["norm.weight"])
    const("norm_bias", norm["norm.bias"])
    const("final_weight", final["linear.weight"].T)
    const("final_bias", final["linear.bias"])
    op("Gather", "ettin_cls", "last_hidden_state", "cls_index", axis=1)
    op("MatMul", "dense", "ettin_cls", "dense_weight")
    # Exact GELU in the encoder's opset 18.
    op("Div", "scaled", "dense", "sqrt_two")
    op("Erf", "erf", "scaled")
    op("Add", "shifted", "erf", "one")
    op("Mul", "cdf", "shifted", "half")
    op("Mul", "gelu", "dense", "cdf")
    op("LayerNormalization", "normed", "gelu", "norm_scale", "norm_bias", epsilon=1e-5)
    op("Gemm", "logits", "normed", "final_weight", "final_bias")
    # The shared JS worker applies the only sigmoid.
    del graph.output[:]
    graph.output.append(helper.make_tensor_value_info("logits", TensorProto.FLOAT, ["batch_size", 1]))
    onnx.checker.check_model(model)
    data = model.SerializeToString(deterministic=True)
    config = json.loads(read("config.json"))
    config.update(architectures=["ModernBertForSequenceClassification"],
                  classifier_pooling="cls", classifier_bias=True)
    if dest.exists():
        raise FileExistsError(f"Use a fresh output path: {dest}")
    with TemporaryDirectory(dir=dest.parent) as tmp:
        stage = Path(tmp) / "model"
        (stage / "onnx").mkdir(parents=True)
        for name in ("config.json", "tokenizer.json", "tokenizer_config.json"):
            blob = json.dumps(config, indent=2).encode() if name == "config.json" else read(name)
            for root in (stage, stage / "onnx"):
                (root / name).write_bytes(blob)
        (stage / "onnx/model_quantized.onnx").write_bytes(data)
        stage.rename(dest)
    print(len(data), hashlib.sha256(data).hexdigest())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("dest", type=Path)
    args = parser.parse_args()
    build(args.source, args.dest)
