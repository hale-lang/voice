# How voice works

The internals behind the [README](../README.md): each program, the contract,
the request path, queue routing, events, state, security, failure,
logs, how it is written in Hale and how it deploys.

## The api

[`api/`](../api/) is a Hale program that serves every endpoint in
`openapi.yaml`. One port serves one origin (the admin UI is served from it
too), in two parts. The control plane (the whole admin plane) is the rows of
an `api` surface ([`api/surface.hl`](../api/surface.hl)): each a handler on a
receiver over the configuration store, with the route it is served at (`rpc
Projects::get at "GET /admin/v1/projects/{project}"`), served by hale's
`http::Rest`, which decodes the path, the query and the body into the row's
request, encodes the answer, and answers 404, 405, `OPTIONS` and `HEAD` itself
([`api/front.hl`](../api/front.hl)). Everything Rest does not serve goes to
the data plane ([`api/data_plane.hl`](../api/data_plane.hl)), a `std::http`
handler on the same listener and connection: the OpenAI-compatible inference
wire (`/v1/responses`, `/v1/chat/completions`, streamed,
`/v1/images/generations`, `/v1/audio/transcriptions`), the caller plane's
`/v1/models`, `/v1/capabilities`, `/v1/datasets`, `/v1/open-interest` and
`/v1/fine_tuning/jobs`, the node link (`/node/v1/*`), the admin event
stream, the board (`/admin/v1/queues`, the brain's JSON as it is stored),
the admin lists of interests, datasets and fine-tuning jobs
(`/admin/v1/open-interest`, `/admin/v1/datasets`,
`/admin/v1/fine-tuning/jobs`), the probes (`/healthz`, `/readyz`) and the
app. The data plane authenticates its own callers (a project key, a
node's token, the operator token on the event stream, the board and the
admin lists) and keeps the OpenAI error
shape, which never moves; the exposure's gate judges only the rows. The probes
ignore credentials: the exposure judges every credential a request sends
before it routes it, so a probe as a row refused a project key; the data plane
answers a probe alike with any `Authorization` header or none.

The same rows are served a second time, as an **MCP server**: hale's
`mcp::Rpc` on a listener of its own, `POST /mcp` on the api's host at
`VOICE_MCP_PORT` (8084 unless it is set; `--host` is shared, so it is
loopback unless the operator gives another), the Streamable HTTP
transport's plain-JSON form. `initialize` names the surface (`Voice`, its
digest), `tools/list` is a tool per row the caller may call (`Catalog__list`,
`Projects__create`, ...: the member with `::` written `__`, its input the
row's request), and `tools/call` is a call of the row, through the same
admission as a REST request: the same bearer source, `AdminBearer`, and the
same role grants, `AdminRoles`. So the operator sees every admin row's tool,
the scheduler the schedule's alone, and anything else is refused
`unauthenticated` (`-32004`, HTTP 401) on every method, `initialize`
included: MCP has no anonymous caller, and a project key, which the admin
plane does not take, lists nothing. A row the caller may not call is
refused `unauthorized` (`-32005`) and a handler's failure is `-32001` with
the `CtlError` variant as its `data`. It has no fallback: what the data plane
serves (above: the inference wire, the caller plane, the node link, the
event stream, the board, the admin lists, the hosted tools' settings, the
probes, the app) is no row, so none of it is a tool. There is no session,
no event stream (`GET /mcp` is 405) and no resource subscription.
`initialize` answers the one protocol version the transport speaks,
`2025-06-18`, whatever the client proposes, and a later message whose
`MCP-Protocol-Version` names another is refused `400`. A request that
carries an `Origin` is served only from the app's own origins (`origins`,
the REST surface's `cors`) and refused `forbidden` (`-32009`, 403) from any
other before its bearer is read; one with none, a client that is not a
browser, is served. A request body is at most 12 MiB, as the REST rows'
(`max_request_bytes`), and 64 requests wait at most (`bound`), past which
one is refused `full`.

The admin plane takes the **operator token**
([`api/operator.hl`](../api/operator.hl)): the exposure's bearer source,
`AdminBearer` ([`api/ctl.hl`](../api/ctl.hl)), names a request whose
`Authorization: Bearer` is the token the operator, who holds `admin`, and
every other request nobody, refused `unauthenticated` (401); a request with
no credential is the anonymous caller, which an admin row refuses
`unauthorized` (403). The bearer holds only the token's SHA-256 digest and
compares digests in constant time. The api mints the token on its first
start: over Postgres into the `operator_token` row (store.md, migration 7),
the first api to start winning, so every instance answers to the same token;
standalone, into `operator-token` in its state directory (`--state`, by
default `$XDG_STATE_HOME/voice-api`, made 700 when new). The file is written
private from its first byte (a `mktemp` draft, mode 600) and published by a
hard link that fails when the name is taken, so concurrent first starts keep
one token and every caller reads it back; a state directory others may
write in, or a token file others may read, is refused.
It is never read from the environment and never logged.
`voice-api admin-token [--database URL] [--state DIR]` prints it, minting it
when no api has yet; under Compose, `docker compose exec api voice-api
admin-token`.

Grafted, the habitat draws the token (hale.toml `[dna.secrets.operator-token]`)
and hands the api its vault and the entry's name (`HALE_VAULT_DIR`,
`HALE_SECRET_OPERATOR_TOKEN`): the api mints none and checks each request
against the entry on the sealed side (`std::secret::Credential.matches`),
read fresh each time, so a rotation needs no restart. `admin-token` then
refuses and names `hale dna secret show operator-token`.

A control-plane failure is a classed variant of `CtlError`
([`api/ctl.hl`](../api/ctl.hl)): `Invalid` 422, `NotFound` 404, `Conflict`
409, `Unavailable` 503, named in the `Hale-Error-Class` header, the body the
variant by codec, `{"NotFound": {"code": "not_found", "message": "..."}}`.
A request the transport cannot decode into the row's request is its own
refusal, `400 {"refusal": {"kind": "malformed", "reason": "missing_field:
id"}}`. The rows are the contract: `hale api export` of the surface is
[`api/bundle/`](../api/bundle/), compared with `spec/openapi.yaml` below.

| Served for real | Endpoints |
|---|---|
| health | `GET /healthz`, `GET /readyz`; the runtime's own `/healthz`, `/readyz` and `/capacity` on port 9090 (`VOICE_PROBE_PORT`), which a deployment's healthcheck asks |
| the caller plane | `GET /v1/models`, `GET /v1/models/{model}`, `GET /v1/capabilities` (a project key required) |
| inference | `POST /v1/responses`, `POST /v1/chat/completions`, served by a node's seat over NATS, streamed or not (as SSE with `"stream": true`); `POST /v1/images/generations`, `POST /v1/audio/transcriptions`, answered whole |
| interest | `GET`, `POST /v1/open-interest`; `PUT`, `DELETE /v1/open-interest/{interest}` (a project key); `GET /admin/v1/open-interest` |
| datasets | `GET`, `POST /v1/datasets`; `GET`, `DELETE /v1/datasets/{dataset}` (a project key); `GET /admin/v1/datasets` |
| fine-tuning | `GET`, `POST /v1/fine_tuning/jobs`; `GET /v1/fine_tuning/jobs/{job}`, `.../events`, `.../checkpoints`; `POST .../cancel` (a project key); `GET /admin/v1/fine-tuning/jobs`, `.../{job}`, `.../{job}/events` |
| the catalog | `GET`, `POST /admin/v1/models`; `GET`, `PATCH`, `DELETE /admin/v1/models/{model}` |
| projects, budgets, limits | `/admin/v1/projects`, `.../{project}`, `.../{project}/budget`, `.../{project}/limits` |
| keys | `GET`, `POST .../keys`; `GET`, `PATCH`, `DELETE .../keys/{key}` |
| accounts | `GET`, `POST /admin/v1/accounts`; `GET`, `PATCH`, `DELETE /admin/v1/accounts/{account}` |
| nodes and seats | `/admin/v1/nodes`, `.../{node}`, `.../{node}/token`, `.../{node}/seats`, `.../{node}/seats/{seat}` |
| the schedule | `POST /admin/v1/placements/{placement}/schedule` (the scheduler token alone); `POST /admin/v1/scheduler/token` |
| the change log | `GET /admin/v1/changes`, written by every admin write above |
| the node plane | `/node/v1/register`, `assignment`, `heartbeat`, `seats`, `capabilities`, `local`, `inventory`, `quota`, `link-checks`, `draining`, `runs/{run}` (an enrollment token required) |

