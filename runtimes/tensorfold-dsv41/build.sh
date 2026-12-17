#!/bin/bash
# The TensorFold 1.4.4 runtime's engine archive (runtimes/tensorfold-dsv41): DeepSeek-V4.1's native CUDA pair
# (tensorfold-dsv41 on rank 0, tf-dsv41 on the others) from upstream TensorFold v1.4.4, built from source for the
# DGX Spark (aarch64, sm_121), with the CPU tools and the reference files the node's prepare step runs offline.
#
#   build.sh SRC OUT
#
# SRC holds, as the workflow fetches them (each checked against its pin there):
#   TensorFold/  ashhart/TensorFold at the v1.4.4 commit
#   xgrammar/    mlc-ai/xgrammar at v0.2.8, with its submodules
#   reference/   ashhart/TensorFold at 0.6.0's commit, unpatched (the Triton kernels' and RoPE's Python source)
#   recipe/      the reference tools' files at their paths in jayleaton/deepseek-v41-tensorfold-spark
# OUT gets tensorfold-<version>-linux-arm64.tar.gz and its .sha256.
#
# Run inside the CUDA image the runtime pins (its nvcc, its glibc), with zig on PATH. Nothing here needs a GPU or,
# once SRC is fetched, the network. Every file taken from the recipe is checked against its sha256 below, as the
# recipe's own scripts/fetch-reference.sh checks its three patches.
set -euo pipefail
src=${1:?SRC}; out=${2:?OUT}
: "${TENSORFOLD_VERSION:?the runtime version, e.g. 1.4.4}"
engine=$src/TensorFold; xg=$src/xgrammar; ref=$src/reference; recipe=$src/recipe
nvcc=/usr/local/cuda/bin/nvcc

# What the archive takes from the recipe and the engine beyond the engine's own build, by sha256. The tools are
# jayleaton/deepseek-v41-tensorfold-spark at c2ff5c723979b258dd40dbbc8177d19b2911ee45; the patches are the three
# its scripts/fetch-reference.sh applies to TensorFold 0.6.0, read from its commit 391d677b300d9b53e64f4265a261c0b329ea58e0.
(cd "$recipe" && sha256sum --quiet --strict -c -) <<'EOF'
2d222b77fbca86f52357488f134b2ebb06314d736ca215989f3eca19afa7e933  engine/zig/tools/zig/triton_fill.py
e19139f34b80c9a51675e4199e358d48965e380d66880266845775b70095868e  engine/zig/tools/zig/dsv41_m1_capture.py
a0abf26fa12fed406bf903650a1d4951fde727071a88d921ea0ae9f7672fa863  engine/zig/tools/zig/dsv41_rope_tables.py
566592311dd60bf129a4a80210830136e123de86c849189641bb1619803dfce3  engine/zig/tools/zig/dsv41_triton_options.json
8ea4f1e8780191337d39a3175b3bc81eca98404919426ea11df78948776fb7f5  engine/zig/tools/zig/dsv41_triton/dsv41_zig_triton/__init__.py
548909137abd1047810c70e0df1dc418b59e2f77984cc5bdc8f5ad37904579b3  engine/zig/tools/zig/dsv41_triton/dsv41_zig_triton/dtopk_b.py
91ea7ca042b55e41ba2943e0f4d63a5e240f4590c27944685a092a9e506004ef  engine/zig/tools/zig/dsv41_triton/dsv41_zig_triton/scores_b.py
95e23aececd0267e9d36b3a5e105a7fd9a286525bac8dbdd8f1af8affdce2aad  engine/zig/tools/zig/dsv41_triton/dsv41_zig_triton/stream_rb.py
cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30  LICENSE
3e9a5fe32d9dc4fcab714ce39e03ca3a3a362c525a1bc6371876d0516f8f20d8  NOTICE
6533f2922baf88e23166ad60fa807e5d37c34939b2ef7ea2b61e3294ce7a39d3  engine/zig/NOTICE
be6a9ee4462784a762b21790954b8e76c4dcacc9fb6da2a40d03a8a9bddec93e  engine/zig/LICENSES/MIT.txt
e6d83093bd29fb41d406487ce4abe48a0c0a9bee23998fd4758b195d4c9ce625  patches/0001-spark-stack-060.patch
f03c5095e529d88ac778caba79d8f6d396ed4ad76c744469fc7940643059088d  patches/0002-deepseek-v41-family.patch
76f147c74337aab4e419753842b7116d7040d958ade733972dace4dc4b69e553  patches/0003-dsv41-literal-added-tokens.patch
EOF
# the engine's own signature table of the reference kernels (tf-dsv41-assets aot-needs reads it)
(cd "$engine" && sha256sum --quiet --strict -c -) <<'EOF'
6cd3c440811dc2907fc54220623e5734d643c8d3f65d41bf199a1072c7f7d5e6  zig/src/families/deepseek_v41/fixtures/aot-sigs.json
EOF

