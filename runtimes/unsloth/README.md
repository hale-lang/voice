# runtimes/unsloth

Voice's trainer image, `ghcr.io/hale-lang/voice-trainer:cuda-<version>`:
[Unsloth](https://github.com/unslothai/unsloth) on PyTorch's CUDA 13.0
build, for linux arm64 (the DGX Spark's GB10 first) and x86_64, and voice's
own entrypoint. It trains a QLoRA adapter (rank 16), supervised on a chat
dataset or by DPO on a preference dataset, and nothing else; the contract a
node holds it to is in
[`../README.md`](../README.md#unsloth).

| File | What it is |
|---|---|
| [`Dockerfile`](Dockerfile) | The image: NVIDIA's CUDA 13.0 base by digest, Ubuntu's Python 3.12 and GCC (Triton compiles its launcher at run time), the lock installed into `/voice/venv` |
| [`lock.sh`](lock.sh) | Writes `requirements.lock` from the pins it names (Unsloth, its zoo, bitsandbytes, torch, torchvision); run it when a pin moves |
| [`requirements.lock`](requirements.lock) | Every package, by version and sha256, for both architectures; installed with `--no-deps --require-hashes` |
| [`check-env.py`](check-env.py) | Run as the image is built: each package at its pin, each requirement held (`pip check` for the lock alone), each license written to `/voice/licenses` |
| [`train.py`](train.py) | The entrypoint: `--config CONFIG`, `--config CONFIG --validate`, `--self-test` |
| [`sample.jsonl`](sample.jsonl) | The self-test's chat dataset, and an example of the format |
| [`sample-preference.jsonl`](sample-preference.jsonl) | The self-test's preference dataset (`dpo`), and an example of that format |
| [`NOTICE`](NOTICE) | What the image holds, under which licenses |

The [`runtime: unsloth`](../../.github/workflows/runtime-unsloth.yml)
workflow builds it on both architectures on a pull request and checks it
without a GPU (`--self-test`, every package that imports without one,
PyTorch's GPU code, the licenses); run by hand, it publishes
`cuda-<version>` once, `<version>` the Dockerfile's
`org.opencontainers.image.version`, which moves whenever anything here does.

Locally, without a GPU:

    python3 runtimes/unsloth/train.py --self-test
    docker build -t voice-trainer:dev runtimes/unsloth
    docker run --rm --network none voice-trainer:dev --self-test
