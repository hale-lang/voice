# Voice's image-generation runtime for Linux on CUDA: stable-diffusion.cpp's
# sd-server, built by runtimes/sd-server/build.sh from upstream's source at
# the release voice pins, for both architectures a node runs (x86_64,
# arm64), each held to a digest. Upstream publishes no Linux CUDA build, and
# its CUDA image is built for one architecture at a time with a web UI
# compiled in; voice builds the server alone, as it builds the decision
# runtime (runtimes/decision/Dockerfile).
#
#   docker build -f runtimes/sd-server/Dockerfile runtimes/sd-server
#
# is the image: /sd/sd-server, which the node runs with the components a
# recipe places (--diffusion-model, --llm, --vae) and the seat's key as a
# file (--api-key-file).

# the release: its tag, and the commit the tag named when it was pinned
# (the runtime-sd-server workflow holds its own copy to these)
ARG SD_TAG=master-1218-1f84309
ARG SD_COMMIT=1f843098c1f25f432846aa7e4fc11011b53ff51c

# CUDA 12.9, the first toolkit that knows the DGX Spark's GB10 (sm_121), so
# the Spark runs the build's own machine code and compiles no PTX; the
# decision runtime is built on 12.8, as llama.cpp's CUDA images, which has
# no sm_121 (build.sh says which GPUs the build is for, and why a 12.9
# runtime runs on any 12.x driver). GCC 14, as there: 13 cannot build
# ggml's CPU code for the newest Arm cores (SME)
FROM docker.io/nvidia/cuda:12.9.1-devel-ubuntu24.04@sha256:020bc241a628776338f4d4053fed4c38f6f7f3d7eb5919fecb8de313bb8ba47c AS builder
RUN apt-get update && apt-get install -y --no-install-recommends build-essential gcc-14 g++-14 cmake git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV CC=gcc-14 CXX=g++-14 CUDAHOSTCXX=g++-14
ARG SD_TAG
ARG SD_COMMIT
ARG TARGETARCH
COPY build.sh NOTICE /build/
COPY licenses /build/licenses
RUN /build/build.sh "$TARGETARCH" /out && cp /build/NOTICE /out/NOTICE

# what the image runs on: CUDA's runtime libraries (cudart, cuBLAS) and
# OpenMP for ggml's CPU code. The driver's library, libcuda.so.1, is the
# host's, mounted by the container toolkit; the image's cuda-compat package
# stands in for it on a 12.x host whose driver predates 12.9
FROM docker.io/nvidia/cuda:12.9.1-runtime-ubuntu24.04@sha256:1287141d283b8f06f45681b56a48a85791398c615888b1f96bfb9fc981392d98 AS image
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /out /sd
ENTRYPOINT ["/sd/sd-server"]
