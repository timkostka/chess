"""Export a rookognition model (models/pieces.pt) for vision/rookognition.js.

    ../rookognition/.venv/Scripts/python tools/export_rookognition.py ../rookognition/models/pieces_32.pt vision/pieces

Writes <out>.json (classes, input size, normalisation, layer list) and <out>.bin (float16 weights,
batch norm folded into the convolutions). With --check DIR it also writes test vectors to DIR:
random inputs at the model's image size and the logits PyTorch gives for them, for checking the JavaScript port.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import torch


def fold(conv_w: torch.Tensor, bn: dict[str, torch.Tensor], prefix: str, eps: float = 1e-5):
    scale = bn[f"{prefix}.weight"] / torch.sqrt(bn[f"{prefix}.running_var"] + eps)
    w = conv_w * scale[:, None, None, None]
    b = bn[f"{prefix}.bias"] - bn[f"{prefix}.running_mean"] * scale
    return w, b


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("model", help="checkpoint saved by rookognition's train.py")
    p.add_argument("out", help="output path without extension, e.g. vision/pieces")
    p.add_argument("--check", help="directory to write test vectors to")
    args = p.parse_args()

    ckpt = torch.load(args.model, map_location="cpu", weights_only=True)
    sd = {k: v.float() for k, v in ckpt["state_dict"].items()}
    chunks, layers, offset = [], [], 0

    def put(t: torch.Tensor) -> int:
        nonlocal offset
        arr = t.detach().numpy().astype(np.float16).ravel()
        chunks.append(arr)
        start = offset
        offset += arr.size
        return start

    # features.<block>.<i>: 0 conv, 1 bn, 2 relu, 3 conv, 4 bn, 5 relu, 6 maxpool
    for block in range(4):
        for conv, bn in ((0, 1), (3, 4)):
            w, b = fold(sd[f"features.{block}.{conv}.weight"], sd, f"features.{block}.{bn}")
            layers.append({"type": "conv", "cin": w.shape[1], "cout": w.shape[0], "w": put(w), "b": put(b)})
        layers.append({"type": "maxpool"})
    layers.append({"type": "gap"})
    fc_w, fc_b = sd["head.2.weight"], sd["head.2.bias"]
    layers.append({"type": "linear", "cin": fc_w.shape[1], "cout": fc_w.shape[0], "w": put(fc_w), "b": put(fc_b)})

    meta = {
        "source": "rookognition PieceNet, exported by tools/export_rookognition.py",
        "classes": ckpt["class_names"],
        "size": ckpt["image_size"],
        "mean": 0.5,
        "std": 0.5,
        "layers": layers,
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    np.concatenate(chunks).tofile(out.with_suffix(".bin"))
    out.with_suffix(".json").write_text(json.dumps(meta, indent=1) + "\n")
    print(f"wrote {out.with_suffix('.bin')} ({offset * 2} bytes) and {out.with_suffix('.json')}")

    if args.check:
        import sys
        sys.path.insert(0, str(Path(args.model).resolve().parent.parent))
        from rookognition.model import PieceNet

        model = PieceNet(len(ckpt["class_names"]), width=ckpt["width"])
        model.load_state_dict(ckpt["state_dict"])
        model.eval()
        torch.manual_seed(0)
        size = ckpt["image_size"]
        x = torch.rand(4, 3, size, size)  # pixel values 0..1
        with torch.no_grad():
            logits = model((x - 0.5) / 0.5)
        check = Path(args.check)
        check.mkdir(parents=True, exist_ok=True)
        x.numpy().astype(np.float32).tofile(check / "inputs.bin")
        logits.numpy().astype(np.float32).tofile(check / "logits.bin")
        print(f"wrote test vectors to {check}")


if __name__ == "__main__":
    main()