cd "$engine"
[ "$(zig version)" = "$(cat .zig-version)" ] || { echo "zig $(zig version), the engine pins $(cat .zig-version)" >&2; exit 1; }

# The installed pair and the grammar library: upstream's release target (aarch64, glibc 2.28, the baseline CPU),
# ReleaseSafe as docs/recipes/deepseek-v41-cuda.md builds it, the family's kernels for sm_121 only.
target=-Dtarget=aarch64-linux-gnu.2.28
zig build dsv41-serve "$target" -Doptimize=ReleaseSafe -Dnvcc="$nvcc" -Ddsv41-nvcc="$nvcc" -Dsm=121
zig build grammar "$target" -Dxgrammar="$xg"
# The CPU tools build for the host whatever -Dtarget says (zig/build/dsv41_assets.zig, dsv41_shared.zig): ReleaseSafe,
# for the CPU of the machine building them, which differs from one runner to the next. They run on the Spark's cores
# (Cortex-X925 and Cortex-A725), so the tools may use no instruction one of them lacks.
zig build dsv41-assets dsv41-engram-pack
probe=$(mktemp -d)
printf 'pub fn main() void {}\n' > "$probe/e.zig"
features() { (cd "$probe" && zig build-exe e.zig "$@" --show-builtin) | sed -n '/features = /,/}),/p' | grep -o '\.[a-z0-9_]*,' | tr -d '.,' | sort -u; }
features > "$probe/host"
features -target aarch64-linux-gnu -mcpu=cortex_x925 > "$probe/x925"
features -target aarch64-linux-gnu -mcpu=cortex_a725 > "$probe/a725"
# the cryptographic extensions, optional in both cores and so absent from Zig's models of them: every GB10 core
# has them (its /proc/cpuinfo: aes pmull sha2 sha3 sm4)
for core in x925 a725; do
  printf '%s\n' aes sha2 sha3 sm4 | sort -u - "$probe/$core" -o "$probe/$core"
done
# what the build host has beyond both cores, less the tuning hints (no instruction comes of them)
comm -12 "$probe/x925" "$probe/a725" > "$probe/both"
comm -23 "$probe/host" "$probe/both" > "$probe/beyond"
# grep's "no line kept" alone is not a failure; a failing comm above is, by set -e
extra=$({ grep -vxE 'disable_maximize_scalable_bandwidth|avoid_[a-z0-9_]+|max_interleave_factor_[0-9]+|use_[a-z0-9_]+|fuse_[a-z0-9_]+|predictable_select_expensive|alu_lsl_fast|cmp_bcc_fusion|enable_select_opt|use_postra_scheduler' "$probe/beyond" || [ $? -eq 1 ]; })
# each such feature, refused unless the tools hold none of its instructions: a compiler emits these only where the
# code asks for them by name, so their absence from the disassembly is the proof. A feature not listed is refused.
tools="zig-out/bin/tf-dsv41-assets zig-out/bin/tf-dsv41-token-map zig-out/bin/tf-dsv41-engram-pack"
# into a file, every objdump's failure its own: a pipe into grep -q would die of SIGPIPE at the first match, and
# under pipefail read as no match
for t in $tools; do objdump -d --no-show-raw-insn "$t"; done > "$probe/tools.dis"
lacking=""
for f in $extra; do
  case "$f" in
    rand) pat='rndr|rndrrs|s3_3_c2_c4_[01]' ;;
    ls64) pat='ld64b|st64b' ;;
    brbe) pat='brb[[:space:]]|sys[[:space:]]+#1,[[:space:]]*c7,[[:space:]]*c2,[[:space:]]*#[45]' ;;
    *) lacking="$lacking $f"; continue ;;
  esac
  if grep -qiE "[[:space:]]($pat)" "$probe/tools.dis"; then
    lacking="$lacking $f"
  else
    echo "the build host has $f, a GB10 core lacks it: none of its instructions is in the CPU tools"
  fi
done
[ -z "$extra" ] && echo "the build host has no instruction set feature a GB10 core lacks"
if [ -n "$lacking" ]; then
  echo "the CPU tools may use features a GB10 core lacks:$lacking" >&2
  exit 1
fi

# The host tests that need no GPU: the asset commands, the token map, the shared checkpoint code, the serving
# contracts and the environment's refusals.
zig build test-dsv41-assets-host test-dsv41-token-map test-dsv41-shared test-dsv41-serve-host test-dsv41-env-host

# The reference tree the generators import: TensorFold 0.6.0 and the recipe's three patches, as fetch-reference.sh
# makes it.
for p in 0001-spark-stack-060 0002-deepseek-v41-family 0003-dsv41-literal-added-tokens; do
  git -C "$ref" apply --whitespace=nowarn "$recipe/patches/$p.patch"
