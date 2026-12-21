# runtimes/tensorfold-dsv41-mia

The engine archive of the `tensorfold-mia` runtimes: DeepSeek-V4.1 on
upstream [TensorFold](https://github.com/ashhart/TensorFold)'s native CUDA
pair, tensor parallel across two DGX Sparks, at the commit
[Mia's AI Lab's two-Spark recipe](https://github.com/MiaAI-Lab/DeepSeek-V4.1-Flash-1214-2x-DGX-Sparks)
pins, with that recipe's patch series applied, served with that recipe's
engine settings (its environment; not its command line: voice's node
starts rank 0 with `--thinking` and its own `--max-tokens`, not the
recipe's `--reasoning-effort high`, so a request that names no level gets
the template's default). It is built from source for the GB10 (`sm_121`, linux arm64) in
the layout of [`tensorfold-dsv41`](../tensorfold-dsv41), so the node
readies and starts it exactly as it does upstream 1.4.4's: the runtime
names `dsv41-assets` (`prepares`), rank 0 runs `tensorfold-dsv41 serve`,
rank 1 `tf-dsv41 follow /model /assets`. Like that one, the runtime is two
pins: NVIDIA's PyTorch 26.07 image by digest, which the engine is built in
and runs in, and this archive, which the node fetches, checks and mounts
read-only at `/engine`.

Why it exists: upstream TensorFold 1.4.4 at its own defaults does not fit
DeepSeek-V4.1-Flash-1214's 2.9 bpw EXL3 pack (about 99 GiB of weights a
rank) on a Spark: its boot check (`PoolDoesNotFit`) leaves no room for the
serving dip above its 4 GiB hard floor, even at 8 slots. Mia's recipe
serves a pack of the same size on two Sparks with about 5 to 6 GiB free
after load, with this engine and these settings.

This directory builds one release of the recipe at a time
(`TENSORFOLD_VERSION` and `MIA_COMMIT` in the workflow); a published
archive is never rebuilt, since its runtime pins it by sha256 and a shipped
runtime never changes. It now builds `mia-1.5.2`, the recipe's tag v1.5.2:
the same engine commit with eight more patches, the recipe's v1.5.2 memory
defaults, and images (the codecs the engine loads and the recipe's vision
encoder). Its runtime file,
[`runtimes/tensorfold-mia-1.5.2.json`](../tensorfold-mia-1.5.2.json), pins
the archive as published (`runtime-tensorfold-mia-1.5.2`) and says
`image_input: true`, so the node runs the encoder as the section below
says for a seat whose variant reads images.

`tensorfold-mia-1.4.5`, the runtime voice ships, was built here at
`055d77f5` and is unchanged: its file,
[`runtimes/tensorfold-mia-1.4.5.json`](../tensorfold-mia-1.4.5.json), pins
the archive as published (`runtime-tensorfold-mia-1.4.5`, 109 patches, text
alone). On the pair it boots DeepSeek-V4.1-Flash-1214's 2.9 bpw pack with
4.4 to 4.7 GiB to spare at the worst serving point, where upstream's own
defaults fall short.

| File | What it is |
|---|---|
| [`build.sh`](build.sh) | Builds and checks the archive inside the runtime image, from sources the workflow fetched; holds the sha256 of every patch and file taken from either recipe |
| [`profile.env`](profile.env) | The engine settings voice serves with (Mia's recipe's), shipped inside the archive |
| [`aot-dry-run.sh`](aot-dry-run.sh) | The prepare step's CPU path on the archive alone, with no GPU and no network, at the recipe's shape |
| [`vision-dry-run.sh`](vision-dry-run.sh) | The vision encoder on the archive alone, with no GPU and no network: its imports, the images it reads, its health check |
| [`env-test-count.patch`](env-test-count.patch) | One engine host test's expected count, corrected for the recipe's 0112 |
| [`NOTICE`](NOTICE) | What the archive holds, from where, under which licenses |

## What is built

From `ashhart/TensorFold@83b5b7f1` (the recipe's `TF_REF`, upstream's main
552 commits after v1.4.2) with the recipe's `zig/patches-upstream/` at its
tag v1.5.2 (`f8a36308`): 117 patches, 0001 to 0118 (there is no 0089),
applied in filename order as the recipe's `zig/Dockerfile` applies them,
each checked by sha256, and refused if the recipe's folder holds a patch
not pinned here. The patches are GB10 / two-Spark work (FP8 prefill, DSpark
drafting, replicated compressed KV, Engram sharding, bounded caches, RoCE
fixes, server fixes, the vision encoder's bridge); none touches the build
or the reference kernels' signature table, which `build.sh` checks after
the series. 0111 to 0118 are new since v1.4.5: RoCE extended verbs and
inline writes, a decode prefetch that skips an unused weight, a deadline on
Engram's I/O submission, `tool_choice: "none"` keeping the prompt's tools,
the text before an image kept across image swaps, nested DSML tool markup,
decode tokens delivered before other requests' finals, and an image's reply
waited for on its own socket within its deadline. It builds with Zig 0.17.0
(the engine's `.zig-version`) and the image's nvcc:

| In the archive | From |
|---|---|
| `bin/tensorfold-dsv41`, `bin/tf-dsv41` | `zig build dsv41-serve -Doptimize=ReleaseFast -Dnvcc=… -Ddsv41-nvcc=… -Dsm=121`: rank 0's server and the other ranks' follower, the family's kernels for `sm_121` built in |
| `bin/tf-dsv41-assets`, `bin/tf-dsv41-token-map` | `zig build dsv41-assets`: the Triton variants a served configuration can launch (`aot-needs`), and the Engram token map from the model's tokenizer |
| `bin/tf-dsv41-engram-pack` | `zig build dsv41-engram-pack`: the release's Engram tables to each rank's packed shards |
| `lib/libtfgrammar.so` | `zig build grammar -Doptimize=ReleaseFast` over xgrammar v0.2.8's source: structured output and forced tool calls |
| `lib/tp_mailbox.fatbin` | `nvcc -fatbin` of the engine's `mailbox.cu` for `sm_121`: the mailbox / RoCE kernels `TF_TP_KERNEL_IMAGE` names |
| `lib/libturbojpeg.so.0`, `lib/libwebpdecoder.so.3` | libjpeg-turbo 3.1.4.1 and libwebp 1.6.0, from their source releases (by sha256, the recipe's pins), built as the recipe's `zig/Dockerfile` builds them: the decoders the server reads JPEG and WebP with for the model families that decode images themselves (for DeepSeek-V4.1 the encoder reads them) |
| `vision/` | the recipe's vision encoder, `tools/vision` less its tests and its video decoder: `vision_encoder.py`, `jpeg_recovery.py`, `inference/{vision.py, image_processor.py, config.json}`, each checked by sha256 (`vision/SOURCE.txt`) |
| `tools/`, `reference/` | the prepare step's generators and the tree they import, as `tensorfold-dsv41`'s (the recipe fetches the same, at the same pins) |
| `profile.env`, `NOTICE`, `LICENSES/`, `ENGINE_COMMIT`, `PATCHES` | this directory, each component's license texts (Mia's recipe's among them), the engine's commit and the series applied to it |

The pair and the grammar library are `ReleaseFast`, as the recipe builds
them (its measurements are of that build; `tensorfold-dsv41` builds
`ReleaseSafe`, as upstream's docs do), for upstream's release platform
(aarch64, glibc 2.28, the baseline CPU) rather than the recipe's
`-mcpu=native`. The CPU tools build `ReleaseSafe` for the build machine
whatever the flags say, and `build.sh` refuses to package them if they may
use an instruction a GB10 core lacks, exactly as `tensorfold-dsv41`'s does.
It then runs the engine's host tests that need no GPU on the patched tree:
`test-dsv41-assets-host`, `test-dsv41-token-map`, `test-dsv41-shared`,
`test-dsv41-serve-host` and `test-dsv41-env-host`. One of them needs a
correction first, voice's one change to the tree
([`env-test-count.patch`](env-test-count.patch)): patch 0112 adds a setting
to the engine's table (`TF_DSV41_L2PF_SKIP_IX`) and leaves the test that
counts the table's DeepSeek settings at 124, so the recipe's tree fails
`test-dsv41-env-host`, which the recipe's own build does not run. Only the
test's expected count changes; nothing built into the archive does.

The codecs are the releases the server pins, shipped as the recipe's image
ships them. DeepSeek-V4.1 does not use them: rank 0 sends an image's bytes
as they came to the vision encoder, which reads them (below). A family that
decodes images itself loads them from `lib/` beside its folder at the
first JPEG or WebP image, checks each one's
version (libjpeg-turbo's built-in version string, libwebp's
`WebPGetDecoderVersion`) and refuses that format by name unless it is the
pin. `build.sh` makes the same two checks on what it built.

Not built: the recipe's video path (`tools/vision/video_frames.py`, which
needs PyAV, and the PyAV and FFmpeg its image installs). The encoder starts
its decoder only for a request with videos; without it that request is
refused as not a readable video, and images are unaffected. A video part
that is a URL is fetched first (public addresses only, at most 128 MiB in
20 s), then refused: the node is to refuse video before the encoder.

## Images: the vision encoder

DeepSeek-V4.1's vision tower (a ViT and the 3x3 aligner, about 1 GiB of
the model's own `vision.*`, `aligner.*` and `image_*` tensors) runs outside
the engine, as a Python process: `vision/vision_encoder.py`. For each image
of a request rank 0 sends it the image's bytes; it reads the image
(Pillow, with EXIF orientation and the truncated-JPEG fallback), cuts it
into patches, runs the tower on the GPU and returns the image's rows
(bf16, 5,120 wide), which the engine puts in place of the prompt's image
positions. It reads its weights from the model's own files (the pack voice
serves, `zerozik/DeepSeek-V4.1-Flash-1214-EXL3-v3-2.9bpw-Ablit`, holds
them) and its tower's settings from `vision/inference/config.json`
(it prefers a model's own `inference/` folder; that pack has none).

It runs on the runtime image's Python with what the image already holds:
`torch`, `PIL` (Pillow, reading JPEG, WebP and PNG), `numpy` and
`safetensors`, the rest the standard library. It needs no PyAV:
`vision-dry-run.sh` starts it with PyAV refused.

How the recipe runs it (`start.sh`, `scripts/config.sh` at v1.5.2, its
defaults), which is what the node does for a seat of this runtime
(node/tensorfold.hl `vision_argv`; the node also mounts the store its
weights link into, and picks the port):

- One encoder a seat, on rank 0's node (`VISION_ON_WORKER=0`), started
  before the ranks and waited for (up to `VISION_WAIT=300` s) until it
  answers its health check, so its resident weights are already on the GPU
  when the engine's boot check measures what is free.
- As its own container of the runtime image: `docker run --init --gpus all
  --network host --memory=6g`, the model's folder at `/model:ro`, the
  encoder's files read-only (here the archive at `/engine:ro`), entrypoint
  `python3`.
- Its environment: `VISION_PRELOAD=1` (load the weights at start; the
  recipe sets 0 only when idle unloading is on), and glibc's
  `MALLOC_ARENA_MAX=2`, `MALLOC_MMAP_THRESHOLD_=131072`,
  `MALLOC_TRIM_THRESHOLD_=131072` (`VISION_MALLOC_TUNING=1`). Not set:
  `VISION_WARMUP` (0), `VISION_SDPA_REF`, `VISION_ALLOW_PRIVATE`.
- Its command line:

  ```
  python3 /engine/vision/vision_encoder.py --model /model --host 127.0.0.1 --port PORT \
    --max-images 50 --max-rows 40000 --idle-unload-s 0 --cache-mib 0
  ```

  (`--max-images` and `--max-rows` equal the engine's
  `TF_DSV41_VISION_MAX_IMAGES` and `_MAX_ROWS`; the recipe's port is
  18950.) Left at the encoder's defaults: `--max-bytes` (32 MiB an image),
  and the video settings.
- The engine's side: `TF_DSV41_VISION_ADDR=127.0.0.1:PORT`, the one
  vision setting not in `profile.env`, which the recipe hands to both
  ranks with the rest of the environment. Only rank 0's server reads it
  (patch 0074's `serve_engine.zig`; the ranks agree on
  `TF_DSV41_IMAGES` and `TF_DSV41_BIAS_VL` alone, patch 0081), so the node
  tells rank 0 alone: rank 1's node does not know the port rank 0's node
  picked.
- Its health check is one frame on the port: a little-endian `u32` length,
  then `{"ping":true}`; the answer is a `u32` length, `{"ok":true}` and a
  `u64` zero. The engine probes it the same way before sending images.
- An encoder that ends while rank 0 serves is replaced alone, at the same
  address (the recipe's `./start.sh vision`): the engine connects to it
  afresh for each image (patch 0096) and answers an image `503
  vision_unavailable` while it cannot (0087, 0096). The node does the same,
  after a server's waits, and gives up after five fast failures in a row,
  the seat serving text.

## The engine's settings

`profile.env` is the recipe's `scripts/config.sh` (`dsv41_engine_env`) at
its defaults, everything it hands both ranks and the prepare step's
planner, less what the node sets per placement: the context, the slots and
the pool (the variant's shape), the ranks, the transport and the link,
where the inputs are mounted, and where the seat's vision encoder listens
(`TF_DSV41_VISION_ADDR`). Also left out, each a choice the engine treats as
optional, the recipe's writable folders: `TF_DSV41_PREPARED` (the weights'
layer images kept for a faster boot: built at each boot instead),
`TF_DSV41_SESSION_DISK` (kept prompt states spilled to disk: they stay in
the 256 MiB of memory the profile gives them), `TF_DSV41_CALIB_DIR` (the
draft costs, `TF_DSV41_CALIB=zig`, measured at each boot instead of read
back).

Images are on, as the recipe serves them: `TF_DSV41_IMAGES=native`,
`TF_DSV41_BIAS_VL=1` (the model's visual MoE bias, one more tensor a
layer, loaded on both ranks, which must agree), and at most 50 images and
40,000 image rows a request. The bias and the image buffers are held
whether or not a request brings an image, so a seat of this archive holds
them with or without an encoder; whether it fits with them on the pair is
measured when it is qualified there.

Beyond the recipe, `TF_TP_PLAN_TIMEOUT` is voice's (86,400 s, as
`tensorfold-dsv41`'s: each node starts its rank when its own inputs are
ready), and `TF_TP_KERNEL_IMAGE` names the archive's mailbox kernels. The
settings that make the fit are the recipe's memory floors
(`TF_DSV41_FLOOR_GIB=3.5`, `TF_DSV41_FLOOR_HARD_GIB=2.0`,
`TF_DSV41_SERVE_DIP_GIB=2.0`, where upstream holds a 4 GiB hard floor and a
3 GiB dip), the floors and caps v1.5.2 derives from them
(`TF_DSV41_PF_WS_FLOOR_GIB=3.0`, `TF_DSV41_GRAPH_FLOOR_GIB=3.5`, at most
24 graphs and 64 host programs), and its shape, which is the variant's: a
pool of 1,572,864 tokens shared by 4 slots at a context of 1,048,576. The
profile is made for several slots (the recipe runs the device draft chain
only then). If a pair still does not fit, the variant's pool is the lever.

v1.5.2's memory reclaim is on, as its defaults have it; the recipe counts
it at 3.5 to 5.2 GiB a Spark, for no loss of speed or output, with no
rebuild (the engine already has each setting): the boot's permanent GPU
buffers in one mapping (`TF_DSV41_ARENA=pack`), the experts' stacks read in
place (`TF_DSV41_EX_STACKS=1`), the long-context stream scratch held only
while a streaming prefill runs (`TF_DSV41_STREAM_LAZY=1`), glibc handing the
boot's scratch back (`MALLOC_ARENA_MAX=2`, `MALLOC_MMAP_THRESHOLD_` and
`MALLOC_TRIM_THRESHOLD_` at 131,072), and NCCL, the pair's fallback, held
to 4 channels of 2 MiB (`NCCL_MAX_NCHANNELS`, `NCCL_BUFFSIZE`, and
`NCCL_PROTO=Simple`, the recipe's under RoCE).

## How the archive is proven

As `tensorfold-dsv41`'s: the
[`runtime: tensorfold-dsv41-mia`](../../.github/workflows/runtime-tensorfold-dsv41-mia.yml)
workflow unpacks the built archive read-only at `/engine` in the runtime
image with no GPU and `--network none`, and runs
[`aot-dry-run.sh`](aot-dry-run.sh) at the recipe's shape (context
1,048,576, 4 slots, a 1,572,864-token pool, ranks 0 and 1 of 2 over RoCE,
`profile.env` as shipped): the reference tree's signatures equal the
engine's table, every Triton variant the patched planner can launch at
those settings compiles for `sm_121`, and the RoPE tables are written for
the context. Then [`vision-dry-run.sh`](vision-dry-run.sh): the encoder's
files match the archive's list, the image holds everything the encoder
imports, a PNG, a JPEG, a WebP and a cut-off JPEG are read into the
tower's patches as the encoder reads them, and the encoder, started from
the archive as the node starts it but for its weights (no
`VISION_PRELOAD`: there are none offline) and with PyAV refused, answers its health
check. Both prove the paths, not the kernels or the tower: their
arithmetic is qualified on a GPU pair.

On a pull request the workflow builds and checks; run by hand it also
publishes the archive and its sha256 once, as the release
`runtime-tensorfold-<version>` (now `runtime-tensorfold-mia-1.5.2`), and
refuses a release that exists.
