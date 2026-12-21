#!/bin/bash
# The vision encoder's path, rehearsed on the runtime's archive: what the runtime image's Python must hold for the
# encoder the archive ships (vision/), the images it reads, and its health check, with no GPU and no network.
#
#   vision-dry-run.sh OUT
#
# OUT  a writable directory: the encoder's log and summary.md
#
# Run inside the runtime image (no GPU, --network none) with the unpacked archive at /engine, read-only. It checks the
# encoder's files against the archive's own list of them, imports everything the encoder imports for images, reads a
# PNG, a JPEG, a WebP and a cut-off JPEG (the recipe's fallback) into the ViT's patches as the encoder does, then starts
# the encoder as the node will, with PyAV refused (video is not shipped), and asks for its health check. It proves the
# images' CPU path and the process, not the ViT: that runs on a GPU, with the model's weights.
set -euo pipefail
out=${1:?OUT}
e=/engine; v=$e/vision
mkdir -p "$out"
sum=$out/summary.md

# the conditions this proves: no network, no GPU
if python3 -c 'import socket; socket.create_connection(("github.com", 443), 5)' 2>/dev/null; then
  echo "the network is reachable: run this with --network none" >&2; exit 1
fi
if ls /dev/nvidia[0-9]* >/dev/null 2>&1; then echo "a GPU is visible: run this without one" >&2; exit 1; fi
export PYTHONDONTWRITEBYTECODE=1

# the encoder's files are the ones the archive lists, by sha256
sed -n 's|  tools/vision/|  |p' "$v/SOURCE.txt" | (cd "$v" && sha256sum --quiet --strict -c -)

# what the encoder imports for images, the codecs Pillow reads them with, and each image read as the encoder reads it
python3 - "$v" > "$out/images.md" <<'EOF'
import importlib, io, json, sys
from types import SimpleNamespace
v = sys.argv[1]
missing, rows = [], []
for name in ("torch", "PIL", "numpy", "safetensors"):
    try:
        m = importlib.import_module(name)
        rows.append(f"| `{name}` | {getattr(m, '__version__', '?')} |")
    except ImportError as err:
        missing.append(f"{name} ({err})")
if missing:
    raise SystemExit("the image lacks what the vision encoder imports: " + ", ".join(missing))
from PIL import Image, features
for codec in ("jpg", "webp", "zlib"):
    if not features.check(codec):
        raise SystemExit(f"the image's Pillow cannot read {codec}")
sys.path.insert(0, f"{v}/inference")
import image_processor as ip
args = SimpleNamespace(**json.load(open(f"{v}/inference/config.json")))
img = Image.effect_noise((1280, 960), 64).convert("RGB")
pictures = {}
for fmt in ("PNG", "JPEG", "WEBP"):
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    pictures[fmt] = buf.getvalue()
# a JPEG cut off in its scan: Pillow refuses it, the recipe's fallback (jpeg_recovery.py) reads what arrived
pictures["JPEG, cut off"] = pictures["JPEG"][: len(pictures["JPEG"]) * 2 // 3]
try:
    Image.open(io.BytesIO(pictures["JPEG, cut off"])).convert("RGB")
    raise SystemExit("Pillow read the cut-off JPEG itself: the fallback is not exercised")
except OSError:
    pass
print("| Module | Version |\n|---|---|")
print("\n".join(rows))
print("\n| Image | Bytes | ViT patches | Rows in the prompt |\n|---|---|---|---|")
for label, raw in pictures.items():
    patches, n_vit_h, n_vit_w, n_llm_h, n_llm_w = ip.load_image({"data": raw}, args)
    types = ip.image_token_types(n_llm_h, n_llm_w)
    assert patches.shape[0] == n_vit_h * n_vit_w, (label, patches.shape)
    assert types.numel() == ip.num_image_tokens(n_llm_h, n_llm_w), label
    print(f"| {label} | {len(raw)} | {n_vit_h} x {n_vit_w} | {types.numel()} |")
EOF

# the encoder as the node starts it (its settings at the recipe's defaults), PyAV refused, and its health check: one
# frame {"ping": true}, answered {"ok": true} with no rows. The weights load at its first image: the model is not here.
model=$(mktemp -d)
port=18950
MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=131072 MALLOC_TRIM_THRESHOLD_=131072 python3 -c '
import runpy, sys
sys.modules["av"] = None
sys.argv[0] = sys.argv[1]
del sys.argv[1]
runpy.run_path(sys.argv[0], run_name="__main__")
' "$v/vision_encoder.py" --model "$model" --host 127.0.0.1 --port "$port" --max-images 50 --max-rows 40000 \
  --idle-unload-s 0 --cache-mib 0 > "$out/encoder.log" 2>&1 &
pid=$!
stop() { kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }
trap stop EXIT
up=""
for _ in $(seq 1 120); do
  if ! kill -0 "$pid" 2>/dev/null; then echo "the vision encoder exited:" >&2; cat "$out/encoder.log" >&2; exit 1; fi
  if python3 - "$port" 2>/dev/null <<'EOF'
import json, socket, struct, sys
def exact(s, n):
    b = b""
    while len(b) < n:
        c = s.recv(n - len(b))
        if not c:
            raise EOFError
        b += c
    return b
with socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=2) as s:
    s.settimeout(2)
    req = b'{"ping":true}'
    s.sendall(struct.pack("<I", len(req)) + req)
    (n,) = struct.unpack("<I", exact(s, 4))
    hdr = json.loads(exact(s, n))
    (rows,) = struct.unpack("<Q", exact(s, 8))
    assert hdr == {"ok": True} and rows == 0, (hdr, rows)
EOF
  then up=1; break; fi
  sleep 1
done
[ -n "$up" ] || { echo "the vision encoder never answered its health check:" >&2; cat "$out/encoder.log" >&2; exit 1; }

{
  echo "## The vision encoder ($(sed -n 1p "$v/SOURCE.txt" | cut -d' ' -f3 | cut -c1-12)), without a GPU or network"
  echo
  echo "Python $(python3 -c 'import sys; print(sys.version.split()[0])'); Pillow reads JPEG, WebP and PNG; PyAV refused."
  echo
  cat "$out/images.md"
  echo
  echo "\`vision_encoder.py\` started from \`/engine/vision\` answered its health check at 127.0.0.1:$port."
} > "$sum"
cat "$sum"
