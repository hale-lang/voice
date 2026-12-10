#!/usr/bin/env python3
"""Write recipes/README.md's table of the shipped recipes from recipes/*.json,
between its `<!-- recipes -->` and `<!-- /recipes -->` markers. Run by
scripts/catalog-refresh.sh after it writes the recipes; by hand after editing one."""
import json
import pathlib
import re

root = pathlib.Path(__file__).resolve().parent.parent
readme = root / "recipes" / "README.md"
SERVED = {"gguf": "llama.cpp, on Metal or CUDA", "safetensors": "vLLM, on CUDA", "mlx": "MLX, on Metal",
          "exl3": "TensorFold, on CUDA across two nodes"}
# a model that answers no text is served by the runtime its contract names
# (lib/work serves_contract), said with the contract
SERVED_AS = {
    ("transcription", "safetensors"): "vLLM, on CUDA (transcription)",
    ("image", "safetensors"): "stable-diffusion.cpp (sd-server), on CUDA",
}


def served_by(r, v):
    """What serves a variant: by its recipe's contract and its format, else by its format alone."""
    return SERVED_AS.get((r.get("contract", "generative"), v["format"])) or SERVED.get(v["format"])


def download(v):
    """What a node fetches for a variant: its files, and its file sets' (a manifest and what it lists)."""
    n = sum(f["bytes"] for f in v["files"])
    for s in v.get("file_sets", []):
        n += s["manifest"]["bytes"] + s["bytes"] if "manifest" in s else sum(f["bytes"] for f in s["files"])
    return n

rows = ["| Recipe | License | Variants (download) | Served by |", "|---|---|---|---|"]
for path in sorted((root / "recipes").glob("*.json")):
    r = json.loads(path.read_text())
    variants, served = [], []
    for v in r["variants"]:
        gb = download(v) / 1e9
        variants.append(f"`{v['id']}` ({gb:.1f} GB)")
        by = served_by(r, v)
        if by and by not in served:
            served.append(by)
    rows.append(f"| `{r['id']}` | {r['license']['name']} | {', '.join(variants)} | {'; '.join(served)} |")

text = readme.read_text()
table = "<!-- recipes -->\n" + "\n".join(rows) + "\n<!-- /recipes -->"
new, n = re.subn(r"<!-- recipes -->.*?<!-- /recipes -->", lambda _: table, text, flags=re.S)
if n != 1:
    raise SystemExit(f"{readme}: no <!-- recipes --> ... <!-- /recipes --> markers")
readme.write_text(new)
print(f"wrote {readme.relative_to(root)}: {len(rows) - 2} recipes")
