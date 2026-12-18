#!/bin/bash
# The prepare step's CPU path, rehearsed on the runtime's archive: what a node with no GPU and no network runs to
# make a placement's Triton AOT set and RoPE tables from the archive alone.
#
#   aot-dry-run.sh CONFIG OUT
#
# CONFIG  a DeepSeek-V4.1 config.json (the RoPE tables read its rope settings)
# OUT     a writable directory: the needs, the compiled sets and summary.md
#
# Run inside the runtime image (no GPU, --network none) with the unpacked archive at /engine, read-only. For one
# representative placement (context 1,048,576, 4 slots, a 1,572,864-token pool, two ranks over RoCE: the shape Mia's
# recipe serves at) it enumerates each rank's Triton variants with tf-dsv41-assets aot-needs, compiles every one for
# sm_121 with triton_fill.py and the image's Triton and ptxas, and writes the RoPE tables, timing each. Any variant
# that fails to compile fails the run.
set -euo pipefail
config=${1:?CONFIG}; out=${2:?OUT}
e=/engine
mkdir -p "$out"
sum=$out/summary.md

# the conditions this proves: no network, no GPU
if python3 -c 'import socket; socket.create_connection(("github.com", 443), 5)' 2>/dev/null; then
  echo "the network is reachable: run this with --network none" >&2; exit 1
fi
if ls /dev/nvidia[0-9]* >/dev/null 2>&1; then echo "a GPU is visible: run this without one" >&2; exit 1; fi

# the archive's engine settings, then the placement's
set -a; . "$e/profile.env"; set +a
export TF_DSV41_CONTEXT=1048576 TF_DSV41_SLOTS=4 TF_DSV41_POOL_TOKENS=1572864 TF_TP_WORLD=2 TF_COMM_BACKEND=roce
# the image's ptxas for every SM, as the served JIT used it; the archive is read-only
export TRITON_PTXAS_PATH=/usr/local/cuda/bin/ptxas TRITON_PTXAS_BLACKWELL_PATH=/usr/local/cuda/bin/ptxas
export PYTHONDONTWRITEBYTECODE=1

now() { date +%s.%N; }
secs() { python3 -c "print(f'{$2 - $1:.0f}')"; }

{
  echo "## tensorfold $(cat "$e/ENGINE_COMMIT" | cut -c1-12) with Mia's series: the prepare step without a GPU or network"
  echo
  echo "Placement: context $TF_DSV41_CONTEXT, $TF_DSV41_SLOTS slots, pool $TF_DSV41_POOL_TOKENS tokens, world $TF_TP_WORLD; \`profile.env\` as shipped."
  echo "Toolchain: Python $(python3 -c 'import sys; print(sys.version.split()[0])'), Triton $(python3 -c 'import triton; print(triton.__version__)'), $(/usr/local/cuda/bin/ptxas --version | grep -o 'V[0-9][0-9.]*' | head -1), $(nproc) CPUs."
  echo
} > "$sum"

# the reference kernels' signatures, from the reference tree, are the engine's own table
python3 "$e/tools/triton_fill.py" sigs --py "$e/reference/src" --out "$out/sigs.json"
python3 - "$out/sigs.json" "$e/tools/aot-sigs.json" <<'EOF'
import json, sys
mine, theirs = (json.load(open(p))["kernels"] for p in sys.argv[1:])
if mine != theirs:
    raise SystemExit(f"triton_fill sigs differs from the engine's aot-sigs.json: {sorted(set(mine) ^ set(theirs))}")
print(f"sigs: {len(mine)} kernels, equal to the engine's aot-sigs.json")
EOF
echo "- \`triton_fill.py sigs\` over \`reference/src\` equals the engine's \`aot-sigs.json\` ($(python3 -c "import json; print(len(json.load(open('$out/sigs.json'))['kernels']))") kernels)." >> "$sum"

echo >> "$sum"
echo "| rank | variants | aot-needs | compiled | failed | compile | cubins |" >> "$sum"
echo "|---|---|---|---|---|---|---|" >> "$sum"
for r in 0 1; do
  t0=$(now)
  TF_TP_RANK=$r "$e/bin/tf-dsv41-assets" aot-needs "$e/tools/aot-sigs.json" "$out/needs-r$r.json"
  t1=$(now)
  set +e
  python3 "$e/tools/triton_fill.py" compile --py "$e/reference/src" --needs "$out/needs-r$r.json" \
    --options "$e/tools/dsv41_triton_options.json" --arch 121 --out "$out/aot-r$r" > "$out/compile-r$r.json"
  rc=$?
  set -e
  t2=$(now)
  cat "$out/compile-r$r.json"
  [ -d "$out/aot-r$r/cubins" ] || { echo "rank $r: the compile made no kernels (exit $rc)" >&2; cat "$sum"; exit 1; }
  read -r variants compiled failed < <(python3 -c "
import json; r = json.load(open('$out/compile-r$r.json')); print(r['needs'], r['compiled'], len(r['failed']))")
  bytes=$(du -sb "$out/aot-r$r/cubins" | cut -f1)
  echo "| $r | $variants | $(secs "$t0" "$t1") s | $compiled | $failed | $(secs "$t1" "$t2") s | $(ls "$out/aot-r$r/cubins" | wc -l) files, $bytes bytes |" >> "$sum"
  [ "$rc" = 0 ] || { echo "rank $r: $failed variant(s) failed to compile" >&2; cat "$sum"; exit 1; }
done
if cmp -s "$out/needs-r0.json" "$out/needs-r1.json"; then echo >> "$sum"; echo "Both ranks need the same variants." >> "$sum"; fi

# the RoPE tables: context + 2,048 rows, from torch's CPU arithmetic
t0=$(now)
PYTHONPATH="$e/reference/src" python3 "$e/tools/dsv41_rope_tables.py" --config "$config" --out "$out/rope.bin"
t1=$(now)
{
  echo
  echo "RoPE tables: $(stat -c %s "$out/rope.bin") bytes in $(secs "$t0" "$t1") s (\`dsv41_rope_tables.py\`, $(basename "$config"))."
} >> "$sum"
rm -f "$out/rope.bin"
cat "$sum"
