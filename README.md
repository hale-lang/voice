# voice

[![ci](https://github.com/hale-lang/voice/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/hale-lang/voice/actions/workflows/ci.yml)

One inference endpoint in front of many model backends.

![The admin UI's Network view: simulated requests flowing from projects through the api, hosts and seats to the accounts that pay and the models that serve them](docs/images/network.gif)

*Requests flowing project → api → host → seat → account → model, in the admin UI's Network view (simulated).*

A caller names a model and presents a project key. Voice picks a seat that
can serve the model, enforces the project's limits and budget, and records
what the request used against the project, the key and the account that pays.
It speaks the OpenAI-compatible `/v1/chat/completions` and `/v1/responses`,
streamed or not, `/v1/images/generations` and `/v1/audio/transcriptions`,
and serves many requests at once. Its own `/v1/open-interest` keeps a
caller's wait for a model run on demand, `/v1/datasets` declares
training data by its digest, and `/v1/fine_tuning/jobs` trains a LoRA
adapter on it.

A seat is a hosted model under one of your accounts (any OpenAI-compatible
endpoint) or a model voice runs itself on your own GPUs, pinned to the byte.

Voice is written in [Hale](https://github.com/hale-lang/hale).

## How it works

```
 caller ──HTTP──▶ api ──ticket──▶ work queues ◀──pull── node ──▶ seat
                   │  ▲  (JetStream)                ▲     (an engine under
                   │  └────── claim, then the answer ┘      an account)
                   ▼
                 Postgres ◀── brain (plans which queues each seat pulls)
```

- **api** serves the caller's endpoints and the admin plane: models,
  accounts, projects, keys, budgets, limits, nodes and seats. Its
  configuration lives in Postgres. Most of the admin plane's operations are
  also MCP tools, on an MCP server of the api's own (below).
- **node** runs on a machine that can reach a model. It offers that
  machine's engines as **seats**, each pulling requests from its queues:
  - `managed`: a local model voice fetches, verifies and runs, as the
    operator places it: text on llama.cpp (Metal, CUDA, ROCm, Vulkan), vLLM
    or TensorFold (the last two also one model across two cabled DGX
    Sparks), a trained recipe's LoRA adapter over its base on vLLM,
    decisions on voice's own decision engine, speech to text on vLLM,
    images on stable-diffusion.cpp;
  - `openai-compatible`: an endpoint that speaks the OpenAI API;
  - `static`: a canned answer, for trying voice and for tests.
- **brain** keeps the work queues and plans which each seat pulls, in
  what order, from the state of the fleet; for each dynamic placement it
  decides which model runs, a tenure at a time, and the api carries it
  out.

Coding harnesses and agent CLIs (Claude Code, Codex and the like) are not
run by voice: they run outside it, as clients of its API, and their model
calls are requests like any other.

A request is checked against its key, its project's limits and budget,
queued, taken by the first seat with a free slot, streamed back, and
metered. A conversation's turns (its
`prompt_cache_key`) go to the same seat each time, so that seat's prompt
cache holds what was said, and its usage records are grouped by it.

A caller sets how hard a thinking model thinks with the standard field
alone: `reasoning_effort` on `/v1/chat/completions`, `reasoning.effort` on
`/v1/responses`, one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`
or `max` (anything else is `400`). Voice maps it to the engine that serves:
`minimal`, `low` and `medium` become a thinking budget voice picks (256,
1,024 and 4,096 tokens per thinking block, at most half the caller's
`max_tokens`), `none` the engine's off switch, `high` and above no budget;
a hosted provider is passed the level as asked. The answer echoes the
level in `reasoning`, says in `voice.served.reasoning` what voice sent a
seat it runs (the level applied, whether thinking was switched off, the
budget), and counts the thinking in its usage
(`completion_tokens_details.reasoning_tokens` on Chat). A request that
names no level thinks as the model does by default
([design](./docs/design/reasoning-effort.md)).

## Getting started

You need Docker with Compose 2.20 or later.

```sh
git clone https://github.com/hale-lang/voice && cd voice
docker compose up --build -d
curl localhost:8080/healthz
```

To run voice as an organism of a hale habitat instead, graft it from the
toolchain's nursery with `hale habitat graft voice`; it needs no checkout or
build of its own (hale's habitat chapter, in `docs/src/habitat.md`, has the rest).
Voice brings its own Postgres and NATS; `--reuse database --reuse broker` has
the habitat provide them instead, and voice's compose then connects to the
habitat's and starts neither of its own (compose.yaml says how).

This starts Postgres, NATS, the api (on `localhost:8080`, with the admin UI
at `/`; its MCP server on `8084`, its live hub on `8085`) and the brain: the coordinator. Nodes serve the models, each on its
own machine, natively, where its GPU is: in a habitat, `hale habitat organism
place voice node --host <h>` (`--host local` for the habitat's own machine);
by hand, [docs/adding-a-node.md](docs/adding-a-node.md), this machine's
too. Compose runs no node: each is added on purpose.

The admin plane (`/admin/v1`, and the admin UI) takes the **operator token**,
which the api mints on its first start and keeps in Postgres. It is never in
the environment or a log; print it with

```sh
docker compose exec api voice-api admin-token
```

The UI asks for it once and keeps it in the browser.

A dynamic placement's models are run by the brain's scheduler, which calls
the api with a token of its own. Nothing to do: the brain issues it
itself, holds it in memory alone, and issues another each time it
restarts. (`voice-api scheduler-token` is no longer needed; a token it
writes into the vault the brain reads is used in its place.)

The api is also an **MCP server**, at `POST /mcp` on port 8084
(`VOICE_MCP_PORT`), on the api's host. Its tools are the admin plane's
operations that are rows of the api's surface (`Catalog__list`,
`Projects__create`, `Keys__create`, ...): the catalog, recipes, runtimes,
placements and arrangements, projects with their budgets, limits and keys,
accounts, nodes and seats, the change log, usage and peeks. Every message,
`initialize` included, needs `Authorization: Bearer` with the operator token
(or the scheduler's), and a call is held to the same roles as over REST: the
operator sees every tool but the schedule, the scheduler token that one
alone, and a project key or no token is refused (401); a browser's request
from any origin but the app's is refused (403). Inference, the caller
plane (`/v1`), the node plane, the admin event stream, the hub, the board
(`/admin/v1/queues`), the hosted tools' settings (`/admin/v1/tools`) and the
admin lists of interests, datasets and fine-tuning jobs are not tools.

## Nightly builds

Releases (`v*` tags) are what to run. A nightly is for a fix needed before
the next release: once a day, when main has moved and its CI is green, the
images CI built for main's head are tagged
`ghcr.io/hale-lang/voice:nightly-YYYYMMDD` (and `:nightly`, the newest) and
`ghcr.io/hale-lang/voice-node:nightly-YYYYMMDD-darwin-arm64`, and a
pre-release `nightly-YYYY-MM-DD` names the commit, the image digests and
what changed ([`.github/workflows/nightly.yml`](.github/workflows/nightly.yml)).
The last 14 pre-releases are kept (the image tags stay). In a checkout of
that commit, compose pulls that image rather than building:

```sh
HALE_DNA_REVISION=nightly-YYYYMMDD docker compose up -d
```

A node takes the nightly's full commit sha, from its pre-release, as
`HALE_DNA_REVISION` ([docs/adding-a-node.md](docs/adding-a-node.md)).

The same workflow builds and tests voice with hale's newest nightly and
publishes nothing from it; when that fails, it says so in an issue on
hale-lang/hale.

## On one Mac

[`scripts/voice-local`](./scripts/voice-local) puts all of it on one Mac on
Apple silicon, with only [hale](https://github.com/hale-lang/hale) installed
(`curl -fsSL https://hale-lang.org/install.sh | sh`) and Docker running: a
hale habitat, voice grafted into it at its latest release, voice's api on
`127.0.0.1:8080`, a node on the same Mac serving a model, and a project key
in a file. It reads no other file of this repository, so it runs without a
checkout:

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/hale-lang/voice/main/scripts/voice-local)
scripts/voice-local          # the same, from a checkout
```

The habitat lives in a data dir of its own, `~/.local/share/hale-local`
(`--data`), handed to every hale call as `XDG_DATA_HOME`, so another habitat
on the machine is never touched; `export XDG_DATA_HOME=~/.local/share/hale-local`
reaches it with `hale habitat` afterwards. The node serves
`granite-4.0-350m` (`--model` names another recipe, and more than one), the
catalog's pick for a small Mac (0.4 GB of weights), as `general` and
`coding` on the habitat's project, `<habitat>-habitat`; the key is on that
project, in `~/.local/share/hale-local/voice-local/project-key` (mode 600,
`Authorization: Bearer vk-…`, never printed), which `curl -H @<file>` sends.

It goes one named step at a time (`--list`): `check`, `up`, `nursery`,
`graft` (answer y), `apply`, `secrets`, `place` (your sudo password: the node
is a LaunchDaemon), `voice` (the admin plane: the `local` account, the
placements, the seats waited on while the weights download, the habitat's
grant, its aliases and the key), `models`, `ask` and `status`. A step that
fails stops there and says how to go on (`--from <step>`, or `--only
<step>`); `-n` prints every command and admin call instead of running it.
`--forget` undoes it: the node through voice's own uninstall (`hale habitat
organism unplace voice node`), then the habitat (`hale habitat down
--forget`), then the key file. The weights stay in `~/.voice/node-data`.

## End to end

Set up a model, the account that pays for it, a project with a key, and a
node with a seat. Then ask.

```sh
api=localhost:8080; json='content-type: application/json'
# the operator token, as a header in a file (kept off the command line)
docker compose exec api voice-api admin-token | sed 's/^/Authorization: Bearer /' > admin.h

# a model, the account that serves it, and a project with a key
curl -X POST $api/admin/v1/models   -H @admin.h -H "$json" -d '{"id": "echo-1"}'
curl -X POST $api/admin/v1/accounts -H @admin.h -H "$json" -d '{"id": "static", "name": "Static"}'
curl -X POST $api/admin/v1/projects -H @admin.h -H "$json" -d '{"id": "work", "name": "Work"}'
curl -X POST $api/admin/v1/projects/work/keys -H @admin.h -H "$json" -d '{"name": "laptop"}'
#   -> "secret": "vk-..."

# the node, and a seat on it running the static engine
curl -X POST $api/admin/v1/nodes -H @admin.h -H "$json" -d '{"id": "local"}'
#   -> "enrollment_token": "vn-..."
curl -X POST $api/admin/v1/nodes/local/seats -H @admin.h -H "$json" -d '{
  "id": "static", "engine": "static", "account": "static",
  "serves": [{"model": "echo-1"}], "config": {"text": "hello from voice"}}'
# start it on this machine, natively, with the token that answered
hale build node && node/node --id local --api http://$api --token vn-... --capabilities deploy/node/capabilities.json

# ask
curl $api/v1/chat/completions -H 'Authorization: Bearer vk-...' -H "$json" \
  -d '{"model": "echo-1", "messages": [{"role": "user", "content": "hi"}]}'
```

Add `"stream": true` to get server-sent events. `GET /admin/v1/changes`
lists every configuration change you just made.

## From a shell

Three tools in [`scripts/`](./scripts/) work with a running voice as a
caller does, with a project key. Each takes `--help`.

- `voice-ask "a question"` streams the answer's text. With no `-m` it asks
  the `general` alias, else the first chat model the key may use. A
  decision model (`-m jev-style-2b-decision-v3 "blue or green?"`) answers
  the text as one question, a choice (`X or Y?`, or `-c a,b,c`) or yes or
  no, with its probabilities.
- `voice-codex` runs the [Codex CLI](https://github.com/openai/codex) on
  voice's coder model (`coder`, else `coding`, `coder-big`, `coder-med`;
  `VOICE_MODEL` names another), with the model's context window from
  voice so Codex compacts before it overflows. Its other arguments go to
  `codex`; nothing in `~/.codex` changes.
- `voice-saturate` loads voice and reports, per model, requests ok and
  failed (by status and error code), latency and time to first token,
  tokens per second, and answers cut at max tokens. `model:RATE` sends a
  fixed rate whether or not voice keeps up (capped by `--max-inflight`);
  `-c N` or `-c MIN-MAX` keeps that many in flight; `--sweep 1,2,4,8
  --csv curve.csv` measures one model at a time at each concurrency. A
  decision model is loaded only when named: it is asked coding questions
  with a choice or yes/no schema, and its row reports decisions a second
  and any answer that came back without a decision.

```sh
export VOICE_API=http://voice.example:8080   # or pass --local for http://127.0.0.1:8080
export VOICE_KEY_FILE=~/.config/voice/key    # the key alone, or `Authorization: Bearer vk-...`
scripts/voice-ask "Explain what a GPU does, in three sentences."
scripts/voice-saturate -c 8 -d 30 general
```

| Variable | What |
|---|---|
| `VOICE_API` | voice's address; required unless `--local` (given first) |
| `VOICE_API_KEY` | a project key (`vk-...`) |
| `VOICE_KEY_FILE` | without `VOICE_API_KEY`, a file holding the key |
| `VOICE_MODEL` | `voice-ask`'s default model, `voice-codex`'s model |
| `VOICE_CONTEXT_WINDOW`, `VOICE_COMPACT_AT` | `voice-codex`: the window, and where Codex compacts (four fifths of it) |

The key is never printed or passed on a command line. `voice-ask` and
`voice-codex` need curl and jq (and `codex`); `voice-saturate` needs only
python3.

## Local models

The operator decides which weights and which servers may run:

- a **recipe** pins a model's weights: one commit of one Hugging Face repo,
  every file by its sha256, and only tensor, tokenizer and settings files
  (never a pickle or code, so nothing runs when they load);
- a **runtime** pins the server that runs them (llama-server, vLLM,
  TensorFold, voice's decision engine, sd-server, the image server voice
  builds in [`runtimes/sd-server/`](./runtimes/sd-server/), or the trainer,
  Unsloth in voice's own image, [`runtimes/unsloth/`](./runtimes/unsloth/))
  by its container digest or archive sha256, for the GPUs its build carries
  code for;
- a **placement** puts a catalog model on a node: voice picks the variant
  and runtime that fit the node's hardware, the node fetches and checks every
  file, and the seat comes up. A model too large for one machine is placed
  across two cabled to each other, once their link passed its check
  ([`docs/adding-a-node.md`](./docs/adding-a-node.md)). That is a `pinned`
  placement. A `dynamic` one names a node and up to eight models, each
  fetched and held on standby, and runs whichever callers wait for, one at
  a time, holding the largest one's memory. A `training` one holds a node's
  memory for fine-tuning the bases it lists (up to eight, or any voice
  trains when it lists none) on one seat of the trainer, which fetches a
  job's base when the job runs;
- an **arrangement** states what the whole fleet is for: models pinned to
  nodes, and roles to fill (coder, decider, small…, from
  [`catalog/roles.json`](./catalog/roles.json)). Voice proposes a plan, a
  diff against what is placed now (keep, remove, add, alias), judged by the
  same fit a placement is, with what each node fetches and what goes down
  (`planArrangement`, `voice-api arrange plan --wants FILE`, the **Arrange**
  screen). A plan changes nothing until the operator applies it
  (`applyArrangement`, `voice-api arrange apply`, the screen's **apply**):
  voice plans again and refuses a plan the fleet has moved on from, then
  removes, adds and points aliases in that order, stopping at a step that
  fails and saying what was done. An arrangement may be kept under an id and
  planned again on demand, after a node joins, say (`voice-api arrange plan
  --arrangement ID`, the screen's **re-plan**); the screen says when the
  fleet has changed since it was last planned, and plans nothing on its own.

A catalog model says what it answers, its **contract**: text, a decision
over a request's choices, a transcription, or images. The contract decides
the endpoint that serves it (a request to the wrong one is refused, never
translated), the runtimes that may run it, and the unit it is priced in:
tokens, minutes of audio, or images.

Voice ships a default catalog of recipes per memory tier and platform
([`recipes/README.md`](./recipes/README.md),
[`docs/catalog-recipes.md`](./docs/catalog-recipes.md)) and its runtimes in
[`runtimes/`](./runtimes/); the operator allows more on the admin plane.
Hardening the runtime's container is tracked in
[#109](https://github.com/hale-lang/voice/issues/109).

## The admin UI

Served by the api at `/`, under the operator token. The rail lists its
screens in layers:

- **Overview**;
- **Models**: the **Catalogue** (every model, however it is served),
  **Placements** (a dynamic one's schedule: the model it runs, its tenure
  counting down, each model's queue, the interests waiting and the
  scheduler's decisions), **Nodes** (and **Arrange**), **Recipes**,
  **Runtimes**, **Datasets** (every project's, by digest, and the nodes that
  hold each), **Fine-tuning** (every project's jobs, what each waits for or
  does now, its events and its loss), **Accounts**, **Queues** (the brain's board: each queue's depth and
  oldest wait, each seat's plan), **Requests** (the ledger,
  each request, filtered by project, key, model, status and time, paged,
  the filters kept in the URL; one opened shows its recording, for a
  project or key that **peeks**: kept seven days; or its **analytics**,
  the same requests summed by project, node, seat, model or account, each
  with its tokens, spend and requests over the range) and
  **Live** (the fleet as a graph, lit while each request runs, the api
  instances live over the hub);
- **Projects** (subprojects, keys, limits, budgets, peek; each project's
  tokens and spend over the last 24 hours, 7 days or 30 days, and its
  keys' and models' share);
- **Conversations**: **Chat** (talk to a model as a project's caller, with
  the hosted **web fetch** where its model takes tool calls, and images,
  attached, pasted or dropped, where its model takes them) and
  **Conversations** (the ledger by conversation; one opened reads as one,
  its context beside the back and forth) and **Tools** (web fetch on or
  off, its limits and its denylist,
  [docs/internals.md](docs/internals.md));
- and apart, **Changes** (every admin change, field by field) and **API**
  (the contract);
- an event log docked at the foot of every screen: requests taking off and
  landing, nodes, changes.

## Developing

With the [Hale toolchain](https://github.com/hale-lang/hale) at the release
voice pins (`[dna] toolchain` in [`hale.toml`](./hale.toml), v0.46.0; the
Dockerfile and CI use the same):

```sh
hale build api && hale test api
hale build node && hale test node
hale build brain && hale test brain
hale test store   # and over Postgres: VOICE_TEST_DATABASE_URL=postgres://...
```

The UI (`ui/`, React) against a running api:

```sh
cd ui && npm ci && VOICE_API=http://127.0.0.1:8080 npm run dev
```

The api's own ports: `--port` (8080), the MCP server's `VOICE_MCP_PORT`
(8084), the hub's `VOICE_HUB_PORT` (8085) and the runtime probes'
`VOICE_PROBE_PORT` (9090), all on `--host` (127.0.0.1 unless given). Two api
processes on one host need their own of each.

| Path | What |
|---|---|
| [`api/`](./api/) | the api: caller endpoints, admin plane, node plane |
| [`node/`](./node/) | the node and its engines |
| [`brain/`](./brain/) | the work queues, and the plan of which each seat pulls |
| [`decide/`](./decide/) | voice's decision engine, a runtime a node starts like any other |
| [`lib/`](./lib/) | what the programs share: the work protocol, the law each program is held to, multipart, NATS (pond) and more |
| [`store/`](./store/) | the Postgres schema and migrations |
| [`ui/`](./ui/) | the admin UI |
| [`spec/`](./spec/) | the contract: OpenAPI, the node and internal protocols, the store's schema |
| [`docs/api/`](./docs/api/) | the API reference, generated from the contract: [the caller and admin API](./docs/api/voice.md), [the node's](./docs/api/node.md) (`spec/tools/apidocs.sh`) |
| [`recipes/`](./recipes/), [`runtimes/`](./runtimes/), [`catalog/`](./catalog/) | the models and servers voice ships, and which it suggests per node |
| [`deploy/`](./deploy/) | deployment configuration: NATS, a node's capabilities file |
| [`dna/`](./dna/) | the DNA organization voice is developed under (its purpose, its application) |
| [`scripts/`](./scripts/) | end-to-end, race and catalog scripts; [the shell tools](#from-a-shell) |

CI checks format, `hale verify` and the constitution (`hale check --matrix .`,
[docs/constitution.md](./docs/constitution.md)), the tests (the store's over
Postgres too), the api's export and the API reference against the contract,
the UI's build, a node on macOS, an
end-to-end run over Postgres and NATS, a fresh clone as a graft takes it, and the image.
The runtimes voice builds (the decision engine, TensorFold's archive, sd-server,
the trainer) each have a workflow of their own.

## Status

Running: configuration, the caller's endpoints (streamed and not, many at
once), the node plane, the brain and its work queues, OpenAI-compatible,
managed local and static seats, usage metering and the ledger, peek
recordings, the admin event stream and the live hub, and voice as a habitat
organism (a provider of models to the habitat's other organisms, each a
project under the habitat's). Local models run text (one node, or one model
across two cabled DGX Sparks), decisions, transcription (Whisper large-v3
turbo on vLLM) and images (Z-Image-Turbo on sd-server), each priced in its
own unit; arrangements plan the fleet and apply only when asked. A dynamic
placement hands a node to voice to run, one at a time, whichever of its
models callers wait for: a request for one not running answers
`503 model_not_loaded` with a `Retry-After`, its interest is kept, and the
brain's scheduler starts the model most asked for, a tenure at a time
([design](./docs/design/dynamic-placement.md)).

**Fine-tuning**: LoRA training, supervised or DPO, on a node the operator
hands to training, from datasets copied into a node's inbox and pinned by
digest, through OpenAI-shaped `/v1/fine_tuning/jobs`; the result is a
trained recipe the operator places
([design](./docs/design/fine-tuning.md), a
[demo](./docs/demo-fine-tuning.md)). Voice's trainer image 0.2.0
(`unsloth-0.2.0-cuda`) trains both; 0.1.0 trains supervised alone.

## More

- [`docs/internals.md`](./docs/internals.md): how each piece works, the
  request path, state, security, failure and deployment.
- [`docs/adding-a-node.md`](./docs/adding-a-node.md): a Mac or a Linux
  machine joining as a node, in one command.
- [`DIRECTION.md`](./DIRECTION.md): where voice is going.
- [`FRICTION.md`](./FRICTION.md): what writing voice in Hale runs into that
  is still open in Hale.
