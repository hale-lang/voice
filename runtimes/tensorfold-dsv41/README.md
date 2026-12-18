# runtimes/tensorfold-dsv41

The engine archive of the TensorFold 1.4.4 runtime: DeepSeek-V4.1 on upstream
[TensorFold](https://github.com/ashhart/TensorFold) v1.4.4's native CUDA
pair, tensor parallel across two DGX Sparks, built from source for the GB10
(`sm_121`, linux arm64). Like `tensorfold-0.7.5` the runtime will be two
pins: NVIDIA's PyTorch 26.07 image by digest, which the engine is built in
and runs in, and this archive, which the node fetches, checks and mounts
read-only at `/engine`. It was published (`runtime-tensorfold-1.4.4`) and
did not qualify on the pair: at its own defaults it does not fit
DeepSeek-V4.1-Flash-1214's 2.9 bpw packs on a Spark (its boot check,
`PoolDoesNotFit`), so voice ships no runtime of it. The same build with
Mia's AI Lab's two-Spark patches does, as `tensorfold-mia-1.4.5`
([`../tensorfold-dsv41-mia`](../tensorfold-dsv41-mia)).

| File | What it is |
|---|---|
| [`build.sh`](build.sh) | Builds and checks the archive inside the runtime image, from sources the workflow fetched; holds the sha256 of every file taken from the recipe |
| [`profile.env`](profile.env) | The engine settings voice serves with, shipped inside the archive |
| [`aot-dry-run.sh`](aot-dry-run.sh) | The prepare step's CPU path on the archive alone, with no GPU and no network |
| [`NOTICE`](NOTICE) | What the archive holds, from where, under which licenses |

## What is built

From `ashhart/TensorFold@ede0ee29` (tag v1.4.4), unmodified, with Zig 0.17.0
(the engine's `.zig-version`) and the image's nvcc, as
`docs/recipes/deepseek-v41-cuda.md` builds it:

| In the archive | From |
|---|---|
| `bin/tensorfold-dsv41`, `bin/tf-dsv41` | `zig build dsv41-serve -Doptimize=ReleaseSafe -Dnvcc=… -Ddsv41-nvcc=… -Dsm=121`: rank 0's server and the other ranks' follower, the family's kernels for `sm_121` built in |
| `bin/tf-dsv41-assets`, `bin/tf-dsv41-token-map` | `zig build dsv41-assets`: the Triton variants a served configuration can launch (`aot-needs`), and the Engram token map from the model's tokenizer |
| `bin/tf-dsv41-engram-pack` | `zig build dsv41-engram-pack`: the release's Engram tables to each rank's packed shards |
| `lib/libtfgrammar.so` | `zig build grammar` over xgrammar v0.2.8's source: structured output and forced tool calls; the engine finds it at `../lib` from its binary |
| `lib/tp_mailbox.fatbin` | `nvcc -fatbin` of the engine's `mailbox.cu` for `sm_121`, as `zig/build/tp.zig` builds it: the mailbox / RoCE kernels `TF_TP_KERNEL_IMAGE` names, for `TF_COMM_BACKEND=roce` |
| `tools/aot-sigs.json` | the engine's `deepseek_v41/fixtures/aot-sigs.json`: the reference kernels' signatures `aot-needs` reduces launches with |
| `profile.env`, `NOTICE`, `LICENSES/`, `ENGINE_COMMIT` | this directory, and each component's license texts |

The pair, the grammar library and the mailbox kernels target upstream's
release platform (aarch64, glibc 2.28, the baseline CPU). The CPU tools are
built for the build machine's CPU (upstream's build gives them no other
target), and GitHub's arm64 runners differ from one run to the next, so
`build.sh` refuses to package them if they may use an instruction a GB10
core (Cortex-X925 or Cortex-A725) lacks. A feature the runner has beyond
both cores (Zig's models of them, with the cryptographic extensions AES,
SHA-2, SHA-3 and SM4 that every GB10 core has) is let through only when it
is a tuning hint, or when the tools' disassembly holds none of its
instructions (`rand`, `ls64`, `brbe`: a compiler emits them only where the
code names them); any other is refused. It then runs the engine's host tests that need no GPU:
`test-dsv41-assets-host`, `test-dsv41-token-map`, `test-dsv41-shared`,
`test-dsv41-serve-host` and `test-dsv41-env-host`.

