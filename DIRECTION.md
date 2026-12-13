# Direction

Voice is one inference endpoint over local engines and hosted providers. A
caller names a model and presents a project key. Voice decides which seat
serves it, enforces the project's limits and budget, and records what the
request used. The full design is in
[hale-lang/voice#1](https://github.com/hale-lang/voice/issues/1). This file
records the direction settled so far. It is the first thing in the repository
because the contract comes before the code.

Each decision below is marked by kind, so a tool reading this repository
does not have to guess: `axiom` is a decision, declared and irreducible;
`derived` is a consequence of the axioms, kept as advice; `practice` is a
rule about how work is done, advice until ratified; `law` is a practice
proposed as law. The mark is the code span that opens a list item, and the
item's bold sentence is its name. The files an axiom links to are what it
shaped.

## The contract

The API is specified in [`openapi.yaml`](./spec/openapi.yaml) (the coordinator) and
[`node.yaml`](./spec/node.yaml) (voice's own node, locally), and the connection between them in
[`protocol.yaml`](./spec/protocol.yaml) (AsyncAPI). They are the source of truth;
code conforms to them.

- `axiom` **The caller API is an open standard.** The core endpoint is
  [Open Responses](https://www.openresponses.org/specification), version
  `2026-04-24`. Its shapes are taken by reference from the upstream document,
  vendored in [`spec/vendor/open-responses/`](./spec/vendor/open-responses/).
- `axiom` **Voice extends the standard only in the ways it allows.** Extra fields live
  in one optional `voice` object. New stream events carry the `voice:` prefix.
  Caller tags use the standard `metadata` field, which voice stores untouched.
- `axiom` **Chat Completions is a compatibility surface.** It exists so clients that
  speak only the older format work unchanged.
- `axiom` **Speech in and images out are compatibility surfaces too.**
  `POST /v1/audio/transcriptions` and `POST /v1/images/generations` take the
  shapes clients already send, extended only by the one `voice` object, and
  answer as they do elsewhere: text, subtitles or JSON for a transcription,
  base64 images for a generation. What a model answers is its `contract`,
  one of text, decisions, transcription or images; a request to the wrong
  surface is refused, never translated ([`openapi.yaml`](./spec/openapi.yaml):
  `CatalogModel.contract`, `createTranscription`, `createImage`).
- `axiom` **Fine-tuning is a compatibility surface.**
  `/v1/fine_tuning/jobs` takes the shapes clients already send, extended
  only by the one `voice` object. A dataset, which the format has no shape
  for, is voice's own (`/v1/datasets`)
  ([`fine-tuning.md`](./docs/design/fine-tuning.md)).
- `axiom` **Every request belongs to one project and one key.** Tokens and spend are
  tracked per project and broken down per key. A project's budget is a hard
  cap on spend per period.
- `axiom` **Responses report what actually served them.** Model, quantization, node,
  seat, account, tokens, price and timing come back on every response and every usage record.
  Hale's DNA accounts from those records.
- `axiom` **Callers never name a node.** They may name the account that pays, for
  when billing depends on it. The coordinator proxies and never redirects
  ([`openapi.yaml`](./spec/openapi.yaml): `voice.account`, `Served`).

## Configuration

- `axiom` **Nothing is discovered.** Everything that serves is configured by
  an operator, and the API ([`openapi.yaml`](./spec/openapi.yaml)) is the
  first-class way to do it; the UI is one client of it. A node declares what
  it offers ([`node.yaml`](./spec/node.yaml),
  [`protocol.yaml`](./spec/protocol.yaml)); nothing is found by looking.
- `axiom` **Only the api is exposed.** NATS and the nodes are on the private
  network, so a node talks to the coordinator over NATS
  ([`protocol.yaml`](./spec/protocol.yaml)), and the process model publishes
  nothing else ([`compose.yaml`](./compose.yaml)).
- `derived` **A node** is one machine running voice's node software, on the private
  network with NATS. An operator creates it on the
  coordinator, which issues an enrollment token, and starts the node with
  that token and the api's address. The node registers itself, subscribes to
  its own NATS subject, and reports its state to the api.
- `axiom` **The node decides what is possible; the coordinator decides what runs.**
  A node's operator lists, in a file on the machine
  ([`node.yaml`](./spec/node.yaml)), the engines it offers
  (the static engine, the managed engine, or an upstream with its key) and its hard
  limits. The node declares them when it connects, with the machine's
  hardware as it measures it (platform, memory, accelerators, free disk),
  of which the file can hold memory back from models but never add. **A seat** is one of
  those engines, spending one account, and is configured on the coordinator,
  which sends each node its seats as an assignment
  ([`protocol.yaml`](./spec/protocol.yaml)). The node refuses a seat outside
  what it offers.
- `axiom` **Local controls only restrict.** On the machine, an operator can pause the
  node or a seat, and nothing more
  ([`node.yaml`](./spec/node.yaml)).
- `axiom` **The protocol is the seam.** Any program that speaks
  [`protocol.yaml`](./spec/protocol.yaml) and the api's node plane can be a
  node. Voice ships the api, the coordinator
  and its own node.
- `axiom` **One admin UI**, in this repository ([`ui/`](./ui/README.md),
  [`DESIGN.md`](./ui/DESIGN.md)), served by the api from its own origin,
  administers every node. The backend is Hale; the UI is not, so the api is
  the trust boundary ([`openapi.yaml`](./spec/openapi.yaml)): every rule is
  enforced there, and the UI is an untrusted client.
- `derived` **An account** is what pays and what has limits. Several seats may spend
  one account (the same login on two machines) and share its limits. Voice
  never holds the credential; the engine does, on its node.
- `derived` **The catalog** of models is configured on the coordinator. Seats refer to
  its ids, so one model routes across every seat that serves it.
- `derived` **A model's contract is its unit.** A model is priced in the unit
  of what it answers (tokens, minutes of audio, images), and its usage record
  carries that unit ([`openapi.yaml`](./spec/openapi.yaml): `ModelPrice`,
  `UsageRecord.audio_ms`, `UsageRecord.images`).
- `axiom` **A local model's weights come only from a recipe the operator
  allows.** A recipe ([`openapi.yaml`](./spec/openapi.yaml): `Recipe`) pins
  one revision of one source and every file's digest, and lists only files
  that hold tensors, a tokenizer or settings, never a pickle or code. The
  operator is the authority: they allow recipes on the admin plane, and a
  catalog model names one by id. Voice ships some defaults in
  [`recipes/`](./recipes/README.md), reviewed like code, which the operator
  can use but not change. Every recipe is held to the same rules, whichever
  way it came ([`store.md`](./spec/store.md), migration 8).
- `axiom` **A node runs only a runtime the operator allows.** A runtime
  ([`openapi.yaml`](./spec/openapi.yaml): `Runtime`) is a server program
  the node knows how to start, from one artifact pinned by its digest (a
  container image, never a tag, or a tarball by sha256), so it names no
  command. The operator allows runtimes on the admin plane; voice ships
  defaults in [`runtimes/`](./runtimes/README.md), held to the same rules.
  Installing a node is installing the node: what serves a model is pulled
  by the node, as pinned.
- `axiom` **The operator places a model; the coordinator picks its form.**
  A placement ([`openapi.yaml`](./spec/openapi.yaml): `Placement`) puts a
  local model on a set of nodes, the first its leader, which holds the
  seat. The coordinator picks the variant of the model's recipe and the
  runtime that serves it: a runtime that reads the variant's format on the
  nodes' platform and accelerator, a variant that fits them as they
  declared their hardware. It keeps why for every variant; a variant or
  runtime the operator names is taken only if it fits. One node, or two
  cabled to each other once their link passed its check: a model split
  across nodes changed the judging, not the shape.
- `axiom` **The operator may hand a node to the scheduler.** A dynamic
  placement ([`dynamic-placement.md`](./docs/design/dynamic-placement.md))
  names a node and the catalog models voice may run there; its weights
  are fetched as any placement's, and voice decides which of the models
  runs, one at a time, from the interest callers leave. That is the one
  place voice starts and stops a model on its own; every other placement
  is the operator's alone.
- `derived` **A request for a model the scheduler may start is a wait, not
  a refusal.** It records the caller's interest and answers `503` with
  `Retry-After` (a quarter of the placement's tenure, at least 5 minutes);
  the caller asks again. Interest and the scheduler's decisions live in
  Postgres, never in git, and each decision is told on the admin event
  stream as a placement change.
- `axiom` **Training runs only where the operator hands a node to it.** A
  training placement ([`fine-tuning.md`](./docs/design/fine-tuning.md))
  names a node and the base models it may train (or none, for any base
  voice trains whose figure its memory holds), each a recipe whose
  variant carries a training figure (`RecipeVariant.training`), trained
  under the pinned trainer runtime. A job never names a node.
- `derived` **A base is fetched for the run that trains it.** A training
  placement fetches no base as it is made: its one seat is given a job's
  base with the job's run, and its node fetches it then, as any seat's
  weights, unless its store holds it already. The job waits, saying how
  far, and its run starts once the base is verified.
- `axiom` **Training data is pinned by digest.** A dataset is a sha256.
  Where its bytes come from is a source the node declares
  ([`protocol.yaml`](./spec/protocol.yaml): `Capabilities.sources`), and
  its credentials stay in the node's vault; at first the one source is an
  inbox the operator copies files into. The node adopts a file into its
  store only for a digest a dataset declares, which the api names in its
  assignment (`Assignment.adopt`), and keeps a copy, never the file a
  sender may still be writing, only if the copy has that digest. Training data is the organisation's own material or
  the model's own samples.
- `derived` **A job runs where its data is.** Of the training placements
  free to take it, jobs in the order they were queued, only those whose
  node's inventory holds its digests may
  ([`protocol.yaml`](./spec/protocol.yaml): `Inventory`). One api instance
  claims a job, by a conditional transition out of `queued` in the
  transaction that assigns it. A job no holder can take waits `queued`,
  saying what it waits for. Moving data between nodes, later, changes
  neither the API nor the job.
- `axiom` **A trained model is a recipe.** Its `origin` is `trained`: the
  base and a LoRA adapter, every file pinned by its sha256, never a
  checkpoint. The operator places it like any model, on a node that holds
  its adapter ([`openapi.yaml`](./spec/openapi.yaml): `Recipe`).
- `derived` **Projects and keys** name the accounts they may spend. A request may name
  one account; it is then served on that account or refused, never moved to
  another. A key for client work names the work account, so everything it
  sends is billed there.

Only what a process needs before its API answers is set at boot: addresses,
the data directory, tokens.

The coordinator's admin plane takes an operator token, which the api mints on
its first start and keeps in its store (`voice-api admin-token` prints it):
under a habitat placement the api is published on the host's address, so
nothing rests on loopback. OIDC principals drop in later with no change to the
endpoints. Project keys and nodes' enrollment tokens are enforced from the
start, because the MVP exists to prove them.

## Agents

- `axiom` **No bypass flags.** Voice never passes the flag that skips an
  agent CLI's permissions; it runs no agent CLI at all.
- `axiom` **Logins stay with the official binaries.** Voice never extracts a
  token or calls a provider's backend on a subscription's behalf; a
  subscription's login stays with its CLI, which runs outside voice.
- `derived` **Coding harnesses and agent CLIs are clients.** Voice serves
  models; it runs no agentic coding harness and no agent CLI. One runs
  outside voice (for a habitat, in its organisms' legs), as a client of its
  API, its model calls requests like any other.

## Process model

The coordinator is two roles. **Api** instances serve callers, the admin
plane and nodes' connections; they hold no state of their own and scale out.
One **brain** turns the fleet's reported state into a board: which queues
each seat consumes, in what order, and how full each queue is
([`docs/design/queue-routing.md`](./docs/design/queue-routing.md)). It
also decides which model each dynamic placement runs, and sweeps lapsed
interest ([`dynamic-placement.md`](./docs/design/dynamic-placement.md)).
Postgres holds all durable state: configuration, reservations and counters,
the fleet as reported, the board, and the ledger.

Requests move between the pieces over NATS from the MVP on: an api instance
publishes a ticket for each request to a work queue on JetStream, a seat
with a free slot pulls it and claims the request from that instance, and
the seat streams the answer to the reply subject the ticket named. No
instance holds a node's connection, so nothing is forwarded. [`docs/internals.md`](./docs/internals.md) documents the architecture,
and [`docs/constitution.md`](./docs/constitution.md) what `hale check --matrix`
proves of it: which program may reach Postgres, enqueue, claim, grant and
keep the work stream, as claims `hale.toml` binds to every program.

- `axiom` **The MVP runs the real process model.** The api and the brain are
  separate processes from the start (one api, one [brain](./brain/)), so the
  process model is the real one from the first slice
  ([`compose.yaml`](./compose.yaml)). The brain reads the fleet only from
  Postgres and hands the api nothing but the board, save one thing: what
  a dynamic placement runs, which it asks of the api's admin plane as any
  client asks, under a credential good for that alone
  ([`dynamic-placement.md`](./docs/design/dynamic-placement.md)). The api
  stays the one writer of placements and seats, and the process boundary
  makes that a fact rather than a convention. Partly enforced by
  claim: the brain never writes, reads, claims, grants or consumes a
  request's work (`brain_never_*`,
  [`docs/constitution.md`](./docs/constitution.md)).
- `axiom` **State never travels as events; it stays in Postgres.** What
  crosses NATS is a plan, a ticket or a request
  ([`internal.yaml`](./spec/internal.yaml)); reservations and settlement are
  transactions ([`store.md`](./spec/store.md)).
- `axiom` **Seats pull their work.** The api admits a request and
  publishes a ticket for it to one work queue on JetStream, partitioned by
  what eligibility needs; a seat with a free slot pulls from the queues it
  consumes and claims the request from the api instance that holds the
  caller, which grants it once. The brain plans which queues each seat
  consumes and is never on a request's path
  ([`docs/design/queue-routing.md`](./docs/design/queue-routing.md)).
- `derived` **Where a request runs is NATS's; whether it may run is
  Postgres's.** Limits, budgets, reservations and metering stay
  transactions in Postgres: admission and accounting must be durable and
  consistent, and the route only has to be fresh. A request waits in its
  queue, never in Postgres: until it is granted it is a ticket and its
  instance's memory ([`docs/internals.md`](./docs/internals.md), "A
  request, end to end").

## Phases

The API stays the same through every phase. Only what stands behind it
changes.

1. **MVP.** One coordinator and one node on one machine. The node runs a
   static seat that answers every request with its configured text. Every
   piece is set up through the APIs: a model, an account, the node, its seat,
   a project and a key. This proves configuration, routing, keys, projects,
   limits, budgets, usage records and streaming end to end without a model.
2. **v1.** The operator's own tooling routes through voice. Agent CLIs and
   coding harnesses (`claude`, `codex`, and others) run outside it, in the
   legs of a DNA organization, as clients of its API: their model calls are
   requests like any other, so usage across every project is visible in one
   place. Voice runs no CLI itself.
3. **Later.** Local engines (llama.cpp server, MLX, vLLM) join as seats, with
   routing by memory fit, load and weights on disk. Built: the operator
   places a local model, voice fits it to a node by memory and disk and
   the weights it holds, and its seat pulls from the work queues.

The first useful version is the one that lets its operator route their own
tooling through voice and see how many tokens each project uses.

## Delivery

- `axiom` **Real development is delivered through a DNA organization.** This
  repository holds the design and the chalk lines: the contracts, the
  process model running from `docker compose up`, a stub of the api, and
  skeletons of the brain and the node. The MVP itself is delivered by a DNA
  organization built from this repository, with the org chart and the
  process model as two perspectives over one graph
  ([`GRAPH.md`](./GRAPH.md), hale-lang/hale#1092). Until that tooling
  exists, work here stays at the level of contracts, stubs and skeletons.

## Open questions

- **Anthropic Messages.** Claude Code and the Anthropic SDKs speak the
  Messages format. Routing them through voice needs a Messages endpoint beside
  Open Responses.
- **Default data class.** Requests default to `internal`. A seat that
  forwards to a hosted provider must be allowed to carry `internal`, or the
  default must change.
- **Caller-defined tools.** A backend that cannot return tool calls should
  refuse caller tools with a clear error.
- **License.** Not chosen yet.
- The open questions in issue #1 on residency, coordinator placement and
  fair-share limits still stand.