Everything above reaches the configuration and the fleet's reports through
the `Store` interface ([`store/store.hl`](../store/store.hl)). Given
`--database postgres://...` (or `VOICE_DATABASE_URL`), the api keeps them
in Postgres (`PgStore`, [`store/pg_store.hl`](../store/pg_store.hl)), in the
tables of [`spec/store.md`](../spec/store.md), each admin write and the
change it records in one transaction; `api migrate` brings the schema up to
date first ([`store/migrations/`](../store/migrations/), store.md's SQL in
order). Several api instances may share one database: a write that depends
on what it read names the version the resource had before it was read
(`Store.version`, `st::Expect`, store.md migration 66), and is refused,
nothing written, when another write moved it on since; the row then reads
and decides again ([`api/tries.hl`](../api/tries.hl)), so no transaction is
open between two calls of the store. A node's assignment version moves on
in SQL. So no instance's write is lost or reuses a version
(`scripts/race.sh` checks it with two instances). A store failure
answers a fixed message with an id; what Postgres said goes to the api's
stderr only, and nothing of the database URL is printed but its host and
port. A DNA habitat takes voice with `hale habitat graft <dir> [--attach]`. Grafted, voice's genome needs a `database`
(the root [`hale.toml`](../hale.toml), `[dna] needs`), and when neither
`--database` nor `VOICE_DATABASE_URL` is given the api and the brain use
the one the habitat provisioned, `HALE_DNA_DATABASE_DSN`: a DSN with no
password, whose `vault=` names the vault entry pq reads it from when it
authenticates. Its own NATS, grafted, is the habitat's `broker`
([`lib/broker`](../lib/broker/broker.hl)): `HALE_DNA_BROKER_URL`, `_USER`
and `_VAULT` replace `--nats` and name its account, and every subject
moves under the prefix `HALE_DNA_BROKER_SUBJECTS` grants (`voice.node.*`
becomes `heart.<id>.node.*`, and the same for `reply` and `route`), the
request inboxes under `HALE_DNA_BROKER_INBOX` when it is handed over and
under the prefix when not; standalone, the subjects are `voice.*` as
always. The nodes have their own account there
(`HALE_DNA_BROKER_NODE_USER`, its password in the vault entry
`HALE_DNA_BROKER_NODE_VAULT`), which a node is handed in its
registration's answer over its enrollment-authenticated call: the api
writes that answer itself on the node's connection, the password revealed
into that write alone, escaped as a JSON string there, and the answer
marked `no-store`. That account is one per heart, shared by every node today: a node
holding it can read every node's requests and answer for another node
(its subjects are `heart.<id>.node.>` and the replies). Per-node users,
each held to its own subjects, come later. A hand-over is whole or
refused: any of the broker's variables, or of the head's, set without the
rest stops the api (and the brain) at start, rather than running it
standalone; so does a vault without the heart's own broker password.
The habitat runs its Postgres and NATS on TLS 1.3 with a CA of its own
(hale-lang/hale#2323), and the heart reads that CA directly
([`lib/tlsca`](../lib/tlsca/tlsca.hl)), never through `SSL_CERT_DIR`: a
connection verifies against its own CA when it names one (the DSN's
`sslrootcert`, a NATS URL's `?ca=`, which is taken out of the URL the
client dials), else `HALE_DNA_TLS_CA`, the CA's path the habitat hands a
host-run heart, else the system's trust store. The api (its store,
`api migrate`, its queues' keeper, its link and the organization's
nerves) and the brain (its store and its work stream's keeper) dial so,
and each says at start which it verifies against. A CA named and not there
stops it at start rather than falling back to the system store. The nodes
dial nothing of the habitat's but the broker URL their registration hands
them. `HALE_DNA_HEAD_URL`, `HALE_DNA_APPLICATION_ID`,
`HALE_DNA_OIDC_ISSUER`, `HALE_DNA_OIDC_CLIENT` and
`HALE_DNA_OIDC_CLIENT_VAULT` replace `--head`, `--application`,
`--issuer`, `--client` and `--client-vault` when they are set. Voice's
compose brings its own Postgres and NATS (the `database` and `broker`
profiles, on by default through `.env`); grafted with `--reuse database
--reuse broker`, it passes the habitat's hand-over through instead
(`--database ${HALE_DNA_DATABASE_DSN}`, `--nats ${HALE_DNA_BROKER_URL}` and
the broker's account, the habitat's vault mounted where a password is
read; nodes are handed the broker's URL), and the habitat leaves the
roles it provides out of `COMPOSE_PROFILES`, so neither server of voice's
starts. The
database is migrated by compose's `migrate` service (`voice-api migrate`,
from voice's image) before the api and the brain start, at every apply,
its own ledger making a run at the head a no-op that exits 0: neither the
api nor the brain migrates on its own. `E2E_BROKER=grafted scripts/e2e.sh` runs the
whole e2e on a NATS whose one account may use `heart.zz.>` alone. Without a database the store is in the process
(`MemoryStore`), lost on restart, which is what `hale test api` runs on. Budgets are
configuration: nothing is charged against them yet.

**Rate limits** are enforced on one admission path, their limits from one
of two sources, never both ([`api/admission.hl`](../api/admission.hl)).
Without `--head` they are the limits the admin plane stored: the
project's, its model-scope ones for the model asked for, and the key's.
With `--head`, voice runs under a DNA organization, and a project's limit
is its ratified practice `operating/limits/<project>`, which its Board
decides ([`api/governance.hl`](../api/governance.hl)). A reader of its own,
a pinned locus off the request path, reads the ratified practices of the
application `--application` names (its id at the head, which the head's
`/api/hale/v1/applications` lists) through the head as a service (a
`client_credentials` token from `--issuer` under `--client`, its secret
the vault's `oidc-service-<client>` or `--client-vault`), every
`--limits-every-s` seconds (or `VOICE_LIMITS_EVERY_S`, which the flag
overrides; 30 by default), each call one attempt under a 30 s deadline
([`api/deadline.hl`](../api/deadline.hl)). A request reads only the limits
last read, never the head. An answer from the head must give its length
or its chunks, and one cut short does not land, so no project goes
unlimited because a page was cut. Of a project's ratified practices, the
one in force is the one no other supersedes; a project whose practices are
ambiguous (two in force, or a cycle of supersessions) keeps the limit held
for it, or, with none, its keyed requests are `503`, and the other
projects are read as they are. `GET .../limits` then shows the
ratified limit with `source: practice` and the practice it came from,
`PUT .../limits` answers `409 conflict`, and until a read has landed a
keyed request is `503 metering_unavailable`; after that, the last limits
read stand while a read does not land, and the reader logs why.

A limit's `requests` per `window_seconds` are counted, each limit's
counter kept under its scope, its window and its kind, and a request past
any is `429 rate_limited` with `Retry-After` and the limit in
`voice.limit`; an admitted request carries the `x-ratelimit-*-requests`
headers of the limit with the fewest left. The counters are each api
instance's own. Token limits are shown, not yet enforced: they wait on
the reservation in [`spec/store.md`](../spec/store.md). `concurrent` is
shown and not enforced either.

```sh
api/api --head http://127.0.0.1:8792 --application <id> --issuer http://127.0.0.1:8794 --client voice-api
```

[`api/tests/admin_limits.sh`](../api/tests/admin_limits.sh) runs it end to
end against a DNA organization, from the Board's ratification to the
caller's 429, a superseding limit, and a head stopped with the limits
read last standing and no answer waiting on it (`VOICE_DNA_FIXTURE=1`,
with a hale whose record is in memory, v0.26.0 on).

A node is `pending` until it registers, then `up` while it heartbeats and
`down` after three missed intervals; each seat shows the state its node
reported, and the problems the coordinator sees (an engine the node does
not offer, a config its engine requires, an archived account, a model not
in the catalog). A seat's `config`, a change's `before` and `after` and an
engine's `config_schema` are free-form JSON, kept as written: a new one is
at most 64 KiB (65536 bytes) and 64 levels deep, or it is refused `400`.
JSON the store already holds is answered and assigned exactly as stored,
whatever its size, and never re-parsed on the way out. A PATCH field that
may be cleared is three-way: left out keeps it, `null` clears it, a value
sets it. A change to a node
or its seats is a new assignment, published to the node on NATS. An inference request is admitted (its key,
model, account and data class), then queued (see "A request, end to end"):
a ticket for it on the work stream, which the first seat with a free slot
pulls and claims, and the api grants. A seat granted it that fails before
output is an attempt in `voice.attempts`, and the next attempt's ticket
avoids it. Each attempt answers on a reply subject of its own, and a seat
the api stops waiting for is sent `cancel`. When every seat fails, the
`502` carries the request id and the attempts in `error.voice`, and the
request is a `failed` row in the ledger with the same attempts. A seat
busy serving its most at once has not failed and is no attempt: it pulls
nothing until a slot frees, and the request waits in its queue, its
caller looked for every 250 ms, until its `voice.deadline` (`504
deadline_exceeded`) or for 60 s (`429 no_capacity`, `Retry-After`).
Chat Completions messages are converted to
the standard's input items (content parts, tool calls and tool results),
and what has no standard form is refused `400 unsupported`. The api serves
its callers at once, each request waiting on its own seat's answer while
others are admitted, served and streamed (only the moments a request
touches the store take turns), and opens a NATS connection for each attempt.
With `"stream": true` the answer is Server-Sent Events over a chunked
body (hale's `std::http::SseWriter`): `/v1/responses` sends the standard
event stream, a `voice:attempt` event before the next seat's first when a
seat fails before output, the terminal event with `voice`, then `data:
[DONE]`; `/v1/chat/completions` sends `chat.completion.chunk`s, the last
with `usage` and `voice`, then `data: [DONE]`. The stream opens once a
seat that took the request is at work (its first event, its node's
`alive`, or a second without its failure), so a request every seat refuses
or fails at once is still answered whole. It opens with the response begun
by the api, whatever the engine sends first: `response.created` and
`response.in_progress` (a seat's own are not sent again), or the chat
stream's assistant role. A seat that fails once the
stream has begun ends it with the evidence: an `error` event and
`response.failed` carrying the response so far with `voice`, or a last
chunk finished `error` with an `error` object and `voice`; a truncated
answer never ends as a complete one. A seat is waited for between messages,
not for the whole answer: 120 s until its first output (`--seat-first-s`; a
slow model, or an engine that answers at the end), then 30 s between events
(`--seat-idle-s`); a seat granted an image request or a transcription is
instead waited for up to the request's deadline, at most ten minutes, to
each image or to the transcript (`MEDIA_FIRST`, inference.hl): its engine
answers only when an image or the transcript is done. That span is the
current answer's expiry (link.hl `read_over`'s `each`), set at the grant
and renewed only when an answer comes, never by
the node's `alive` (which it sends while the engine draws): a seat that
says it is at work and draws nothing fails the attempt when the span
passes, as a seat with no output in time does, and one that drew some
answers with those, `incomplete`. A message is an event or the node's `alive`
(protocol.yaml): the node reads an upstream's SSE itself
(`std::http::BodyReader`, framed in node/compat.hl), and bytes that are no
event (an engine's keep-alive comment, as TensorFold sends every 15 s while
it holds a tool call back until it is whole) say the engine is at work, so
the slot publishes `alive`, at most once a second. A seat silent for the
span, keep-alives and all, has failed. While a seat that accepted is waited
for, the stream gets a keep-alive whenever 15 s pass with nothing sent, so
neither a proxy nor a client that times out between events cuts it:
`response.in_progress` again on `/v1/responses`, an SSE comment
(`: keep-alive`) on `/v1/chat/completions`, which has no such chunk. A caller that goes away is found by the next write
that fails, an event's or a keep-alive's. The first write after a caller
closes is accepted (the caller answers it with a reset), so each keep-alive
is followed a second later by an empty comment (`:`), the write that fails:
a caller that leaves while the seat is quiet is found within about 16 s, and
the stream ends there and the seat is sent `cancel`. `http::Rest` reads a
request body of at most 12 MiB (`max_request_bytes`, api/front.hl, the rows
and the data plane alike): a larger one, inference prompts included, is
refused `413 too_large` before the data plane sees it; and a chunked one
(hale reads `Content-Length` bodies only) is refused `400`.

### Usage and the admin event stream

Every request a seat served, streamed or not, is one row in the store's
ledger (`usage`, store.md), written where its response completes
(`Inference.settled`). Every other request that was admitted and queued
for a seat is a row too, written where it ends (`Inference.unfinished`),
charged nothing, its input voice's estimate (`input_tokens_estimated`)
and its output, once a seat had sent some, voice's count of it
(`output_tokens_estimated`):
one a seat began and did not finish (`cancelled`, `failed` after output),
one every seat granted it failed (the `502`, `failed`, its `attempts`
each seat's error, `served` the last seat tried), one that waited in its
queue and no seat took it in time (`no_capacity`, `deadline_exceeded`),
and one whose caller went away while it waited (`cancelled`). A request
refused before it was queued (its key, its model, a rate limit, its body,
every provider account it may spend exhausted, its model not loaded on
a dynamic placement: `401`, `404`, `429 rate_limited`, `400`, `503
no_capacity`, `503 model_not_loaded`) has no row. The row holds the whole `UsageRecord` beside the columns a read
filters and sums by: `GET /admin/v1/usage` pages it newest first (cursor =
the row's order), `/usage/{request_id}` reads one, `/usage/summary`
totals requests, tokens and spend by any of project, key, model, account,
seat, node, day and hour (SQL `group by` on Postgres). Rows of another
currency are another group. `/usage/totals` sums requests, failures,
tokens and spend by project, key and model from the ledger's hourly
rollup (`usage_hourly`, store.md migration 40), which each row's insert
adds to in its own transaction, so a month's totals read a few rows an
hour rather than the month's ledger: totals are to the hour. A row whose node repaired a tool call's
arguments says `tool_arguments_repaired` (*Tool call arguments*, below).

`GET /admin/v1/events` answers from the rows past a subscriber's place
(`AdminEvents`, admin_events.hl): the ledger rows written (`usage`, the
record), the changes appended (`change`), and each node whose status
moved (`node`: registered, lost, drained, revoked). A place is the event
id the answer ends with (`u<ledger row>.c<change>.n<node marks>`), which
the browser sends back as `Last-Event-ID`; a connection with none is at
the head and is told nothing of what came before, so a subscriber that
connects late sees only what follows. Events are read from rows, so they
come from any api instance and nothing is held between connections. The
listener answers one request per connection, so an answer is short and the
browser reconnects at the `retry` it is given (2 s). `?type=` (repeatable)
narrows it.

A node's place is a mark of its view as `listNodes` lists it, so a look
that tells nodes has to know their views. A held stream and the hub's feed
(`AdminFeed`) look every 500 ms, so a look first reads one statement, the
store's mark of what the views show (`Store.fleet_mark`): a digest of the
rows they are built from, each node's heartbeat and load left out, and the
times a view judges by the clock (each node's last beat, the newest link
checks' starts). The api judges those by its own clock as the views do,
fresh or stale, lapsed or not (`fleet_key`, admin_events.hl), and builds
the views only when that differs from the last look's: an idle fleet's
look reads four statements (the ledger, the requests in flight, the
changes and the mark), however many nodes and seats there are. The memory
store keeps no mark, and its looks always build the views.

Node, seat and catalog views, and a request's admission, read the fleet
whole rather than a row at a time (`Store.fleet_reads`): every node with
its state and last beat, every seat with its state, every account with its
windows, and, for the node and seat views, the catalog, the nodes'
inventories, the newest link checks and the load times of the seats'
placed loads. Postgres reads them a table a statement in one read-only
REPEATABLE READ transaction, so they agree; the views look rows up in what
was read (`fleet_in`, `seat_state_in` and the rest, store.hl), so a page
of every node reads the same dozen statements for one node or sixty-four.

```sh
hale build api
api/api --port 8080          # --host, --state
api/api admin-token | sed 's/^/Authorization: Bearer /' > admin.h   # the operator token
curl -X POST localhost:8080/admin/v1/models -H @admin.h -H 'content-type: application/json' -d '{"id": "echo-1"}'
curl -X POST localhost:8080/admin/v1/projects -H @admin.h -H 'content-type: application/json' -d '{"id": "work", "name": "Work"}'
curl -X POST localhost:8080/admin/v1/projects/work/keys -H @admin.h -H 'content-type: application/json' -d '{"name": "laptop"}'   # its "secret"
curl localhost:8080/v1/models -H 'Authorization: Bearer vk-...'
curl localhost:8080/admin/v1/changes -H @admin.h
hale test api
```

A live call to every endpoint validates against the spec
(`spec/validate`).


### Peek

A project or a key may **peek** (`peek` on either, set in its inspector): each
request it sends is recorded whole, the standard request as it was served and
the final response, reasoning included, when the request settles
([`api/peek.hl`](../api/peek.hl)). A request is recorded when its project or
its key peeks; admission decides it once. The operator reads recordings with
`listPeeks` and `getPeek`; the admin UI shows a request's in its Usage inspector. Each is kept seven
days, the older ones deleted as new ones are written. A recording's request
and response are the JSON documents they were, as text, since they may be far
larger than a JSON value on the typed surface holds. Off unless set: recording
is the operator's choice per project or key, whatever its data class.

### Tool call arguments

A chat template parses every past tool call's arguments again when it
renders a conversation. llama-server parses them with nlohmann::json,
which refuses a number past a double's range: a model that once wrote
`{"session_id":58e595}` (valid JSON grammar, but 5.8 x 10^596) made every
later request of that conversation answer `500 Failed to parse tool call
arguments as JSON: ... number overflow parsing`, on every seat, and the
conversation was lost. So voice checks a call's arguments before they
reach the caller, and every past call's before a seat reads it
([`node/tool_args.hl`](../node/tool_args.hl)). Arguments are valid when
they are one JSON object (std::json's strict grammar, well-formed UTF-8)
whose every number is a finite double once read, rounding to nearest as
strtod does: below 2^1024 - 2^970, decided exactly on the literal's digits
and exponent (no float is parsed; a number too small reads as zero, which
is finite). Valid arguments are never changed by a byte, since an
engine's prompt cache matches a conversation by its text. The repair keeps
what the model meant: a number no double holds, and the bare words `NaN`,
`Infinity` and `-Infinity`, become a string of the same text (`"58e595"`);
a raw control character in a string is escaped; a byte that is not UTF-8
is U+FFFD. Arguments nested past std::json's 64 levels are not judged,
their numbers still repaired.

An engine's call (`Upstream`, node/compat.hl) is repaired as it streams
(`ArgsScanner`): its text passes through as it comes but a scalar outside
a string, held until it ends (at most 1 KiB of it; a longer number is
passed on as a string as it comes) and passed on settled, so each delta
carries the repaired text and the deltas join into the `arguments` of
the done events, the item and the terminal response, which the api relays
and builds the chat message from. A call's events are held back until a
second of its fragments carries arguments: llama-server streams them a
token at a time, while TensorFold sends a call whole. When the call is
whole its arguments are checked; arguments that are not one JSON object
from an answer the model finished:

- nothing of the call left the node (it came whole): the run fails,
  `engine_failed` naming the call, before any output, so the api offers
  the request to another seat (a sampling gone wrong is unlikely to recur
  there), and when every seat fails it is a `502`;
- its deltas had left: it ends with `{"_unparsed_arguments": "<text>"}`
  when its tool takes members its parameters do not name (not `strict`,
  no `additionalProperties: false`), which a client can carry in its
  history and its tool can refuse, and otherwise the run fails after
  output (`response.failed`), since a call its tool's schema forbids is
  no answer. A chat stream's chunks cannot take text back, so there the
  wrapped form is in the whole message only, and the history repair
  takes the rest.

A call the output cap cut off is `incomplete`, its arguments as far as
they came, as the response is. A call with no arguments at all has `{}`.
Each repair is in the run's `result` (`tool_arguments_repaired`,
protocol.yaml: the call, and its arguments as the engine wrote them); the
api records `tool_arguments_repaired: true` in the request's usage, and a
recording of a request that peeks keeps what the engine wrote as
`tool_arguments_original` beside the response. The caller is never sent
the original.

A managed seat whose variant suppresses tokens (`suppressed_tokens`,
recipes/README.md), under llama-server or vLLM, sends its server every
request with each of them at -100 in `logit_bias`, keyed by id
([`node/compat.hl`](../node/compat.hl), `suppressed_bias`): a fact of the
weights the recipe pins, which voice fixes and no caller sets. No request
voice sends an engine carries a caller's `logit_bias` (Chat's is not taken
into the standard request, and the chat request a seat sends is built from
the members it names), so the seat's is the only one, and a hosted seat is
sent none. It is -100 and not a ban: llama.cpp refuses a ban (`-inf`,
`false`) of an end-of-generation token in any request with a grammar, as
one with tools is ("EOG tokens cannot be banned when a grammar is set"),
and vLLM clamps a bias to -100..100. Nor is it llama-server's
`--logit-bias`: a request that sends its own `logit_bias` replaces the
server's default rather than adding to it. The retry of an empty answer
below is the same request, its bias with it.

An answer with nothing in it is asked once more. When the engine's stream
ends cleanly, the model stopping of its own accord (`stop`), with no text,
thinking or call (nothing has
left the node: the response opens with its first output), the seat sends
the same request again with a seed of its own, and, on a managed seat, a
`cache_salt` drawn for it, so the engine reads the prompt afresh instead of
resuming it from a state its cache kept (TensorFold's and vLLM's field;
llama-server ignores it); a hosted upstream is sent the seed alone. What the
second ask answers is the run's: nothing again fails it, `engine_failed`
("the upstream sent no output"), and the api offers the request to another
seat. An answer cut short by its token limit, or withheld by a provider's
filter (`content_filter`), is not asked again. The run's cost is both
calls', the empty one paid for too; its tokens are the answer's. A
TensorFold seat once answered a coding agent's prompt, resumed from its
cache, with two tokens and `stop`, and, its sampling keyed to the prompt,
the same to every retry, the api's and the agent's, until the agent's
session ended (hale-lang/voice#269); TensorFold seats are now served with
`TF_SEED_RANDOM=1`, so each request that names no seed is sampled afresh, as
llama-server and vLLM sample.

Before a request reaches an openai-compatible or managed seat, each past
call's arguments are given as `history_args` makes them (`compat_request`,
for a hosted upstream's messages and a managed seat's one-message turns
alike, and so for both wires, the api having made a Chat Completions
request's `tool_calls` the standard's `function_call` items): as written
when valid, repaired when that makes them valid, `{}` for none, and
otherwise as `{"_unparsed_arguments": "<text>"}`. A conversation a model
poisoned before this check existed is served again with no change on the
client's side.

### Hosted tools: web fetch

The admin UI's Chat may turn on a **hosted tool**, one voice runs itself
between a model's calls ([`api/web_fetch.hl`](../api/web_fetch.hl)). There
is one, `web_fetch`. It is the operator's alone: a request lists
`{"type": "web_fetch"}` in its `tools`, and only one made with the operator
token charged to a project (`Voice-Project`) may; a project key's is refused
`400 unsupported`. Voice gives the model a function, `web_fetch(url)`, beside
the caller's tools. Each time the model calls it, the api fetches the page,
adds the call and its output to the request's input, and asks the model
again, until the model answers without calling it, calls one of the
caller's own tools (the request is then the caller's again, and that turn's
fetches are not run), or the request has made the most fetches it may, when
the tool is withdrawn and the model answers from what it has. Each call to
the model is routed, limited and recorded as any request is, the first
under the request's id and the next as `<request_id>_2` and on, all in one
conversation. Each fetch is an output item of the response, a
`web_fetch_call`; streamed, `response.output_item.added` and `.done`
between the model's output, and Chat shows it as a folded step above the
answer.

A fetch is a GET with voice's user agent and nothing else of anyone's: no
credential, cookie or authorization. It follows at most 5 redirects, takes
at most the timeout for the whole of it (15 s by default) and reads at most
the size cap (2 MiB); it takes HTML, which it reduces to its readable text
(headings, paragraphs, lists, a link's text and its URL; no scripts, styles
or navigation), plain text, Markdown, JSON, XML and other `text/*`, and
gives the model at most 40,000 characters: `{url, status, content_type,
title, text, truncated}`. Anything that goes wrong (a host that cannot be
reached, the timeout, an HTTP error, a body over the cap, a type it does not
take) is told to the model as the call's output, `{url, error}`, never as
the request's failure. Over https as over http: hale's std speaks TLS.

The operator and the network voice runs on are trusted, so a host on the
LAN is fetched like any other. The **denylist** refuses what it names, at
the URL asked for and at every redirect's: a host name and every name under
it, an IPv4 or IPv6 address, a CIDR range, or any of them with `:port`.
hale's std at voice's pin resolves a name only inside its dial, so an
address or a range matches a URL written with that address, not a name that
resolves into it; deny a name by its name. The settings (on or off, the
fetches a request may make, the timeout, the caps, the denylist) are the
admin UI's **Tools** screen, `GET` and `PUT /admin/v1/tools`, kept in the
store (migration 36) and read for each request, so a change takes the next.

**What a page says is untrusted.** It reaches the model only as the tool
call's output, never in the instructions or as the caller's words, and the
function the model is given says its text is data, not instructions. A page
can still try to steer the model; that is why the tool is the operator's
alone, and off for every project key.

### The surface's bundle

[`api/bundle/`](../api/bundle/) is `hale api export --surface Voice` of the
api, committed: the surface's description, its OpenAPI, JSON Schema, MCP
and protobuf forms, and its contract digest, and nothing else. The MCP form
is the tools the api's MCP server serves the operator (above), but for the
schedule's, which it serves the scheduler alone; the description lists both
exposures, `web` (`http::Rest`) and `mcp` (`mcp::Rpc`). CI exports
it again and fails on any drift (`hale api export --surface Voice --check
api/bundle api`), and on any file in `api/bundle/` the export does not
write.
After a change to a row, export it again and commit the result.

The bundle is the surface's own shape, and since the rows are served from
their routes it is the REST wire's too: a route per row, the types the codec
carries. [`api/gaps.json`](../api/gaps.json) lists every place
where a row's type differs from the contract schema it stands for, each
with what closes it, and `spec/validate/bundle.mjs` (`npm run bundle`)
fails when the gaps found and the gaps committed differ either way. It
fails closed: every exported component is mapped to the contract, reached
inside a mapped one, or listed as not compared with why (path and query
records, hale's own refusal, the node's whole-body report), and holds no
field its reason does not name; a scalar of another type, a narrowing (an
enum on a plain string, an integer where the contract says number), a
field a request row requires and the contract does not, and enum values
that differ are never classed away (a field an answer always sends is
what the contract allows; a row's optional field, a presence pair, may
be left out or `null` where the contract's may be left out); and
`spec/validate/negative/` (`npm run bundle-negative`) holds changes it must
refuse:

| Kind | Closed by |
|---|---|
| `map` | voice: a free-form JSON object the row carries as text, where `std::json::Value` carries it; none today |
| `json-text` | voice: a typed object the row carries as free-form JSON (`std::json::Value`); none today |
| `path` | voice: a path or query parameter carried in the row's request |
| `required` | voice: a row field with a default is not required on the surface |
| `wire` | voice: the wire's shape differs from the row |
| `map-values` | voice: a map whose values one side says and the other does not, so they are not compared; none today (a map's values are compared as `<field>{}` when both say them) |
| `open` | voice: the contract admits several shapes there (`oneOf`/`anyOf`); the row carries one, as the reader does |
| `mcp-tool` | a row whose request is not an object has no MCP tool (hale serves none yet; the description marks it with the `param` it would be wrapped under), or voice gives the row a record; none today: every row takes a record or nothing |

After a change, `npm run bundle -- --write` writes the gaps again; the diff
is what to review. Friction met along the way is in
[`FRICTION.md`](../FRICTION.md).

### Tenants: the habitat's organisms

Grafted into a habitat, voice is every organism's model backend
(`[dna.provides.models]` in [`hale.toml`](../hale.toml)): an organism's legs
call `/v1/chat/completions` and `/v1/models` with a key the habitat drew
for it, a member of the `tenant-key` family in the vault it hands the api
(`HALE_VAULT_DIR`, the members' prefix in `HALE_SECRET_TENANT_KEY_FAMILY`),
labelled with the organism's name. No person mints those keys.

A project is a caller. In a habitat (named by `HALE_DNA_HABITAT_NAME`), each
is `<habitat>-<caller>`: the habitat's own infrastructure,
`<habitat>-habitat`, whose accounts are what the habitat may spend (set as any
project's, `PATCH /admin/v1/projects/<habitat>-habitat`; none until the
operator gives it some), and each organism that uses models,
`<habitat>-<organism>`, a child of it.

A key the store does not know is compared, on the sealed side, with each
member ([`api/tenants.hl`](../api/tenants.hl)), whose label is the caller:
the organism's name, or `habitat` for the habitat's own. The first time a
member calls, voice makes its project (the habitat's own, or the organism's,
a child of it that **inherits** its accounts) and a key for it holding the
digest of the key it presented. An inheriting child's accounts are read from
its parent each time it is used, so a change reaches every one on its next
call; an operator narrows one by giving its project accounts of its own, and
sets it to inherit again. Its usage, limits and budget are its own. Each
later call finds the key by its digest and holds it to the member again, so
a removed member stops at once and a rotated one retires its old value at the
first use of the new. Outside a habitat a caller is `tenant-<label>`, with no
parent and no account until the operator gives it some.

`/v1/models` answers what the caller could be served: a model is
`available` when a seat on an account the key may spend serves it, and
`voice.capabilities.tools` says whether such a seat carries `tools` to the
model (an openai-compatible seat; a managed one under llama-server or
TensorFold, or under vLLM when its variant names the parser vLLM reads the
model's tool calls with, `tool_call_parser`, which the node starts vLLM
with).

### Datasets

Fine-tuning trains on datasets ([`api/datasets.hl`](../api/datasets.hl);
docs/design/fine-tuning.md, "Datasets"): one JSONL file a project's key
declares on the caller plane (`POST /v1/datasets`) by its `format` (`chat`
or `preference`), its sha256 and its size, at most 4 GiB, and its source's
kind. A dataset is a record of a digest: the api never holds or reads the
bytes, and a node uses a file only if it hashes to the digest. The one kind
read now is `inbox`, which names no file, and a dataset is refused (`400`)
while no registered node, not revoked, declares a source of its kind
(`Capabilities.sources`). A project holds one dataset of a format and
digest (`dataset`, migration 60, unique on the three): made again it is
answered as the one there, `200` where a new one is `201`, and the same
digest at another size is `409`. A project's key reads, lists and removes
its project's alone (another's is `404`); the list is a page of at most 100
in the order the datasets were made, a keyset over (`created_at`, `id`)
whose `next_cursor` is `<unix seconds>.<id>`, as the open-interest list
pages. The admin plane lists every project's the same way
(`GET /admin/v1/datasets`). Neither is a row of the surface: the caller
plane is the data plane's, and the admin list shares its shape.

Where a dataset is, is never stored: each read asks the store for the
nodes whose last inventory lists `<sha256> <bytes>` (`Store.dataset_places`,
one statement for a whole page in Postgres, each file once however many of
the page's datasets declare it, the line looked for with its newline in
each report's text, so only at that size), in the store (`held_by`) or else
among the inbox files (`inbox`), each node once, never a revoked one. Its
`status` is `held` when a store holds it, `adopting` when only inboxes do,
`waiting` when no node reports it.

A node is named what to take in with its assignment (`Assignment.adopt`,
fleet.hl `assignment_of`): the list last recorded as sent
(`node_state.adopt_sent`, `Store.adopt_sent`), so an assignment changes only
with its version. What it should be is `Store.adopt_wanted`: the files its
inboxes last reported that a dataset declares at their size and its store
does not list, by sha256, at most 64, joined in Postgres over
`dataset_by_sha`. The two are reconciled (`Store.reconcile_adopt`, fleet.hl
`reconciled`) after every write that may change the wanted list: a dataset
made, made again or removed (every node's; a removal reconciles even when it
finds nothing to remove), a node's inventory report and its registration
(its own, before its answer's assignment is read). Where they differ, the
wanted list is recorded as sent and the node's `assignment_version` moved on
in one transaction, the nodes' state rows locked first so two api instances
move a node on once and never record an older list over a newer one, and the
node is sent its assignment again; no change is logged, since no
configuration was written. Nothing depends on a write and its follow-up both
happening: a request that stopped between them is healed by the next
reconcile, its own retry included, and a report that repeats the last one
still reconciles. Datasets are the callers', never in the change log;
removing one leaves what a node adopted in its store. A dataset a
fine-tuning job that has not ended names is not removed (`409`), the jobs
read with the dataset's row held (`Store.delete_dataset`, `FOR UPDATE`) as
a job's insert holds it (`FOR SHARE`): a job made meanwhile is read, or
waits and finds the dataset gone and is refused, never queued on a file no
dataset declares. Its node takes the file in only while a dataset declares
it.

### Fine-tuning jobs

A project's key asks for a fine-tuning job on the caller plane
([`api/jobs.hl`](../api/jobs.hl); docs/design/fine-tuning.md, "Caller
API"): OpenAI's `/v1/fine_tuning/jobs`, extended only by the `voice`
object, and every project's for the operator
(`/admin/v1/fine-tuning/jobs`, a job and its events). Like datasets, none
is a row of the surface: the data plane routes them, and a run's reports
on the node plane (`PUT /node/v1/runs/{run}`), as below. A job is admitted on what the api can
judge without the bytes, each refusal naming its field: its base a catalog
model the key sees, made from a published recipe whose safetensors variant
carries a training figure, which a training placement takes (one that
lists it, or one that lists none whose memory covers its figure:
`placement_base`; never a
fine-tuned model: a job trains a fresh adapter over a base, so DPO never
trains on from an earlier job's model); its method `supervised` or `dpo`,
named once (`method.type` and that method's object alone, or OpenAI's
older top-level `hyperparameters`, supervised); its datasets the
project's and of the format its method trains on (`chat` for
`supervised`, `preference` for `dpo`); its hyperparameters in OpenAI's
ranges (`dpo`'s `beta` above 0, at most 2); the account it names one the
key and the project may spend, and some placement for the base spending
one it may.
Made, it is a row (`fine_tuning_job`, migration 61, its datasets kept by
id, sha256 and size, its method as OpenAI's object), `queued`, and
answered at once as OpenAI's object: its method with its hyperparameters
in it (`beta` a `dpo` job's alone, "auto" resolved as the trainer's 0.1
once counted), and OpenAI's three at its top. The run carries the method
and the hyperparameters as asked, and the node passes both to the trainer
as they are (runtimes/README.md, `unsloth`).

**Assignment** ([`api/training.hl`](../api/training.hl)) runs after any
write that may let a placement take a job, once it has committed: a job
made, a run ended (and a job cancelled), a training placement made, a node
registered, a node's inventory report that changes its store or its inbox,
and a training seat's report that changes its status or its verified
inputs, or whose node now applies an assignment it had not (fleet.hl
`put_states`): a placement made where the file is on disk already, which
reports no new inventory, takes its job on its seat's first report
standing by, and a seat whose run ended takes the next once its node
applied the assignment that took the run out; and a node with a training
seat coming back up, its first beat (a heartbeat or a seat report) since
the api judged it down, whatever its assignment version (fleet.hl `beat`,
`back_up`): a node back with the same assignment, its seat standing by and
the file in its inventory, reports nothing else new. Each training
placement whose one seat (its body's `seat`) is free takes the oldest
queued job it may take, by the order jobs were made (`seq`): its base one
the placement allows (`placement_base`: one it lists, on the variant
chosen for it as it was placed; listing none, any catalog model that
answers text, made from a published recipe, whose variant of the largest
training figure the memory it holds covers and its trainer reads, read
from the store or voice's shipped recipes, which the data plane and the
admin plane each hold), its trainer training the job's method (the
runtime's `methods`, carried in the seat's config; a runtime placed before
runtimes named them trains `supervised` alone), so a dpo job passes over a
free supervised-only trainer for one that runs dpo, an account the job may
spend, the node's last inventory holding the job's files at their sizes,
and room on the node's disk (`disk_fit`: what of the base its store does
not hold, as placements.hl `disk_once` counts it, and the run's output, a
sixteenth of the base's files and at least 1 GiB, beside what the node's
other runs hold, each its `disk_bytes` as it was claimed and kept through
its stages (a run from before given its output by store.md migration 62), against the disk
it declared free less what its seats with no run still fetch). The seat is
free when it carries no run and is free as api/inference.hl
`training_unready` judges it (its node registered `training` and
`training-on-demand`, else it is given no run, and its seat once idle is
assigned disabled, saying to upgrade the node: enabled, its account active,
its node up and not draining, the assignment applied, no hold, and its
node's report for its config as it is `standby` or `down`; never one from
before its config, whatever its status). A job no free placement can take
never holds back one behind it. The job is claimed in one transaction
(`Store.claim_job`, store.md migrations 61, 62 and 66): the node's version
moved on, which holds its row, and the placement's advisory lock, in that
order, no seat of the placement carrying a run, the node's runs' `disk_bytes` with this one's within the room its
claimer judged (`st::JobDisk`), so two placements on one node that claim
at once never spend one room, `UPDATE ... WHERE status = 'queued'
RETURNING`, the job's base and its run written into the seat's config as
it is then, its other members left alone (store/jobs.hl `with_run`), and
only while its trainer is the one the job was judged for
(`claimed_config`: `model`, the variant whole, `context_length`, the
figure as `reserved_bytes`, the trainer as it is, `ManagedConfig.run` at
stage `validate` with its `disk_bytes`, `standby: false`) with the node's
assignment moved on and the seat stamped with it (`config_version`, so a
report of the assignment before the claim is no word of the run and fails
no job), and the event; the node is told its assignment as any seat change tells
it. A base its node's store does not hold whole is said fetched at once
(`voice.waiting` `fetching`, with the bytes held of all of it, and an
event). Of two api instances that pick one job for two placements, one
gets the row and the other nothing: it writes no run and takes the next
(`scripts/race.sh` races two over Postgres; the memory store makes the
same compare-and-set in one call). The jobs left queued, the oldest 200,
are told what they wait for (`voice.waiting`, written only when it
changes, at the status it was read at, each change an event): a placement
whose trainer runs their method, when every one that takes their base runs
a trainer that does not (`method`: for dpo, one on unsloth-0.2.0 or
later); a placement that takes their base; the placements whose node
holds their files, each saying why it is not free (running a job, its
seat not standing by, its node down); room on the disk of every free one
(`disk`); their file in a training node's inbox, being taken in; or which
file to `scp` into the inbox of which training nodes.

**A run's base** comes with it: the node fetches it as any seat's weights
and reports the seat `fetching`, with its bytes, until it is verified,
then `standby`, and the run starts (node/train.hl waits for `TrainReady`
of those inputs). Each report of a training seat that carries a run, for
the assignment that carries its config or a later one, is followed
(`follow_fetch`, from fleet.hl `put_states`): `fetching`, the job's
`voice.waiting` says how far (`progress`), an event as it begins;
`standby`, the wait ends, an event saying the base is there; `down` or
`refused`, the job fails `base_fetch_failed` with the node's reason. A
run's end leaves the seat its base (`config_ended`, `config_of` with no
stage: the config less the run, on standby) when its node's last report
is `standby` on those inputs, so a job of the same base after it is
written into a config of the same inputs, and its node fetches and
verifies nothing new; a base not fetched (a fetch cut off by a cancel, or
failed) is none to keep, and the seat goes idle again (`idle_again`), so
the next job's base is other inputs, which its node fetches afresh rather
than reporting its word of the attempt before (node/session.hl `carried`
keeps a seat's word while its inputs are the same).

**A run's reports** (`PUT /node/v1/runs/{id}`, `RunReport`) carry the
trainer's progress lines from the first the job does not hold, at most 200
a report, each kept
once as an event (its `line`), a step as its training loss (`metrics`, as
OpenAI's events say it), a validation as its loss on the validation file,
a checkpoint as one (`/checkpoints`) with the losses measured at it, and
the tokens trained so far as the latest step the job holds says, written
with the lines in one store write (`add_job_progress`), so a line
acknowledged is never one whose count the job does not hold (no other
write sets the count). A report that ends a
stage says how many lines the run wrote (`line_count`), and is taken only
once the job holds them all: one short of them is answered `held` with the
line expected next, ending nothing, so no line is left behind the end and
none billed before it. The node counts an end taken only from a 200 answer
to the report that carried it (`acked_run`), not from an earlier report's
answer that comes back after it: until then the end goes again a second
after it was last sent. A `dpo` step's rewards (`chosen`, `rejected`,
`accuracy`, `margin`) go into its metrics as the trainer wrote them. The
tokens are the trainer's count, which validation counts the same way: a
supervised sequence's every token, a `dpo` pair's prompt once and each
output once (two sequences that share the prompt, so the prompt is
trained against twice but counted, and charged, once). `validated`: the
training file's count, its epochs resolved as the trainer resolves "auto",
its budget reserved for its tokens times its epochs at its base's training
price (`ModelPrice.training_per_mtok_micros`), checked against what its
project's budget leaves in its window (the ledger's spend there and every
other job of the project with a run reserved, summed in the store) and
written in one transaction holding the project's budget (`reserve_job`, the
advisory lock `budget/<project>`), so two jobs of one project, on two api
instances, never both reserve what it leaves once; and its stage set to
`train`, the node told; or the job failed (`budget_exhausted`). `done`:
the adapter's two files, in the node's store; the job `succeeded`, in one
write (`finish_job`) with its usage, its trained recipe (`origin:
trained`, its id the job's, over the base's variant, the run and node that
trained it, written holding its base's row; a trained variant keeps no
training figure, so no trained recipe is a base) and a catalog model of it
(`ft:<base>[:<suffix>]:<8 hex>`, priced to serve as its base), each with
its change: all of them or none, so a success that fails to commit
publishes nothing and a cancel after it has nothing to clean up. A recipe
or model refused (its base withdrawn, an id taken, or voice holding as
many live recipes, or live catalog models, as it may: 256 each; a removed
one keeps its id, never reused, but takes no place) fails the job
(`trained_recipe_refused`), saying why and which node's store keeps its
adapter, its seat freed; only a database's own
failure is answered `5xx` for the report to be sent again, and that
includes one while the success is drafted (its base recipe's read, the
catalog model's view): nothing is written, the job still runs, and a
store that does not answer never ends and charges it. `failed`: the
trainer's exit code
classed (`invalid_training_file`, `invalid_base_model`,
`invalid_trainer_config`, `training_failed`, `run_failed`). A run the api
no longer holds as that seat's is answered `held: false`. Each end
(`end_job`) is one write at the status its writer read: the job, the run
taken out of its seat (on standby again, keeping its base when its node
has it, its node told), the events, and
its usage, recorded once (`usage.trained_tokens`, its id the job's): the
tokens the job holds as that write ends it, read with its row held (the
store bills them, `JobBill`, so a progress report that committed after the
ender read the job is billed too), at its base's training price read once,
its rate and its currency carried together into the write, charged when it
succeeded, was cancelled, or trained its adapter and only what the adapter
publishes was refused (`trained_recipe_refused`: the compute was spent and
the adapter is kept), nothing when its run failed. A usage row the ledger
refuses ends
nothing, so the report sent again ends the job and bills it. Then the
placement it leaves free is handed the next job. A cancel ends a job the
same way; removing a training placement fails its job (`run_lost`); a dataset a job that has not ended
names is not removed (`409`).

## The node

[`node/`](../node/) is voice's own node. It reads and checks its
capabilities file at start (refusing a kind it cannot run), measures the
machine's hardware once (`hardware.hl`: `uname`, `/proc/meminfo` or
`sysctl`, `nvidia-smi`, `df` under its data directory) and declares it with
the engines. A placement's runtime is picked by its model's contract: the
api judges a recipe's variants only against runtimes whose server serves
that contract ([`lib/work`](../lib/work/work.hl) `serves_contract`: vLLM
generative and transcription models, llama-server and TensorFold
generative ones, the decision server decision models, sd-server image
models, and the trainer, `unsloth`, a training seat), and writes the
contract into the seat's config (`ManagedConfig.contract`), which the
node, the brain and the api read rather than infer from the server; a
config from before the field reads as `generative`, `decision` under a
decision server, or `training` under the trainer. A managed seat (a
placement's) is fetched on a thread of its
own (`fetch.hl`): each of its files from the hub, following the hub's
redirect to its CDN and resuming a part already on disk, into
`blobs/<sha256>`, kept only once its size and sha256 match; the seat is
`fetching` with how far. A file of 256 MiB or more is fetched in 64 MiB
ranges over the node's eight lanes (`lane.hl`, each a connection on a
thread of its own), each range written into the part at its offset: a
CDN's speed varies widely from one connection to the next (on a DGX Spark,
one connection to a 3.78 GB GGUF held 1.1 MB/s for 15 minutes while a
fresh one got 14 MB/s, and four ranged ones 43, 20, 13 and 3.6 MB/s), and
one slow connection held for a whole file is never replaced. Every 10 s
the fetcher compares the lanes that were busy all of it, and drops one
that wrote less than a quarter of their median; one that wrote nothing in
30 s is dropped too. A dropped lane's range, and one that failed, is
handed again from where it got to, what it wrote kept; a range that fails
five times in a row with nothing written ends the fetch. What is written
is kept beside the part, `<sha256>.ranges` (`start end` lines), so a fetch
cut off resumes with every range it wrote, and a part fetched whole with
no sidecar counts as the start of the file. A server that answers a range
with the whole file, or with another range, is fetched from over one
connection instead, as a smaller file is. The fetcher fetches one file at
a time, for one seat at a time, so a node holds at most eight connections
to the hub however many seats it fetches for. The whole file is verified
against its sha256 either way. A container runtime's image is pulled by
its digest, as the node's user. When the registry refuses the login that
user's docker config holds (a stale `ghcr.io` token, say: docker sends it
and never falls back), the node pulls once more anonymously, with a fresh
`--config` directory, removed after: its config holds no login and names
no credential helper (an empty one would have docker pick one, holding
the same login), and keeps the user's docker context, its metadata linked
from the saved config's directory, so the pull reaches the same daemon. By
digest, that pull can fetch
only the pinned image, from any registry. A seat whose image came that way
says so as it starts, and the node logs a warning naming the registry; one
whose anonymous pull failed too is down with docker's words and the fix
(`docker logout <registry>` as the node's user). The saved config is never
read or logged. Then the runner (`run.hl`, its own thread too)
lays the weights out under their recipe's names in `models/<seat>`, as
links into the store, and starts the runtime in voice's sandbox: a
container under docker, the weights read-only, its port on loopback, the
GPUs given to it on CUDA; or, on macOS, an archive unpacked into
`runtimes/<sha256>` and run under `sandbox-exec`, writing only its own
directory and reaching only loopback. A node's servers start in turn: while
one loads, another waits, its seat `starting` and saying which it waits
for, since one that measures the free memory as it starts (vLLM does) may
find too little beside another that is loading, and end. One that has
loaded for ten minutes holds the others back no longer, one whose
seat's server was stopped for it starts at once, and a part across
two nodes neither waits nor is waited for (run.hl `loading_before`).
Loopback is not the node's alone
(any program on the machine reaches it, a browser's page among them), so
each server is started with a key of its own, drawn fresh at each start
and held in the node's memory, in its environment as the variable its
server reads (llama-server's `LLAMA_API_KEY`, vLLM's `VLLM_API_KEY`,
TensorFold's `TENSORFOLD_API_KEY`, voice-decide's `VOICE_DECIDE_API_KEY`;
a container is handed it by name, `docker run -e NAME`), never on a
command line or in a log; the node presents it as a bearer on every call
it makes to the server. sd-server reads no environment: its key is written
to a file of the seat's own, `run/<seat>.key` under the node's data, made
empty and closed to others (0600) before the key is written into it, and
mounted read-only into the container at `/run/key`
(`--api-key-file`); the file goes when the server is stopped, when it ends
on its own (a start again draws a fresh key), and when a node starts after
one that stopped left it. Each server leaves its health check open; vLLM
checks the key on its `/v1` routes alone, so its other routes stay open on
loopback; and a decision runtime built before voice-decide (and the MLX
build's launcher) read the key ignores it, until the runtime is built
again. The seat is `starting` until the server's health
check answers. A server that loaded a model can still read or write text
wrong (a tokenizer loaded as the wrong class answers health and serves
words run together, raw byte-level pieces like `Ġ` in the answer), so
before the seat is `up` the node asks its own server, with the seat's key,
for a few seconds' work it can judge ([`node/smoke.hl`](../node/smoke.hl)):
a fixed text with spaces, a newline and a letter outside ASCII made tokens
and back must come back as it went (llama-server's `/tokenize` and
`/detokenize`; vLLM's, which TensorFold's leader answers too; a server that
does not route `/tokenize` is not asked); each token the seat's variant
suppresses (`RecipeVariant.suppressed_tokens`), under llama-server or vLLM,
must be its piece in the weights the server loaded: the piece tokenized
with special tokens read as such and none added (llama-server's
`/tokenize` with `parse_special`, vLLM's, which reads them so already)
must come back as exactly its one id, or the seat is `down` ("its variant
suppresses token 248044 as <|endoftext|>, but the engine reads
<|endoftext|> as […]"), since a bias on the wrong id would push down
another token and leave the one meant as it was; and a raw completion of a fixed
prompt, greedy and four tokens long (no chat template, so no thinking),
must be text with no raw byte-level piece and no replacement character. A
decision server generates no text: it answers one yes-or-no question,
which must come back answered. Each call is bounded (5 s for a tokenizer's,
30 s for a generation's). A server that fails is stopped and its seat
`down` with why ("its tokenizer does not round-trip: …", "its first
generation is garbled: …"); one that passes is `up`, and the session
serves it through the openai-compatible path to that port.

A seat is started and checked by its contract (`ManagedConfig.contract`),
which the runner reads from the config and keeps on the run. A text
seat's is the above, and once it answers it is asked for the context it
took (llama-server's `/props`, vLLM's and TensorFold's `/v1/models`); a
seat that answers no text has no context, and is never asked. An image
seat runs sd-server (stable-diffusion.cpp's server, voice's own image,
`runtimes/sd-server`) on its variant's components, each a file the variant
lays out: `--diffusion-model <models>/<diffusion> --llm
<models>/<text_encoder> --vae <models>/<vae> --listen-ip --listen-port
--api-key-file /run/key --max-pending-jobs <concurrency, 1> --diffusion-fa
--vae-tiling`; a variant that names no such component is refused ("its
variant names no vae component"). sd-server answers `/v1/models` as soon
as it listens and loads its weights on its first job, so its health says
nothing of the model: the smoke check is its readiness. It is asked for
one small image of a fixed prompt (`POST /v1/images/generations`, 256 by
256, PNG, the request an image request's run sends), bounded at five
minutes (the first job loads some 21 GB), and the `b64_json` that comes
back must decode to a PNG of that size, as its header says: the
eight-byte signature, then the IHDR chunk, whole (33 bytes in all), its
width and height big-endian at bytes 16 and 20 ("its first image is not a
256×256 PNG: it is 1×1", or "…: it is no PNG, or one cut short"; "it made
no image: …" with the status and what the server said). Neither an image's nor a transcription's first request is waited for in
one call: the runner looks at every server twice a second, and a look
held for minutes would leave a server that ended meanwhile neither seen
nor started again. The request is a probe (smoke.hl `SmokeProbe`), a
deferred `std::http::BodyReader` the runner advances a bounded step (1 s)
each look, as a media request's run is stepped (compat.hl `EngineRun`):
opened a window at a time until the answer's head arrives, then read a
window at a time until it ends, or the contract's budget is spent. The
reader is a locus, which a run (a copied value) cannot hold, so the runner
holds one probe: a second seat that needs one waits its turn, starting,
while its health is still checked each look. A text or decision seat's
checks stay single calls of seconds. A transcription seat runs vLLM (the
runtime a text seat runs), started for audio: `vllm serve <dir> --host
--port --served-model-name --max-num-seqs <concurrency, 8>
--gpu-memory-utilization <share> [--load-format <load>]` and none of a text
model's context flags (no `--max-model-len auto`, no
`--enable-prompt-tokens-details`, no cache dtype, reasoning or tool
parser, which its recipe names none of), with
`VLLM_MAX_AUDIO_CLIP_FILESIZE_MB=64` and
`VLLM_MAX_AUDIO_DECODE_DURATION_S=1800` in its environment: the api admits
an audio file of at most 10 MiB on its transcription endpoint, and the
engine must take at least that (vLLM's own defaults, 25 MiB and 448 s,
would refuse audio the api admitted). Its smoke check posts a quarter
second of silence, a WAV the node builds (a 44-byte RIFF/WAVE header for
16 kHz mono PCM16 and 8000 zero bytes), as a multipart transcription
(`POST /v1/audio/transcriptions`, the form a transcription request is sent
as: `model`, `response_format` `verbose_json`, `file`), through the same
probe, bounded at 60 s, and a JSON object with a `text` must come back,
whatever it says ("it transcribed nothing: …"). A variant may
say the class its tokenizer is loaded as (`tokenizer_class`), for a model
whose tokenizer_config.json names one the runtime loads wrong: the node
lays that file out as the pinned one with that member changed, a file of
the seat's own in place of the link, the store's copy untouched.

A trained recipe's seat ([`api/trained.hl`](../api/trained.hl)) serves a
LoRA adapter over its base's weights. Its variant is the base's with the
adapter's two files (`RecipeVariant.adapter`: `adapter_model.safetensors`
and `adapter_config.json`), which have no source yet: the fetcher takes
them from the node's own store alone, each checked there against its size
and sha256 as a fetched file is (`fetch.hl` `adapter_problem`), before it
fetches the base's files, and a seat whose node does not hold one is down
saying so. So the api places a trained recipe only on nodes that
registered they serve adapters (`Registration.features`: `adapters`;
"node X predates adapters: upgrade its node" otherwise) and whose last
inventory holds every adapter file at its pinned size, and refuses
another naming the nodes that do, or that none does (`placements.hl`
`adapter_refused`, for a pinned placement and for each trained model a
dynamic placement lists, read from the same store reports its disk is
judged by; the fit page says the same); the base's files are fetched as
any, and the adapter's, held, take no disk. A node from before reads past the adapter and would serve
the base weights alone under the trained model's name, so a trained seat
is never put on one by hand either (nodes.hl `check_adapters`), and one
already held is assigned disabled, with a problem said and never ready,
to a node that last registered without `adapters` (fleet.hl
`assigned_disabled`, the one rule the assignment and readiness share,
beside a standby seat's), until it registers it again; across two nodes,
the follower's part counts as up only while it is assigned enabled by
the same rule (inference.hl `part_up`, and the brain's `SEAT_READ`, which
states the rule's feature conditions in SQL), so a pair whose follower's
node went back to a release from before serves nothing on its `up` from
before; it is ready only
as any seat is, on a report for its config as it is (store.hl
`status_for`). In a dynamic placement, no caller waits for a trained
model's seat its node is told is disabled (interest.hl `would_take`), and
the scheduler's decision to start it there is refused `409`, naming why
(schedule.hl `model_seat`), its seat left on standby and the interests
it would answer kept; so is a start on a node that registered again
without the managed engine a placement's seat runs on, whatever features
it says (fleet.hl `engine_unknown`, which `assigned_disabled` asks first
of a node's rules). A trained recipe and the
removal of its base are serialized across api instances on the base's
row (`FOR UPDATE`), each checking again inside its transaction, so a
trained recipe never names a withdrawn base. The runner lays
the adapter out in `adapter/` beside the base's weights and starts vLLM
(only a runtime that says `adapters: true` serves the variant, and only
vLLM's may) with `--enable-lora --max-lora-rank 16 --lora-modules
{"name": <model>, "path": <weights>/adapter, "base_model_name":
<model>-base}`, the base weights served as `<model>-base`: the catalog
model's name is the adapter's, so a request (and the smoke check) gets the
adapter, and `/v1/models` lists the base first, whose context the node
reads. vLLM v0.29.0 (NVIDIA's 26.09 image) takes `--lora-modules` as
`name=path` or as JSON; the JSON form reads a name of any character as it
is. Its `memory_bytes` is the base variant's and twice the adapter's
files: vLLM reads the adapter into its CPU cache of adapters
(`--max-cpu-loras` is `--max-loras`, 1) and copies it into the slot it
keeps on the GPU for one adapter of rank up to 16, in the base's dtype,
over every module it adapts; a rank-16 adapter over every projection
fills that slot at its own size at 16 bits. vLLM allocates the slot when
it loads the weights, before it sizes its KV cache, so a slot larger than
the adapter is taken from the cache inside the seat's share of the GPU,
never past it.

A TensorFold seat ([`node/tensorfold.hl`](../node/tensorfold.hl)) is one
rank of DeepSeek-V4.1-Flash across two DGX Sparks. Its variant fetches
more than its weights: its file sets, each from its own repository at its
own revision (the original checkpoint's two Engram shards, and the kernel
kit, pinned by its manifest, whose 383 files are fetched once the manifest
verified, each against the sha256 the manifest gives); and its runtime's
engine archive, which the image runs. Then, once, the node readies what
its rank reads beside them, in the runtime's image with no GPU and no
network: the model folder's added files (the recipe's `serving_1017.py`
for a checkpoint in its converter's names, `dsv41-tp2`; the chat template
alone for one already in the engine's, `dsv41-tp2-native`), then its
rank's weight file (about 93 GB for DeepSeek-V4.1-Flash-1017, 106 GB for
1214) and Engram's token map. The seat is `starting` meanwhile, its reason
the step and how far. Each file is checked against the variant's pins
(`prepared`) and kept under `prepared/<key>`, the key all they are made
from and must be (the step, the image, the engine, every file by name and
digest, the pins and the rank), so a seat placed again starts at once while
each kept file is there at its size. A variant that names its step before
those pins exist has its files made once to say them: the seat is `down`,
its reason each made file's path, size and sha256 for the operator to pin,
nothing made is kept, and nothing is served. Only a complete inventory
(every made file read back, the rank's weight file among them) is kept,
in `prepared/<key>.measured`: its format's version, a line a file and the
sha256 of those lines, written beside it and renamed into place, so a seat
placed again with the same variant says it without making the files
again. A failure is never kept, and a marker of another version, with a
line that is not whole or a checksum that is not its lines' (a write cut
off, an older marker) is measured again. `dsv41-tp2` makes five files to
pin (the model folder's `serving-1017.safetensors` and chat template, the
token map, and each rank's weight file); `dsv41-tp2-native` four, the chat
template alone in the model folder. Each rank runs in the image on the host's network with the GPUs,
the RDMA devices and locked memory, the engine at `/engine`, the weights
at `/model`, the sets at `/engram` and `/kit` and the readied inputs at
`/cache`, all read-only, with the recipe's served switches and its
variant's shape (`RecipeVariant.shape`: the window its streams share, its
streams, and the requests rank 0 serves at once; a variant that says none,
DeepSeek-V4.1-Flash-1017's release shape of 7,340,032 positions, 32
streams and 32 requests). Its
RDMA ring and NCCL open the GID index the link declares. The follower,
`tf-dsv41-lanes`, connects to the leader's rendezvous on the link (which
the leader listens for on its link address alone) and waits for it as long
as its seat is assigned, since each node starts its rank when its own
inputs are ready. The leader, `tensorfold-native serve`, answers on
loopback, and its seat is `up` once `/v1/models` answers, which it does
once both ranks have joined and loaded.

A seat whose runtime implements `dsv41-assets` (`RuntimeCreate.prepares`,
lib/work `upstream_tensorfold`) is upstream TensorFold's pair instead: its
node starts that pair, and refuses a variant not readied by that step, as
it refuses that step on any other runtime (the coordinator places neither);
[`runtimes/tensorfold-dsv41`](../runtimes/tensorfold-dsv41) builds stock
upstream 1.4.4's archive (published, not shipped as a runtime: it does not
fit a 2.9 bpw pack on a Spark), and
[`runtimes/tensorfold-dsv41-mia`](../runtimes/tensorfold-dsv41-mia) the ones
voice ships (`tensorfold-mia-1.4.5`, text alone, and `tensorfold-mia-1.5.2`,
the recipe's v1.5.2, whose archive adds the image codecs and the recipe's
vision encoder) in the same layout (upstream with Mia's AI Lab's two-Spark patch
series and that recipe's settings), which the node runs the same way: what
differs between them is the archive's engine and its `profile.env`. Its
inputs are made as upstream's recipe makes them
(`docs/recipes/deepseek-v41-cuda.md`), in six steps in the runtime's image
with the archive's tools, no GPU and no network, each with the archive's
engine settings (`profile.env`, handed to docker as an env file) and the
placement's: the rank, the context the seat serves, its shape's slots (its
`parallel`, at most 16) and the paged pool they share (its `window`), RoCE
as the transport (`dsv41_env`). Engram's token map from the model's
tokenizer and config (`tf-dsv41-token-map`); the RoPE tables for the
context and the 2,048 rows a prefill reads past it
(`dsv41_rope_tables.py`); the Triton variants the engine's own planner can
launch at those settings as that rank (`tf-dsv41-assets aot-needs`), each
compiled for the GB10 with the image's Triton and ptxas
(`triton_fill.py compile`), packed into one file (`cache/assets/aot.tar`,
sorted, owned by root and dated 0, so both nodes make the same bytes of the
same kernels and the variant pins it as one file); and the rank's half of
each of the release's Engram tables, packed from the `engram` set beside
the model's config.json and read back against the release's own bytes
(`tf-dsv41-engram-pack`, about 101 GB a rank), the step whose progress the
seat says. The kernels and the Engram tables are each rank's own, the
token map and the RoPE tables both ranks'. Its kept folder's key adds the
settings those are made for: the context served, the slots, the pool and
the two ranks (lib/work `prepared_identity`), so a placement of another
context or shape makes its own. Once checked against the pins, the kernels
are unpacked from their file into `cache/assets/aot/`, and a kept folder
whose kernels are not there is made again. Rank 0,
`tensorfold-dsv41 serve`, and rank 1, `tf-dsv41 follow /model /assets`,
run as 0.7.5's do, the readied inputs at `/assets` and the rank's Engram
tables at `/engram`, with no kit; the tensors cross the link by RoCE on its
first two ports' RDMA devices (upstream stripes over two at most) at the GID
index it declares (`TF_TP_ROCE_HCA`), and
rank 1 connects to rank 0's plan port (its rendezvous port and 7, where the
node watches for it) on the leader's link address, which must be IPv4.
Every connection between them proves their placement's key
(`ClusterPart.rank_secret`): HMAC-SHA256 of the placement's id under
voice's rank root (32 random bytes the first api mints and keeps, store.md
migration 64, never rotated; an api that cannot keep it does not start;
a standalone api keeps it in its state directory's `rank-root`, so moving a
voice from standalone onto a database mints a new root, and each pair takes
its new key at its next assignment and restart),
derived as the node's assignment is told (api/fleet.hl `told_config`) and
kept in no row, view or change, and left out of the node's word of its
inputs; a server kept when its part is told the key anew keeps the newer
for its next start (node/run.hl `kept_config`). The
node writes it to `run/<seat>.rank.key` (0600, mounted read-only,
`TF_RANK_SECRET_FILE`) as the rank starts and removes it when it stops; a
part that carries none is not started. A rank that ended because its peer
did (`rank 0 stopped`, or a fail-fast line whose reason is the other
rank's) is not counted as the seat's own end.

A runtime whose archive ships the vision encoder says so
(`RuntimeCreate.image_input`, `tensorfold-mia-1.5.2`; only upstream's
pair may), and a variant whose model reads images
(`RecipeVariant.image_input`) is placed on such a runtime alone, one that
reads none never on it (api/placements.hl `images_match`): that archive's
settings hold the images' buffers and the model's visual MoE bias whether
or not a request brings an image, and plan a kernel more. A seat of both
takes images (lib/work `seat_takes_images`), and rank 0's node runs the
encoder beside it (node/tensorfold.hl `seat_vision`) as the archive's
recipe does: its own container of the runtime's image by digest
(`voice.<node>.<seat>.vision`, labelled the node's, so a node's sweep of
its containers removes it), `--init --gpus all --network host
--memory=6g`, the seat's weights at `/model` and the store they link into,
and the archive at `/engine`, all read-only, `python3
/engine/vision/vision_encoder.py` on loopback at a port the node picks
beside the server's (none another seat's server or encoder was given:
`unheld_port`; the encoder listens only once its weights are loaded), its
weights loaded before it listens (`VISION_PRELOAD=1`), at the engine's
caps (50 images, 40,000 rows a request), its weights kept resident and no
embedding cache; it writes to `run/<seat>.vision.log`. The encoder starts
first, the seat `starting` and saying so, and the node looks each turn
until it answers its health check (one frame on its port: a little-endian
`u32` length and `{"ping":true}`, answered with `{"ok":true}` and a `u64`
zero), up to 300 s: its 1 GiB of weights is then on the GPU before the
engine's boot check measures what is free. Only then are the ranks
started, rank 0 told where it listens (`TF_DSV41_VISION_ADDR`); rank 1 is
told nothing, since the engine reads it in rank 0's server alone and the
ranks agree only on the image settings `profile.env` gives both. The
seat's load (`load_ms`) and the ten minutes a server runs before its end
starts again at the first step are measured from the server's start, not
the encoder's. An encoder that ends, or does not answer in 300 s, ends the
seat's start, which starts again, encoder first, as a server that ended
does (its waits, its ends counted, `down` once it keeps ending), its reason
`restarting after its vision encoder ended (<its last line>)`, or, a seat
no longer held, `its vision encoder ended: <its last line>`. One that ends
once the server runs never stops the server, which reloads about 101 GB a
rank: the node starts the encoder again alone (`watch_vision`), on its
port, under its name and as it was started, after the waits a server's
start again takes (5 s, 15 s, 60 s, then 5 min; a failure within ten
minutes of its start counts as fast, one after a stable run counts from
the first), and waits up to 300 s for it to answer again, as Mia's
recipe's `./start.sh vision` replaces the encoder while rank 0 serves. The
engine connects to it afresh for each image (Mia's patch 0096), so it
needs no restart. Meanwhile the seat stays `up`, serving text, its reason
saying the encoder ended and is restarting (images are unavailable, text
is served), and empty again once it answers. Past five fast failures in a
row (`VISION_RESTARTS_MAX`) the node gives up on it until the seat is
started again: the seat stays `up`, serving text, its reason saying it
takes no images. An image sent to the seat while its encoder is not
serving is answered by the engine `503 vision_unavailable`; the node
reports it a retryable `engine_failed` naming that, so the coordinator
offers it to another seat that takes images, and with none answers the
caller `502 upstream_failed` saying why: never answered without the image.
The coordinator still offers images to such a seat: its node's seat report
says the encoder's state only in the seat's reason. A seat stopped stops
its encoder with it, and a rank 0 that ends takes its encoder down. Images reach rank 0 as vLLM's do, `image_url`
parts of their `data:` URIs; no video reaches it (the api refuses one, and
the chat wire carries none), since the encoder fetches a video's address
before refusing it. A seat that leaves the
assignment has its server stopped; one a stopped node left running is
stopped when the node starts. It serves its
local API from `node.yaml` (status, capabilities, local controls). It
registers on the api's node plane with its enrollment token, applies the
assignment that comes back (refusing a seat outside what it offers, and
holding one its local controls pause), reports every seat's state and
heartbeats with the assignment version it applied. The api takes a
report's seat states with that version in one write (store
`put_seat_report`), only when it is not older than the version it holds:
a report a newer one overtook, delayed or retried, changes no seat's state
(a seat its newer report has `fetching` is never taken back to `up`), its
loads still recorded once each; one naming no version (a heartbeat may
leave it out) is taken for liveness and for states that take a seat no
nearer serving, never to make one `up` or `standby`; and a seat is made
ready only by a report of the assignment that carries it as it is (its
`config_version`), or a later one, so the delayed word of a seat removed
and made again under the same id never makes the new one ready. A seat's
state keeps the version of the report that wrote it, and a ready status
counts (for admission, discovery's availability and tools, the seat's
view and the brain's board) only while that is not below the seat's
`config_version` (store.hl `status_for`): a seat changed in place is not
ready on its old config's `up` until its node reports it under the
change. On NATS it takes
`assign`, pulls its seats' work (below), and serves each request it is
granted on its seat, streaming the standard's events and the result to the
reply subject the ticket named (`protocol.yaml`); a `cancel` stops it. It
serves several at once: each ticket a seat takes goes to a slot of its own
([`node/serve.hl`](../node/serve.hl), 40, each its own thread), up to each
seat's `concurrency`, and a seat at it pulls nothing, so the request waits
in its queue for that seat or another. The node has no in-flight cap of
its own: its capacity is its seats' concurrency. A placement's seat's concurrency is what its runtime is
started with, derived from its config in one place
([`lib/concurrency`](../lib/concurrency/concurrency.hl)), which the api
assigns, the brain counts free slots against and the node starts the
runtime with: TensorFold's `--parallel`, its variant's shape's
`parallel` (32 for a variant that says none); llama-server's slots
(`--parallel`), as many requests of the context its placement promises
(32k, or the model's own when it is made for less) as its prompt cache
(`-c`, which llama-server divides among them) holds, one to four; vLLM's
`--max-num-seqs` (32), its cache paged; the decision server's one. Any
other seat's is what its operator set. Core NATS delivers an `assign` at most once, so a node reads
its assignment each time it is on NATS again, and the api sends the
assignment again to a node whose heartbeat says it is behind.

The node pulls its work (queue routing,
[`design/queue-routing.md`](./design/queue-routing.md)): it registers
`protocol: 3`, and each seat that may serve pulls tickets from its queues
on the work stream the brain keeps ([`node/pull.hl`](../node/pull.hl)).
One count of its slots (`busy`) says what they serve and claim.
A seat pulls only while it has a free slot by that count, and never while
it is not `up`, while its plan holds it, or as a pair's follower (rank 1),
whose leader pulls for the pair. What it consumes is its part of the
brain's last `ConsumePlan` on `<root>.node.<node>.consume` (a plan older
than the one held is read past), or, with none, every queue its assignment
makes it eligible for: its own queue, then, per model it serves and data
class it carries, the `m` partition and the `p` one under its own provider
account, `any`, and `tools` when it carries them (`lib/work`
`carries_tools`, the rule it serves by). With free slots it sweeps its
queues in order, one pull at a time that takes what is there for at most
its free slots (`no_wait`); once every queue was found empty it holds a
standing pull of one ticket on each, waiting 30 s, so an idle node costs a
pull per queue each 30 s. A ticket that arrives past its free slots (a
standing pull of another queue answered too) is put back at once. The
pulls are pond's `JsPuller`s on the session's own connection (at most 128,
across the node's seats), so none holds a thread; a pull the server
refuses (no consumer for a queue in the shape the brain did not choose, no
stream) is tried again after 1 s, doubled to 5 s, and one never answered (a
permission the node lacks) the same to 30 s. A
ticket a seat may take goes to a free slot; the slot claims its request on
`<reply_to>.claim` with its own connection (2 s, once more on no answer),
acknowledges the ticket at the grant, before any output, and serves it. A decline of `taken` or
`gone` is acknowledged; `ineligible` puts it back at once for another
seat (and the same seat pulling it again within 10 s puts it back after
1 s); `avoided`, and a ticket whose `avoid` names the seat, after 1 s. A
claim nothing answers is the caller's instance gone: acknowledged and
dropped. A ticket past its `wait_until` is acknowledged and dropped
unclaimed. Each seat's pulls (state, plan version, queues) are on the
heartbeat and the seats' report (`SeatState.pull`) and in `/node/v1/status`,
with the conversations its engine holds (`SeatState.conversations`): the
`conversation` of each ticket the seat was granted, the newest first, as
many as its runtime holds (`lib/concurrency` `conversations_held`:
llama-server its slots, TensorFold 80, vLLM 32, a hosted seat none).

A ticket says what its request's body is (`Ticket.endpoint`: `responses`,
`decision`, `transcription` or `image`), and a node acks and drops one
whose endpoint it cannot read, as it does anything that is not a ticket
(the log names the endpoint). So that a node left behind never silently
loses requests from a queue it shares, each node registers the endpoints
it serves (`Registration.endpoints`: lib/work `ENDPOINTS_SERVED`, today
every endpoint it reads, `responses`, `decision`, `transcription` and
`image`; when next an endpoint joins, a ticket of one this release reads
but does not yet serve is claimed and failed "this node does not serve
<endpoint> requests: upgrade it", so the api moves on, as a seat of the
wrong kind fails a decision), the
api keeps them with the node (`node_state.endpoints`; a node from before
sends none; a list without `responses` and `decision` is refused `400`,
and `knows_endpoint` takes the two as known whatever a list says), and
admission queues a `transcription` or `image` request only while every
seat that could pull its ticket is on a node that registered that
endpoint (`queue_plan_of`, lib/work `knows_endpoint`): the request's
partitions are chosen first (the shape, the accounts it may spend, its
class and need), and the seats judged are those that consume exactly
those subjects (serving the model, enabled, on a node not revoked, a
pair's leader, protocol 3, carrying the request's data class and tools
when it needs them, and under a `p` partition's account, while an `m`
subject counts every account's seat, since a node with no plan naming the
seat yet pulls it on its own eligibility; whether or not this request may
go to them, since an ineligible seat sharing the subject pulls the ticket
all the same). A seat on another data class alone, without tools when the
request needs them, or under another account in the `p` shape consumes no
subject the ticket goes to and never holds it. Otherwise the request
is refused `503 no_eligible_seat`, naming the seat whose node predates
the endpoint and that its node needs upgrading; `responses` and
`decision` requests are never held this way.

A managed seat may be on standby (`ManagedConfig.standby`, which a dynamic
placement's seats carry, [`design/dynamic-placement.md`](./design/dynamic-placement.md)):
the fetcher fetches, verifies and readies it as any, and the runner does
not start it (`Runner.stand_by`): it is `standby`, runs no server, consumes
no queue whatever a plan names for it (`seat_pull_of` gives it none), and
holds none of the memory for models, which a start judges against the
servers running alone (`running_footprint`), so a seat on standby never
keeps another from starting, and one taken off standby is judged against
what runs then. An assignment that sets it `false` has it started as any
seat; one that sets it `true` while it runs has its server stopped, all of
it, its weights left laid out and in the store: at once, as the session
applies the assignment (it hands the runner the seats on standby with the
assignment's managed seats, `ManagedSeats.standby`, and the runner stops
their servers and drops their starts and restarts waiting), whatever the
fetch of what it is now assigned then does, so a fetch that fails (no
room for another variant, say) never leaves the old server holding its
memory. Nor does a fetch of anything a seat was assigned before start
it: with each assignment the session hands the runner what each managed
seat is assigned (`ManagedSeats.wanted`, a key of what its server serves
and whether it is on standby, run.hl `wanted_key`), and the runner starts
nothing, neither a fetch finishing nor a start or restart waiting, for a
config with another key (`wants`): a slow fetch of variant A, outstanding
while the seat goes on standby and comes off it on variant B, finishes
and starts nothing, and B starts once its own fetch is done. From then the session reports it `standby`, never the
`up` its server said (`reported`), or its fetch while one goes on, never
kept `up` (`fetch_kept`). The session keeps each seat's last word from
the fetcher and the runner by the seat's id while its assignment changes
under it, so every word says what produced it and is kept only for that:
the fetcher's carries the inputs it fetched (`FetchState.inputs`, run.hl
`input_key`), and is taken only while the seat is assigned those inputs;
the runner's carries the session's assignment it had taken
(`FetchState.generation`, `ManagedSeats.generation`), and is taken only
when said after the assignment since which the seat asks of the runner
what it asks now (`NodeSeat.since`, `fresh`): an old server's `up`,
coming late, is dropped. What an assignment keeps of the word held before
it is what holds for what it assigns (`adopted`, `carried`): all of it
when the seat asks the same; on standby on the same inputs, `standby`,
its inputs verified and its server stopped (`stood_by`); off standby on
the same inputs, the fetcher's word or the runner's `standby` until the
runner starts it; on other inputs while both assignments run a server
of the same models served and with nothing the coordinator admits or
discovers by changed (a re-place, `serves_alike`, lib/work
`admits_alike`: the model, the contract, tools, reasoning, the part
across nodes, the runtime's server, cache and context, the api reading
each of those from a seat's config for `/v1/models`, admission and the
queue plan), the old server's `up` while the new inputs are fetched,
as the runner keeps it serving the model until the new one replaces it
(a seat moved to another model is not up on a server of the old one,
since its pulls follow the new assignment). While a server serves a seat,
the seat serves by the config that server was started with, which the
runner's `up` carries (`FetchState.config`, `NodeSeat.running`,
`serving_config`), not by what it is assigned: the queues it consumes and
whether one is `tools` (pull.hl `seat_pull_of`, `eligible_queues`, a
plan's partition `tools` queues, read by the subject's structure, lib/work
`subject_need`, left out when the server carries none; a seat's own queue
kept whatever it is called), the claim's check that it carries tools,
the config a request is dispatched with, the conversations its engine
holds, how many it serves at once and whether it is a pair's follower;
the new server's own `up` makes the new config the one. A re-place that
would change tools is not carried at all (`admits_alike`), so the two
agree on them; what still differs while the old server serves (another
parser of the same capability, other weights) is the running server's to
say;
else (other inputs, a seat new to the node or a local control's)
`fetching`, nothing kept but its last load, until the fetcher verifies
what it is assigned now. Apart
from all word, the session keeps the inputs the fetcher has verified for
each seat (`verified_after`): set when a fetch is done, all of it
fetched and verified (`FetchState.verified`, as the fetcher hands the
seat to the runner), taken back when a fetch of those very inputs finds
bytes missing or fails, never touched by the runner's word. A fetch done
says only that: whether the seat is then `standby` or `starting` is the
current assignment's to say (`as_assigned`), so a fetch begun before a
flip to standby on the same inputs, done after it, leaves the seat
`standby`, never the start its own config would have had. A seat is
`standby` only on the inputs its config names as verified (`reported`);
`up` is a server of the seat serving the model, during a re-place the
old inputs' server, whatever is verified; and the runner's `up` or
`standby` is taken only of a server of the inputs the seat is assigned
(`fresh`), so a new word of the old server is not. The node reports the
verified inputs beside the
status (`SeatState.verified`, lib/work `inputs_key`, which the api
computes alike of the config it assigned), and the api judges a fetch
complete by it (`readied_on`, below), never by status: a seat up on a server of other
inputs while its own are fetched is no fetch done. So a seat moved to
standby on other weights, or on weights partly fetched, is `fetching`,
never `standby`, until they are all fetched, and one taken off standby
is `up` only on its new server's word. A load is kept apart from the word
that carried it (`with_sample`): a runner's word whose status is dropped
still has its load taken, and of two, the newest by its id
(`newer_load`). It keeps the last load it reported (`SeatState.load`)
through all of it, as any report does; one taken off standby is started by the
runner as any seat, so its server's start to `up` is one load, of the
model, variant and runtime its config names. `standby` is no part of
what a server serves (`serving_identity`), so a flip is a start or a stop,
never a replacement: the fetcher finds every file held and downloads
nothing. A node from before would start every seat, so the node registers
what it does beyond its endpoints (`Registration.features`, lib/work
`FEATURES`: `standby`, `training`, `adapters`, `training-on-demand` and `images`, each below), and the api keeps the features it knows with the
node (`node_state.features`; one it does not know is read past, so a node
upgraded first still registers). A seat on standby is refused `409` on a
node that has not registered `standby` (api/nodes.hl `check_standby`,
naming the node and that it needs upgrading), and one a node registered
again from before is assigned to it disabled, its view saying why
(api/fleet.hl `standby_unknown`). A managed engine's seat whose config
says `standby` is never ready for a request, whatever its node last
reported (`seat_ready`): the node stops its pulls as the assignment comes,
before it reports. Only a managed engine's seat stands by, on the node and
in the api alike (fleet.hl `seat_stands_by`, by the engine kind the node
declared): a static or openai-compatible seat whose config says `standby`
is served as any, never refused or held for it.

A managed seat's load is timed by its runner, on the node's monotonic
clock, from starting its server to the seat going `up`; fetching and
readying its files come before and are not counted (run.hl
`completed_load`). A server that ended before `up` loaded nothing, and a
pair's follower reports none, the leader's load being the model's. The node
sends its last load on every seat-state report (`SeatState.load`: `id`,
when the server was started, so each start is a new load; `model`,
`variant`, `runtime` and `load_ms`). The api records each whole load it
has not seen once, whatever assignment the report answers, since a load
names what it loaded (`seat_load`, migration 54, keyed by node, seat and
id; the memory store keeps the last 256 and dedupes by the same identity),
and reads past one it cannot read whole, logging it once. A load time is
the median of the last five loads of a model's variant under a runtime on
a node (`Store.load_time`), rounded alike by both stores: a placement's
seat's view and summary carry it as `load_ms` with how many `loads` it is
of, once one is measured (the Nodes screen's "loads in"), and an interest's
estimate reads it (below).

A dynamic placement (`PlacementCreate.kind: dynamic`) is checked as a
pinned one is (api/placements.hl `create_dynamic`): its one
node, its `models` (1 to 8, each a catalog model made from a recipe, each
at most once) and its `tenure` (900 to 86400 s, 3600 when it names none).
Each model is fitted to the node as a pinned placement's model is
(`choose_fit`, the one path both take: the runtimes that may serve it, the
operator's variant and runtime per model, `fit_recipe` and `reserve`),
beside what the node's other placements hold, and the placement is refused
`422`, naming the model, with the same reasons when one does not fit.
Either kind is judged with what its nodes hold (`judging_store`: each
node's last `Inventory`, and what a seat there is known to have fetched and
readied, `readied_on`): a variant's files a node holds take none of its
free disk (`disk_now`); its runtime's archive (or the engine archive its
image runs), fetched into the same store, counts when the node does not
hold it (`unheld_runtime`), but a container image, pulled into Docker's own
storage, counts nothing: that storage must hold the image (the trainer's
is about 7 GB unpacked), and a pull that runs out of room puts the seat
down with the node's reason (node/fetch.hl `pull_image`); a set pinned by a manifest counts its manifest
and, apart, what it lists (its `bytes`, whose files the recipe does not
name, so no report can say they are held), so a manifest held from a fetch
cut off is no set held (`unheld_bytes`); and what a variant's prepare step
makes counts (a step whose outputs are not pinned yet at what its rank
makes: half the variant's weights, its weight file, for `dsv41-tp2`; half
its Engram set, its RoPE tables at its pool's rows and a 64 MiB allowance
for its kernels (the archive's dry run compiled 1214's to about 12.3 MB),
packed and unpacked, for `dsv41-assets`, whose pinned kernels count
twice too)
unless a seat there readied the
same inputs (`readying_bytes`,
lib/work `prepared_key`, the one the node keeps them under: the step, the
runtime's image and engine, every file by its name and digest, every
output pinned, the rank, and for `dsv41-assets` the context, slots and pool
its inputs are made for, the recipe's context threaded to the judgment for
it), since the node checks its readied inputs
apart from its store and makes again what is missing. A seat counts as
having fetched and readied what its config names only when its node says
it has verified the inputs of that very config (`SeatState.verified`, kept
with the seat's state, migration 56, equal to lib/work `inputs_key` of the
config now), whatever its status: a seat `up` on the server of the config
it was re-placed from, while the new one's are fetched, says the old
inputs verified, which vouch for none of the new; a node that says nothing
verified, as one from before, vouches for nothing; and what a row says
verified counts only as its ready status would (store.hl `verified_for`,
`status_for`'s rule: a row a report of the seat's config's version, or a
later one, wrote). A judgment of
the hardware alone (the fit view, the arranger) counts every file, as
before. A node serves a model once: no model of it may be one another
placement there places, pinned or dynamic (`beside_row`, for each model a
row places, `placed_models`), and the store holds it across api instances,
which could both pass that check at once: a placement's insert claims each
model it places on each of its nodes in its transaction (`placement_claim`,
migration 56, its primary key the node and the model), a claim another
holds refuses it `409` (`claimed`, naming the holder), and its removal gives
them back. What it holds of the node's memory for models is its
largest model's footprint, one running at a time: its body's
`reserved_bytes` is that model's, so `held_by`, and through it every later
placement's fit, the fit view and the arranger, count that and nothing
more; and since each model was fitted in what the others leave, that much
is free when it is made. Every model is fetched and readied, so
`disk_together` holds them to the node's disk at once (`disk_once`): what
none of them the node holds, each file and archive once by its sha256 and
each set of readied inputs once by its key however many models need it,
against the disk it declared free less what its other placements will
still fetch and make there, the downloads under way; two models that each fit alone may not
fit together. Each model gets a seat, `<id>-<n>` in its order, config
`standby: true`, checked as any seat is (`draft_seat`, nodes.hl
`Seats.draft`), so one on a node that has not registered `standby`
(`check_standby`, `409`) refuses the placement. A placement of any kind and
its seats are then one write (`Store.insert_placement`): the row, its
claims, the seats, each node's assignment moved on once, and the changes,
made only while the set of placements (the resource `placements`) and its
nodes are at the versions read before all of this, so no other placement or
seat, on any api instance, came between the judgment and the write; one that
did has it judged again ([`api/tries.hl`](../api/tries.hl)), and one refused
leaves nothing. The nodes are told after it. Removing it is one write too
(`Store.remove_placement`), with every seat it made that is still its own,
its config naming the placement (nodes.hl `withdrawal`), so a seat of
the same id the operator made since for something else stays; a pinned placement's are removed the same way. Its body (`placement_json`) keeps its models, each with its
recipe, variant, runtime, chooser, seat, fit, cache and reservation; its
tenure; its active model (`null` until the scheduler starts one); and a
`revision`, as a pinned placement's body does: 1 as it is made, and raised
by one on every change, which the store writes only at the revision its
writer read (`revise_placement`, compared in the `UPDATE` itself, so two
api instances never both apply a change decided from one read). The
placement's `model` column is empty for a dynamic one, whose models are in
its body. The arranger treats it as the operator's: `placed_now`
marks it `dynamic`, a plan always keeps it (its memory taken, its models
beside every add on its node) and never keeps it for a want, removes it or
reuses its seats.

A request no seat may take now, for a model a dynamic placement lists, is
answered `503 model_not_loaded` rather than `no_eligible_seat`, and its
interest kept (api/interest.hl; the design's "Interest"), wherever
`admit` is left with no seat it may use (none up it may go to, after an
exhausted account has refused it, `spent_refusal`; or those up all left out
by queueing, none carrying the tools it lists or pulling its work:
`Inference.waits`): only when the placement's seat for the model, still the
placement's (its config naming the placement and the model, and serving
it, `seat_at`), would take the request once it runs (`would_take`: `allowed`, the rule
`admit` holds every seat to, its account not archived, its node not
revoked and knowing the request's endpoint, its contract the endpoint's,
and, for a request that lists tools, carrying them, `carries_tools` as
queueing judges it), and the placement does not run the model now with its
seat up. Every such placement's id is kept on the interest, sorted
(`wait_for`, as many as voice holds live placements, 256), so the row
(`interest`, spec/store.md, migration 57; the set unique by its sha256,
`placements_key`, so a long one fits the index) is one per key, model and that
list, renewed in one statement, its id and first asking kept; a request
naming account A and one naming B hold a row each. The answer's
`Retry-After` is the least of the placements' tenures over four, at least
300 s, the lease twice that from the asking; the error's `voice` names the
interest, those seconds and the estimate: from when the model's load
begins (when it was made active, if it is the active one loading; else the
active model's tenure end; else now) plus its median measured load time on
that node (`Store.load_time`), or its seat's variant read at 1 GB/s,
never before now, the earliest of the placements. The caller's `metadata`
is kept as it came. A key's request limits bound how many it leaves; none
caps them. `/v1/open-interest` asks the same ahead of need, with a weight
(1 to 10; a request's renewal keeps it), its alias resolved before the
key's limits are held, as a request's is; it names no tools, so it is
judged as a request without them. It lists a key's own a page of 100 at
a time, a keyset over (first_at, id) its `next_cursor` carries
(`Store.interest_page`), so every live one is reached, renews and
withdraws one (the owner's alone; another key's is `404`); a model no
placement lists for it is `409`. `GET /admin/v1/open-interest` lists the
first 1024 live interests (so the data plane serves it, beside the board:
no page bounds it, and a row's answer crosses a 64 KiB frame) by dynamic
placement, with each one's active model, tenure left, each model's
weighed interest and what it would run next, these summed by the store
over every live interest (`interest_scores`, an aggregate in Postgres)
and chosen by lib/work `next_of`, which the brain's scheduler takes as its
own. Reads never count a lapsed interest; the brain deletes them once a
minute.

Which model a dynamic placement runs is the brain's to decide (see "The
brain") and the api's to apply: `POST
/admin/v1/placements/{id}/schedule` (api/schedule.hl; the design's "The
scheduler") takes `{model, revision, asked_through}` with the scheduler token
and no other credential. The api checks the placement is dynamic and the
model one of its own, refuses a revision it is not at (`409`), and hands
the store one write (`Store.schedule_placement`; spec/store.md, "A dynamic
placement's schedule"): in one transaction, the placement's body updated
only at that revision (which also holds its row until the commit), the
model's seat read and locked, and the write rolled back (`409`) when it
is gone or its config no longer names this placement and this model,
every interest still live in the model that names this placement and was
recorded through `asked_through` (the `seq` of the last the brain read:
each interest takes the next as it is recorded, in commit order: the
database gives it, a trigger before every insert and every replacement of
a lapsed row taking it from a one-row counter whose lock the write holds
to its commit, so none commits below one already visible, from this
release or an older api alike; a live renewal keeps its own and takes no
lock) deleted, however many, so
demand one start answers is left to no other placement and none recorded
after the brain's read is taken in place of what it saw, a start or switch (a model not the active one) rolled back when
it deleted none (`409`, nothing changed), then the new model's seat out of
standby and the old one's back into it, while it is still this
placement's seat for its model (one of that id made since for another
is left as it is), in the database's own JSON
(`config - 'standby'`, `config || '{"standby": true}'`), the node's
assignment raised when a seat turned and each seat turned stamped with
it (`config_version`, as any seat change is: one taken out of standby is
not ready until its node reports under that assignment, `status_for`),
and the placement's and each seat's change written under the principal `scheduler` (`change.principal`, null
for the operator's). Of two placements that name one interest, the second
one's delete waits on the first's and finds the row gone. Applied, the
node is told its assignment, and the changes reach the admin event stream
as every change does. The same call with the active model keeps it for
another tenure: no interest need be named, no seat turns, and its
`active.since` and revision move on. The body keeps `active {model, since,
why}`, `why` the scheduler's reason in a line (`schedule_why`).

The scheduler token (api/scheduler.hl) is `vs-` and 64 hex digits, kept as
its sha256 (`scheduler_token`, migration 58) as a node's enrollment token
and a key are, never itself. Standalone, no one need issue it: the working
brain issues its own while its vault holds none (see "The brain", the
scheduler's credential). An operator may still issue one, and one in the
vault is presented in place of the brain's own. `POST
/admin/v1/scheduler/token` (the operator's) issues one and answers it
once; `voice-api scheduler-token
[--database URL] [--vault DIR] [--entry NAME]` issues one over the
database and writes it into vault directory `DIR` (`--vault`, else
`VOICE_SCHEDULER_VAULT`) as entry `NAME` (`scheduler-token`), a new mode
600 file renamed over the one before, printing no secret. It keeps the
token in force until the new one is in the vault: it takes the vault
entry's lock (`.<entry>.lock`, made by a hard link, so one rotation into
a vault runs at a time across processes, from reading the token in
force to publishing the new one), writes the new file beside the entry,
has the store take the new digest only while the token it read is still
the one in force (`replace_scheduler_token`, compared in the write, so
an endpoint's rotation meanwhile refuses it), and if the file cannot be
put in the entry's place puts the digest before back, only while its own
is still the one in force (`rotate_into_vault`). From reading the token
in force to publishing the new one it also holds the scheduler token's
lock, a Postgres advisory lock of its own key on a session of its own
(`SCHEDULER_TOKEN_LOCK`), which the brain takes to issue its own token
(see "The brain"), so the brain never issues one over a token the command
kept and has not yet published, which would leave the vault holding a
token the store no longer admits. The one before stops admitting at once, on every api instance, since each check of a
`vs-` bearer reads the digest kept. The exposure's principal source
(`AdminBearer`) names its holder `scheduler`, and `AdminRoles` gives it the
role `scheduler`, which the schedule row alone requires: every other admin
row is `403` for it, the event stream and the board (which admit the
operator alone) `401`, the caller plane `401`; and the operator is `403` on
the schedule row. Grafted, the habitat draws the token (hale.toml
`[dna.secrets.scheduler-token]`, readers the api and the brain), the api
compares a bearer with it on the sealed side (`Credential.matches`), and
both the endpoint and the command refuse to issue one.

A training placement (`PlacementCreate.kind: training`,
[`design/fine-tuning.md`](./design/fine-tuning.md)) has checks of
its own (`create_training`): its one node, its `models` (the bases
it allows, 0 to 8, each at most once, each naming no runtime), its trainer
(`runtime`, optional) and no `tenure` (`422` when it names one). Its
trainer is pinned first (`trainer_on`): the runtime named, which must be
one whose server serves the contract `training` (lib/work
`serves_contract`: voice's trainer, `unsloth`, alone) and reads
safetensors on the node's platform and accelerator, or else the one
`runtime_reading` picks there, as for a safetensors variant (of trainers
equally placed, the one that trains the most methods, so
`unsloth-0.2.0-cuda` over `unsloth-0.1.0-cuda`). A base it
lists is a catalog model whose own contract is `generative` (one that
answers anything else is refused, its recipe's contract notwithstanding),
whose recipe has a variant that carries a training figure
(`RecipeVariant.training`: `memory_bytes` and `max_seq_len`, measured by
hand for voice's one method, QLoRA at rank 16; api/recipes.hl
`training_body` takes it only on a safetensors variant of a generative
recipe, both fields whole numbers at least 1). It is fitted by that
figure: `trainable` hands `choose_fit` the recipe with only its variants
that carry one, each with `memory_bytes` the figure's
(`training_variants`), the trainer alone as the runtimes it may pick, and
the contract `training`; `reserve` reserves the figure and no cache, and
`footprint` adds the trainer process's 2 GiB as any seat's server's. A base
whose recipe has no such variant, one named by a variant that carries none
(`422`, naming the model and the variant), and one whose figure does not
fit are refused, naming the model; a variant that carries none is listed
in its fit as not fitting (`with_untrained`). Listing none, it judges
every catalog model that answers text, made from a published recipe, one
of whose variants carries a figure, as a listed base is judged
(`trainable_bases`, `fit_recipe`), and is refused when none fits. It holds
the largest figure among those it allows, as a dynamic placement its
largest model's. It fetches no base as it is made, so its bases' files
are not held to the disk together. Its one seat, `<id>-1` (its body's
`seat`), is made idle (`idle_training_config`): config `contract:
training`, the trainer as `runtime`, what the placement holds as
`reserved_bytes`, `standby: true`, no `model` or `variant`, and no
`serves`. A training seat serves no model (api/nodes.hl `check` refuses one
that names any, and asks any other seat for at least one), so no queue is
made for it, eligibility, `/v1/models` and a catalog model's `seats` never
count it, the brain holds it ("a training seat: it serves no requests",
brain/plan.hl `hold_of`, so it consumes no queue, its own neither), and its
concurrency is the trainer's, one (lib/concurrency). `training` is a
seat's contract alone (lib/work `contract_known`, `TRAINING`):
`ModelContract` keeps the four a catalog model and a recipe may say, and
api/enums.hl `contract_of` reads anything else as `generative`, so no
model is served as training. A node keeps a training seat on standby
whatever its config's `standby` says (lib/work `seat_trains`,
`seat_standby`): idle (`seat_idle`), it pulls the trainer's image alone
and says `standby`, "idle: a training placement's seat" (node/fetch.hl
`managed_problem` takes a training seat's config that names no variant,
node/run.hl `standby_reason`); given a job's base, it fetches and verifies
the base's weights as any seat's, starts no server, and says `standby`, "a
training placement's base", once verified, its `verified` the inputs'
key. A seat's read says whether that key, as a report of its config as it
is carried it (`verified_for`), is the one of its config now
(`SeatView.verified`, lib/work `inputs_verified`, the one judgment
`readied_on` makes too), whatever its status, and a seat's summary names a
training seat's base now (`SeatSummary.base`, none while idle). A training
seat is free for a job when its node reported it `standby` or `down` for
its config as it is (a report of an assignment older than the one that
carries its config is no word of it, whatever its status), its node up
and having acknowledged its assignment now (a node that registered again
has not, whatever it reported before, nor one with a sibling's change
pending), and assigned enabled as its node is told now (api/fleet.hl
`assigned_disabled`, the one rule `assignment_of`, `seat_unready` and it
share: a node that registered again without `training`, whatever engines
it declares, or without the managed engine a placement's seat runs on
(`engine_unknown`), makes those seats disabled, and none free on a report
from before) (api/inference.hl `training_unready`). It registers
`training` and `training-on-demand` (lib/work `FEATURES`): a node with
`training` alone, from before, refuses an idle seat. A training seat is
refused `409` on a node that has not registered both (api/nodes.hl
`check_training`, after `check_standby`; "node N predates training on
demand: upgrade its node") and assigned disabled to one that went back to
a release from before (api/fleet.hl `training_unknown`; with `training`
alone, `on_demand_unknown`, only once it is idle: a seat that names a
base, and a run under way there, the node runs as it always did, so the
run goes on to its end, its checkpoints kept, and api/training.hl
`place_unready` gives the seat no other). A training placement claims no model
(store `placement_claims` reads its body's `kind`): it serves none of its
bases, so `beside_row` finds no clash with it, either way, and a placement
that serves one of its bases on its node is placed beside it, its memory
counted as any placement's (`held_by`). Its body keeps the bases it lists
as a dynamic one keeps its models, each naming its one seat and its
trainer, beside its own `seat` and `runtime`, with no tenure or active
model, and its `revision`; the suggestions read no model it serves
(`serving_lines`); the downloads list the variants of the bases it lists
as its own (`placed_models`); another placement's disk counts what its
seat fetches now, the base its config names (`disk_together`); and a
runtime it pins (its trainer, whatever bases it lists) or a catalog model
it uses is not removed under it. The arranger marks it `dynamic` and
`training`: a plan keeps it, its memory taken, and places beside it a
model it trains (arranger.hl `beside_placed`). Removing it removes its
seat. Store migration 62 converts one made before, with a seat per base,
to one seat: the one that carries a run, else its first base's.

An image request (a grant with `endpoint: image`, its body an `ImageBody`:
a prompt, `n` images, `WxH`, a seed, PNG) is served by an
openai-compatible seat whose upstream draws images, or a managed seat
whose server is `sd-server` (stable-diffusion.cpp's, on loopback, asked
with the seat's key); any other seat fails it "this seat serves no image
model", and an `sd-server` seat fails every other request "this seat
serves only an image model's requests", so the coordinator moves on
([`node/compat.hl`](../node/compat.hl) `image_dispatch`, after
`decision_dispatch` in the chain). The slot steps the run (`EngineRun`,
the media runs' one locus, an image request's or a transcription's) as it
relays a chat upstream (`relay_run`): one call per image, `POST
<base_url>/images/generations` with `model` (the grant's `engine_model`
when the seat has its own name for the model, else its `model`, never the
seat's default: a hosted upstream serving many models draws with the one
voice attributes the image to), `n: 1` and
the seed `seed + i` for the i-th when the request gave one; sd-server's
OpenAI route reads no `seed` of its own, so a managed sd-server seat is
given it in the prompt as `<sd_cpp_extra_args>{"seed":…}</sd_cpp_extra_args>`,
which the server reads and strips before drawing, and any other upstream
as the field. The server answers only once the image is drawn, so each
call is a deferred `BodyReader` driven a window at a time (as the chat
relay's is), bounded whole at `IMAGE_CALL_MS` (ten minutes): between
windows the slot services a cancel (one seen mid-draw drops the call, one
seen between images begins no more) and tells the api the engine is at
work (`alive`, at most once a second). As each call answers, its
`data[0].b64_json` becomes one `image.answer` event (`index`, `created`,
`format`, the image), published at once, so the first image leaves while
the second is drawn; the event is laid down in a byte buffer rather than
concatenated, since an image is megabytes of base64, and refused if not
base64 or if, framed as the slot publishes it (`event_message`, the one
shape every publisher uses, with the request's id), it is over the
broker's message limit (`max_payload`, as the NATS client learned it from
the server). An image counts only once its event went: one the broker
refused all the same ends the run, saying why. An upstream that fails
before the first image fails the run with its own error; one that fails
after it leaves the run `incomplete`, the images published so far and the
result's `usage.images` their count (`served` carries `n`). No engine
prices an image, so the result carries no cost. A managed seat reports
the catalog model its placement names, not the server's own name for its
weights (`sd-cpp-local`).

A transcription (a grant with `endpoint: transcription`, its body a
`TranscriptionBody`: the audio base64 under `file.data`, its container
`format` and `name`, and a language, prompt and temperature when the
caller gave them) is served by an openai-compatible seat whose upstream
transcribes, or a managed seat whose server is vLLM placed for a
transcription model (its config's `contract`; vLLM serves text too, so a
vLLM seat whose config says no contract, or `generative`, fails it "this
seat serves no transcription model", as any other seat does, and the
coordinator moves on; [`node/compat.hl`](../node/compat.hl)
`transcription_dispatch`, after `image_dispatch` in the chain). The node
decodes the audio (a request whose audio is not base64 fails before any
call) and posts it to `<base_url>/audio/transcriptions` as
`multipart/form-data` laid down in a byte buffer, since the audio is
megabytes and holds bytes no string does: the `model` part (the model the
grant selected: `engine_model` when the seat has its own name for it,
else `model`, never the seat's default), `language`, `prompt` and
`temperature` when
given, `response_format` always `verbose_json` (the caller's own format is
the api's business, which shapes `json`, `text`, `srt` and `vtt` from the
one answer), and last the `file` part with the caller's file name and the
media type its format maps to (`mp3`, `mpga` and `mpeg` to `audio/mpeg`,
`m4a` and `mp4` to `audio/mp4`, `wav`, `flac`, `ogg` and `webm` to
`audio/<format>`). The call is the same `EngineRun` an image's is, with
one call in all: a deferred `BodyReader` driven a window at a time,
bounded whole at `TRANSCRIPTION_CALL_MS` (ten minutes), the slot telling
the api the engine is at work between windows (`alive`) and dropping the
call on a cancel. The engine's `verbose_json` object (`text`, `language`,
`duration`, `segments`) becomes the run's one `transcription.answer` event,
on one line whatever the upstream's layout, judged framed against the
broker's message limit as an image's is (a long recording's `verbose_json`
is large too) and published as soon as it is read, and its `duration` in
seconds, rounded up to milliseconds, the result's `usage.audio_ms` (0 when
the engine gives none, and the api estimates it), counted only once the
event went. An upstream that refuses or cannot be reached, or answers
something that is not a transcription, fails the run with its own error,
as does an event the broker refused; a run cancelled before the answer
went out is `incomplete`. No engine prices audio, so the result carries no
cost.

The node's calls to the api's node plane run on a thread of their own
(`Plane`), apart from the NATS session (`Session`): a heartbeat that
waits on the api blocks only that thread, and the session keeps pulling,
claiming and relaying meanwhile. The static engine's `fail_after_ms` makes a
seat fail every request after that long, for drills.

Datasets reach a node through the sources its capabilities file names
([`node/sources.hl`](../node/sources.hl); `node.yaml`, "The capabilities
file"), each a name and a kind; the node declares the two with its
capabilities (`Capabilities.sources`) and keeps the rest (a path, later a
credential) to itself. The one kind read now is `inbox`, a directory
(`<data>/inbox` unless the file names an absolute path, never inside
`blobs/`, on any filesystem) that the node makes when it is missing,
0700; `git` and `s3` are reserved and refused at start, as any other kind
is.
`Inbox` ([`node/inbox.hl`](../node/inbox.hl), a thread of its own) looks
at each inbox every 10 s. Each look lists an inbox (its first
`INBOX_LIST_MAX`, 16384, directory entries, in the directory's order; a
warning is logged when one holds more) and describes the names ending
`.jsonl` and not beginning with `.` by `stat`, 256 a call, so it knows
which are eligible: a regular file, no other name linked to it, at most
4 GiB. It considers at most 512 eligible files across all its inboxes
(`INBOX_FILES_MAX`: the first in the sources' order, and by name within
each; every one of them it can report, as `Inventory.inbox` holds 512, and
any more eligible files are counted as `inbox.overflow` in
`/node/v1/status`, with a warning logged when the count changes, and wait
for room). A link, a directory or another entry takes no place and is
never counted, so no number of them hides a dataset. Of the files
considered it judges 64 an inbox a look, the next 64 each time and round
to the start, so an inbox of more is seen whole across looks; what a look saw of a file is kept until the file is looked at again
or is gone, so its stillness is judged, and a candidate reported, across
the turns. One `stat` describes a look's files, never following a link
(GNU's `-c` or BSD's `-f` spelling, by `uname`): a link, a directory and a
file with another hard link are passed over, and a file is known by its
inode, device, size, mtime and ctime. A file the same as the look before
saw it is hashed (`std::crypto::sha256_file`, 1 MiB reads, never the whole
file in memory), its digest kept with that identity so it is hashed once
and any change, another file renamed over it at the same size and mtime
among them, is hashed afresh; stat'd again and still the same, it is
reported as a candidate: the inbox tells the plane its candidates
(`InboxSeen`, `<sha256> <bytes>` a line, by digest, each once, at most
512) whenever they change, and the plane sends them with the store
(`Inventory.inbox`), which the api keeps beside it (`node_inventory.inbox`,
migration 59). The file stays where it is: a plain scp that paused through
a look holds still as a whole file does, so holding still never makes a
file a dataset. The node takes a file only when its assignment names the
digest (`Assignment.adopt`, the session hands the list to the inbox as
`AdoptWanted`, and the inbox looks at once): the file is copied to
`blobs/<sha256>.inbox.<source>`, a name the inventory never reports and
each source's own, so two sources offering one digest never share a copy (`cp
--reflink=auto` on Linux; `cp -c`, clonefile(2), on macOS, then a plain
`cp` when the clone is refused; a clone shares the file's blocks, so an
inbox on a cloning filesystem such as APFS, btrfs or XFS costs its bytes
once, and one elsewhere twice while the original stays), the copy hashed,
and renamed to `blobs/<sha256>` and made read-only (`chmod a-w`) only when
it matches; then the inbox publishes `BlobKept`, the fetcher's own event,
and the plane sends the inventory again, the copy one of its `blobs`. A
copy that does not match is removed and the file hashed afresh. Copied,
never moved or linked: a paused writer holds the file open, and a rename
would carry its descriptor into the store (B is A's lines and one more: a
plain scp of B paused after A's lines hashes as A, and once moved its last
line would land in the blob named for A), as a hard link would let a
second upload under the same name rewrite the blob. The node never removes
a file from an inbox: it cannot know a sender is done, and a name it
checked could be another file by the time it unlinked it. A file taken,
or whose digest the store held already, is an original (`inbox.json`'s
`originals`: name, digest, identity, when): its digest is in the store,
and whether its sender has finished writing it is the sender's to know
(the original of a paused upload of B is listed as taken for A while B is
still being written). While it stays as it was taken it is no candidate;
once it changes it is a new file, and once its sender removes it, it is
forgotten. A file over 4 GiB, or one linked elsewhere, stays, and is
logged once. `inbox.json`, written beside and renamed over, holds the
files waiting, each with its digest, the originals, and the newest 16
adoptions (source, name, digest, size, when, `kept`, `held` or
`changed`), which `/node/v1/status` serves as `inbox`. A coordinator from
before refuses an inventory with `inbox` (`400`): the plane reports the
store alone to it until it registers again. The node never reads a
dataset's lines here: they are judged before a run trains on them.

A training seat's run ([`node/train.hl`](../node/train.hl); `Trainer`, a
thread of its own) is a fine-tuning job's, in the seat's config
(`ManagedConfig.run`), written there with the job's base, which the
session hands the trainer with each assignment (`TrainAssigned`); the
runner hands it a training seat once the fetcher has verified the seat's
inputs (`TrainReady`, the inputs' key: the base the run came with, fetched
then unless the store held it), and starts no server for it. A run's stage
starts once its seat's inputs are verified, so a run waits for its base's
fetch; a run in a config that names no base (an idle seat's) fails at once,
its trainer never started. Then the base is laid out in `models/<seat>` as links into the store
(as a server's weights are), at `validate` each dataset's blob hashed
against its digest, voice's config for the trainer written into the run's
directory (`train/<id>/voice-config.json`: version 1, the base, the
datasets in the store, the run's directory and its `adapter/`, the
variant's sequence length, the job's hyperparameters and seed), and the
trainer started: voice's image by digest, under `--network none`, as the
node's own account, the base and the store read-only, the run's directory
its one writable mount, the GPUs at `train` alone (`--validate` needs
none), named for the node and run and labelled with the node, so a node
that restarts stops it as it stops any server it left (`stop_left`). A
shell in the background runs it and writes the container's exact id
(`--cidfile`), its pid and its exit code into files of the launch's own
(`cid.<mark>`, `child.<mark>`, `exit.<mark>`): a stop names that container
alone (`docker stop`, then `docker rm -f`), and a launch from before is
never read as this one's. Its exit code ends the stage: 0 at `validate`
reports the count (`validation.json`), 0 at `train` keeps the adapter's two
files in the store by their digests, read-only, as an adopted file is
(inbox.hl `adopt_file`), tells the plane the store changed (`BlobKept`)
and reports them; 1 to 4, the trainer's refusals, report `failed` with the
error its last event said; any other (a crash, or the node killed as it
stopped) starts it again after 15 s, resuming from its last whole
checkpoint, up to three times in a row. Each stage's end is kept in the
run's directory (`voice-state.json`, written beside and renamed), so a node
that restarted reports it again rather than running it again, and one that
restarted mid-stage runs it again on the same config, which the trainer
resumes. The trainer reports each run through the plane
(`PUT /node/v1/runs/{id}`, `RunReported`): at each change of state, at most
every 10 s between, with the progress lines (`progress.jsonl`, whole lines
alone) from the line the coordinator last said it expects
(`RunAck.next_line`, `RunAcked`), at most 200 a report, and again a second
after one that left lines behind. A stage's end is sent only with the page
that reaches the run's last line, with how many it wrote (`line_count`):
the pages before it go as `running`, each once the one before was taken. A run that leaves the assignment, or that
the coordinator no longer holds, has its trainer stopped; one that left
the assignment has its directory removed, the adapter it trained kept in
the store.

```sh
hale build node
node/node --id laptop --api http://127.0.0.1:8080 --token-vault node-laptop-enrollment --data node-data --capabilities deploy/node/capabilities.json --port 8081
hale test node
```

The enrollment token comes from the vault entry `--token-vault` (or
`VOICE_ENROLLMENT_TOKEN_VAULT`) names, read through `std::secret` and
revealed only into the request it authorizes, which is how a grafted node
is handed it. `--token vn-...` and `VOICE_ENROLLMENT_TOKEN` still work
standalone, and the node warns that the token is in the open. A database
URL with its password in it warns the same way; `?vault=ENTRY` in its
place names the password's vault entry.

[`scripts/e2e.sh`](../scripts/e2e.sh) runs the whole path on one machine:
NATS (in a container of its own, or the one `NATS_URL` names), Postgres
(`DATABASE_URL`, required, since the brain keeps the work stream), the api,
the brain and a node, the node created and its seat configured through the
admin plane, a response and a chat completion queued, pulled, served and
validated against the spec, a local pause that takes the seat out of
service, a seat change that reaches the node over NATS, a body just under
12 MiB served with the api grown by under six bodies and a half (seven
streamed), and a standby brain taking over. CI runs it (`end to end`).

## Running the process model

[`compose.yaml`](../compose.yaml) runs voice's process model: Postgres, NATS,
the api and the brain, each its own process, from one image built with
hale's released toolchain ([`Dockerfile`](../Dockerfile)). It runs no node:
each is added on purpose and runs natively on its host, this machine
included (docs/adding-a-node.md).

```sh
docker compose up --build
curl localhost:8080/healthz        # the api; see "The api" for a key
```

The api hands a node the NATS address in `--node-nats` (`NatsLink.place`),
not the one it dials itself. In Compose it is `127.0.0.1`, where NATS is
published, for a node on the same machine; for a node on another machine, set `VOICE_NODE_HOST` to
the name that machine reaches this host by and `VOICE_NATS_BIND=0.0.0.0` to
publish NATS beyond loopback (`VOICE_NATS_PORT` publishes it on, and advertises, a host port other than 4222).

A node serves once it exists on the api and is started with its token
(docs/adding-a-node.md). The `migrate` service brings the schema up to date before the
api and the brain start, and the api keeps its configuration in Postgres,
so it survives a restart of the api. Postgres, NATS, the api and the brain
are restarted when they stop (`restart: unless-stopped`); `migrate` is
not, and a restart does not wait on it again, since the schema it brought
up stands. The brain writes node liveness and the board to Postgres every
second, keeps the work stream on NATS, and schedules dynamic placements
through the api (`--api http://api:8080`, with the scheduler token it
issues itself, or one an operator wrote into the `scheduler-vault`
volume, which it mounts read-only).

## The brain

[`brain/`](../brain/) is its own program, and only one works at a time: it
holds a Postgres advisory lock, and a second brain stands by, trying the
lock every second, and takes over when the first one's session ends: its
connection drops, its host stops answering TCP keepalives (about 11 s), or
it says nothing for 10 s, as a stopped process does (`idle_session_timeout`,
so voice needs Postgres 14 or newer; the brain says so and stops on an
older one). Its keeper of the work stream runs on a thread of its own, so
an address that never answers costs the tick nothing.
Each second the one that works:

- reclaims what dead api instances held (an instance whose heartbeat is
  three intervals old, checked again inside its transaction): their
  requests in flight are settled as `abandoned`, their reservations
  released, and the instance is marked reclaimed (spec/store.md,
  "Reclaim"); an instance whose reclaim fails is left for the next tick;
- once a minute, deletes the interests whose lease has lapsed (spec/store.md,
  migration 57; `sweep_interests`): every read of them leaves the lapsed
  out, so this only keeps the table to the live ones, and a sweep that
  fails is said and left for the next;
- given the api's address (`--api`), schedules each dynamic placement
  ([`brain/schedule.hl`](../brain/schedule.hl); the design's "The
  scheduler"): it reads every dynamic placement (its models, its active
  model since when, its tenure, its revision) and the live interest
  summed by model for each placement whose tenure is not running, every
  interest counted, as the policy page sums it (store
  `DYNAMIC_PLACEMENTS`, `PLACEMENT_SCORES`, at the store's clock, at most
  eight rows a read), and decides each placement, at most one decision
  applied to it every 30 s (`due`): idle with interest, it starts the
  model most asked for (lib/work `next_of`);
  with a tenure running, nothing, whatever is asked; at the tenure's end,
  a switch to a model asked for more, else the active model kept for
  another tenure answering what asks for it, else, nothing asked, it is
  left running (`decide`). A decision that acts names the last interest
  in its model it read (`asked_through`, `PLACEMENT_SCORES`'s `through`,
  their highest `seq`), so the api answers all the demand it saw, and
  none recorded since, and lists none, and is one call to the schedule endpoint, one a tick, through
  [`lib/scheduler_client`](../lib/scheduler_client/scheduler_client.hl),
  which presents the scheduler token as the request's bearer: the
  brain's own code holds no secret (lib/law `brain_holds_no_secret`; the
  library is one of the law's `drivers`, docs/constitution.md). The call
  is bounded at 3 s, well inside the 10 s Postgres waits on the brain's
  silent session. A `409` (the placement changed, or its interests went)
  is said, once while it repeats, and the placement decided again at the
  next tick from what is there then; so is an api that does not answer,
  and it, a vault without the token, or another refusal is said once
  while it lasts.

  **The scheduler's credential.** The token presented is the vault's when
  it holds one (the brain's `HALE_VAULT_DIR`, entry `--scheduler-token`,
  else the habitat's `HALE_SECRET_SCHEDULER_TOKEN`, else
  `scheduler-token`), read fresh for each call and revealed in the
  library alone. The entry is read at each pass and before each call,
  never once at the start, so one filled or staged in place while the
  brain runs is presented from its next pass (after a `401` too), with no
  restart. Grafted, the habitat draws it there, only the habitat's token
  authenticates the scheduler (the api never takes the store's row), and
  the brain issues none: while the habitat's entry is empty, dynamic
  placements wait, said once, and the brain presents the token from the
  pass after the habitat fills it. (A habitat that grafted voice before
  the secret was declared drew it only from hale #2465, in hale v0.45.x,
  which draws a newly declared secret on an organism's upgrade.)
  Standalone with the vault holding none, as on every install and
  upgrade unless an operator put one there, the brain issues its own, so
  no step is needed for dynamic placements to run: at the first pass of
  each term it works (each time it takes the lock), the library mints a
  token (`vs-` and 64 hex digits from the kernel's randomness) and keeps
  its sha256 in `scheduler_token` in place of the one in force, exactly
  as the api keeps one it issues, with the change written under the
  principal `scheduler` (`create`, or `rotate`, `{"issued_at": …}`), in
  one statement on the brain's own session that writes only while that
  session holds the brain's lock (`ISSUE`, the same `pg_locks` test as the
  keeper's fence): a standby, or a brain whose session ended, issues
  nothing and so never revokes the working brain's token. The token is
  held in memory alone, in a sealed locus (`OwnToken`) whose own methods
  alone read it, and is written nowhere but as its digest; the one
  before, whoever held it (a brain before a restart, an operator's), is
  refused from then on every api instance. When the api refuses the
  brain's own (`401`: an operator issued another since), it is let go and
  another issued before the next call, at most one a minute after the
  last (`ISSUE_EVERY_S`), so an api that refuses each one at once is not
  handed one a tick. Losing the lock lets it go, and the next term issues
  another. An operator who wants the token in hand instead runs `docker
  compose exec api voice-api scheduler-token`, which writes one into
  compose's `scheduler-vault` volume (mounted read-only as the brain's
  vault); the brain presents that one from its next call, and issues none
  while it is there (once it is removed, the brain issues its own again
  within a minute). A token from `POST /admin/v1/scheduler/token` serves only once
  written there: else the brain's next call is refused and it issues
  itself another, which revokes the endpoint's. The brain issues its own
  in a transaction that first tries the scheduler token's lock
  (`TOKEN_LOCK`, never waited on), which `voice-api scheduler-token` holds
  from keeping its token to publishing it, and reads the vault again under
  it: while a rotation holds it the brain issues nothing that pass, and it
  never issues over a token published meanwhile, so a rotation at once
  with a brain's first pass leaves the published token in force.
  Standalone, the store is the only authority: a vault the brain cannot
  read (missing, unreadable or denied alike: hale's vault answers empty
  bytes for each) is a vault holding none, so the brain issues its own and
  the api takes it, which is the standalone path as designed; grafted, an
  unreadable vault moves nothing, since only the habitat's token is taken.
  The brain says which token it presents, the vault's, the habitat's or
  its own, once each time that changes;
- fails each fine-tuning job whose run no api instance saw end
  ([`brain/runs.hl`](../brain/runs.hl)): a job with a run whose seat no
  longer carries it, or whose node was revoked, fails (`run_lost`), with
  its event and its usage (charged nothing), and a revoked node's seat
  loses the run, its assignment moved on; one statement, so an api ending
  the same job at once ends it or finds it ended;
- in one transaction, writes each node's `up` or `down` from its heartbeat
  and the board (`board`, spec/store.md, "The board"; internal.yaml
  `Board`), its version from Postgres's clock and never below the one
  before it, after a savepoint, so a failure of the board's own is rolled
  back to it, said once, and costs liveness nothing;
- keeps queue routing's work stream and its consumers
  ([`brain/work.hl`](../brain/work.hl);
  [`docs/design/queue-routing.md`](design/queue-routing.md), "The stream"
  and "Consumers"), which the api queues requests on and the nodes pull
  from. It reads
  the seats configured to serve (enabled, on a node not revoked, a pair's
  leader and not its follower; whether they are up never counts) and the
  queues they make: per catalog model they serve, data class and need
  (`any`, and `tools` for a seat that carries tools), in the `m` shape for
  a model under one provider account and the `p` shape, one queue per
  account, under several; and each seat's own. It hands them to its keeper,
  on a thread of its own with a NATS connection of its own, which makes
  sure of the stream (`VOICE_WORK`, or `VOICE_WORK_` and 12 hex digits of
  the root's sha256 grafted; internal.yaml `WorkStream`): its settings
  brought up to date where NATS changes them in place, the stream deleted
  and made again where it cannot (err_code 10052), and, whenever the keeper
  created the stream, its incarnation (its creation time in ms) told on
  `voice.queues.reset`. Then one durable pull consumer per queue
  (`WorkConsumer`), each a JetStream request, every tick. A consumer of
  voice's (`w_`) that no queue the seats make is any longer is deleted
  once it is empty (nothing waiting, nothing pulled and not acked) and has
  been no queue's for the longest wait (10 minutes; the keeper lists the
  stream's consumers each pass), and one holding a ticket waits until it
  drains. **Fencing**: before it deletes a consumer, or deletes the stream
  to make it again, the keeper asks Postgres, on a connection of its own,
  whether the session of the brain that handed it the work (its pid and
  start, read when it took the lock) still holds the brain's lock; a brain
  that lost the lock with a pass in hand (stopped, its session ended, a
  standby working) deletes nothing, since either loses the tickets the
  working brain keeps. Creating stays idempotent. NATS or JetStream not
  answering is said once and tried again next tick; the table and the
  board are written meanwhile. A standby keeps nothing;
- plans which queues each seat consumes, in what order
  ([`brain/plan.hl`](../brain/plan.hl); the design's "The brain: from table
  writer to controller"), and writes it on the board. Each seat is judged
  (`hold_of`), and one that may not serve now is **held**, with why (disabled, its node not up or draining or behind its
  assignment, the seat not `up`, a local control, its account inactive or
  exhausted until a reset, a pair's follower, or a leader whose follower is
  down). Any other consumes its own queue first, then its partitions in
  configuration's order; a seat serving several models orders them by
  **pressure**, each queue's oldest ticket's age over its model's recent
  service time (the ledger's last minute, read seat by seat through its
  index by served seat, `SERVICE_READ`; 1 s for a model with none). The
  order changes only when the queue it would move ahead has had at least
  twice the pressure of the one in its place for three ticks in a row, so
  small changes never flap it, and it goes back to configuration's order
  the same way once its queues drain. Each new order is said once, with
  why. The board holds each model's shape, each queue's reading (its
  depth, `num_pending` from its consumer's info, its oldest ticket's age
  from the stream's first message on its subject, standing pulls, ack
  pending, its model's service time, the seats consuming it) and each
  seat's plan, concurrency, in flight and conversations held. The keeper
  publishes each node's part, a `ConsumePlan` (protocol.yaml), on
  `voice.node.<node>.consume` with the board's version when it changed,
  and as it was every 30 s, saying once each seat it holds or lets go; then
  it reads every queue's consumer and hands the readings back for the next
  tick's board. Readings are a tick behind, so a backlog moves a seat's
  order on the third or fourth tick after it builds. **A model changing
  shape** (a seat added under a second provider account, or the last one
  under the others removed) is sequenced on the board (`BoardModel`): the
  brain prepares the change (`next`), so the keeper makes the new shape's
  consumers and the plans name the new queues beside the old (in the `m`
  shape only its one account's seats consume it); once the keeper has read
  every new queue in a pass after that board, the board flips (`shape`),
  the old one kept as `previous` and consumed after the new until the
  longest wait has passed and its queues read empty; then it is let go, and
  its consumers deleted as above. Each flip and let-go is said once. A
  seat's order is kept by model, class and need, so a change of shape keeps
  its place. With the brain down,
  nodes pull on the last plan they were given, and a node with none on its
  own eligibility.

`GET /admin/v1/queues` reads the board from Postgres, with its age by the
store's clock, and so does the api on each request, for a model's shape
and the expected waits (see "A request, end to end"). Each api instance
heartbeats its row in `api_instance` when it has a database.

The store, its rows and its migrations are the seed
[`store/`](../store/), which the api and the brain both import.

```sh
hale build brain
brain/brain --database postgres://voice:voice@127.0.0.1:5432/voice --nats nats://127.0.0.1:4222 --api http://127.0.0.1:8080
hale test brain     # VOICE_TEST_DATABASE_URL=... for the Postgres half,
                    # VOICE_TEST_NATS_URL=... (JetStream) for the work stream
```

## The admin UI

[`ui/`](../ui/) holds voice's own admin UI, one application for all of
voice, served by the api from its own origin: its screens, in layers, are
the README's "The admin UI" (ui/apps/admin/src/nav.ts). The backend is
Hale; the UI is not, because Hale's front-end story is not far enough
along to build on. So **the api is the trust boundary**: the compiler's
claims about the system graph stop at the api's edge, the UI is an
untrusted client like any other, and every rule is enforced by the api.
The seam and the stack are in [`ui/README.md`](../ui/README.md). Its types
are generated from `openapi.yaml`, and it follows changes through the admin event stream
(`GET /admin/v1/events`). The Datasets screen, in the Models layer, lists
every project's datasets (`GET /admin/v1/datasets`): name, project,
format, digest, size, status, the nodes that hold each and the nodes whose
inbox has it. A training placement's inspector lists its bases (or any
trainable base) and its trainer, and the placement reads ready while its
one seat stands by, idle or keeping its last run's base, and starting
while its node fetches the trainer or a job's base, how far.
Queue routing's board has a screen of its own in the Models layer, Queues
(`GET /admin/v1/queues`): each model's partitions with their tickets
waiting and their oldest's age, and each seat's plan beside how its node
says it pulls (`SeatSummary.pull`) and its prefill rate; the live view
draws each model's backlog as a badge on the model and marks a held seat.
A dynamic placement's schedule is on the Placements screen
([`design/dynamic-placement.md`](./design/dynamic-placement.md), "The
UI"), all of it from one read of `GET /admin/v1/open-interest`, so the
model it runs, its tenure and the next choice never come from two reads:
its row says the model it runs, or idle, and how many callers wait for
its models; opened, its inspector counts its tenure down from the read's
`tenure_left` on the browser's monotonic clock (not from `active_since`
against the browser's clock, which may be off), beside why the scheduler
chose the model (its decision that made it active then) and what it would
do now (`InterestSchedule.next`, said as start, switch at the tenure's
end, keep for another tenure, or leave running with nothing asked for,
and said late once a decision has been due past a minute and a half: due
from when both demand is waiting, its oldest listed interest first asked,
and, for a model running, its tenure is over, on the api's clock where the
read gives it (a tenure running in it; the api's responses carry no
`Date`), else for as long as the page's successful reads have shown it
due, an unbroken run of them on the monotonic clock, so a page opened on
demand already old says so only after 90 s of its own; an api time is
never read off the browser's clock; a read that fails shows the schedule
as last known, at its time, says nothing late while the state now is
unknown, and the run starts again at the next successful read); and the
canvas lists each model's queue most weighed
first, the interests waiting longest first, and the scheduler's recent
decisions, read off the changes it wrote under the principal `scheduler`
(start, switch or keep, from the placement's `active` before and after).
Interest is not on the admin events, and its weight grows as it waits, so
the read is made every 10 s while a dynamic placement is listed, and
again on any placement's change
(ui/apps/admin/src/screens/dynamic-schedule.ts).
Fine-tuning has a screen of its own in the Models layer
(`GET /admin/v1/fine-tuning/jobs`): every project's jobs, each saying what
it is doing now (what it waits for, its tokens trained, what it trained or
why it failed), and a job's inspector its events and its loss by step; a
training placement's inspector names the base its seat holds now
(`SeatSummary.base`: the run's, or the last run's kept; idle, none) and how
far its node has fetched it, its run and the jobs waiting for it, the
oldest first. Its form names the bases it allows, or none for any trainable
base, and, if the operator chooses, its trainer.

## The contract

| Document | What it specifies | Served by | Consumed by | Over |
|---|---|---|---|---|
| [`openapi.yaml`](../spec/openapi.yaml) | The coordinator: the caller plane (`/v1`), the admin plane (`/admin/v1`) and the node plane. | `api` | callers, `ui`, `node` | HTTP |
| [`node.yaml`](../spec/node.yaml) | A node's own admin API (`/node/v1`), where its seats are configured. | `node` | the machine's operator | HTTP |
| [`protocol.yaml`](../spec/protocol.yaml) | The connection between a node and the coordinator (AsyncAPI). | `node` | `api` | NATS |
| [`spec/vendor/open-responses/`](../spec/vendor/open-responses/) | The [Open Responses](https://www.openresponses.org/specification) standard, `2026-04-24`, which the caller plane is; amended in one place, its `ReasoningEffortEnum` widened to the seven levels OpenAI's reference names (`minimal` and `max` added), until upstream carries them (`spec/validate/amended.mjs` checks it). | | [`openapi.yaml`](../spec/openapi.yaml), [`protocol.yaml`](../spec/protocol.yaml) | |
| [`spec/store.md`](../spec/store.md) | Postgres: the tables and the transactions, the state laws as SQL. | `postgres` | `api`, `brain` | SQL |
| [`spec/internal.yaml`](../spec/internal.yaml) | Voice's own NATS subjects and the board: the work stream, its consumers, and a stream made again. | `brain` | `api` | NATS |

The code conforms to these documents, not the other way round. The last
three columns are where the processes meet: the process that serves the
contract, the ones that consume it (a name in code is a process or a seed of
this repository, a link another contract, plain words a party outside it),
and what it travels over. A tool reads the table as it is written.

## The pieces

```
     callers                                operator, UI
        |                               +-------------------+
        | /v1                           | /admin/v1         | /node/v1
        v                               v                   |
  +----------------- api (x N), exposed ----------------+   |
  |  gateway -> admission -> ticket -> grant -> relay    |   |
  |                                                     |   |
  |  settle, ledger        node plane: register, reports|   |
  +-----------------------------------------------------+   |
          |                     |           ^               |
          | SQL                 |           | HTTP, from    |
          v                     |           | the node      |
  +--------- Postgres --------+ |           |               v
  |  configuration            | | +---------+ node (x N) ---+-----+
  |  board, counters          | | |  session -> seats -> engines  |
  |  ledger                   | | |  capabilities, local          |
  +---------------------------+ | +-------------------------------+
          ^                     |                 |
          | SQL                 |                 |
  +------- brain (x 1) -------+ |                 |
  |  reads state, writes the  | |                 |
  |  board, keeps the queues, | |                 |
  |  schedules (via the api)  | |                 |
  +---------------------------+ |                 |
          |                     |                 |
          v                     v                 ^
  ======== nats, private network ===================================
  tickets into the work queues (JetStream), pulled by the seats;
  each claim, its grant, the events and the result on the ticket's
  reply subject; assign, plans and cancel on each node's own subject
```

- **The api** is the endpoint, and the only exposed process. Every
  instance serves the caller plane, the admin plane and the node plane,
  admits and routes requests, and settles them. Instances hold no state of
  their own beyond their open caller connections, so they scale out behind
  a load balancer and restart one at a
  time.
- **The brain** keeps the work queues and plans them. It reads what the api
  instances write (seat states, heartbeats, quota windows, configuration)
  and decides which queues each seat consumes, in what order, and which it
  holds, and which model each dynamic placement runs. There is exactly
  one, it is not on the request path, and it talks to Postgres, NATS (the
  work stream it keeps on JetStream, and each node's plan) and, to apply a
  schedule, the api's schedule row with the scheduler token.
- **A node** runs on each machine that has engines, on the private network.
  It offers the engines its operator listed on the machine, runs the seats
  the coordinator assigns it within them, registers and reports over the
  api's node plane, and pulls its seats' requests over NATS. Any
  program that speaks [`protocol.yaml`](../spec/protocol.yaml) and the node plane
  can be a node; voice ships its own.
- **Postgres** is the shared state: configuration, the board, counters and
  the ledger. Nodes have no database.
- **NATS** carries messages between processes on the private network:
  tickets into the work queues, which JetStream holds until a seat pulls
  them (a ticket names a request; its content never enters the stream),
  each claim and its grant, each request's events and result back to the
  instance that asked, and assignments, plans and cancels to nodes. It
  carries no state but the tickets waiting.

What the specs call the **coordinator** is the api and the brain together;
callers and nodes cannot tell how many api instances stand behind the
address.

**The MVP runs the real process model:** one api instance, one brain, one
node, Postgres and NATS, as five processes. The brain shares state with the
api only through Postgres, and the process boundary enforces it. Scaling out
later adds api instances and nothing else: the paths between instances are
already exercised by the one. See [In Hale](#in-hale).

### Nouns

- **Model:** a catalog entry: an id callers name, its context, output
  ceiling and price. Configured on the coordinator.
- **Account:** what pays and what has limits: a subscription, a metered API
  key, or nothing for a local engine. Configured on the coordinator. Voice
  never holds the credential.
- **Node:** one machine running voice's node software. Created on the
  coordinator, which issues its enrollment token.
- **Engine:** what a node offers: a kind (`static`, `openai-compatible`,
  `managed`) with what it runs against, an upstream and its key for one.
  Listed by the node's operator in a capabilities file on the machine,
  with the node's hard limits, because only the machine holds the key.
  Two upstreams of one kind are two engines.
- **Seat:** one of a node's engines, spending one account, serving some
  models. Configured on the coordinator and sent to the node as its
  assignment; the node refuses a seat outside what it offers. Several seats
  may spend one account and share its limits.
- **Project and key:** who is asking. Every request belongs to one project
  and one key, and keys name the accounts they may spend.

Nothing is discovered. A node offers exactly the engines listed on it and
runs exactly the seats assigned to it, and the coordinator admits only nodes
it issued a token to. A node's operator can pause it or a seat on the
machine; local controls only restrict.

**One admin UI.** The api serves the admin UI from its own origin, and every
node is administered through it: seats, limits and state live on the
coordinator. A node's own API is only for the machine it runs on, and for
when it cannot reach the coordinator.

## A request, end to end

1. **Admit.** The api reads the key and finds its project. It checks that
   the model is visible to the key, the data class is one the project may
   send, and the named account, if any, is one the key may spend. It reads
   what the model answers, its `contract`: a decision model's request is
   checked against that contract and asked as the decision server asks it;
   a transcription or image model answers only its own surface
   (`/v1/audio/transcriptions`, `/v1/images/generations`), so a request
   for text to one is refused `400`
   on `model`, naming the right endpoint, never translated. The contract is
   also the model's unit: it is priced per minute of audio or per image as
   a text model is per million tokens, and its usage record counts
   `audio_ms` or `images` beside the tokens.

   **An image in a request** (an `input_image` content part, on Chat an
   `image_url` part) is found once, when the request is read
   (`InferenceRequest.image_at`, the first one's place: `input[i].content[j]`,
   `input[i]` as an item, or `messages[i].content[j]`). Every image is
   inline, a `data:` URI of a PNG, JPEG, WebP or GIF in base64
   (`images_inline`): voice fetches none by its address and hands no node
   an address to fetch. An image in a tool's output or an assistant's turn
   is refused `400 unsupported` (Chat refuses one there in `chat_parts`):
   no engine reads one there. A video (an `input_video`, `video_url` or
   `video` item or part) is refused `400 unsupported` naming its place
   (`no_video`; Chat refuses it as any part but text and an image): no
   engine voice serves is handed one. A seat takes images when its engine reads
   them (lib/work `seat_takes_images`: a provider's seat, a vLLM seat
   whose variant says `RecipeVariant.image_input`, which its config carries
   with the rest of the variant, or a seat of upstream TensorFold's pair
   whose variant says it on a runtime that says `RuntimeCreate.image_input`,
   whose vision encoder its node runs) and its node registered `images`
   (`images_known`; a node from before drops them, and when every seat
   that could take the image is on such a node the request is refused
   `503 no_eligible_seat` naming the nodes to upgrade, not as the fleet's
   for now: `unmet`). Any other seat may not
   take such a request (`allowed`, `images_known`, so neither admission nor
   a claim offers it, and an interest does not wait for it), and when seats
   serve the model and none of them takes images the request is refused
   `400 invalid_request`, its `param` that place, before anything is looked
   for to serve it (`refuse_images`): never answered without the image.
   With seats of both kinds it goes to those that take images. The node
   hands the engine each `input_image` as an OpenAI `image_url` part in its
   place among the message's text (node/compat.hl `chat_content`). A seat
   whose engine takes no images refuses a request that carries one before
   any engine is asked (`upstream_sending`), and a hosted seat whose
   provider answers 400 to one says so too: either is the caller's error
   (`Result.error.param` `input`), which the api tells the caller as the
   image's refusal (`refused_param`, `level_refused`), not a failover.

   **An image request** (`POST /v1/images/generations`,
   [`api/image.hl`](../api/image.hl)) is read into the `ImageBody` its seat
   is granted (the prompt, `n` 1 to 4, `size` with each side 256 to 1536 and
   a multiple of 64, a seed when given, PNG) and admitted as any request,
   paired with its model: an image model takes only this surface, and this
   surface takes only an image model (`400` on `model` either way, saying
   what the model answers). It is queued with `endpoint: image` on its
   ticket, so only a seat on a node that registered the endpoint pulls it.
   The seat calls its engine once per image and sends each as its own
   `image.answer` event; the api collects them, orders them by index and
   answers whole, each image as base64 (`response_format` is `b64_json`
   alone: voice stores nothing, so it returns no URL; `stream` is refused).
   What is answered, priced and recorded is the images received (distinct
   indices under `n`; a repeat or a stray index is dropped), each once in
   ascending order of index, at the model's `per_image_micros`: a result
   claiming more than reached the api leaves the request `incomplete`,
   logged with both counts, and never prices what the caller did not get.
   Its usage record counts `images` on the endpoint `images.generations`,
   and a peek of it keeps `{"created", "images"}` as the response, never
   the images. An image engine answers only when an image is done and
   sends no `alive` meanwhile, so the seat has `MEDIA_FIRST` (ten minutes)
   to each image, renewed on each message as any seat's wait is, in place
   of the text seats' first-output and idle spans. The caller's
   `voice.deadline` alone bounds the whole: it is a cutoff the wait never
   runs past, however often the seat says it is alive (`read_over`'s
   cutoff, exactly what is left of the deadline), nothing read after it is
   taken, and a deadline that passes while the seat works is `504
   deadline_exceeded`, the row `deadline_exceeded`. The path takes no
   `Idempotency-Key`: voice stores no result to replay. One api instance serves at most 8
   image requests at once (`MEDIA_IN_FLIGHT`), each holding its images while
   it is answered; a ninth is refused `503 no_capacity` with `Retry-After:
   1` before anything is held for it.

   **A transcription** (`POST /v1/audio/transcriptions`,
   [`api/transcription.hl`](../api/transcription.hl)) comes as
   `multipart/form-data`, the audio under `file`: the one request the data
   plane reads as bytes (`std::http::Request.body_bytes`, which `http::Rest`
   fills before the handler runs; the String view of a body ends at its
   first NUL), with lib/multipart's strict reader. Its container is the
   file name's extension, else the part's media type; the audio is at most
   10 MiB (`413 request_too_large`), so as base64 in the grant it fits the
   broker's 16 MiB message. It is read into the `TranscriptionBody` its
   seat is granted, the audio base64 in it, and the request as recorded
   (what peeks and usage read) holds only the file's format, name and size.
   Paired with its model as an image request is (`400` on `model` either
   way), it is queued with `endpoint: transcription`, and the seat answers
   with one `transcription.answer` event, the engine's `verbose_json`
   whole. The api takes the first, and answers in the caller's
   `response_format`: `json` and `verbose_json` with the `voice` object;
   `text`, `srt` and `vtt` (a cue a segment, or one cue from 0 to the
   audio's length when there are none) as themselves, what served it and
   its price as `Voice-Served-Seat`, `Voice-Price-Micros` and
   `Voice-Currency` headers. It is priced per minute of the audio the
   transcript's `duration` measured (else the result's `usage.audio_ms`),
   rounded up to a micro; audio no engine measured is priced nothing and
   recorded as voice's estimate from the file's size
   (`audio_ms_estimated`), as a transcription that failed is. Its usage
   record counts `audio_ms` on `audio.transcriptions`. Its seat has
   `MEDIA_FIRST` to the transcript, which no `alive` renews, the caller's
   deadline a cutoff as an image request's, the path no `Idempotency-Key`,
   and it counts against the same `MEDIA_IN_FLIGHT`.
2. **Record.** The api counts the request against its request limits
   (`429 rate_limited` past one, above) and records it as in flight on
   this instance as a seat is offered it (`in_flight`, which the admin
   event stream tells). Reserving the estimated input and the requested
   maximum output against the token limits and the project's budget, at
   the model's current price, is [`spec/store.md`](../spec/store.md)'s
   "Reserve", not done yet: budgets are configuration, and token limits
   are shown.
3. **Queue** (queue routing, [`design/queue-routing.md`](./design/queue-routing.md)).
   The seats it may go to are those that could serve it (enabled, on a
   node not revoked, not a pair's follower, spending an account the
   request may spend, carrying its data class, taking its images if it
   carries any) on a node that pulls; a
   seat on a node of protocol 2 is none. With none up, the answer is `503
   no_eligible_seat`, naming why, or, for a model a dynamic placement lists
   whose seat would take the request once it runs, `503 model_not_loaded`
   with a `Retry-After`, the request's interest kept (see "The node",
   above); if every provider account the request
   may spend on the model is exhausted (a provider window at 100%), it is
   `503 no_capacity`, naming them, with `Retry-After` the seconds until the
   first of them has no window at 100% (the latest reset of its full
   windows; a minute when none has said, at least a second), and no row in
   the ledger, as for any request refused before a seat had an attempt of
   it. The instance's keeper ([`api/queue.hl`](../api/queue.hl),
   `QueueKeeper`, a thread with a NATS connection of its own) reads the
   stream's info every 2 s and hears the brain's `<root>.queues.reset`;
   without NATS, without JetStream, or before a brain has made the stream,
   every request is answered `503` at once (`Retry-After: 1`), and so is
   one whose first ticket finds no stream (gone since the keeper last
   looked), nothing having been published: no second path is kept for an
   outage.
4. **Its ticket.** The api publishes a ticket for each attempt (`lib/work`
   `Ticket`: what eligibility needs and where to claim it, never the
   request's content) to one partition of the work stream, in the shape
   the brain's board gives the model, however old the board (by
   configuration's rule, lib/work's, for a model it does not hold yet):
   the model's `m` subject, under its one provider account, else the `p`
   subject of one account the request may spend (a request that may not
   spend the `m` account, while the brain changes the model to the `p`
   shape, goes to the `p` queues the change made; before the brain has
   made them it is `503 no_eligible_seat`), of
   those not exhausted the ones with the most headroom (their windows in
   `quota_window` as admission reads them), then one of two drawn at
   random (weighted by their consuming seats' free slots, as the brain's
   board says them), the one with the shorter expected wait on the board (its
   depth over its consuming seats' free slots, times its model's recent
   service time; with no slot free, a slot each service time over their
   concurrency). Exhausted accounts' partitions are never published to: a
   request whose every one is exhausted is refused `503 no_capacity`, as
   above. A board
   older than 5 s by the store's clock (the brain down) is not read: of the
   two drawn the first is taken. Its message id is
   `<request id>.<attempt>.shared` and its `Nats-TTL` the wait it has left. A seat with a free slot pulls it and
   claims it on `<reply_to>.claim`; the attempt, on the instance that
   holds the caller, grants the first claim of a seat the request may go
   to (judged again at the claim: its provider account, data class, the
   key's and the project's accounts, tools) with the `Serve` message, body
   and all, and declines every other: `taken` once granted (the granted
   claim itself repeated, its answer lost, is granted again), `avoided` for
   a seat that failed the request, `ineligible` for one it may not go to,
   `gone` for a claim on no attempt it holds. It waits for a claim until
   its `voice.deadline` or for 60 s (never past the stream's 10 minutes),
   then answers `504 deadline_exceeded` or `429 no_capacity`; a partition
   at its 1024 tickets is `429 no_capacity` at once, and a stream that
   will not take the ticket `503`. A caller gone while it waits is looked
   for every 250 ms; the claims on the ticket it leaves behind are
   declined `gone` by the keeper until its TTL removes it. When the brain
   makes the stream again, each waiting attempt publishes its ticket again
   under the same message id.
   **A conversation's turn** has a key: the request's `prompt_cache_key`,
   or, naming none, one derived from its turn, `derived:` and 32 hex
   digits of the sha256 of its `instructions` and its opening messages
   (every system, developer and user message before the model's first item
   or a call's output, each by its role and its content as written; a text
   longer than 8 KiB by its length and its first and last 4 KiB, read where
   it lies in the body, so a 12 MiB body is not copied for it), which an
   agent resends unchanged each turn. A derived key only routes: it is
   never the request's `conversation`, so no usage record names it. Named
   on the ticket by 32 hex digits of its sha256, a turn has a home seat:
   the seat its last turn was granted to (`seat_conversation`, read at
   admission), or, with none or that seat not up, the one its key hashes
   highest with (rendezvous hashing, so seats coming or going move only
   the conversations that preferred them). Its ticket goes first to that
   seat's own queue,
   `<request id>.<attempt>.seat`, which the seat pulls before any
   partition; with no claim within the window (half the estimated miss,
   the turn's input over the home seat's prefill rate as its node measures
   and reports it on its heartbeat, at most 10 s and half the time left;
   1 s until the seat has a rate) the `shared` copy goes to the partition
   too, under the home seat's
   provider account in the `p` shape, where the home may still claim it.
   The window is 0, the turn straight to a partition chosen as any other's,
   when the board says the home seat is held, consumes nothing (not on the
   board, or its plan names not its own queue), or its own queue already
   holds as many tickets as it serves at once. Whichever copy is
   claimed first is granted, the other declined `taken`, by the attempt
   while it runs and by the keeper after, until its TTL. A hosted home
   seat (whose provider's cache is the provider account's), or one that
   failed the turn, is skipped: straight to the partition. The grant
   records the seat; each heartbeat corrects it by the conversations the
   node says each seat's engine holds (`SeatState.conversations`, the
   newest first, as many as its runtime holds), and rows nothing told
   again for a day are pruned. No slot within the seat is named:
   llama-server's `id_slot` would skip its own restore of a returning
   conversation's prefix from its prompt cache, and every engine finds
   that prefix itself.
5. **Serve.** The grant's body is the standard Open Responses request; a
   Chat Completions request is converted first (`chat_body`: its messages,
   output cap, sampling, metadata, `prompt_cache_key`, tools,
   `response_format`, and its `reasoning_effort` as `reasoning.effort`;
   any other member is dropped, `stop` and `seed` among them). A
   reasoning level outside the standard's seven is refused before this,
   `400 invalid_request` naming `reasoning_effort` or `reasoning.effort`.
   The granted seat's engine
   runs, and its standard streaming events come back on the reply subject,
   to the instance that asked, and are relayed as they arrive, as
   server-sent events or collected into one response. See
   [Events](#events).
6. **Retry.** If the seat fails before anything reached the caller, the api
   publishes the next attempt's ticket, within the named account if there
   is one, every seat that failed the request in its `avoid` (at most 8).
   The move is recorded as an attempt. After output has begun, a failure
   fails the response. A failure the node marks not retryable naming the
   caller's `reasoning.effort` (a hosted provider's 400 refusing the
   level) is never retried: the caller is answered `400 invalid_request`,
   `param` its own member's name, with the provider's message.
7. **Settle.** The node's `result` carries the model that actually ran,
   cache writes and timing (and the account's quota windows, from an engine
   that reports them; none of voice's engines does now). The api writes the
   usage record: of the input, what the seat's prompt
   cache held (`cached_input_tokens`), and of the output, the model's
   thinking (`reasoning_tokens`), as the standard's `usage` carries them
   from the node. The openai-compatible engine reads them off its server's
   usage: `prompt_tokens_details.cached_tokens` (TensorFold, llama-server,
   and vLLM, which a managed seat starts with
   `--enable-prompt-tokens-details`), else llama-server's `timings.cache_n`;
   `completion_tokens_details.reasoning_tokens`, else the thinking's share
   of the output by its length beside the answer's and the calls'. The response's `voice` object reports
   what served it and what it cost, and, from a seat voice runs, what it
   sent the seat for the request's reasoning level (`served.reasoning`);
   a Chat answer counts the thinking as
   `completion_tokens_details.reasoning_tokens`. A request cancelled or failed after
   output began, before its seat reported usage, records voice's estimate
   of its input (its instructions, input and tools, a token per four
   characters) marked `input_tokens_estimated`, so a request cut off with a
   long prompt reads apart from one cut off with a short one. One whose
   seat had sent output records voice's count of it, marked
   `output_tokens_estimated`: a token per output delta the seat sent (text,
   a refusal, the thinking, a tool call's arguments), as llama-server, vLLM
   and TensorFold stream them, or a token per four characters of them when
   that is more; its `first_output_ms` is the first delta's, measured by
   the api from the grant. An engine's usage that came before the
   cut is recorded as it is. The usage summaries count only what engines
   reported.

The coordinator never redirects and never stores prompts or responses. Content
passes through one api instance and one node in memory; what is kept is the
numbers and the caller's `metadata`.

## Queue routing

Every request is queued ([`design/queue-routing.md`](./design/queue-routing.md);
"A request, end to end", above): the api publishes a ticket for it to one
work queue on JetStream, a seat with a free slot pulls it and claims the
request from the instance that holds the caller, which grants it once. The
brain plans which queues each seat consumes, and is never on a request's
path (see "The brain").

- **The board.** One row in Postgres the brain rewrites every second, with
  a version that only grows: each model's shape, each queue's reading and
  each seat's plan. The api reads it for a model's shape and the expected
  waits; a board older than 5 s is read past.
- **The node is the truth about its capacity.** A seat pulls only with a
  free slot by its node's own count, so nothing outside the node counts it,
  and two instances never race for one slot.
- **Leases.** Every api instance heartbeats a row. When one stops, the
  brain releases the reservations of its in-flight requests and records
  them as abandoned.

The brain being down does not stop serving: nodes pull on the last plan
they were given, a node with none on its own eligibility, and the board
only goes stale. With the work stream gone, nothing is served until the
brain makes it again.

## Events

Voice is evented through Hale's bus, with NATS carrying the topics that
cross processes. Everything that moves between the pieces of a request is a
typed topic:

- `assign`, `consume` (a plan) and `cancel`, keyed by node: from an api
  instance, or the brain, to the node, on the node's own subject.
- a request's ticket, on its work queue, which a seat pulls; then its
  claim and grant, the node's events and its `result`, keyed by request,
  between the seat and the api instance that holds it, on the reply subject
  the ticket named.

Each subscriber names its own key (`where key == ...`), so nothing filters
traffic in a handler, and no api instance holds a node: the seat that
claims a request talks to the instance that holds it directly, and the
answer comes straight back to it. Nothing is forwarded between instances.

**These topics are carried by NATS from the MVP on**, through pond's NATS
client
([`pond/realtime/nats`](https://github.com/hale-lang/pond/tree/main/realtime/nats)),
in the api and in the node alike. With one api instance the same path is
simply exercised by one process. The brain keeps the work stream and
publishes its plans through the same client (`spec/internal.yaml`). See Hale's
[across binaries](https://hale-lang.org/docs/services/multi-binary).

**What does not go on the bus: state.** The reservation and the settlement
are transactions, and a broker cannot make them atomic, so they stay in
Postgres. The board is state too, so it is a row in Postgres; what is
published is each node's part of it, a plan, sent again every 30 s, so a
lost one costs at most that. Usage is written once, to the ledger; publishing it to a
broker as well would be a second write that can disagree with the first. A
consumer that wants usage as it happens reads the ledger by cursor.

**The organization's events are not usage's second write either.** Run
attached to an organization (Hale's DNA), the api tells it each request a
seat served or began, streamed or not, as an event: a `UsageEvent` on
`app.voice.usage.recorded` ([`api/events.hl`](../api/events.hl)), its `id`
the request's, its `status` how it ended (`served`, `incomplete`,
`cancelled` when the caller left, `failed` when the seat failed after
output; a token count the seat did not report is left out, and so are a
transcription's `audio_ms` and an image request's `images` when they are
0). It goes out on the organization's own nerves, a
JetStream stream, not voice's NATS: the attach hands the api its server,
its user, the vault entry of that user's password and the organization's
token (`HALE_DNA_NATS_URL_APP`, `HALE_DNA_NATS_USER_APP`,
`HALE_DNA_NATS_VAULT_APP`, `HALE_DNA_NATS_ORG`), and the events are told
from the teller ([`api/teller.hl`](../api/teller.hl)), a pinned locus of
its own: a request hands its event over and goes on, so no answer waits
on the nerves. The teller queues at most 1024 events, keeps one
connection, publishes each under its id and waits for the stream's
acknowledgement, each step bounded at 2 s; a publish that does not land
is tried again after a back-off (to 5 s), and when the queue is full the
oldest event is dropped and counted, the running total logged at most
once a second while drops go on and once more after the last. The
organization records each event once, as a reading under its id, and acts on nothing it says. Without `HALE_DNA_NATS_ORG`
nothing is published and no connection is made.

**Why the broker is in the MVP:** a single api instance would not need it,
but the MVP's job is to lay the process model the rest is built on, and a
path first exercised when the second instance appears is a path that has
never run. What waits is a ticket, on JetStream, which names a request and
holds none of its content; nothing else durable travels on NATS.

## State

State lives in one of three places, and each piece has exactly one home.

### Postgres

- **Configuration.** The catalog, accounts and their limits, projects,
  budgets and limits, keys (only a digest of the secret), nodes (only a
  digest of the enrollment token), and pending policy changes. Every admin
  write is a transaction and appends a row to a change log (who, when, what
  was there before), so configuration has a history
  (`GET /admin/v1/changes`).
- **Counters and reservations.** Rate-limit windows, each project's spend
  in its current period, and every request in flight with what it holds.
  Every api instance updates them with conditional writes, so a limit holds
  across instances and across restarts.
- **The board.** One row the brain rewrites every second.
- **The fleet as reported.** Api instances' heartbeats, each node's
  registration, heartbeats, declared capabilities, features and local
  controls, its inventory and inbox candidates, its seats' states and
  verified inputs, its managed seats' loads (`seat_load`), and each
  account's quota windows as an engine last reported them.
- **Datasets.** Each a project's file, by its digest, size and format
  (`api/datasets.hl`); where it is, is read from the nodes' inventories.
- **Interests.** Each a key's want of a model a dynamic placement runs,
  leased and renewed by asking again (`interest`, migration 57). Like
  datasets, the callers' own records, never in the change log.
- **The ledger.** One usage record per request: project, key, requested and
  served model, node, seat, account, tokens, price, timing, attempts and the
  caller's `metadata`. It is append-only. Usage summaries are queries over
  it, and in a DNA deployment it is the record DNA accounts from.

### Process memory

An api instance holds its open caller connections and its NATS
subscriptions, and may cache configuration, keyed by a version it checks.
Nothing in memory is the only copy of anything, so losing a process loses
only its own in-flight requests.

### A node's data directory

The node's capabilities file, written by its operator, and its local
controls. Everything else about what it runs comes from the coordinator, so
it needs no database. Beside them, what the node fetched (`blobs/`, by
sha256, with a `.part` and its `.ranges` for a file still being fetched), the
default inbox (`inbox/`) and what the inboxes hold and took (`inbox.json`:
the files waiting, by digest, the originals taken and still there, and the
newest 16 adoptions), the
archives it unpacked (`runtimes/<sha256>`), each running server's log, the
log of the seat's server before it, which says how one that failed ended, and,
for an archive's process, its pid file (`run/<seat>.log`,
`run/<seat>.previous.log`, `run/<seat>.pid`),
an sd-server seat's key file (`run/<seat>.key`, 0600, mounted read-only
into its container and gone when its server is), an upstream TensorFold
rank's placement key (`run/<seat>.rank.key`, the same), the log of a seat's
vision encoder and of the one before it (`run/<seat>.vision.log`,
`run/<seat>.vision.previous.log`), a TensorFold seat's
file sets laid out (`sets/<seat>/`) and the inputs its rank readied
(`prepared/<key>/`, about 93 GB, or about 102 GB for upstream's, kept for
the next seat that would make the same, with `prepared/<key>.for` beside
it: the model, variant, placement and rank of the seat that last read it),
and what its servers keep between starts: a vLLM seat's compiled
graphs and FlashInfer's kernel autotune, `cache/<runtime>/`, one directory
per runtime, tens of megabytes, so a vLLM seat started again skips most of
its warm-up: on a DGX Spark serving gpt-oss-120b, the engine's
initialization went from 46.15 s to 17.96 s and its compilation from 9.37 s
to 1.05 s, 28 s a restart. Reading the weights is the rest of a start, and
the runtime says how (`load_format`): `vllm-26.09` reads them with
fastsafetensors, 6.82 s for that model's 65 GB where vLLM's default took
376 s ([`runtimes/README.md`](../runtimes/README.md) has the measurements).
All of it goes with the node's data when it is uninstalled.

What of the disk is voice's, the node says with its store's files
(`Inventory`): the data directory's disk as a whole (`disk`: its size and
what is free of it, from `df`) and each prepared folder it kept
(`prepared`: its key, its size from `du`, and the seat its `.for` names),
its free space to the whole GiB, looked at again every twelve heartbeats
and told when it changed (node/plane.hl `INVENTORY_BEATS`), and at once
when a prepare step keeps or reads a folder (fetch.hl `disk_changed`). A coordinator from before refuses both,
and the node then reports without them until it registers again. The api
keeps them with the store's files (`node_inventory.disk_total`,
`disk_free`, `prepared`, migration 65) and says them with what the node
holds (`listNodeDownloads`: `disk_total_bytes`, `disk_free_bytes`,
`prepared`), each variant's files counted once there (`bytes_counted`: a
file several variants list counts for the first that holds it, those a
placement uses on the node first, api/downloads.hl `count_once`), so the
variants' counts and the prepared folders add up to what is voice's. The
Nodes screen draws it as it draws memory (`disk-memory.ts`).

### Migrations

The schema is versioned with
[`pond/migrations`](https://github.com/hale-lang/pond/tree/main/migrations):
migrations registered in Hale code, each applied in one transaction under a
Postgres advisory lock, with golang-migrate's dirty-state repair. They run
as a one-shot `migrate` step that the api and the brain wait on
(two at once are safe: `api migrate` holds an advisory lock of its own
around pond's, which creates its tracking table before it locks), never from
the api or the brain themselves, so neither ever starts against a schema it
does not expect. The migrations are in the store seed ([`store/migrations/`](../store/migrations/)),
run by `api migrate`; in a habitat, by the habitat.

### Why Postgres, and not also Redis

The ledger grows without end and is read by aggregate queries (usage grouped
by project, key, account, day). Configuration writes need transactions. Api
instances need shared counters and an atomic claim. DNA reads the ledger.
Postgres does all of it, including the claim, so a second store would only
add something to run and keep consistent; there is also no Redis client in
pond. Hale reaches Postgres through
[`pond/pq`](https://github.com/hale-lang/pond/tree/main/pq), with schema
changes through
[`pond/migrations`](https://github.com/hale-lang/pond/tree/main/migrations).

### Metering is not optional

A request is admitted against Postgres before it runs and its usage
written when it settles (reserving against budgets before it runs is
spec/store.md's "Reserve", not done yet). If Postgres is unreachable,
nothing is served (`503 metering_unavailable`): a budget is a circuit
breaker, and an unmetered request would go around it. There is no batch to lose; a request
that dies with its api instance is recorded as abandoned by the brain.

## Security

- **Callers** present project keys. The coordinator stores digests, never
  secrets.
- **Nodes** present their enrollment token on every node-plane call, and
  connect to NATS with their own credentials, confined to their own subject
  and the reply subjects they are handed. NATS and the nodes are on the
  private network; only the api is exposed. Revoking a node refuses its
  token, and the coordinator publishes nothing further to its subject.
- **Admins** present the operator token (`Authorization: Bearer va-...`) on
  every admin-plane call: the api mints it on its first start and keeps it
  in Postgres (standalone, in its state directory), never in the
  environment or a log; `voice-api admin-token` prints it. The api is
  published on the host's address under a habitat placement, so nothing of
  the admin plane rests on loopback. OIDC principals come later.
- **The MCP server** is the admin plane's rows again, under the same token
  and role grants, on the api's host (loopback unless `--host` says
  otherwise). Every message needs a bearer the api names, `initialize`
  included, so a project key or no credential is refused `401` and sees no
  tool. Against DNS rebinding, a request from a browser is served only
  from the app's own origins, the REST surface's `cors`: any other
  `Origin` is refused `403` before its bearer is read.
- **The scheduler** presents its own token (`vs-...`) on the one row it
  may call, a placement's schedule; every other admin row refuses it
  `403`, the event stream, the board and the caller plane `401`, and the
  operator token is refused on the schedule row. The api keeps its digest;
  the brain reads it from a vault, revealed only into the call's header,
  or, standalone with none there, issues its own and holds it in memory
  alone (see "The node", above, and "The brain", the scheduler's
  credential).
- **Provider credentials** stay with the engines on their nodes. A key is
  a vault entry on the node, named by a seat's config (`api_key_vault`) or
  the capabilities file (`hub_token_vault`), and never declared; the
  coordinator never reads it.
- **The coordinator cannot widen a node.** It assigns seats only within the
  engines and limits the node declared, and the node refuses anything else,
  so a compromised coordinator cannot make a machine run what its operator
  did not offer.
- **Content** is never written down. A seat sees only the data classes its
  operator allowed it.
- **Hosted tools** are the operator's alone: a project key's request cannot
  list `web_fetch`. A fetch sends no credential, cookie or authorization,
  and what a page says reaches the model only as the tool's output (see
  "Hosted tools: web fetch").
- **TLS** is terminated in front of the api. Hale's TLS reads block their
  thread and cannot park on an async pool yet, so the api speaks plain HTTP
  behind the terminator, which is also the load balancer. NATS is not
  exposed, so it needs no terminator.

## When things fail

| What fails | What happens |
|---|---|
| A seat | The request moves to another seat if nothing reached the caller; otherwise the response fails, with the attempt recorded. |
| A node | Missed heartbeats mark it down: its in-flight requests fail over as above, and the brain holds its seats. A node cut off from NATS pulls nothing. When it is back it registers again and gets its assignment. |
| An account's quota | The brain holds the account's seats and the api leaves its queues out until its window resets. Requests that named it fail with `503 no_capacity` and `Retry-After`. |
| An api instance | Its callers' requests fail; nodes are unaffected, since none is bound to it. The brain releases its reservations when its heartbeat stops. |
| The brain | Serving continues: nodes pull on their last plan, and the board goes stale until a brain works again; a standby takes over within about 11 s. |
| Postgres | Nothing is served and nothing is configured until it is back. |

## Logs

Every line the api, the brain and the node write goes through `std::log`:
each program's `log.hl` logs under its logger (`voice.api`,
`voice.brain`, `voice.node`; the vendored Postgres driver and migrator
under `pq` and `migrate`), a message and its fields as logfmt (`k=v`), and
its `main` holds the one sink, voice's `RecordSink`
([`lib/logfmt`](../lib/logfmt/logfmt.hl)), which writes each event as one
logfmt record: the event's time, its level, its logger and its message,
then its fields. Info goes on stdout, warnings and errors on stderr; the
record is the same on both, and `HALE_LOG` sets the threshold. Each line is data a collector parses, as the
standard pack's first clause asks (GH #1591, "Logs are structured"), and
the attach manifest declares it ([`dna/applications/voice.toml`](../dna/applications/voice.toml)).
Voice prints nothing outside the sink, and CI refuses a bare `print`,
`println`, `eprint` or `eprintln` anywhere else outside the tests
directories, but in the commands whose output is their product: `api
admin-token`, `api arrange plan` and `apply`, and the node's install. One line is not voice's: the
Hale runtime's `perror` when a client hangs up while the api writes
(`lotus_tcp_send_str: write: Broken pipe` on stderr), which FRICTION.md
lists for hale.

```text
time=2026-10-19T04:12:09Z level=info logger=voice.api msg=serving url=http://127.0.0.1:8080
time=2026-10-19T04:12:09Z level=warn logger=voice.api msg="NATS unreachable" nats=nats://127.0.0.1:4222 error=...
```

## In Hale

Voice is three Hale programs, the api, the brain and the node, from the MVP
on, plus shared seeds for the protocol's message types and for the store
(schema and queries, used by both the api and the brain). The shapes come
from Hale's
[styleguide](https://github.com/hale-lang/hale/blob/main/spec/styleguide.md).
What each program may reach (Postgres, each side of queue routing's
protocol, the work stream) is law: claims in [`lib/law`](../lib/law/law.hl),
bound to every program by the repository's `hale.toml` and proved by `hale
check --matrix`, adopted in source too by the api, the brain and
voice-decide (so their own `hale check`, `build` and `test` hold them to
it; the node once hale #2255 is fixed), listed with the invariants they hold and the ones they
cannot yet in [constitution.md](./constitution.md).

**Api**

- The gateway serves both planes on `std::http`. Each caller request is an
  accepted child with `release`, so its memory is reclaimed when the request
  ends. A streaming request takes over its connection to write server-sent
  events itself.
- The node plane is ordinary handlers: register, assignment, heartbeat and
  the reports, each a write to the store.
- A request child publishes its ticket to the work stream and listens on
  its attempt's reply subject, its own, for claims, then for the granted
  seat's events and result.
- The store owns the Postgres connections: a pool for reads and a dedicated
  connection for transactions, since `pq`'s pool does not do transactions.
  Because `pq` blocks, the store is pinned, away from the pool that serves
  requests.

**Brain**

- Its own program, with its own store and Postgres connection. It takes a
  Postgres advisory lock before doing anything, so only one brain works at a
  time; a second brain process waits on the lock as a standby and takes over
  when the first one's connection drops.
- It shares nothing with the api except Postgres, and the one call its
  scheduler makes to the api's schedule row. The process boundary enforces
  that.
- Each tick it reads the fleet's reported state (seat states, heartbeats,
  quota windows, configuration), writes node liveness and the board to
  Postgres, hands its keeper the queues and plans to keep and publish,
  reclaims what dead api instances held, schedules dynamic placements, and
  once a minute deletes lapsed interests. Per-tick work runs in a method, so each tick's memory is
  reclaimed.

**Subjects.** A `keyed_by` topic over a binding is one subject that every
subscriber receives and filters, so no program declares a `bindings { }`
block. The per-node subjects (`assign`, `consume`, `cancel` to a node), the
work subjects and the per-attempt ones (a claim, its grant, a request's
events and result back) are published and subscribed through the NATS
client directly, with the subjects `spec/protocol.yaml` and
`spec/internal.yaml` name, so a node receives only its own plans and
assignments and an instance only its own answers. That is what the per-node NATS permissions
rely on.

Running a second api instance is starting one; the subscriptions are
already there.

**Node**

- The plane registers over the node plane, posts seat states and
  heartbeats, and reads the assignment when the session asks; the session
  holds the NATS connection (`pond/realtime/nats`) and serves. Each is
  pinned to its own thread, because the client's reads and the node
  plane's calls block, and they talk over the bus.
- The capabilities file is read at start and declared at registration; the
  assignment that comes back, and every `assign` after, is reconciled
  against it, and seat states are posted back.
- Each seat is a locus running its engine: the static engine answers in
  process; the openai-compatible engine (node/compat.hl) posts the request's
  messages to `<base_url>/chat/completions` with `stream: true` (an
  assistant's turn as one message: its reasoning item, its words and the
  calls after them together, as a chat template renders one turn, the
  thinking as `reasoning_content` to a managed seat's server, whose
  template renders it back where the model wrote it: from the reasoning
  item's content, else from its `encrypted_content` when that is voice's,
  `voice.thought.1:` and the thinking, which each reasoning item carries
  when the request's `include` asks for it, since Codex sends a reasoning
  item's text back in no other way. Between node and api the carrier is
  in the open; the api seals it before the caller is sent it
  (`voice.thought.3:`, api/thought.hl: XChaCha20-Poly1305 under a fresh
  24-byte nonce, the prefix its associated data, its key drawn by
  HKDF-SHA256 (`std::crypto::hkdf_sha256`) from the operator token, or
  from a vault token's signature over a label, never the token itself, so
  every api of the voice opens what another sealed) and opens it as the
  next turn comes in, refusing one it did not seal, one changed since, one
  sent in the open, or one of the HMAC-SHA256 stopgap's
  `voice.thought.2:` (hale-lang/voice#273). v0.1.50 (676eef7) sealed
  with that one, as did the nightly-2026-12-06 build; a caller resuming such a conversation is
  refused with a 400 that says to drop the reasoning item or start again. Only reasoning items are touched: an event's
  `item`, a response's `output`, the request's `input`; a caller's own
  `metadata` is never read as a carrier. An api that cannot draw the keys
  does not start, so a carrier never reaches a caller in the open; what it
  cannot build to seal fails closed (a whole response refused, a stream
  ended with an `error`, a request refused), and a stream so ended stops
  its seat, runs no hosted tool and asks no further turn, the request told
  as failed. A served response is sealed before it is told served, so one
  that cannot be is told failed, once, and nothing sent after it has a
  carrier left to seal; a hosted request's loop keeps each turn's
  reasoning for the next, opened again for its node; a past
  turn whose thinking is lost
  renders as `<think></think>` before its calls, and a model that sees
  that in its history learns to close its thinking at once
  (hale-lang/voice#269)) and plays
  the upstream's chunks as the standard's events, reporting the upstream's
  final usage and the cost at the seat's price (0 for a local server); its
  key is read from a vault slot into the request and goes nowhere else. An
  http upstream (a local server) is spoken to over `std::io::tcp`: the
  node writes the POST, reads the status and headers, de-chunks the body as
  it arrives and publishes each chunk's event as soon as its `data:` line is
  complete (the stream ends when `[DONE]` arrives, the terminal chunk of a chunked body does, or Content-Length bytes have been read; a connection that ends or stays silent for 120 s before that fails the run, and so does a stream that ends, by `[DONE]` or otherwise, before the model said how it finished, with no `finish_reason` in any chunk, or with one that is not the model's word: only `stop`, `tool_calls`, `function_call`, `content_filter`, `length` and vLLM's `repetition` are (the last two leave the run `incomplete`, `incomplete_details.reason: max_output_tokens`, `length` on the chat wire, never `tool_calls` even when a call was under way, its arguments perhaps unfinished: an answer cut short, which another seat would most likely cut again); any other, such as vLLM's `abort`, fails the run as "the upstream ended the run: <reason>". An answer cut off is never reported as one the model finished). An https
  upstream goes through the stdlib client, which reads a response whole, so
  it is relayed after it ends until hale's client streams. An unreachable
  or refusing upstream, an error status or an empty stream fails the seat
  before any event is published, and the coordinator fails the request over.
  A run that fails once its output has been published (a stream cut off,
  or ended before the model finished, after its first delta) is not failed
  over: the request ends `upstream_failed` with the evidence, as any seat
  that fails once its stream has begun does.
  Tools go through it: a request's `tools`, `tool_choice` and
  `parallel_tool_calls` go upstream as the chat wire names them (the
  schemas byte for byte), a `function_call` item as an assistant message's
  `tool_calls` (a run of them is one message) and a `function_call_output`
  as a `tool` message. The upstream's streamed `delta.tool_calls` become a
  `function_call` item: `response.output_item.added` when a call's index
  first appears (its id and name), `response.function_call_arguments.delta`
  for each argument fragment as it arrives (a server that sends the
  arguments as an object whole is relayed the same), and the `.done` pair
  when the next call or the stream ends; on the https whole-read path the
  same events are played after the stream ends. A model's thinking
  (`reasoning_content`) becomes a `reasoning` item streamed as
  `response.reasoning_text.delta` and `.done`, the OpenAI Responses names
  its clients (Codex among them) read, where Open Responses `2026-04-24`
  says `response.reasoning.delta`; the api sends a node from before's
  thinking, under that name, renamed.
  **Reasoning effort.** A request's `reasoning.effort` goes to the seat as
  its engine takes it, decided in one table beside `compat_request`
  (`reasoning_sent`; docs/design/reasoning-effort.md): to vLLM the level
  as `reasoning_effort`, with `thinking_token_budget` when the variant
  names a reasoning parser (`minimal` 256, `low` 1,024, `medium` 4,096
  tokens, at most half the request's `max_output_tokens`), `none` as
  `chat_template_kwargs.enable_thinking: false`, and on gpt-oss's weights
  (their `config.json` says `model_type: gpt_oss`, read when the seat
  starts: run.hl `weights_model_type`, carried to the slot with the
  seat's endpoint and key) the nearest level Harmony takes; to
  llama-server `reasoning_budget_tokens` alone, or `reasoning_effort:
  "none"`; to TensorFold its off switch for `none` alone; to a hosted
  seat the standard `reasoning_effort` as asked and nothing of an
  engine's. `high`, `xhigh` and `max` are sent no budget. Both servers
  count a budget per thinking block. The same table writes the result's
  `served.reasoning` (what was sent: asked, applied, `thinking` `off` or
  `default`, the budget), which the api gives the caller as
  `voice.served.reasoning`; the node's response echoes the level in
  `reasoning`. A hosted upstream's 400 to a request that sent it a level,
  naming the level's field as the cause (its `param` `reasoning_effort`,
  `reasoning.effort` or `reasoning`; with no `param`, a message naming the
  field: `reasoning_refusal`), fails the run `invalid_request`, not
  retryable, `param: reasoning.effort` (`run_failed_result`); a 400 naming
  another `param` is a seat failure, as any other.
  Calls arrive in index
  order; one that interleaves fails the seat. The api renders them as
  `tool_calls` deltas with `finish_reason: "tool_calls"`, or as the
  Responses API's `function_call` items. Which seats carry tools is derived,
  not declared: an openai-compatible seat does, a managed seat under
  llama-server or under vLLM with its variant's `tool_call_parser`, a
  static seat only as its `tool_call` drill. A request that lists `tools`
  is queued on the `tools` queues, which only such seats consume, and its
  claim is granted only to one.
  **Coding harnesses run outside voice.** An agentic coding harness run on
  a repository is a client of voice's API, run elsewhere (for a habitat, in
  its organisms' legs): its model calls are requests like any other. Voice
  once ran them itself, as coding attempts on a `harness` engine; store
  migration 45 drops what the api kept of them, and a node starting where
  they ran removes what they left (`node/leftovers.hl`): the containers
  and networks labelled `net.hale-lang.voice.attempt.node=<its id>`, then
  its data directory's `attempts/` and `clis/`, which it keeps, and tries
  again at its next start, while docker does not answer or refuses a
  removal; the images they
  built, labelled
  `net.hale-lang.voice.image=harness`, are the operator's to prune
  (`docker image prune -a --filter label=net.hale-lang.voice.image=harness`).
  A seat made for one is configuration, kept until the operator removes it:
  no node offers its engine now, which its problems say.

  **Nor does voice annotate requests.** Voice once asked a decision
  model about each request of a project or key that annotated, off its
  path, and titled conversations, under each project's system key; store
  migration 46 drops what the api kept of it (annotators, rules,
  annotations, their steps and turns, conversations' titles, the
  `annotate` settings). A request body that turns `annotate` on is refused
  naming the removal. Each project's system key stays, and the ledger
  keeps the requests voice made under it, apart from its callers'.

  **Agent CLIs run outside voice too.** Voice once ran the claude CLI as a
  seat's engine (`claude-cli`), under a Claude account's token the node's
  install kept in its vault. Like a coding harness, an agent CLI is a client
  of voice's API now, run elsewhere. A node's capabilities file that still
  declares a `claude-cli` engine is refused at start, with why; `node
  install` drops the engine as it writes the file again, and removes the
  `claude-token--<account>` entries an install from before kept in the
  node's vault. A `claude-cli` seat is configuration, kept until the
  operator removes it: no node offers its engine now, which its problems
  say (`node <id> does not offer engine <engine>`).
- The admin API serves `/node/v1` on loopback: status, capabilities, local
  controls. It answers only a request whose `Host` is its loopback
  authority and that carries nothing a web page adds (an `Origin`,
  cross-site fetch metadata), and a write also takes the node's admin
  token, drawn at each start into `admin.token` in its data directory
  (mode 600) (`node.yaml`, "Who may call it").

## Deployment

- **MVP:** one machine, five processes on loopback: Postgres, NATS, one
  api, one brain and one node. The node offers the static engine, and a seat on
  it answers every request with its configured text. Everything is set up
  through the APIs, in this order: a model, an account, a node (which yields
  a token), the node started with that token and a capabilities file, its
  seat, a project and a key.
- **Personal:** the api, the brain, Postgres and NATS on a machine that
  stays up, with a node on each machine that serves models, its placed
  models and upstreams its seats.
- **Scaled out:** several api instances behind a load balancer that also
  terminates TLS and sends traffic only to instances whose `/readyz` is ok,
  the brain with a standby on another machine, and nodes anywhere.

| Deployment | Runs |
|---|---|
| MVP ([`compose.yaml`](../compose.yaml)) | `postgres`, `nats`, `api`, `brain`; each node native on its host |
| Personal | `api`, `brain`, `postgres` and `nats` on one machine; a `node` on each machine that serves models |
| Scaled out | `api` behind a load balancer, `brain` with a standby, `postgres`, `nats`, and `node` anywhere |