## What is vendored for the prepare step

The engine reads three generated inputs it cannot make itself
(`TF_DSV41_ASSETS/{rope.bin, engram-token-map.bin, aot/}`); two of them come
from Python tools over a Python reference tree, which upstream does not ship.
The node makes them when it readies a model, with no network, so the archive
carries them:

- `tools/`: the Triton AOT fill (`triton_fill.py`, with `dsv41_m1_capture.py`
  it imports, its call-site options `dsv41_triton_options.json`, and the
  engine's own Triton kernels under `dsv41_triton/`) and the RoPE tables
  (`dsv41_rope_tables.py`), from
  [jayleaton/deepseek-v41-tensorfold-spark](https://github.com/jayleaton/deepseek-v41-tensorfold-spark)
  at `c2ff5c72`, unmodified, each checked by sha256;
- `reference/`: the tree those tools import, made as that recipe's
  `scripts/fetch-reference.sh` makes it: TensorFold 0.6.0 (`c4646171`) with
  the recipe's three patches read from its commit `391d677b`, each checked by
  sha256; only `src/` and the tree's notices are kept.

Triton is not vendored: the image's is Triton 3.7.1 (NVIDIA's build,
`3.7.1+gitf797708c.nv26.7`), set to use the image's ptxas 13.3.73
(`TRITON_PTXAS_PATH`), the toolchain the recipe's served kernels were
compiled with. The workflow checks both, the image's Python 3.12 and its
NCCL before it builds.

## The engine's settings

`profile.env` holds what every rank runs with, inside the archive so its
sha256 covers it. It starts from upstream's defaults, the engine's
bit-exact path, and sets only `TF_EXPERIMENTAL=deepseek` (the family is
experimental upstream), `TF_DSV41_SLOT_DRAFTS=1` (drafts with several live
slots), `TF_DSV41_STALL_EXIT_S=300` (a stalled pair exits rather than
wedging), `TF_TP_PLAN_TIMEOUT=86400` (each rank waits for its peer as long
as a node may take to ready its inputs) and `TF_TP_KERNEL_IMAGE` (the
archive's own mailbox kernels). No speed settings yet. What differs per
placement (context, slots, pool, ranks, the link) is the node's to set.

## How the prepare path is proven

The [`runtime: tensorfold-dsv41`](../../.github/workflows/runtime-tensorfold-dsv41.yml)
workflow unpacks the built archive and mounts it read-only at `/engine` in
the runtime image with no GPU and `--network none`, then runs
[`aot-dry-run.sh`](aot-dry-run.sh) for one representative placement
(context 1,048,576, 16 slots, a 2,097,152-token pool, ranks 0 and 1 of 2,
`profile.env` as shipped):

1. `triton_fill.py sigs` over `reference/src` must equal the engine's
   `aot-sigs.json`: the reference tree is the one the engine's table was
   made from;
2. for each rank, `tf-dsv41-assets aot-needs` enumerates every Triton
   variant the engine's own planner can launch, and `triton_fill.py compile`
   compiles each for `sm_121` through Triton's own JIT steps on the CPU; a
   variant that fails fails the run;
3. `dsv41_rope_tables.py` writes the RoPE tables for the context (rows:
   context + 2,048) from the engine fixture's model config.

The run's summary reports each step's count and time; that is the evidence
that a node with no GPU and no network can make a placement's inputs from
the archive. It proves the path, not the kernels: their arithmetic is
qualified on a GPU pair, later.

On a pull request the workflow builds and checks; run by hand it also
publishes the archive and its sha256 once, as the release
`runtime-tensorfold-1.4.4`, and refuses a release that exists.
