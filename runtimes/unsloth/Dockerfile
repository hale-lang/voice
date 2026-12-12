# Voice's trainer for Linux on CUDA: Unsloth, PyTorch and their packages,
# every one pinned by hash (requirements.lock, written by lock.sh), and
# voice's own entrypoint (train.py), for both architectures a node runs
# (arm64 first: the DGX Spark's GB10; x86_64), each held to a digest.
#
#   docker build -f runtimes/unsloth/Dockerfile runtimes/unsloth
#
# is the image: /voice/train.py, which the node runs on the config it writes
# (runtimes/README.md, "unsloth"), with no network. It fetches nothing at
# run time: what it runs is what this file installed.

# CUDA 13.0's base image: Ubuntu 24.04 and the settings the container
# toolkit reads (NVIDIA_VISIBLE_DEVICES, NVIDIA_DRIVER_CAPABILITIES). The
# CUDA libraries are PyTorch's own, 13.0, from the lock; the driver's,
# libcuda.so.1, is the host's (R580 or later, as CUDA 13.0 asks), mounted by
# the container toolkit
FROM docker.io/nvidia/cuda:13.0.3-base-ubuntu24.04@sha256:7c7413a56200486f71f181cad9310f6fd31b6bb21816ade15fc9c1e1e927a5c1

# voice's version of the image: the tag it is published under (cuda-<version>,
# the runtime-unsloth workflow), moved whenever anything here does
LABEL org.opencontainers.image.version="0.2.0"

# Python 3.12, Ubuntu's, and a C compiler with Python's headers: Triton,
# whose kernels Unsloth's are, compiles its small GPU launcher at run time
RUN apt-get update && apt-get install -y --no-install-recommends python3.12 python3.12-venv python3.12-dev gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*

# the packages, from the lock alone (--no-deps: nothing it does not name),
# into a virtual environment of their own; check-env.py then holds each
# one's requirements to what is installed, and writes each one's license.
# Unsloth's wheel also carries Unsloth Studio (studio/, AGPL-3.0, a web app
# with installers that fetch prebuilt programs) and its command line
# (unsloth_cli/): voice runs neither, so neither is in the image
COPY requirements.lock check-env.py /voice/build/
RUN python3.12 -m venv /voice/venv \
    && PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 /voice/venv/bin/pip install -q \
        --no-deps --require-hashes --only-binary :all: -r /voice/build/requirements.lock \
    && site=$(/voice/venv/bin/python -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])') \
    && rm -rf "$site/studio" "$site/unsloth_cli" /voice/venv/bin/unsloth \
    && /voice/venv/bin/python /voice/build/check-env.py /voice/build/requirements.lock /voice/licenses \
    && rm -rf /voice/build

COPY train.py sample.jsonl sample-preference.jsonl NOTICE /voice/

# offline, whatever the node's network (it gives none); and no telemetry
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_DATASETS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 \
    UNSLOTH_DISABLE_STATISTICS=1
ENTRYPOINT ["/voice/venv/bin/python", "/voice/train.py"]
