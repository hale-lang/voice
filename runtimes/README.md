# Runtimes

The runtimes voice ships: what serves a local model on a node, one file per
runtime, `<id>.json`, matching `RuntimeCreate` in
[`spec/openapi.yaml`](../spec/openapi.yaml). Each names a server program
the node knows how to start (`vllm`, `llama-server`), the formats it reads,
the accelerator and platforms it runs on, and one artifact pinned by its
digest: a container image by `sha256:` digest, never a tag, or a tarball by
URL and sha256. A runtime names no command.

| Runtime | Serves | On | Artifact |
|---|---|---|---|
| `vllm-26.09` | safetensors, and a trained recipe's LoRA adapter over them | CUDA, linux arm64 and x86_64 | `nvcr.io/nvidia/vllm:26.09-py3` |
| `tensorfold-0.7.5` | exl3, DeepSeek-V4.1-Flash across two nodes | CUDA (DGX Spark, sm_121), linux arm64 | `nvcr.io/nvidia/pytorch:26.07-py3` and voice's engine archive, built by [`tensorfold/build.sh`](tensorfold/build.sh) |
| `tensorfold-mia-1.4.5` | exl3, DeepSeek-V4.1-Flash across two nodes, its inputs readied by `dsv41-assets` | CUDA (DGX Spark, sm_121), linux arm64 | `nvcr.io/nvidia/pytorch:26.07-py3` and upstream TensorFold's DeepSeek pair with Mia's AI Lab's two-Spark patches, built by [`tensorfold-dsv41-mia/build.sh`](tensorfold-dsv41-mia/build.sh) |
| `tensorfold-mia-1.5.2` | exl3, DeepSeek-V4.1-Flash across two nodes, its inputs readied by `dsv41-assets`, with images (`image_input`) | CUDA (DGX Spark, sm_121), linux arm64 | `nvcr.io/nvidia/pytorch:26.07-py3` and the same pair at Mia's recipe's v1.5.2, with its vision encoder, built by [`tensorfold-dsv41-mia/build.sh`](tensorfold-dsv41-mia/build.sh) |
| `llama-server-b12977-cuda` | gguf | CUDA, linux arm64 and x86_64 | `ghcr.io/ggml-org/llama.cpp:server-cuda-v1.1.1` |
| `llama-server-b12977-rocm` | gguf | ROCm (AMD), linux x86_64 | `ghcr.io/ggml-org/llama.cpp:server-rocm-v1.1.1` |
| `llama-server-b12977-vulkan` | gguf | Vulkan (AMD, Intel), linux arm64 and x86_64 | `ghcr.io/ggml-org/llama.cpp:server-vulkan-v1.1.1` |
| `llama-server-b12977-metal` | gguf | Metal, macOS arm64 | llama.cpp's b12977 build (release v1.1.1) for macOS arm64 |
| `sd-server-1218-cuda-arm64` | safetensors and gguf, image models | CUDA, linux arm64; compute capability 9.0 or 12.1 | `ghcr.io/hale-lang/voice-sd-server:cuda-1218`, voice's own image, built by [`sd-server/build.sh`](sd-server/build.sh) |
| `sd-server-1218-cuda-x86-64` | safetensors and gguf, image models | CUDA, linux x86_64; compute capability 8.0, 8.6, 8.9, 9.0 or 12.0 | the same image |
| `unsloth-0.1.0-cuda` | safetensors, a training placement's bases (it serves no requests) | CUDA, linux arm64 and x86_64; compute capability 8.0, 8.6, 8.9, 9.0, 10.0, 12.0 or 12.1; host driver R580 or later | `ghcr.io/hale-lang/voice-trainer:cuda-0.1.0`, voice's own trainer image, built from [`unsloth/`](unsloth) |
| `unsloth-0.2.0-cuda` | safetensors, a training placement's bases, supervised and DPO (it serves no requests) | CUDA, linux arm64 and x86_64; compute capability 8.0, 8.6, 8.9, 9.0, 10.0, 12.0 or 12.1; host driver R580 or later | `ghcr.io/hale-lang/voice-trainer:cuda-0.2.0`, voice's own trainer image, built from [`unsloth/`](unsloth) |
| `decision-0.3.0-mlx` | mlx, decision models only | Metal, macOS arm64 | voice's own archive, built by [`decision-mlx/build.sh`](decision-mlx/build.sh) |
| `decision-0.1.2-metal` | gguf, decision models only | Metal, macOS 14+ arm64 | voice's own archive: `voice-decide` and `jev-score-v2`, built by [`decision/build.sh`](decision/build.sh) |
| `decision-0.1.2-cpu` | gguf, decision models only | CPU, linux arm64 and x86_64 | `ghcr.io/hale-lang/voice-decision:cpu-0.1.2` |
| `decision-0.1.2-vulkan` | gguf, decision models only | Vulkan (AMD, Intel), linux arm64 and x86_64 | `ghcr.io/hale-lang/voice-decision:vulkan-0.1.2` |
| `decision-0.1.2-rocm` | gguf, decision models only | ROCm (AMD), linux x86_64 | `ghcr.io/hale-lang/voice-decision:rocm-0.1.2` |
| `decision-0.1.2-cuda` | gguf, decision models only | CUDA, linux arm64 and x86_64 | `ghcr.io/hale-lang/voice-decision:cuda-0.1.2` |