done
test -f "$ref/src/tensorfold/families/deepseek_v41/cuda/rope.py"

name="tensorfold-$TENSORFOLD_VERSION"
stage=$(mktemp -d)/$name
mkdir -p "$stage/bin" "$stage/lib" "$stage/tools" "$stage/reference" "$stage/LICENSES"
install -m 0755 zig-out/bin/tensorfold-dsv41 zig-out/bin/tf-dsv41 zig-out/bin/tf-dsv41-assets \
  zig-out/bin/tf-dsv41-token-map zig-out/bin/tf-dsv41-engram-pack "$stage/bin/"
# structured output's library, beside bin/ where the engine looks for it
install -m 0644 zig-out/native/lib/libtfgrammar.so "$stage/lib/"
# the mailbox / RoCE kernels TF_TP_KERNEL_IMAGE names, built as zig/build/tp.zig builds them for one SM
"$nvcc" -fatbin -O3 -std=c++17 -gencode=arch=compute_121,code=sm_121 -o "$stage/lib/tp_mailbox.fatbin" zig/src/fabric/tp/mailbox.cu
# the prepare step's generators: the Triton AOT fill, its options and the engine's signature table, the RoPE tables
t=$recipe/engine/zig/tools/zig
install -m 0644 "$t/triton_fill.py" "$t/dsv41_m1_capture.py" "$t/dsv41_rope_tables.py" "$t/dsv41_triton_options.json" "$stage/tools/"
install -m 0644 zig/src/families/deepseek_v41/fixtures/aot-sigs.json "$stage/tools/"
mkdir -p "$stage/tools/dsv41_triton/dsv41_zig_triton"
install -m 0644 "$t"/dsv41_triton/dsv41_zig_triton/*.py "$stage/tools/dsv41_triton/dsv41_zig_triton/"
# the patched reference: its Python source and its notices (the patches extend THIRD_PARTY_NOTICES.md)
cp -r "$ref/src" "$ref/LICENSES" "$stage/reference/"
install -m 0644 "$ref/LICENSE" "$ref/NOTICE" "$ref/THIRD_PARTY_NOTICES.md" "$stage/reference/"
{
  echo "upstream https://github.com/ashhart/TensorFold $(git -C "$ref" rev-parse HEAD)"
  echo "recipe https://github.com/jayleaton/deepseek-v41-tensorfold-spark $PATCHES_COMMIT"
  (cd "$recipe" && sha256sum patches/*.patch)
} > "$stage/reference/REFERENCE-SOURCE.txt"
find "$stage/reference" -name '__pycache__' -prune -exec rm -rf {} +
# the engine settings voice serves with
install -m 0644 "$(dirname "$0")/profile.env" "$stage/"
# licenses: voice's NOTICE for the whole archive, then each component's own
install -m 0644 "$(dirname "$0")/NOTICE" "$stage/"
install -m 0644 LICENSE NOTICE THIRD_PARTY_NOTICES.md "$stage/LICENSES/"
cp -r LICENSES/. "$stage/LICENSES/"
install -m 0644 "$xg/LICENSE" "$stage/LICENSES/xgrammar-Apache-2.0.txt"
install -m 0644 "$xg/NOTICE" "$stage/LICENSES/xgrammar-NOTICE.txt"
# dlpack's headers are compiled in beside xgrammar's, as upstream's own grammar build ships them (zig/build/grammar.zig)
install -m 0644 "$xg/3rdparty/dlpack/LICENSE" "$stage/LICENSES/dlpack-Apache-2.0.txt"
install -m 0644 "$recipe/LICENSE" "$stage/LICENSES/recipe-Apache-2.0.txt"
install -m 0644 "$recipe/NOTICE" "$stage/LICENSES/recipe-NOTICE.txt"
install -m 0644 "$recipe/engine/zig/NOTICE" "$stage/LICENSES/recipe-engine-NOTICE.txt"
install -m 0644 "$recipe/engine/zig/LICENSES/MIT.txt" "$stage/LICENSES/recipe-engine-MIT.txt"
git rev-parse HEAD > "$stage/ENGINE_COMMIT"

# every program runs: no library it needs is missing from the image
for p in "$stage"/bin/* "$stage"/lib/libtfgrammar.so; do
  if ldd "$p" | grep -q 'not found'; then echo "$p: a library is missing" >&2; ldd "$p" >&2; exit 1; fi
done
"$stage/bin/tf-dsv41-assets" --help

mkdir -p "$out"
# flat: the node mounts the unpacked archive at /engine, its programs in bin/
a=$out/$name-linux-arm64.tar.gz
tar -C "$stage" --owner=0 --group=0 --numeric-owner --sort=name --mtime=@0 -cf - . | gzip -n > "$a"
(cd "$out" && sha256sum "$(basename "$a")" > "$(basename "$a").sha256")
cat "$a.sha256"
