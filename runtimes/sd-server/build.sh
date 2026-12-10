#!/bin/sh
# Builds stable-diffusion.cpp's sd-server for CUDA, from upstream's source
# at the release voice pins, for one architecture:
#
#   SD_TAG=master-1218-1f84309 SD_COMMIT=<sha> runtimes/sd-server/build.sh amd64|arm64 OUT_DIR
#
# OUT_DIR holds the program, upstream's LICENSE and, under licenses/, the
# license of everything linked into it. It runs in the builder
# `runtimes/sd-server/Dockerfile` names, which holds the CUDA toolchain to a
# digest; nothing here is tuned for the machine that builds.
set -eu

ARCH=${1:?usage: build.sh amd64|arm64 OUT_DIR}
OUT=${2:?usage: build.sh amd64|arm64 OUT_DIR}
# the release: its tag, and the commit the tag named when it was pinned
SD_TAG=${SD_TAG:?the release tag}
SD_COMMIT=${SD_COMMIT:?the commit the release tag named}
SD_REPO=https://github.com/leejet/stable-diffusion.cpp

# The GPUs the build is for (CMAKE_CUDA_ARCHITECTURES), each as its own
# machine code (SASS). The DGX Spark's GB10 is sm_121, which CUDA 12.9 is
# the first toolkit to know: arm64 is built for it natively (121a-real, the
# architecture-specific code ggml's own default list names for it; a plain
# 121 ggml would rewrite to 121a anyway) and for Hopper (90, the GH200),
# whose PTX is the fallback for any other arm64 part. x86_64 is built for
# Ampere, Ada, Hopper and the RTX 50 series (80, 86, 89, 90, 120a-real;
# 80 for the A100s voice lists in api/speed.hl, which run no code built
# for 86 and later), with compute_90's PTX for the rest. So on every GPU
# voice serves nothing is compiled at run time, and a 12.9 runtime runs on
# any 12.x driver through
# CUDA's minor-version compatibility, which holds whenever no PTX needs
# compiling (the Sparks' own driver is 13.x in any case); a 12.x host with
# a driver older than 12.9 is covered by the cuda-compat package in the
# runtime image. This is why the image is CUDA 12.9 where the decision
# runtime's is 12.8: 12.8 has no sm_121, and would leave the Spark on
# compute_90's PTX, compiled by the driver on first use. CUDA 13 with
# 121a, as upstream's own Spark image is built, is the one alternative.
case "$ARCH" in
    amd64) archs="80;86;89;90;120a-real" ;;
    arm64) archs="90;121a-real" ;;
    *) echo "build.sh: no architecture $ARCH (amd64, arm64)" >&2; exit 2 ;;
esac

mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
SRC="$OUT/work/stable-diffusion.cpp"
mkdir -p "$OUT/licenses" "$OUT/work"

# the source at the tag, held to the commit (a tag can move; the commit is
# the pin), with the submodules the server's build needs: ggml (leejet's
# patched fork), CUTLASS for its INT8 GEMM and attention kernels, libwebp
# and libwebm for its image and video I/O. Not the web UI
# (examples/server/frontend), which needs Node and pnpm: voice's node is
# the server's only client, and it serves its API without one
git clone -q --depth 1 --branch "$SD_TAG" "$SD_REPO" "$SRC"
got=$(git -C "$SRC" rev-parse HEAD)
[ "$got" = "$SD_COMMIT" ] || { echo "build.sh: $SD_TAG is $got, not $SD_COMMIT" >&2; exit 1; }
git -C "$SRC" submodule update -q --init --depth 1 ggml thirdparty/cutlass thirdparty/libwebp thirdparty/libwebm

# The server alone (the sd-server target: not sd-cli, not the tests), its
# CPU code portable (GGML_NATIVE=OFF). No OpenSSL (SD_OPENSSL=OFF): with
# it sd-server could fetch models over HTTPS (--autodl), and voice places
# every weight itself; so the image links no TLS library. No web UI
# (SD_SERVER_BUILD_FRONTEND=OFF), see above.
cmake -S "$SRC" -B "$SRC/build" -DCMAKE_BUILD_TYPE=Release \
    -DSD_CUDA=ON -DGGML_NATIVE=OFF -DCMAKE_CUDA_ARCHITECTURES="$archs" \
    -DSD_OPENSSL=OFF -DSD_SERVER_BUILD_FRONTEND=OFF
cmake --build "$SRC/build" --config Release --target sd-server -j"$(nproc)"

cp "$SRC/build/bin/sd-server" "$OUT/sd-server"

