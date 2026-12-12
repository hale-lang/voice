#!/usr/bin/env bash
# Writes runtimes/unsloth/requirements.lock: every Python package of voice's
# trainer image, pinned by version and by the sha256 of each of its wheels,
# for CPython 3.12 on linux arm64 and x86_64 (the image is Ubuntu 24.04,
# glibc 2.39). Resolved with uv, once per architecture, from the pins below;
# the two resolutions must agree on every version but xformers, which is
# left out (see XFORMERS).
#
#   runtimes/unsloth/lock.sh
#
# Needs uv (https://docs.astral.sh/uv) and network; run it when a pin below
# moves, and commit what it writes with the Dockerfile's change.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# the pins: Unsloth and its zoo (released together), bitsandbytes for 4-bit
# QLoRA (its CUDA 13.0 library carries the GB10's sm_121), and PyTorch's own
# CUDA 13.0 build (PyPI's: sm_80 to sm_120 machine code and compute_120 PTX,
# which the GB10 runs as sm_120 code; Unsloth asks for torch below 2.15)
cat > "$work/requirements.in" <<'EOF'
unsloth==2026.12.7
unsloth-zoo==2026.12.6
bitsandbytes==0.50.2
torch==2.14.1
torchvision==0.29.1
EOF

# XFORMERS: Unsloth asks for xformers on x86_64 alone. Its PyPI wheel is
# Python alone and loads no kernels against this torch (mslk, which it pulls
# in, is an empty placeholder), so Unsloth runs PyTorch's SDPA attention on
# both architectures, as it does on arm64; the image installs --no-deps, and
# check-env.py holds every other requirement
for arch in aarch64 x86_64; do
  uv pip compile "$work/requirements.in" --python-version 3.12 --python-platform "$arch-manylinux_2_39" \
    --only-binary :all: --generate-hashes --no-header --no-annotate --quiet -o "$work/$arch.txt"
done

python3 - "$work/aarch64.txt" "$work/x86_64.txt" "$here/requirements.lock" <<'PY'
import re, sys
LEFT_OUT = {"xformers", "mslk"}
def parse(path):
    out, cur = {}, None
    for line in open(path):
        m = re.match(r"^([A-Za-z0-9._-]+)==([^ ;\\]+)", line)
        if m:
            cur = m.group(1).lower()
            out[cur] = [m.group(2), set()]
        for h in re.findall(r"--hash=(sha256:[0-9a-f]{64})", line):
            out[cur][1].add(h)
    return out
a, x = parse(sys.argv[1]), parse(sys.argv[2])
blocks = []
for n in sorted(set(a) | set(x)):
    if n in LEFT_OUT:
        continue
    if n not in a or n not in x or a[n][0] != x[n][0]:
        sys.exit("lock.sh: %s resolves differently on the two architectures" % n)
    hashes = sorted(a[n][1] | x[n][1])
    blocks.append("%s==%s \\\n" % (n, a[n][0]) + " \\\n".join("    --hash=%s" % h for h in hashes))
head = """# Every Python package of voice's trainer image (runtimes/unsloth), pinned by
# version and hash, for CPython 3.12 on linux arm64 and x86_64. Written by
# runtimes/unsloth/lock.sh, which names the pins it was resolved from; edit
# that, not this. The image installs exactly this file (--no-deps), and
# check-env.py holds every requirement of every package here to it.
"""
open(sys.argv[3], "w").write(head + "\n".join(blocks) + "\n")
print("lock.sh: %d packages" % len(blocks))
PY
