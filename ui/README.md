# ui

Voice's admin UI: one application that administers all of voice, the
nodes included. The api serves its built files from its own origin.

The tokens, the components, and a screen for each part of the admin API
(Screens, below). This file records the decisions it is built on.

## The seam

The UI talks to voice only through [`../openapi.yaml`](../spec/openapi.yaml):
`/admin/v1` for administration, `/v1` where it shows what a caller sees.
`/admin/v1` takes the operator token (`voice-api admin-token` prints it): the
UI asks for it once, keeps it in the browser, and sends it on every admin
request, the event stream included (read with `fetch`, since `EventSource`
sends no header); a token the api refuses is forgotten and asked for again.
It never talks to a node; `../spec/node.yaml` is for the machine a node runs on.

**The api is the trust boundary.** Voice's backend is Hale, and the
compiler proves what it can about the system graph up to the api's edge.
The UI is not Hale (Hale's front-end story is not far enough along to build
on), so to the compiler it is a black box, and to the api it is an untrusted
client like any other:

- Every rule is enforced by the api: validation, authorization, limits,
  budgets, which account a key may spend. The UI may check a form early for
  convenience; the api never relies on it.
- The UI holds no secrets. A key's secret and a node's enrollment token are
  shown once, as the api returns them, and never stored.
- Anything the UI can do, a script with the same credentials can do, and
  the api is designed for that.

## Design

[`DESIGN.md`](./DESIGN.md): the visual direction (hale's laboratory
instrument, adopted from DNA's face), the legibility rules (color is
earned), the screens as instruments, and the layering that lets the
reusable parts become a library.

## Stack

