# runtimes/tensorfold-dsv41-mia

The engine archive of the `tensorfold-mia-1.4.5` runtime: DeepSeek-V4.1 on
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

The runtime's file, [`runtimes/tensorfold-mia-1.4.5.json`](../tensorfold-mia-1.4.5.json),
pins the archive as published (`runtime-tensorfold-mia-1.4.5`, from main at
`055d77f5`). On the pair it boots DeepSeek-V4.1-Flash-1214's 2.9 bpw pack
with 4.4 to 4.7 GiB to spare at the worst serving point, where upstream's
own defaults fall short.

| File | What it is |
|---|---|
| [`build.sh`](build.sh) | Builds and checks the archive inside the runtime image, from sources the workflow fetched; holds the sha256 of every patch and file taken from either recipe |
| [`profile.env`](profile.env) | The engine settings voice serves with (Mia's recipe's), shipped inside the archive |
| [`aot-dry-run.sh`](aot-dry-run.sh) | The prepare step's CPU path on the archive alone, with no GPU and no network, at the recipe's shape |
| [`NOTICE`](NOTICE) | What the archive holds, from where, under which licenses |

## What is built

From `ashhart/TensorFold@83b5b7f1` (the recipe's `TF_REF`, upstream's main
552 commits after v1.4.2) with the recipe's `zig/patches-upstream/` at its
tag v1.4.5 (`e3571c7a`): 109 patches, 0001 to 0110, applied in filename
order as the recipe's `zig/Dockerfile` applies them, each checked by
sha256, and refused if the recipe's folder holds a patch not pinned here.
The patches are GB10 / two-Spark work (FP8 prefill, DSpark drafting,
replicated compressed KV, Engram sharding, bounded caches, RoCE fixes,
server fixes); none touches the build or the reference kernels' signature
table, which `build.sh` checks after the series. It builds with Zig 0.17.0
(the engine's `.zig-version`) and the image's nvcc:

| In the archive | From |
|---|---|
| `bin/tensorfold-dsv41`, `bin/tf-dsv41` | `zig build dsv41-serve -Doptimize=ReleaseFast -Dnvcc=… -Ddsv41-nvcc=… -Dsm=121`: rank 0's server and the other ranks' follower, the family's kernels for `sm_121` built in |
| `bin/tf-dsv41-assets`, `bin/tf-dsv41-token-map` | `zig build dsv41-assets`: the Triton variants a served configuration can launch (`aot-needs`), and the Engram token map from the model's tokenizer |
| `bin/tf-dsv41-engram-pack` | `zig build dsv41-engram-pack`: the release's Engram tables to each rank's packed shards |
| `lib/libtfgrammar.so` | `zig build grammar -Doptimize=ReleaseFast` over xgrammar v0.2.8's source: structured output and forced tool calls |
| `lib/tp_mailbox.fatbin` | `nvcc -fatbin` of the engine's `mailbox.cu` for `sm_121`: the mailbox / RoCE kernels `TF_TP_KERNEL_IMAGE` names |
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
`test-dsv41-serve-host` and `test-dsv41-env-host`.

Not built: the recipe's vision sidecar and the image codecs it builds
(libjpeg-turbo, libwebp; the engine loads them only for images). Its seats
are text alone, as upstream 1.4.4's are.

## The engine's settings

`profile.env` is the recipe's `scripts/config.sh` (`dsv41_engine_env`) at
its defaults, everything it hands both ranks and the prepare step's
planner, less what the node sets per placement: the context, the slots and
the pool (the variant's shape), the ranks, the transport and the link, and
where the inputs are mounted. Also left out, each a choice the engine
treats as optional:

- the recipe's writable folders: `TF_DSV41_PREPARED` (the weights' layer
  images kept for a faster boot: built at each boot instead),
  `TF_DSV41_SESSION_DISK` (kept prompt states spilled to disk: they stay in
  the 256 MiB of memory the profile gives them), `TF_DSV41_CALIB_DIR` (the
  draft costs, `TF_DSV41_CALIB=zig`, measured at each boot instead of read
  back);
- the vision sidecar's: `TF_DSV41_IMAGES`, `TF_DSV41_BIAS_VL` and
  `TF_DSV41_VISION_*`, which also keeps the image bias and the image keep
  buffers out of memory.

Beyond the recipe, `TF_TP_PLAN_TIMEOUT` is voice's (86,400 s, as
`tensorfold-dsv41`'s: each node starts its rank when its own inputs are
ready), and `TF_TP_KERNEL_IMAGE` names the archive's mailbox kernels. The
settings that make the fit are the recipe's memory floors
(`TF_DSV41_FLOOR_GIB=3.5`, `TF_DSV41_FLOOR_HARD_GIB=2.0`,
`TF_DSV41_SERVE_DIP_GIB=2.0`, where upstream holds a 4 GiB hard floor and a
3 GiB dip) and its shape, which is the variant's: a pool of 1,572,864
tokens shared by 4 slots at a context of 1,048,576. The profile is made for
several slots (the recipe runs the device draft chain only then). If a pair
still does not fit, the variant's pool is the lever; the recipe's other
caps on graph memory (`TF_DSV41_GRAPH_FLOOR_GIB`, `TF_DSV41_GRAPHS_MAX`)
would be a new archive.

## How the prepare path is proven

As `tensorfold-dsv41`'s: the
[`runtime: tensorfold-dsv41-mia`](../../.github/workflows/runtime-tensorfold-dsv41-mia.yml)
workflow unpacks the built archive read-only at `/engine` in the runtime
image with no GPU and `--network none`, and runs
[`aot-dry-run.sh`](aot-dry-run.sh) at the recipe's shape (context
1,048,576, 4 slots, a 1,572,864-token pool, ranks 0 and 1 of 2 over RoCE,
`profile.env` as shipped): the reference tree's signatures equal the
engine's table, every Triton variant the patched planner can launch at
those settings compiles for `sm_121`, and the RoPE tables are written for
the context. It proves the path, not the kernels: their arithmetic is
qualified on a GPU pair.

On a pull request the workflow builds and checks; run by hand it also
publishes the archive and its sha256 once, as the release
`runtime-tensorfold-mia-1.4.5`, and refuses a release that exists.
