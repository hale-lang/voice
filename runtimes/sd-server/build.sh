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
# and the single-header libraries compiled in, whose headers carry a name
# or a disclaimer and not always the grant, and whose thirdparty/README.md
# (kept beside them) links only to licenses on moving branches: each
# license in full, with the vendored header's own notice, is a file of
# voice's (runtimes/sd-server/licenses, written for this release). Each is
# held to the header it was written from: the line that names the author
# or the license must still be in the header, else the pin moved and the
# file is due a look
HERE=$(cd "$(dirname "$0")" && pwd)
cp "$HERE"/licenses/*.LICENSE "$OUT/licenses/"
held() { # held LIB FILE LINE GRANT: LINE is in the vendored FILE, GRANT in the license shipped
    grep -qF -- "$3" "$SRC/thirdparty/$2" || { echo "build.sh: $2 no longer says '$3'; licenses/$1.LICENSE is due a look" >&2; exit 1; }
    grep -qF -- "$4" "$OUT/licenses/$1.LICENSE" || { echo "build.sh: licenses/$1.LICENSE lacks '$4'" >&2; exit 1; }
}
held nlohmann-json json.hpp 'SPDX-FileCopyrightText: 2013-2022 Niels Lohmann' 'Permission is hereby granted'
held cpp-httplib httplib.h 'Copyright (c) 2025 Yuji Hirose' 'Permission is hereby granted'
held zip zip.h 'IN NO EVENT SHALL THE AUTHORS BE LIABLE' 'Permission is hereby granted'
held miniz miniz.h 'Copyright 2010-2014 Rich Geldreich and Tenacious Software LLC' 'This is free and unencumbered software'
held miniz miniz.h 'Copyright 2013-2014 RAD Game Tools and Valve Software' 'Permission is hereby granted'
held stb_image stb_image.h 'stb_image - v2.28' 'Permission is hereby granted'
held stb_image stb_image.h 'ALTERNATIVE B - Public Domain' 'This is free and unencumbered software'
held stb_image_write stb_image_write.h 'stb_image_write - v1.16' 'Permission is hereby granted'
held stb_image_write stb_image_write.h 'ALTERNATIVE B - Public Domain' 'This is free and unencumbered software'
held stb_image_resize stb_image_resize.h 'stb_image_resize - v0.90' 'This software is in the public domain'
cmp -s "$SRC/thirdparty/LICENSE.darts_clone.txt" "$OUT/licenses/darts-clone.LICENSE" \
    || { echo "build.sh: thirdparty/LICENSE.darts_clone.txt is not licenses/darts-clone.LICENSE" >&2; exit 1; }
cp "$SRC/thirdparty/README.md" "$OUT/licenses/thirdparty.README.md"

rm -rf "$OUT/work"
echo "$OUT"
