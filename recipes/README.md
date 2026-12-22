# Recipes

The recipes voice ships: defaults an operator can use, one file per recipe,
`<id>.json`, matching `RecipeCreate` in
[`spec/openapi.yaml`](../spec/openapi.yaml). Each pins one revision of one
source and every file's digest, and lists only files that hold tensors, a
tokenizer or settings, never a pickle or code.

Most are generated: [`scripts/catalog-refresh.sh`](../scripts/catalog-refresh.sh)
simulates which current models fit each memory tier and platform
([`docs/catalog-sim.md`](../docs/catalog-sim.md)), then resolves each pick to
its publisher's weights at a pinned commit, or llama.cpp's own GGUF build
(`ggml-org`, the one fallback), keeping only what the pinned runtimes can
load and the license allows ([`docs/catalog-recipes.md`](../docs/catalog-recipes.md)
says why each is in or out), and writes which recipe a node of each
platform and memory tier is offered per category
([`catalog/picks.json`](../catalog/picks.json), by
[`scripts/catalog-picks.py`](../scripts/catalog-picks.py)). `qwen3-0.6b` is hand-made, the smallest
end-to-end check. A recipe's `context_length` is the longest context the
model is made for, from its config (`max_position_embeddings`). Its
`memory_bytes` provides for 32768 tokens of context, which is the most a
llama.cpp seat serves (`node/run.hl`, `SERVED_CONTEXT`); each seat reports
the context its server took. A recipe whose model answers no text (its
`contract` is `transcription` or `image`) has no context and no KV cache: its
`memory_bytes` is the seat's peak working set, the weights, 5 % over them and
the activations of the largest request it serves, and an image recipe's
variant says which of its files is the diffusion model, the text encoder and
the VAE (`components`), which sd-server is started with. A recipe gives its model's `parameters` and,
for a mixture of experts, the `active_parameters` one token is computed with,
as the publisher's card says them (`PARAMETERS` in the script): the Recipes
page estimates a variant's generation speed from them (`api/speed.hl`), and
a recipe without them has no estimate. DeepSeek-V4.1-Flash-1017's card gives
none, so it has none; the Jev-Style decision models answer decisions, not
tokens. A safetensors variant vLLM must be told how to
serve says so (`VLLM_SERVES` in the script): DeepSeek-V4's fp8 weights are
served from an fp8 KV cache alone (`kv_cache_dtype`), at what a token costs
in it (`kv_bytes_per_token`, the variant's own, which the fit takes over the
recipe's 16-bit figure), with DeepSeek-V4's reasoning parser
(`reasoning_parser`); GLM-4.7-Flash, which thinks, names vLLM's GLM-4.7
parser (`glm47`), so its thinking comes back as reasoning, not as the
answer's text. A model that calls tools names the parser vLLM reads
its calls with (`tool_call_parser`, one vLLM v0.29.0 registers): DeepSeek-V4
`deepseek_v4`, gpt-oss `openai`, GLM-4.7-Flash `glm47`, the Qwen3-Coders
`qwen3_coder`, Granite 4.0 `granite4`, and the hand-made `qwen3-0.6b`
`hermes`. Only a vLLM seat whose variant names one carries `tools`; the
rest are served text only under vLLM (a GGUF seat carries them, through the
model's own chat template).

DeepSeek-R1-0528-Qwen3-8B always thinks: its model writes `<think>` itself
(its chat template does not open it), so its variant names DeepSeek-R1's
reasoning parser (`deepseek_r1`), which takes the thinking out of the
answer whether the model or the template opens it, and its seats say they
reason. It names no tool-call parser: its template writes DeepSeek's tool
tokens, which its tokenizer does not hold as tokens, so no vLLM parser
reads its calls reliably, and it is served text only. Its
tokenizer_config.json names `LlamaTokenizerFast` for what is a byte-level
BPE tokenizer; the pinned vLLM's transformers (5.x) rebuilds that class as
Llama's, which runs words together and writes raw byte-level pieces (`Ġ`,
`Ċ`) into the answer. So the variant names the class its tokenizer is
loaded as (`tokenizer_class`: `PreTrainedTokenizerFast`, transformers'
generic fast tokenizer, which reads its tokenizer.json as it is), and its
node lays out its tokenizer_config.json as the pinned file with that one
member changed; the files stay pinned as they were published. The
publisher's repository has no generation_config.json at the pinned
revision (nor at any other): vLLM then takes the end of a sequence from the
model's config.json and samples as the request says.

`deepseek-v4.1-flash-1017` is hand-made too: DeepSeek-V4.1-Flash-1017 as
bertholomus/deepseek-v4.1-tensorfold-tp2-2xgb10 v0.7.5 serves it, on
TensorFold across two DGX Sparks (`runtimes/tensorfold-0.7.5.json`). Its one
variant is `exl3`, the recipe's 2.5 bpw EXL3 quant, and it brings what
TensorFold reads beside the weights as file sets, each pinned in its own
repository: the original checkpoint's two Engram shards (`engram`, 203 GB),
and the kernel kit (`kit`), pinned by the sha256 of its `MANIFEST`, whose
383 files the node fetches and checks against the sha256 each line gives.
Before a node first starts its rank, it readies the inputs that rank reads
(`prepare: dsv41-tp2`): the model folder's two added files, then its rank's
weight file (93 GB) and Engram's token map. Each is pinned under `prepared`,
as this release's own inputs measured them, and kept for the next seat that
would make the same. Its `memory_bytes` gives each node
a share of 120 GB, about all a 128 GB Spark gives models (122.5 GB), which
is what the engine holds there at the served window (the recipe measured
10.3 GiB left free on rank 0's node during a 1M-token prompt). So a node
runs it alone: the fit refuses it beside another seat, and another seat
beside it. Its server reads DeepSeek's DSML tool calls itself, so its seats
carry `tools`.

Its variant says the shape its server is started with (`shape`), the
release's: a window of 7,340,032 positions shared by 32 streams, 32
requests at once.

`deepseek-v4.1-flash-1214` is hand-made the same way, for
DeepSeek-V4.1-Flash-1214 on the same runtime: nixlab's EXL3 2.91 bpw quant
(mul1, integer widths, its Engram projections at 6 bits), pinned at the
revision nixlab republished on 2026-12-15 (the earlier one is gone from the
hub), with the 1214 checkpoint's own Engram shards
(DeepSeek's card says not to reuse 1017's) and the same kit. Its checkpoint
is already in the engine's tensor names, so its prepare step
(`dsv41-tp2-native`) adds the recipe's chat template to the model folder
and nothing else before the weight file and the token map. Its weight file
is about 106 GB a rank, 13 GB more than 1017's, so it is served at a
smaller shape: a window of 2,097,152 positions shared by 16 streams, 16
requests at once, the shape the TensorFold recipe's v0.7.4 gate passed its
1M-token prompts at. Its `memory_bytes` gives each node a share of 120 GB,
as 1017's does. Its `prepared` pins the four files its step makes, as
each node said them when the variant was first placed with none: the chat
template and the token map, which both ranks make alike, and each rank's
weight file (1017's step makes a fifth, `model/serving-1017.safetensors`,
which a checkpoint already in the engine's names does not need). The
variant leaves out the repository's own `chat_template.jinja`: the step
writes the recipe's template into the model folder, and a pinned file there
would be read-only.

Its second variant, `exl3-2.9bpw-ablit`, is zerozik's
`DeepSeek-V4.1-Flash-1214-EXL3-v3-2.9bpw-Ablit`: Mia's AI Lab's EXL3 v3 2.9
bpw pack of 1214 with the attention output projection (`wo_b`) of layers 10
to 35 replaced by an abliterated one, stored as 104 tensors. Its card says
it refuses far less and removes the model's usual guardrails, and that
everything else is Mia's pack unchanged; of its 41 shards, the 15 without
those layers are byte for byte Mia's, as are its config, tokenizer and
chat template. It is served by `tensorfold-mia-1.4.5` (upstream TensorFold
with the patch series of Mia's AI Lab's two-Spark recipe, the engine that
recipe serves Mia's pack with) at that recipe's shape, a pool of 1,572,864
positions shared by 4 slots, and text alone. It brings the same Engram
shards and no kit, and keeps the repository's `chat_template.jinja`: its
prepare step (`dsv41-assets`, upstream's) writes nothing into the model
folder, unlike 0.7.5's. That step makes Engram's token map, the RoPE
tables, the Triton kernels for its settings and rank, and each rank's half
of the Engram tables, about 101 GB a node, all pinned as a node on the
pair made them. Its `memory_bytes` is the first variant's (230.6 GB): on
the pair each rank boots with 4.4 to 4.7 GiB to spare at the worst serving
point, and a node runs it alone. A placement that names no variant still
gets `exl3-2.9bpw` on 0.7.5 (the same need, listed first), so the
abliterated pack is served only where a placement names it. Upstream's own
1.4.4 does not fit a 2.9 bpw pack on a Spark at its defaults, and voice
ships no runtime of it.

Its third variant, `exl3-2.9bpw-ablit-vision`, is the same abliterated
pack (the same files at the same revision, the same Engram shards, the same
step and shape) read with images: the pack holds DeepSeek's vision tower
(`config.json`'s `vision_config`, its 266 `vision.*` tensors with the
aligner and the image delimiters, and every layer's `ffn.gate.bias_vl`), so
it says `image_input: true` and is served by `tensorfold-mia-1.5.2`, Mia's
recipe at v1.5.2, whose archive ships the recipe's vision encoder (a
variant that reads images is placed only on a runtime that reads them, and
`exl3-2.9bpw-ablit` only on one that reads none, so it stays on 1.4.5). Its
node runs the encoder beside rank 0 (docs/internals.md); an encoder that
ends while the seat serves is started again alone, the seat serving text
meanwhile, and one that keeps failing is given up on, the seat saying it
takes no images. It pins nothing
its step makes yet: with images on, the step plans a Triton kernel more
than 1.4.5's (131, not 130), so 1.4.5's `aot.tar` does not apply, and its
inputs are pinned once a pair has made them; until then a seat of it says
what it made and serves nothing, and a placement that names no variant
takes a variant that serves before it. Its `memory_bytes` (232.1 GB) is
the text variant's and 1.5 GB for the encoder beside rank 0 (counted on
each node, as everything but the weights is): its weights, about 1 GiB
resident on the GPU, and some of its process. That is an estimate, and
the most it can be: it is all voice's room on a Spark pair has left above
the text variant's need. It may count the encoder short (its container is
capped at 6 GiB, which bounds its host memory under a request, and its
CUDA context and Python at rest are not measured), and it credits nothing
of v1.5.2's own reclaim (3.5 to 5.2 GiB a Spark, as the recipe counts it;
the recipe says 7.8 to 11.5 GiB a Spark are free after load with the
encoder). It is measured on the pair when the variant's inputs are
pinned.

TensorFold 0.7.5 and `tensorfold-mia-1.4.5` take no images, so seats of
1214's other variants take none: a request that carries one is refused
(`400 invalid_request`, its `param` the image's place) unless a seat of
the vision variant serves the model. The kit's image routing bias
(`vision/gate_bias_vl.safetensors`) is 1017's in any case; 1214's own is
in its checkpoint (`ffn.gate.bias_vl`, F32, copied from DeepSeek's).

A variant whose model reads images says so (`image_input: true`; left out,
its seats take none): a fact of the weights, not a setting, and only a
variant of a generative recipe says it: a safetensors one, which vLLM
reads images for, or an exl3 one readied by `dsv41-assets`, placed only on
a runtime whose archive ships the vision encoder
(`RuntimeCreate.image_input`). A request that carries an image (an
`input_image` part on `/v1/responses`, an `image_url` part on
`/v1/chat/completions`, each inline as a `data:` URI) is offered only seats
that take images, and when no seat serving the model does it is refused
`400 invalid_request`, its `param` naming the image
(`input[0].content[1]`, `messages[0].content[1]`). The node hands the
engine each image as an `image_url` part in its place among the message's
text. A video is refused (`400 unsupported`) on every model.

`qwen3.5-35b-a3b` is hand-made: Qwen's own FP8 checkpoint of
Qwen3.5-35B-A3B, a mixture of experts (35B, 3B active) with a vision
encoder, which reads images and makes tool calls. vLLM v0.29.0 serves
`Qwen3_5MoeForConditionalGeneration`, its thinking taken out with the
`qwen3` reasoning parser and its tool calls read with `qwen3_coder`, as
its card says. Its `memory_bytes` (40.1 GB) is the catalog's rule, its
37.5 GB of files (the vision encoder among them) plus 5% for buffers and
the KV cache at 32768 tokens; its `kv_bytes_per_token` (20480) is its ten
full-attention layers of forty (two KV heads of 256), the other thirty
being linear attention, whose state does not grow with the context. It
fits one 128 GB DGX Spark beside other seats.

`qwen4-35b-a3b` is hand-made too, for now: llmfit's database does not know
Qwen4-35B-A3B yet, so the simulation cannot pick it, and the resolver's recipe
replaces this one when it can. Its one variant is ggml-org's Q8_0 GGUF (the
one repackager the catalog takes; Qwen ships no GGUF), its three parts and
nothing beside them: the vision projector and the MTP drafter are not served.
There is no safetensors variant: no vLLM release reads
`Qwen4MoeForConditionalGeneration`. Its `memory_bytes` (52.3 GB) is the
catalog's rule, its 49.0 GB of files plus 5% for buffers and the KV cache at
32768 tokens, and counts the 11.5 GB per-layer n-gram table
(`per_layer_token_embd.weight`) among the weights. On CUDA and Metal
llama.cpp reads that table from disk on demand (`--lazy-mode auto`, tensors
over 4 GiB, through mmap) and the seat holds about 12 GB less than reserved;
on an integrated GPU under Vulkan the backend reports no mmap, so b12977
turns lazy reading off and the table loads with the rest. One figure must
hold on every backend the recipe is placed on, so it is the resident one;
a figure per backend would need the runtime to say whether it lazy-loads,
which is a later change. Its `kv_bytes_per_token` (25600) is the ordinary
cache of its ten full-attention layers of forty (two KV heads of 256:
20480) plus the QSA indexer's (a raw and a pooled 128-wide key per cell on
each of those layers: 5120), which llama.cpp keeps in a second cache of the
same cell count. It fits a 128 GB DGX Spark beside anything under about
70 GB, and a 64 GB Mac alone. It needs llama-server b12977 or later
(`runtimes/`): the build before it knows the GGUF's architecture name,
`qwen4exp`, from Qwen3.8-Flash-Next, but not this model.

Qwen 4 at times samples `<|endoftext|>`, its end of a document, inside its
thinking while it drafts code, and llama.cpp counts that token as an end
of generation: a long agent turn ends `stop` mid-thought, with no answer.
Replayed from one such cut, the model put 96 % on that token. A chat
turn's own end is `<|im_end|>`, another token. So the variant names the
one it must never sample (`suppressed_tokens`: its id in the pinned GGUF,
248044, and its piece, `<|endoftext|>`), and its seats' servers are sent
every request with that id at -100 in `logit_bias` (`node/compat.hl`):
the turn ends on `<|im_end|>` as before, and never on the stray end. A
variant's suppressed tokens are a fact of the weights it pins, which voice
fixes and no caller sets; the bias is -100 and not a ban, which llama.cpp
refuses for an end of generation in a request with tools. The piece is
the check: before a seat is up its node tokenizes it on the seat's server
and refuses the seat unless it reads as that one id
([`docs/internals.md`](../docs/internals.md)). Only a gguf or safetensors
variant (llama-server or vLLM) of a generative recipe names any, at most
eight. The resolver's recipe, when it replaces this one, must carry it.

`whisper-large-v3-turbo` is hand-made, and the first transcription recipe:
a model that answers `POST /v1/audio/transcriptions`, which vLLM serves (the
node asks it for `verbose_json`, so an answer carries its segments and their
timestamps). Whisper large-v3-turbo is the model vLLM's transcription API is
written against: 99 languages, segment timestamps, MIT. Its repository has
no LICENSE file; its card states the license, so the recipe's license URL is
the card at the pinned revision. It is taken over large-v3 for its decoder,
four layers against thirty-two over the same encoder, which transcribes
several times faster at near the same accuracy; it does not translate, which
voice does not offer. Its one variant is OpenAI's fp16 safetensors, 1.62 GB
of weights with the tokenizer and settings beside them. Its `memory_bytes`
(4.8 GB) is the seat's peak working set, as a recipe with no context counts
it: the weights, 5 % over them, and about 3 GB for vLLM's encoder
activations, the cross-attention KV of the eight sequences it batches and
its CUDA graphs. That is an estimate until it is measured on a Spark (a node
reports what its seat holds); the node's share formula (`node/run.hl`,
`gpu_share`) gives vLLM about 6 % of a GB10's memory for it. Qwen3-ASR
follows as the next transcription recipe once this path serves.

`z-image-turbo` is hand-made, and the first image recipe: a model that
answers `POST /v1/images/generations`, which sd-server serves
(`runtimes/sd-server-1218-cuda-*.json`), started on the variant's three
components. Z-Image-Turbo is Tongyi's 6 B parameter S3-DiT with Qwen3-4B as
its text encoder and FLUX's VAE, drawn in 8 steps at cfg 1.0, Apache 2.0. Its
one variant is Comfy-Org's repackaging of it, taken for its layout: one
source holding the three components as separate files, which `components`
names; Tongyi's own repository is a diffusers layout, the transformer sharded
and each part in its own folder with its config, which sd-server does not
read. That repository has no LICENSE file; its card states Apache 2.0, and
the weights are Tongyi-MAI/Z-Image-Turbo's (Apache 2.0) converted, so the
recipe's license URL is the card at the pinned revision. Its `memory_bytes`
(26 GB) is the seat's peak working set, as a recipe with no context counts
it: 20.7 GB of weights (the bf16 transformer, the text encoder and the VAE),
5 % over them, and about 4 GB of activations at 1024² with flash attention
and tiled VAE decoding. That is an estimate until it is measured on a Spark
(a node reports what its seat holds). The same repository holds smaller
transformers (int8, 6.2 GB; nvfp4, 4.5 GB) beside the same text encoder and
VAE, and leejet publishes a GGUF of the transformer alone: each is a later
variant, once a variant may draw its components from a second source.

<!-- recipes -->
| Recipe | License | Variants (download) | Served by |
|---|---|---|---|
| `deepseek-r1-0528-qwen3-8b` | mit | `safetensors-bf16` (16.4 GB) | vLLM, on CUDA |
| `deepseek-v4-flash-0731` | mit | `gguf-q2_k_s` (98.6 GB), `safetensors-fp8` (166.9 GB) | llama.cpp, on Metal or CUDA; vLLM, on CUDA |
| `deepseek-v4.1-flash-1017` | mit | `exl3-2.5bpw` (388.5 GB) | TensorFold, on CUDA across two nodes |
| `deepseek-v4.1-flash-1214` | mit | `exl3-2.9bpw` (415.2 GB), `exl3-2.9bpw-ablit` (416.0 GB) | TensorFold, on CUDA across two nodes |
| `glm-4.7-flash` | mit | `gguf-q8_0` (31.8 GB), `safetensors-bf16` (62.5 GB) | llama.cpp, on Metal or CUDA; vLLM, on CUDA |
| `gpt-oss-120b` | apache-2.0 | `gguf-mxfp4` (63.4 GB), `safetensors-mxfp4` (65.3 GB) | llama.cpp, on Metal or CUDA; vLLM, on CUDA |
| `gpt-oss-20b` | apache-2.0 | `gguf-mxfp4` (12.1 GB), `safetensors-mxfp4` (13.8 GB) | llama.cpp, on Metal or CUDA; vLLM, on CUDA |
| `granite-4.0-350m` | apache-2.0 | `gguf-q8_0` (0.4 GB), `safetensors-bf16` (0.7 GB) | llama.cpp, on Metal or CUDA; vLLM, on CUDA |
| `granite-4.0-h-small` | apache-2.0 | `gguf-q4_k_m` (19.5 GB), `gguf-q6_k` (26.5 GB), `gguf-q8_0` (34.3 GB) | llama.cpp, on Metal or CUDA |
| `granite-4.0-h-tiny` | apache-2.0 | `gguf-q4_k_m` (4.2 GB), `gguf-q6_k` (5.7 GB), `gguf-q8_0` (7.4 GB) | llama.cpp, on Metal or CUDA |
| `jev-style-0.8b-decision-v3` | apache-2.0 | `mlx-bf16` (1.5 GB), `mlx-8bit` (0.8 GB) | MLX, on Metal |
| `jev-style-2b-decision-v3` | apache-2.0 | `mlx-bf16` (3.8 GB), `mlx-8bit` (2.0 GB), `gguf-q8_0` (2.0 GB), `gguf-q4_k_m` (1.3 GB), `gguf-f16` (3.8 GB) | MLX, on Metal; llama.cpp, on Metal or CUDA |
| `mimo-v2.6-distill-qwen-9b` | mit | `gguf-q8_0` (9.5 GB), `safetensors-bf16` (18.8 GB) | llama.cpp, on Metal or CUDA; vLLM, on CUDA |
| `openreasoning-nemotron-32b` | cc-by-4.0 | `safetensors-bf16` (65.5 GB) | vLLM, on CUDA |
| `phi-4-mini-reasoning` | mit | `safetensors-bf16` (7.7 GB) | vLLM, on CUDA |
| `phi-mini-moe-instruct` | mit | `safetensors-bf16` (15.3 GB) | vLLM, on CUDA |
| `phi-tiny-moe-instruct` | mit | `safetensors-bf16` (7.5 GB) | vLLM, on CUDA |
| `qwen2.5-1.5b-instruct` | apache-2.0 | `gguf-q8_0` (1.9 GB) | llama.cpp, on Metal or CUDA |
| `qwen3-0.6b` | apache-2.0 | `safetensors-bf16` (1.5 GB), `gguf-q8_0` (0.6 GB) | vLLM, on CUDA; llama.cpp, on Metal or CUDA |
| `qwen3-235b-a22b` | apache-2.0 | `gguf-q8_0` (249.9 GB) | llama.cpp, on Metal or CUDA |
| `qwen3-coder-30b-a3b-instruct` | apache-2.0 | `gguf-q8_0` (32.5 GB), `safetensors-bf16` (61.1 GB) | llama.cpp, on Metal or CUDA; vLLM, on CUDA |
| `qwen3-coder-next` | apache-2.0 | `gguf-q8_0` (84.8 GB), `safetensors-bf16` (159.4 GB) | llama.cpp, on Metal or CUDA; vLLM, on CUDA |
| `qwen3.5-35b-a3b` | apache-2.0 | `safetensors-fp8` (37.5 GB) | vLLM, on CUDA |
| `qwen4-35b-a3b` | apache-2.0 | `gguf-q8_0` (49.0 GB) | llama.cpp, on Metal or CUDA |
| `whisper-large-v3-turbo` | mit | `safetensors-fp16` (1.6 GB) | vLLM, on CUDA (transcription) |
| `z-image-turbo` | apache-2.0 | `safetensors-bf16` (20.7 GB) | stable-diffusion.cpp (sd-server), on CUDA |
<!-- /recipes -->

The operator is the authority on which weights may run: they allow more
recipes on the admin plane (`POST /admin/v1/recipes`). These are read by the
api at start (`--recipes`), listed as `shipped`, and cannot be changed or
removed through the API. A shipped recipe never changes either: other
weights are another id. CI holds every file here to the contract
(`spec/validate/curated.mjs`), and the api holds it to the same rules when
it reads it. A number is read as its text in the file says it, by both: a
count (a length, a size, a parameter count, a file's bytes, a rank), a
shape's number or a token id is whole however JSON spells it
(`5600000000`, `5.6e9` and `5600000000.0` are one number, kept as
`5600000000`), to at most eighteen digits, and a fraction is refused,
however small (`spec/validate/recipes/ok/fixture-spellings.json`;
`refused/count-fraction.json`, `count-rounded-fraction.json`,
`context-fraction.json`).

## Training figures

A safetensors variant a training placement may take as a base carries a
training figure (`training`: `memory_bytes` at `max_seq_len`;
`RecipeVariant.training` in the contract); only a generative recipe's
carries one, and a variant without one is never trained. It is what one
run of voice's one method holds of its node's memory for models, the
method fixed by the trainer
([`runtimes/README.md`](../runtimes/README.md#unsloth): the base in
4 bits, a rank-16 adapter, one sequence of at most `max_seq_len` tokens a
micro-batch whatever the batch, 8-bit AdamW). Its seat adds its process's
own 2 GiB, as every seat does (`api/placements.hl`, `SEAT_OVERHEAD_BYTES`):
the CUDA context, PyTorch's kernels and the trainer's process are counted
there, not in the figure.

`qwen3-0.6b`'s `safetensors-bf16` carries the first: 7.0 GB at 2048
tokens. It is counted from Qwen3-0.6B's config (28 layers, hidden size
1024, MLP 3072, 16 query and 8 KV heads of 128, a vocabulary of 151,936,
the output head tied to the embedding), in decimal GB:

| What | Arithmetic | GB |
|---|---|---|
| The decoder's linear layers, 440.4 M parameters, in 4 bits (NF4), and one fp32 quantization constant a block of 64 | 0.220 + 0.028 | 0.25 |
| The embedding and the output head in bf16, each counted (the config ties them; the file stores both) | 2 × 155.6 M × 2 B | 0.62 |
| The adapter, rank 16 on q, k, v, o, gate, up and down, 10.09 M parameters: fp32 weights and gradients, and AdamW's two moments counted at fp32 (the 8-bit optimizer keeps a quarter of that) | 0.040 + 0.040 + 0.081 | 0.16 |
| The checkpointed hidden states, one bf16 a layer | 28 × 2048 × 1024 × 2 B | 0.12 |
| One layer recomputed in the backward pass: its activations (26,624 values a token) and their gradients | 26,624 × 2048 × 2 B × 2 | 0.22 |
| That layer's attention scores, should SDPA take its math kernel: bf16 and fp32, and their gradient | 16 × 2048² × (2 + 4) B × 2 | 0.81 |
| The logits at every position: bf16, fp32 for the loss, and the loss's gradient in fp32 | 2048 × 151,936 × (2 + 4 + 4) B | 3.11 |
| Sum | | 5.29 |
| PyTorch's caching allocator, a quarter over the sum | 5.29 × 1.25 | 6.61 |
| The figure, rounded up | | 7.0 |

So a run's seat holds about 9.1 GB. The count is meant to be high: Unsloth
computes the loss in chunks rather than over every logit at once, and SDPA's
flash kernel keeps no scores. That is an estimate until it is measured on a
Spark (a node reports what its seat holds): measure it on the first run,
and replace it with what the run held.

## Trained recipes

A trained recipe (`origin: trained`) is a LoRA adapter trained over a
published recipe: a fine-tuning job's run makes one, and the operator may
allow one made by hand on the admin plane. It names its base (a
generative recipe and one of its `safetensors` variants, never a trained
one), its adapter (exactly `adapter_model.safetensors` and
`adapter_config.json`, as PEFT writes them, each pinned by its size and
sha256; never a pickle) and what trained it (`trained.node`, and
`trained.run` when a run did), and nothing its base says: it takes the
base's license (the adapter is a work made from the base's weights, so the
base's license governs it, and the recipe says it as its own), context, KV
cache figure, parameters and parsers, and is generative. Its one variant is
derived: the base variant's files and fields, the adapter's files
(`adapter`), and `memory_bytes` the base's and twice the adapter's (vLLM
holds it in its CPU cache of adapters and in the GPU slot it keeps for one
adapter of rank up to 16; `api/trained.hl` `trained_memory`). While a
trained recipe names a base, the base is not removed. Voice ships none: its
adapter is held by the node that trained it alone. An adapter has no source
to fetch it from yet: a node takes its files only from its own store
(`blobs/<sha256>`, where a run puts them, or the operator by hand,
reported in the node's inventory), so a trained recipe is placed only on
nodes whose store holds every one at its pinned size, the node it was
trained on, and a placement elsewhere is refused naming the nodes that
hold it; and only on nodes that registered they serve adapters (a node
from before would serve the base weights alone under its name). It is served by
a runtime that loads adapters (`runtimes/README.md`), vLLM, as the catalog
model made from it, over the base's weights.