The `llama-server-b12977-*` runtimes are llama.cpp's v1.1.1 release, whose
build number is b12977 (the release's `nightly-tag.txt`; its images carry
that build's commit as their revision label). llama.cpp tags its images by
release (`server-cuda-v1.1.1`), with no tag per build, but publishes its
archives per build; voice names the runtime by the build, which is what the
Metal archive is fetched by and what `scripts/catalog-recipes.py` reads
llama.cpp's sources at. A placement keeps the runtime it was placed with: its
seat's configuration carries that runtime's artifact, by digest, so a seat
placed on `llama-server-b11913-cuda` runs that image until it is placed
again, and lists the runtime it was placed with.

`vllm-26.09` spans two nodes (`multi_node: mp`): a model too large for one
machine is placed across two cabled to each other, and each runs a rank of
vLLM's own multi-node executor (`--nnodes 2`, the follower `--headless`) in
this image, as NVIDIA's guide to serving vLLM across two DGX Sparks runs it,
with no Ray cluster. The field says how voice runs the same build; it added
no flag to a seat on one node, which runs as it did.

`vllm-26.09` reads a model's weights with fastsafetensors
(`load_format: fastsafetensors`): the node starts every seat of it with
`--load-format fastsafetensors`, on one node and on each rank across two,
each of which loads its shard. It is voice's choice, not a setting: the
field says what the image ships (NVIDIA's 26.09 image, vLLM 0.29.0, has the
`fastsafetensors` package), so it sits on the runtime rather than in the
node, and a vLLM runtime whose image lacks the package leaves it out and
starts with vLLM's default. vLLM's default maps the files lazily and reads
them a page at a time as the weights are copied to the GPU, which on a large
model is most of a start. Measured on a DGX Spark (GB10, 128 GiB unified
memory, local NVMe, ext4) with gpt-oss-120b (mxfp4, 65 GB) in this image,
`--gpu-memory-utilization 0.75 --max-model-len 8192`, the page cache
evicted before each start:

| Loader | Loading weights took | Ready | Peak host memory used | Greedy output |
|---|---|---|---|---|
| vLLM's default (lazy mmap) | 375.97 s | 468 s | 102 GiB | `" Paris.\n\nGreat! If you have"` |
| vLLM's default, started again with the warm caches (`cache/<runtime>/`) | 404.76 s | 494 s; init engine 46.15 → 17.96 s, compilation 9.37 → 1.05 s | 106 GiB | the same |
| `--safetensors-load-strategy eager` | 36.68 s | 127 s | 102 GiB | the same |
| `--load-format fastsafetensors` | 6.82 s | 96 s | 103 GiB | the same |

Fastsafetensors loads 55 times faster at that size, with no more memory and
the same output; on Qwen3-0.6B (1.5 GB) it took 0.36–0.42 s against the
default's 8.3–8.75 s and eager's 1.63–1.68 s. The warm caches save their 28 s
of a restart's initialization whatever the loader.

`vllm-26.09` loads adapters (`adapters: true`): a trained recipe's variant,
a LoRA adapter over its base's safetensors weights (`recipes/README.md`), is
placed only on a runtime that says so, and the node starts it with vLLM's
`--enable-lora --max-lora-rank 16 --lora-modules`, the adapter served as the
catalog model over the base weights (`docs/internals.md`). It is a fact of
the build, as `load_format` is: vLLM v0.29.0 takes those flags, and serves
an adapter over the architectures it has LoRA support for (Qwen3, Llama,
gpt-oss and DeepSeek-V2 among those its own tests cover); a base it has none
for refuses to start, and the seat goes down with vLLM's own words. Only a
vLLM runtime that reads safetensors may say it. llama-server's runtimes load
none: llama.cpp serves GGUF adapters, which a later change takes up; the
other servers none at all.

The operator is the authority on what may run: they allow more runtimes on
the admin plane (`POST /admin/v1/runtimes`). These are read by the api at
start (`--runtimes`), listed as `shipped`, and cannot be changed or removed
through the API. A shipped runtime never changes either: another build is
another id. CI holds every file here to the contract
(`spec/validate/curated.mjs`), and the api holds it to the same rules when it
reads it.

## `tensorfold-0.7.5`

DeepSeek-V4.1-Flash on [TensorFold](https://github.com/ashhart/TensorFold)'s
native engine, its `dsv41` family, tensor parallel across two DGX Sparks:
the engine of
[bertholomus/deepseek-v4.1-tensorfold-tp2-2xgb10](https://github.com/bertholomus/deepseek-v4.1-tensorfold-tp2-2xgb10)
v0.7.5 (`bertholomus/TensorFold@e100ee8b`, branch `deepseek-v41-zig-tp2`),
served as that recipe serves it. It is `server: tensorfold`,
`multi_node: lanes` (rank 0 `tensorfold-native serve`, rank 1
`tf-dsv41-lanes`), and runs only across two nodes. It reads `exl3` alone,
from a variant that brings the Engram tables and the kernel kit as file sets
and names its prepare step (`recipes/deepseek-v4.1-flash-1017.json`,
`recipes/deepseek-v4.1-flash-1214.json`). The shape both ranks are started
with is the variant's (`shape`: the window of positions its streams share,
its streams, and the requests rank 0 serves at once), since what fits
beside the weights on a Spark is the weights' to say: 1017's 93 GB weight
file leaves room for the release's 7,340,032 positions and 32 streams,
1214's 106 GB one less.

It names the prepare steps its archive implements (`prepares`:
`dsv41-tp2` and `dsv41-tp2-native`): a variant that names a step is placed
only on a runtime that implements it, so a variant made for upstream
TensorFold's inputs (`dsv41-assets`) is never placed on this one, nor one of
its own on a runtime that does not make them. A `tensorfold` runtime the
operator allowed before runtimes named their steps is read as implementing
these two.

Its successor is upstream TensorFold's own DeepSeek-V4.1 pair, which
implements `dsv41-assets`: the node readies its inputs with the archive's
tools and starts rank 0 `tensorfold-dsv41 serve` and rank 1
`tf-dsv41 follow` with the archive's `profile.env` and the placement's
settings, its ranks proving a key derived for their placement
([`docs/internals.md`](../docs/internals.md)).
[`tensorfold-dsv41/build.sh`](tensorfold-dsv41/build.sh) builds upstream
1.4.4's, but at its own defaults it does not fit DeepSeek-V4.1-Flash-1214's
2.9 bpw packs on a Spark (its boot check, `PoolDoesNotFit`, short by about
4 GiB a rank at 16 slots and at 8), so voice ships no runtime of it.
[`tensorfold-dsv41-mia/build.sh`](tensorfold-dsv41-mia/build.sh) builds the
engine [Mia's AI Lab's two-Spark recipe](https://github.com/MiaAI-Lab/DeepSeek-V4.1-Flash-1214-2x-DGX-Sparks)
serves a pack of that size with: upstream at the commit that recipe pins,
its 109 patches applied (1.4.5's; 1.5.2's are below), in `tensorfold-dsv41`'s layout and with the
recipe's engine settings as its `profile.env` (its memory floors among
them; its environment, not its command-line flags). Its runtime,
[`tensorfold-mia-1.4.5.json`](tensorfold-mia-1.4.5.json), pins that
archive as published (`runtime-tensorfold-mia-1.4.5`); a variant for it
serves at the recipe's shape, a pool of 1,572,864 tokens shared by 4 slots.
On the pair, 1214's 2.9 bpw pack boots with 4.4 to 4.7 GiB to spare at the
worst serving point (each rank's 99.3 GiB of weights, a 2.62 GiB pool, 3.0
to 3.5 GiB of boot growth), answers 17 × 23 and a tool call, and decodes
about 61 tokens a second for one request. `tensorfold-0.7.5` stays for
1017 and for 1214's first variant. That directory now builds the recipe's
v1.5.2 (`mia-1.5.2`: 117 patches, its v1.5.2 memory defaults, and images,
with the codecs the engine loads and the recipe's vision encoder in the
archive); 1.4.5's archive, published, is not rebuilt.
[`tensorfold-mia-1.5.2.json`](tensorfold-mia-1.5.2.json) pins 1.5.2's as
published (`runtime-tensorfold-mia-1.5.2`) and says `image_input: true`:
its archive ships the vision encoder, which a node runs beside rank 0 of a
seat whose variant reads images (its own container of this image, started
and answering before the ranks start, and started again alone should it
end while they serve; docs/internals.md). Only upstream's
pair may say `image_input`, and a variant is placed on it only when its
model reads images, a text variant only on a runtime that reads none, so
1214's `exl3-2.9bpw-ablit` stays on 1.4.5 and its
`exl3-2.9bpw-ablit-vision` is served by 1.5.2. Its step ran on the pair
(2026-12-22) and the vision variant pins what it made; it is qualified
once it serves there.

Its kernels are built for the GB10 alone (`sm_121`, with no PTX to fall
back on), so it names that GPU's compute capability
(`compute_capabilities: ["12.1"]`): a placement chooses it only for nodes
whose GPU declares it, and a node whose GPU does not refuses to start it.

Its artifact is two pins: NVIDIA's PyTorch 26.07 image by digest, which the
recipe builds and runs in, and the engine built from source apart from it
(`artifact.archive`), which the node fetches, checks and mounts read-only at
`/engine`. The
[`runtime: tensorfold`](../.github/workflows/runtime-tensorfold.yml)
workflow builds the archive in that image on an arm64 runner (no GPU is
needed to compile it; `zig build test` runs the engine's host-side tests)
and, run by hand, publishes it once as the release
`runtime-tensorfold-<version>`. No image is published, and the archive holds
nothing of NVIDIA's: its programs link only the C library and load CUDA at
run time. It holds the engine's programs, the RDMA ring's kernels, the
grammar library for structured output and forced tool calls (built from
xgrammar v0.2.8's source rather than taken prebuilt from the kit), the
engine's input tools and the recipe's `serving_1017.py` and chat template.
The kit's own kernels are the variant's, fetched as pinned data.

Two patches of voice's are applied ([`tensorfold/patches`](tensorfold/patches)):
the RDMA ring opens the GID index the link declares (`TF_RDMA_GID_INDEX`;
the engine line hard-wired 5, and the Sparks measured below have their RoCE v2
address at 3), and rank 1 waits for rank 0 as long as its seat is assigned
(`TF_TP_CONNECT_SECONDS`; it gave up after 300 s), since each node starts its
rank when its own inputs are ready. Unset, each behaves as before.

One setting of the engine's own differs from the recipe's: both ranks run
with `TF_SEED_RANDOM=1`, so a request that names no `seed` is sampled
afresh, as llama-server and vLLM sample, rather than from a seed keyed to
its prompt. Keyed so, a prompt the model answers badly is answered the same
to every retry of it (hale-lang/voice#269).

Measured on node-a and node-b (DGX Spark, GB10, ConnectX-7 link at GID index
3) on 2026-11-07, each rank started with the arguments and environment the
node gives it, with this archive (`80fc12b8…`) and the recipe's served shape
(32 streams, rounds of 64 rows, a window of 7,340,032 positions,
`--parallel 32`). One stream at a time, 512 output tokens, greedy, thinking
off, streamed (`/v1/chat/completions`), on a code prompt and a prose prompt,
the median of five; the baseline is `vllm-26.09` serving DeepSeek-V4-Flash-0731
`safetensors-fp8` across the same two nodes as voice runs it (median of three):

| | code tok/s | prose tok/s | time to first token |
|---|---|---|---|
| `tensorfold-0.7.5`, DeepSeek-V4.1-Flash-1017 EXL3 2.5 bpw | 115.7 | 65.9 | 0.16 s |
| `vllm-26.09`, DeepSeek-V4-Flash-0731 fp8 | 26.0 | 25.9 | 0.25 s |

The recipe's own figures for the same shape are 106.5 and 60.7. A first
start readied each node's inputs in under three minutes (the model folder's
files in 1 s, the 93 GB weight file and the token map in 108 to 117 s, their
check against the pins in 52 s), and each rank's output was the recipe's,
byte for byte (rank 1's weight file, made on both nodes, came out the same).
Rank 0 answered `/v1/models` 29 s after it started, 20 s on a restart.

## `sd-server`

Image generation:
[stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)'s
`sd-server`, which voice builds itself. Upstream publishes Linux builds for
CPU, Vulkan and ROCm on x86_64 alone, no Linux CUDA build, and its own CUDA
image is built for one architecture at a time with a web UI compiled in;
voice's nodes run CUDA on arm64 (the DGX Spark) and x86_64, and no browser.
So the [`runtime: sd-server`](../.github/workflows/runtime-sd-server.yml)
workflow builds the server alone from upstream's source at a pinned release
([`sd-server/build.sh`](sd-server/build.sh) in
[`sd-server/Dockerfile`](sd-server/Dockerfile)'s builder: the release
`master-1218-1f84309`, held to its commit), as it builds the decision
runtime: a pull request that touches it builds both architectures and checks
the program starts on the image's libraries alone, and, run by hand, it
publishes `ghcr.io/hale-lang/voice-sd-server:cuda-1218` once, one tag over
both architectures. Its summary is the manifest-list digest the runtime
pins. Two runtime files pin that tag's digest, one per architecture, since
each architecture's build carries machine code for other GPUs and a runtime
names the GPUs it runs on in one list (`compute_capabilities`):
`sd-server-1218-cuda-arm64` (9.0 and 12.1: the GH200 and the GB10) and
`sd-server-1218-cuda-x86-64` (8.0, 8.6, 8.9, 9.0 and 12.0: Ampere, Ada,
Hopper and the RTX 50 series). A placement offers an image model only on a
node whose GPU is one of its runtime's, so nothing is compiled at run time
anywhere it is placed; a B200 (10.0) would run the build's compute_90 PTX,
compiled by the driver, and is left out until the build carries its code.
The first image recipe (`recipes/z-image-turbo.json`) is placed on these and
on no other runtime.

The image is CUDA 12.9, the first toolkit that knows the DGX Spark's GB10
(sm_121), where voice's decision image and llama.cpp's own CUDA images are
12.8: it carries the GB10's own machine code, so the Spark compiles no PTX
at start, and Hopper's (the GH200) for any other arm64 part; on x86_64,
Ampere, Ada, Hopper and the RTX 50 series. With nothing to compile at run
time it runs on any 12.x driver, by CUDA's minor-version compatibility, and
the image's `cuda-compat` package covers a host whose driver predates 12.9;
`build.sh` says so in full. It links no TLS library and carries no web UI:
voice places every weight, and the node is its only client.

It serves an image recipe's components, which the node places and names on
the command line: the diffusion model (`--diffusion-model`), its text encoder
(`--llm`) and its VAE (`--vae`), each a `safetensors` or `gguf` file. The
node hands it the seat's key as a file (`--api-key-file`, one key per line),
never on the command line, and it answers every request to that key alone
(`Authorization: Bearer`): OpenAI's images API
(`POST /v1/images/generations`, `GET /v1/models`) and its own job API.

The weights load on the first job, not at start: the server listens as soon
as it starts, and loads each component when a request first needs it. So
the node's smoke test, a first job through to an image, is the readiness
check, and its time is the model's load.

## `unsloth`

Fine-tuning: voice's trainer image, `ghcr.io/hale-lang/voice-trainer`,
built by the [`runtime: unsloth`](../.github/workflows/runtime-unsloth.yml)
workflow from [`unsloth/`](unsloth) for linux arm64 and x86_64 and
published once per version as `cuda-<version>`, one tag over both
architectures. It holds [Unsloth](https://github.com/unslothai/unsloth)
2026.12.7 on PyTorch 2.14.1's CUDA 13.0 build, bitsandbytes 0.50.2 and the
Hugging Face stack (Transformers 5.18.0, PEFT 0.22.0), every package pinned
by hash ([`unsloth/requirements.lock`](unsloth/requirements.lock), written
by [`unsloth/lock.sh`](unsloth/lock.sh)), and voice's own entrypoint,
[`unsloth/train.py`](unsloth/train.py). It is built on NVIDIA's CUDA 13.0
base image rather than NVIDIA's PyTorch image, whose license does not allow
an image built on it to be published; it runs on a host driver of R580 or
later. PyTorch's build carries machine code for sm_80 to sm_120 and
compute_120 PTX: the DGX Spark's GB10 (sm_121) runs its sm_120 code, and
bitsandbytes' CUDA 13.0 library carries sm_121 code of its own.

`unsloth-0.1.0-cuda` pins `cuda-0.1.0` by its manifest list's digest, one
tag over linux arm64 and x86_64. It serves no requests: only a training
placement's seat runs it (`ManagedConfig.contract: training`), and the api
picks a runtime whose server serves that contract (`unsloth`) for one,
unless the placement names its trainer (`PlacementCreate.runtime`).
Its license is Unsloth's, Apache 2.0, at the commit that made
2026.12.7 (`339a5c8`, upstream's `v0.1.933-beta`); every other package in
the image runs under its own. It names compute capabilities 8.0, 8.6, 8.9,
9.0, 10.0, 12.0 and 12.1, the GPUs its code runs on (the DGX Spark's GB10
among them), so a placement chooses it on no other, and it needs a host
driver of R580 or later (CUDA 13.0).

A trainer runtime names the methods its image trains (`methods`, required
of an `unsloth` runtime and of no other): `unsloth-0.1.0-cuda` trains
`supervised` alone; `unsloth-0.2.0-cuda` pins image `cuda-0.2.0` (its
manifest list `sha256:d5f87a1d…`, 6.99 GB unpacked on arm64 and 7.23 GB on
x86_64) and trains `supervised` and `dpo`. Of trainers a node runs
equally, voice picks the one that trains the most methods, so a training
placement takes `unsloth-0.2.0-cuda` unless its operator pins another. A
job is handed only to a training seat whose runtime trains its method; a
dpo job that only supervised trainers could take waits, saying to place
one on unsloth-0.2.0 or later.

`cuda-0.1.0` and `cuda-0.2.0` are each 3.70 GB of layers on arm64 and
3.60 GB on x86_64 (the registry's manifests), 6.99 GB and 7.23 GB
unpacked (`docker image inspect` in the workflow run that published each).
A node pulls the image into Docker's storage, not its store, and a placement
counts only an archive a runtime declares, never an image's size: a
training node needs that room in Docker's storage beside the bases'
weights, or its seat goes down with Docker's reason as the pull fails.

A training seat stands by idle, this image alone fetched and verified,
until a job is assigned it with its base, whose weights its node then
fetches and verifies; it starts no server. The node runs the trainer for
each of a run's stages as it runs every image: by digest, as its own
account (`--user`, `HOME=/tmp`), with **no network** (`--network none`),
`--gpus all` to train (validating takes none), the base model's
directory and the dataset read-only, and one writable run directory.
Voice writes one config, and the image's entrypoint takes it:

    train.py --config CONFIG            train (resuming the run's latest checkpoint)
    train.py --config CONFIG --validate validate the dataset and count its tokens; no GPU
    train.py --self-test                the entrypoint's own checks: no GPU, weights or config

**The config** is a JSON object, every key checked and an unknown one
refused:

| Key | Value |
|---|---|
| `version` | `1` |
| `method` | `supervised` (SFT, on chat examples) or `dpo` (direct preference optimization, on preference examples); image 0.2.0 and later. Image 0.1.0 trains `supervised` alone and refuses `dpo` (exit 2) |
| `base` | The base model's directory: `config.json`, the tokenizer (with its chat template, and `tokenizer.json`) and `*.safetensors`. A file a loader could unpickle or run (`.bin`, `.pt`, `.pth`, `.pkl`, `.ckpt`, `.py`, …) refuses the run, and the model loads with `trust_remote_code=False` |
| `training_file` | The dataset, a JSONL file |
| `validation_file` | Optional: a second JSONL file, evaluated at each checkpoint and at the end |
| `run_dir` | The run's directory, writable: the trainer's files below |
| `output_dir` | Where the adapter is written; not the `run_dir` itself |
| `max_seq_len` | Tokens a micro-batch, 64 to 1,048,576: the recipe's training figure. A supervised sequence is at most this; each of a dpo pair's two sequences at most half of it |
| `hyperparameters` | OpenAI's, each `"auto"` (the default) or a number: `n_epochs` (1–50), `learning_rate_multiplier` (above 0, at most 10), `batch_size` (1–256); and, for `dpo` alone, `beta` (above 0, at most 2) |
| `seed` | 0 to 2³¹−1 |

Paths are absolute, as the container sees them. The method is fixed, so a
recipe's one training memory figure (`max_seq_len` at one sequence a
micro-batch) holds for any run: the base in 4 bits (QLoRA), a rank-16
adapter (alpha 16, no dropout) on Unsloth's default projections, one
sequence a micro-batch, the batch reached by accumulating gradients,
8-bit AdamW, a linear schedule with 3% warmup, bf16 where the GPU has it.
`"auto"` resolves against the training file's examples *n*: three epochs,
unless that trains on fewer than 100 or more than 25,000 examples in all
(then ⌈100/*n*⌉, at most 25, or ⌊25,000/*n*⌋, at least 1); a batch of
about 0.2% of *n*, from 1 to 256; and a multiplier of 1, on a learning rate
of 2×10⁻⁴ (`supervised`) or 5×10⁻⁶ (`dpo`); and, for `dpo`, a beta of 0.1.
A step is a batch of sequences (below), which can outnumber the examples;
for `dpo`, a batch of pairs.

**The dataset** is OpenAI's chat fine-tuning format: one JSON object a line,
`{"messages": [...]}`, with `tools` (function tools) and
`parallel_tool_calls` allowed beside it. A message has a `role` (`system`,
`developer`, `user`, `assistant`, `tool`) and its `content`, a string or
an array of text parts; an assistant message may carry `tool_calls` (each
`arguments` a JSON object, as a string) and `weight` (0 or 1), and a tool
message its `tool_call_id`. Images, audio and files are refused. Each
example trains on its assistant messages of weight 1 and on nothing else; an
example with none is refused. A trained message's tokens are what the base
model's own chat template adds for it as the conversation's last message,
the end of its turn included: what the model is asked to produce when it
answers. Where the template renders every earlier message the same once
later ones follow, an example is one sequence with each of its trained
messages in it; where it does not (Qwen3's writes an empty reasoning block
into the last assistant turn alone, for one), each trained message is a
sequence of its own, the conversation up to it. So on such a template a
message with no reasoning trains the empty block too: the model learns to
answer as the data does. A sequence longer than `max_seq_len` is cut to
it, and the example refused if nothing it trains on is left. Validation
reads the whole file before any training, and a file with any invalid line
is refused.

**A `dpo` dataset** is OpenAI's preference format: one JSON object a line,
`{"input": {"messages": [...]}, "preferred_output": [...],
"non_preferred_output": [...]}`. `input` holds the conversation so far, its
messages as a chat example's (with `tools` and `parallel_tool_calls` beside
them, and no `weight`: nothing in it is trained on), and ends with the
user's or a tool's message, which the outputs answer. `preferred_output` and
`non_preferred_output` are each one assistant message (its `content`, or
`tool_calls`), the answer to prefer and the one not to; the same message
twice is refused, as is a chat line, and a preference line in a
`supervised` run. A pair is two sequences that share a prompt: the input as
the base model's chat template renders it with its generation prompt, then
each output's tokens as the template adds it as the conversation's last
message, the end of its turn included (cut where the two renderings part
from the prompt's tokens, as TRL's DPOTrainer cuts them). The two are one
micro-batch, so each is cut at half `max_seq_len` and the recipe's training
figure holds; an input that fills that half is refused, and so is a pair
whose two outputs are the same tokens once cut (answers that differ only
past the cut teach no preference), its line named, before anything of it
is counted. Validation keeps the very tokens training takes, so the two
never disagree. A pair's `tokens`
are its prompt's once and each output's, after cutting: what is counted as
trained, so a job's trained tokens are those of its pairs times its epochs.
Training is TRL's DPOTrainer, as Unsloth patches it, with the sigmoid loss
of the DPO paper at the run's `beta`, on the same QLoRA rank-16 adapter; the
reference is the base itself (the adapter off), so a `dpo` run starts from
the base, never from an earlier adapter.

**The run directory** holds what the trainer writes:

| File | |
|---|---|
| `run.json` | The config's sha256, written on the first start: a restart on another config is refused, since its checkpoints are not that run's |
| `validation.json` | This start's validation alone: any earlier report is removed as validation begins, and every outcome writes one. `ok`; on a refusal, `error`; each file's `examples` (lines), `sequences` (what is trained; a `dpo` pair is one), `tokens`, `truncated` (sequences cut; for `dpo`, pairs with an output cut) and up to 20 `errors` (`{"line", "error"}`), or, for a file that cannot be read or has no lines, its own `error` |
| `progress.jsonl` | The events, one JSON object a line, each one append and synced to disk as it happens. A line a stop cut short is cut off when the trainer next starts, so every whole line is an event |
| `checkpoints/` | The trainer's own state, every tenth of the run, the last two kept. It includes PyTorch's pickles (optimizer, random state), so it never leaves the run directory and never becomes a recipe's file. A checkpoint is whole once voice's marker, `voice-complete.json` (its step, and each file with its size), is in it; see below |
| `cache/` | Compiled kernels (Triton, TorchInductor, Unsloth) and the libraries' other caches, set here so the image's own file system need not be writable |

**The events** in `progress.jsonl`:

| Event | When |
|---|---|
| `{"type":"validated","examples":N,"tokens":T}` | The training file is valid: its examples (lines) and the tokens of its sequences (for `dpo`, of its pairs, each prompt once), after cutting; at each start, and with `--validate` |
| `{"type":"resumed","step":s}` | Training goes on from the checkpoint at step `s`; the steps after it are reported again |
| `{"type":"step","step":s,"total_steps":n,"loss":x,"trained_tokens":t,"epoch":e}` | Each optimizer step: its loss, and the tokens trained so far across epochs, counted as `validated` counts them. A `dpo` step also carries `"rewards":{"chosen":x,"rejected":x,"accuracy":x,"margin":x}`, TRL's measures of the batch: the mean of beta times each output's log-ratio to the reference, how often the preferred one's is the higher, and their mean margin |
| `{"type":"eval","step":s,"eval_loss":x}` | Each evaluation of the validation file |
| `{"type":"checkpoint","step":s}` | A checkpoint is written |
| `{"type":"done","adapter":["adapter_model.safetensors","adapter_config.json"]}` | The adapter is in `output_dir`: those two files, and nothing else |
| `{"type":"failed","error":"..."}` | The run ended without an adapter |

**Exit codes:** 0 done (with `--validate`, the dataset is valid); 1 training
failed; 2 the config was refused; 3 the dataset was refused; 4 the base
model was refused; 143 stopped (SIGTERM, as `docker stop` sends it). Every
exit but 0 and 143 writes a `failed` event when the run directory could be
read. A stopped run writes nothing more, and started again on the same
config it validates again and resumes from its latest whole checkpoint.

**Checkpoints are whole or passed over.** Once the trainer has saved a
checkpoint, every file in it synced to disk, `train.py` writes
`voice-complete.json` beside them, whole (written beside, synced, renamed),
and only then reports the `checkpoint` event. On a start, it resumes from
the newest checkpoint whose marker is whole, names that step, and lists
files that are there at the sizes it names, and whose `trainer_state.json`
parses at that step; a checkpoint a stop cut short (no marker, an empty or
partial state, a file of another size) is passed over for the one before
it, and every checkpoint directory past the one resumed from is removed
before training goes on. Without a whole checkpoint the run starts afresh.

## `decision-0.3.0-mlx`

Voice's decision server (`server: decision`, the program `voice-decide`),
which serves a decision model's requests (`contract: decision`), here
Jev-Style's own server for its v3 recipes on MLX. A Jev-Style
release ships its runtime as Python beside its weights, and voice runs no code
from a download. So this runtime is an archive voice builds, and its recipes
list only weights, settings and the tokenizer. The archive holds:

- **Python:** CPython 3.12 from python-build-standalone, pinned by sha256.
- **Packages:** Jev-Style 0.3.0, MLX and their dependencies, from
  hash-locked wheels ([`requirements.lock`](decision-mlx/requirements.lock)).
- **The runtime files:** each release's own, at the commit its recipe pins,
  checked against its sha256.
- **The launcher:** [`voice-decide`](decision-mlx/voice-decide). It
  serves the placed weights with that file, offline, on loopback.
- **Licenses:** every package's.

`decision-mlx/build.sh OUT_DIR` rebuilds it byte for byte. CI builds it
([`runtime-decision-mlx.yml`](../.github/workflows/runtime-decision-mlx.yml)):
a pull request that touches it is held to the pinned sha256, and the release
asset is published only by running that workflow, from a build that matches the pin, and the node runs it under the macOS sandbox
like every archive runtime.

A node hands each server it starts a key in its environment
(`VOICE_DECIDE_API_KEY` for a decision server, node/run.hl) and presents it
on every call. This archive's launcher predates that: Jev's server runs
without a key, open on loopback. The next build of the launcher passes the
variable on (`--api-key-env VOICE_DECIDE_API_KEY` when it is set), as a new
runtime id with its own pin.

## `decision-0.1.2-*`

Voice's decision server built natively: `voice-decide` (the
[`decide/`](../decide) seed) and the scorer it runs, `jev-score-v2`
([`decision/`](decision)), on llama.cpp. It serves a decision recipe's GGUF
on every backend a node has: an image per backend on Linux (CPU, Vulkan,
ROCm, CUDA), each pinned here by its manifest digest, and an archive on
macOS (Metal) pinned by its sha256, whose every program runs on macOS 14
and later (the workflow checks). The
[`runtime: decision`](../.github/workflows/runtime-decision.yml) workflow
builds and checks every backend on a pull request (the scorer against the
release's tokenizer and answers, `voice-decide` answering a request on Metal
and in the CPU image), and, run by hand, publishes a version once: the
images under one tag per backend and the archive as a release. Its summary
is what these files pin.

The node hands `voice-decide` a key in `VOICE_DECIDE_API_KEY` (node/run.hl);
started with one, it answers every route but `/healthz` only to that key as
a bearer. `decision-0.1.2`'s builds predate the check and answer without
one, until the next version is published and pinned.