- TypeScript, React, Vite, as a workspace: `packages/tokens` (framework-free
  CSS custom properties), `packages/components` (React), `apps/admin`
  (voice's screens). Nothing in `packages/` knows voice's nouns.
- Types and client generated from `openapi.yaml` (`openapi-typescript`,
  `openapi-fetch`), so a contract change is a type error rather than a
  runtime surprise.
- TanStack Query for fetching and caching; live state from the admin event
  stream (`GET /admin/v1/events`) invalidating what it names.

## Developing

Against the api, which serves configuration and the node plane for real
(in memory, starting empty), answers queues from the board a brain writes
(`503 board_unavailable` until one has), and usage and the
event stream from its ledger and change rows:

```sh
hale build api && api/api --port 8080      # in the repository root
cd ui && nvm use && npm install && npm run dev   # http://127.0.0.1:5173
```

The dev server proxies `/v1` and `/admin/v1` to the api (`VOICE_API` to
point it elsewhere), so the UI runs on one origin in development as it does
in production. `npm run gen` regenerates the client from
`../spec/openapi.yaml`; `npm run typecheck` checks all three packages;
`npm run build` writes `apps/admin/dist`.

Layout: `packages/tokens` (`@hale/tokens`, JSON to CSS custom properties,
the themes and the arithmetic that keeps a custom accent legible, no
framework; `npm run test -w @hale/tokens` checks every theme's completeness
and contrast), `packages/components` (`@hale/components`, React, no voice
nouns; voice's own state-word mapping lives in `apps/admin/src/tone.ts`),
`apps/admin` (`@voice/admin`).

## Shipping

`npm run build` writes `apps/admin/dist`; the api serves it at `/` with
`--ui DIR`, single-page fallback included, beside `/v1` and `/admin/v1`.
One origin, so no CORS. The image builds it in (`Dockerfile`), and
`docker compose up` serves it at http://127.0.0.1:8080/.

## Network

`#/network` is one shared force-directed field. Execution flows left to right
toward models, with optional context alongside it. Only present stages occupy
space; label collisions and directed springs keep neighborhoods spread out. Search or click to combine any reported context,
using All selected (intersection) or Any selected (union). Selection highlights
complete matching requests without rearranging the field. Refine network holds
resource filters and layers; both adapt to the data present.

Execution arrows follow project → API instance → execution host → seat → account → served model,
where those participants are known. The requested model remains a routing constraint in the inspector, without a project-to-model shortcut;
repository, project and other context light alongside execution. Requests
without a serving seat do not acquire downstream execution arrows. Metadata beyond repository
becomes labeled context automatically, without pretending it is infrastructure.

The labeled demo fleet runs seven projects over three repository labels,
three model aliases, and what voice serves: three hosted OpenAI-compatible
accounts (openai, hosted-a, hosted-b; metered) and local. host-2 and host-4
carry the hosted accounts and a small local model each; host-1, host-3, host-5
and host-6, Mac-like hosts of 64 to 512 GB, run placements of voice's recipes
under llama-server and the decision engine; gpu-a and gpu-b, cabled, serve one
model placed across both under TensorFold, and one of its own under vLLM.
Hosted model names are illustrative.
Three staggered workers simulate up to three distinct projects
in flight. Their colored paths stay lit until completion; occupancy is derived
from those same requests. In-flight records appear separately from completed usage.
The neural layout aligns model glyphs with labels on their right and places seats
on orthogonal host branches. Accounts wrap into rows when space is tight. API mode reads
the shared admin event stream and existing endpoints; it cannot currently see API
instance identity. No caller metadata supplies trusted API identity. Drag/arrow
keys pin entities; Escape releases a pin, Reset layout clears them. New context
settles near neighbors, and selected traces survive incoming events.

`npm run test -w @voice/admin` checks provenance, request correlation, optional
context, execution direction, selection composition and layout continuity.

## Screens

One per part of the admin API, listed on the rail in layers
(`apps/admin/src/nav.ts`, which places each screen under its layer's
route, `#/models/nodes/<node>`; a route from before the layers opens where
its screen lives now): Overview; Models (Catalogue, Placements, Nodes,
Recipes, Runtimes, Datasets, Fine-tuning, Accounts, Queues, Requests,
Live); Projects;
Conversations (Chat, Conversations, Tools: the hosted tools Chat offers);
and apart, Changes and API. A route of the Harness layer from before opens
the overview, its Tools under Conversations.

- **Overview:** quota headroom per account, node health, spend against
  budget, recent usage.
- **Queues:** queue routing's board: per model its partitions with their
  tickets waiting and their oldest's age, and per seat its plan beside how
  its node says it pulls and the plan it follows.
- **Requests** and **Conversations:** the ledger, each a live table filtered and paged in the URL; a row opens the request or the conversation.
  Requests' **analytics** (`?by=`) sum the same filters and range by
  project, node, seat, model or account (`summarizeUsage`): a row per
  group, the most spent first (the most tokens, when the rows spent in
  several currencies), with its requests, tokens in and out,
  audio minutes and images where there are any, and spend per currency,
  and a sparkline of its requests by the hour (a range of two days or
  less) or the day, from a second summary grouped by the bucket too. A
  project's, model's or account's row filters the request list by it; a
  node's or seat's opens it on Nodes.
- **Chat:** asks a model as a project's caller would (`/v1/responses`,
  streamed, charged to the project). Its conversations are this browser's
  alone (localStorage). For a model whose seats take images
  (`CatalogModel.images`) it offers an image button, paste and drop: an
  image is sent inline as a `data:` URI, scaled to 1568 px on its longest
  side when larger (`chat/images.ts`), and its bytes are kept in this
  browser's IndexedDB beside the conversation, removed with it. For one
  whose seats take none it says so, once its lists are in, and names the
  project's models that do, each once, by its alias where it has one.
- **Placements:** what is placed where and its seats' state, pinned,
  dynamic or training (a training one ready while its one seat stands
  by, idle or keeping its last run's base, and saying how far its node
  has fetched a job's base); a dynamic
  placement's row says the model it runs (or idle) and how many callers
  wait, and opened, its tenure counting down, the scheduler's next
  choice, each model's queue, the interests waiting and the scheduler's
  recent decisions. While none is dynamic, a line says what one is and
  opens the place form at kind dynamic.
- **Accounts:** quota windows, limits.
- **Nodes:** capabilities, cap, seats and their state, enrollment and token
  rotation, the sources (inboxes) it declares. Above them, the fleet as
  cards, one a node, its **memory** or its **disk** (a toggle): the disk
  card is the node's whole disk, each model on it in the hue its placement
  has in memory (its files, each counted once, and the inputs its prepare
  step made as its overhead), the disk's other files held back, the rest
  free (`disk-memory.ts`, from `listNodeDownloads`). A node from before
  says no disk.
- **Datasets:** every project's datasets: format, digest, size, status,
  the nodes that hold each and the nodes whose inbox has it.
- **Fine-tuning:** every project's jobs, the newest first: base, status,
  placement and what each is doing now (what it waits for, its tokens
  trained, what it trained or why it failed); a job's inspector has its
  events and its loss by step.
- **Seats:** a form per engine, rendered from its `config_schema`.
- **Models:** every model, however it is served, in one list: its source
  read off what serves it (a placement: local; an `openai-compatible`
  seat: an api; `static`: a test), the account it spends, where it is
  served, its state and why, context, tools and reasoning, price, and load.
  A row opens its placement or its seat. "Add a model" places a local one,
  or makes a remote API's catalog model and seat.
- **Projects and keys:** budgets, limits, a key's secret shown once.
- **Changes:** the audit log.