# the program holds the machine code asked for, every architecture of the
# list (120a-real is sm_120a), and compute_90's PTX for the GPUs it does
# not name; a build that lost one would fail only on that GPU, at run time
cuobjdump --list-elf "$OUT/sd-server" | sed -n 's/.*\.\(sm_[0-9]*a*\)\.cubin$/\1/p' | sort -u > "$OUT/work/sass"
cuobjdump --list-ptx "$OUT/sd-server" | sed -n 's/.*\.\(sm_[0-9]*a*\)\.ptx$/\1/p' | sort -u > "$OUT/work/ptx"
echo "machine code: $(tr '\n' ' ' < "$OUT/work/sass")"
echo "PTX: $(tr '\n' ' ' < "$OUT/work/ptx")"
for a in $(echo "$archs" | tr ';' ' '); do
    sm="sm_${a%-real}"
    grep -qx "$sm" "$OUT/work/sass" || { echo "build.sh: sd-server holds no $sm machine code" >&2; exit 1; }
done
grep -qx sm_90 "$OUT/work/ptx" || { echo "build.sh: sd-server holds no compute_90 PTX" >&2; exit 1; }

cp "$SRC/LICENSE" "$OUT/LICENSE"
# what is linked into it, each under its license: the libraries built from
# their submodules and upstream's thirdparty/ trees
cp "$SRC/ggml/LICENSE" "$OUT/licenses/ggml.LICENSE"
cp "$SRC/thirdparty/cutlass/LICENSE.txt" "$OUT/licenses/cutlass.LICENSE"
cp "$SRC/thirdparty/libwebp/COPYING" "$OUT/licenses/libwebp.LICENSE"
cp "$SRC/thirdparty/libwebm/LICENSE.TXT" "$OUT/licenses/libwebm.LICENSE"
cp "$SRC/thirdparty/oniguruma/COPYING" "$OUT/licenses/oniguruma.LICENSE"
cp "$SRC/thirdparty/utf8proc/LICENSE.md" "$OUT/licenses/utf8proc.LICENSE"
cp "$SRC/thirdparty/LICENSE.darts_clone.txt" "$OUT/licenses/darts-clone.LICENSE"
# and the single-header libraries compiled in, each notice as its header
# carries it, since thirdparty/README.md (kept beside them) links only to
# licenses on moving branches: the comment before the first line of code
# (nlohmann/json's SPDX MIT, cpp-httplib's, zip's, stb_image_resize's
# public domain), the dual MIT/public-domain block at the end of
# stb_image.h and stb_image_write.h, and miniz's unlicense and MIT blocks
# in the middle of its file
notice() { # notice NAME FILE: FILE's comment before its first directive
    {
        echo "$2 of stable-diffusion.cpp $SD_TAG (thirdparty/), the notice the file carries:"
        echo
        awk '/^#(include|ifndef|pragma|define)/ { exit } { print }' "$SRC/thirdparty/$2"
    } > "$OUT/licenses/$1.LICENSE"
}
from() { # from NAME FILE PATTERN [END]: FILE from the line matching PATTERN to the one matching END, or its end
    awk -v p="$3" -v e="${4:-}" 'f || $0 ~ p { f = 1; print; if (e != "" && $0 ~ e) exit }' "$SRC/thirdparty/$2" >> "$OUT/licenses/$1.LICENSE"
}
notice nlohmann-json json.hpp
notice cpp-httplib httplib.h
notice zip zip.h
notice stb_image_resize stb_image_resize.h
notice stb_image stb_image.h
from stb_image stb_image.h 'This software is available under 2 licenses'
notice stb_image_write stb_image_write.h
from stb_image_write stb_image_write.h 'This software is available under 2 licenses'
: > "$OUT/licenses/miniz.LICENSE"
from miniz miniz.h 'This is free and unencumbered software' '^ [*][*]+/$'
for f in nlohmann-json cpp-httplib zip stb_image_resize stb_image stb_image_write miniz; do
    [ -s "$OUT/licenses/$f.LICENSE" ] || { echo "build.sh: no notice found for $f" >&2; exit 1; }
done
# miniz's ends at the second block's closing line, not at the file's end
tail -n 1 "$OUT/licenses/miniz.LICENSE" | grep -q '^ [*][*]*/$'
grep -q 'SPDX-License-Identifier: MIT' "$OUT/licenses/nlohmann-json.LICENSE"
grep -q 'MIT License' "$OUT/licenses/cpp-httplib.LICENSE"
grep -q 'ALTERNATIVE B - Public Domain' "$OUT/licenses/stb_image.LICENSE"
grep -q 'ALTERNATIVE B - Public Domain' "$OUT/licenses/stb_image_write.LICENSE"
grep -q 'public domain' "$OUT/licenses/stb_image_resize.LICENSE"
grep -q 'Permission is hereby granted' "$OUT/licenses/miniz.LICENSE"
cp "$SRC/thirdparty/README.md" "$OUT/licenses/thirdparty.README.md"

rm -rf "$OUT/work"
echo "$OUT"
