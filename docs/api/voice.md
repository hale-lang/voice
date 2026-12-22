<!-- Generated from spec/openapi.yaml by spec/tools/apidocs/render.mjs. Do not edit: run spec/tools/apidocs.sh. -->

# voice (0.1.0-draft)

> Generated from [`spec/openapi.yaml`](../../spec/openapi.yaml), the contract. Regenerate with `spec/tools/apidocs.sh`; CI fails when this file and the contract differ.

One inference endpoint over local engines and hosted providers.

Voice serves inference over a catalog that holds local models and hosted
providers' models as peers. A caller names a **model** and presents a
**project key**; it never names a node. It may name the **account** that
pays. Which nodes exist and which seats they run is voice's internal
concern (hale-lang/voice#1).

## The standard at the core

The caller API **is** [Open Responses](https://www.openresponses.org/specification)
(spec version `2026-04-24`), the open, multi-provider standard derived from
the OpenAI Responses API. Request, response, item, streaming-event and
usage shapes are taken by reference from the upstream OpenAPI document,
vendored at `spec/vendor/open-responses/openapi.json`; this file adds only
what voice needs on top, following the standard's extension rules. The
vendored copy carries one local amendment, kept until Open Responses
carries it upstream: its `ReasoningEffortEnum` lists the seven levels
OpenAI's reference names (`none`, `minimal`, `low`, `medium`, `high`,
`xhigh`, `max`), where upstream lists five and mentions `minimal` only
in its descriptions. Both the request's `ReasoningParam` and the
response's `Reasoning` refer to that one enum, and no `allOf` here can
widen it (`createResponse`, *Reasoning effort*).

- Extra fields on existing objects live in one optional `voice` object.
- New streaming events are prefixed with voice's slug (`voice:attempt`).
- Caller tags use the standard `metadata` field (16 pairs, keys up to 64
  characters, values up to 512). Voice echoes it on the response and
  stores it on the usage record untouched. DNA puts the attempt id there.

`POST /v1/chat/completions` is kept as a **compatibility** surface so
clients that only speak Chat Completions work unchanged. It carries the
same `voice` extension and `metadata`.

## Two planes

- **Caller plane** (`/v1/...`): authenticated by a project key, or by
  the operator token charged to a project (below).
- **Admin plane** (`/admin/v1/...`): authenticated by the operator token.
  Configures the model catalog, accounts, nodes, projects, their budgets
  and limits, and their keys; reads usage.
- **Node plane** (`/node/v1/...`): authenticated by a node's enrollment
  token. A node registers here, reads its assignment, and reports its
  state. Requests reach a node over NATS on the private network
  (`protocol.yaml`); this plane is the node's control plane.

The admin plane takes the operator token, `Authorization: Bearer va-...`:
the api mints it on its first start and keeps it in its store, and
`voice-api admin-token` prints it. A request without it is refused
(`401`, or `403` for one with no credential at all). One operation takes
another credential and refuses the operator's: a dynamic placement's
schedule (`schedulePlacement`), which voice's brain calls with the
scheduler token, `vs-...`, taken nowhere else. OIDC principals drop
in later with no change to these endpoints. Project keys on the caller
plane and nodes' enrollment tokens are enforced from the MVP on.

Every request is attributed to exactly one project and one key, so usage
can be tracked and budgeted per project and broken down per key.

**The operator, charged to a project.** The caller plane also takes the
operator token with a `Voice-Project` header naming the project the
request is charged to (the admin UI's Chat sends its requests so). Such
a request is the project's in every way a key's is: the same routing,
the project's models and aliases, its limits and budget, its usage
records. Its key is the project's **operator key**, `<project>-operator`
(named `operator`), which voice makes on the operator's first request
charged to the project; no token names it, and it is never revoked
(`409`), but its models, accounts and limits change as any key's do. A
project that is not there is `404 not_found`, an archived one `403`;
`Voice-Project` with any credential but the operator token is `401
invalid_key` (a project key's requests are its own project's), and the
operator token without it `400 invalid_request`.

Under DNA, projects are positions, budgets are grants and limits are policy
rows, and changing them is a reviewed decision. A deployment that requires
review answers a policy write with `202` and a `PolicyChange` naming the
pending review instead of applying it; a deployment without that
requirement answers `200` and applies it. The request shape is the same.

## Nodes, seats and accounts

Nothing is discovered. Everything that serves is configured by an
operator, through an API.

- A **node** is one machine running voice's node software, on the private
  network with NATS. The operator creates it here, which issues an
  enrollment token, then starts the node with that token and the api's
  address. The node registers itself on start; one live node per id.
- A node **offers engines**: the static engine, the managed engine, or
  an upstream under a key. Its operator lists them, with the node's hard
  limits, in a file on the machine, and the node declares them when it
  connects. Keys never leave the machine.
- A **seat** is configured here, on a node: one of the node's engines,
  spending one account, serving some catalog models. The coordinator
  sends every node its seats as an assignment; the node runs them,
  refuses any outside what it offers, and reports their state. A node
  that is offline gets its seats when it returns.
- A node's operator can **pause** the node or a seat on the machine.
  Local controls only restrict, and the node reports them. A node has
  no in-flight cap of its own: its capacity is its seats' concurrency.
- An **account** is what pays and what has limits: a subscription, a
  metered API key, or nothing for a local engine. Several seats may share
  one account (the same login on two machines), and they share its
  limits.
- The **catalog** is configured here: model ids, context, output
  ceilings and prices. Seats on every node refer to the same ids, so the
  coordinator can route one model across all of them.

**Routing.** For a request, the eligible seats are those that serve the
model, are up on a connected node, carry the request's data class, and
spend an account the key permits (narrowed by `voice.account` when the
request names one). Accounts with no headroom left are skipped. The
request is queued for its eligible seats, and the first with a free
slot takes it (`docs/design/queue-routing.md`); when none has one, it
waits (see "Rate limits, budgets and quota"). A placement's seat's
concurrency is what its runtime is started with (`Seat.concurrency` in
the node protocol); any other seat's is what its operator set. Of
several accounts, voice queues it under the one with the most headroom,
then the queue with the shorter expected wait.

The coordinator reaches nodes over NATS on the private network, and nodes
report to it on this plane; `protocol.yaml` and the node plane together
are the seam any node implementation plugs into. Only the api is
exposed. It proxies and never redirects.

**One admin UI.** The api serves the admin UI itself, from the same
origin as this plane, and every node is administered through it: seats,
caps and state all live here. A node's own API (`node.yaml`) is only for
the machine it runs on.

## Phases

The API is the same in every phase; only what stands behind it changes.

- **MVP: static.** One api, one brain and one node on one machine. The node
  offers the `static` engine, and a seat on it answers every request with
  its configured text. Everything is set up through the APIs: a model, an
  account, a node and its seat, a project and a key. This proves the whole surface
  end to end: configuration, routing, keys, projects, limits, budgets,
  usage records and both streaming formats. Tokens are counted from the
  fixed text and priced at the model's configured price.
- **v1: upstreams.** Seats proxy to a server speaking the
  chat-completions wire (`openai-compatible`): a hosted API under a
  metered key, or a local server. Agent CLIs run outside voice, as
  clients of this API: no seat runs one.
- **Later: local engines.** llama.cpp server, MLX and vLLM seats, with
  routing by memory fit, load and weights on disk.

## Conventions

- Money is integer **micros** of `currency` (default USD), matching
  `cost_micros` on hale's `ModelEvidence`.
- Durations are integer milliseconds, suffixed `_ms`.
- Timestamps in voice's own objects are RFC 3339. Timestamps inside
  standard objects stay Unix seconds, as the standard defines them.
- Errors on the caller plane and the node plane use the standard's
  envelope with voice-specific `code` values. The admin plane is the
  api's surface, served by `http::Rest` from its rows' routes: a handler's
  failure is its class's variant (`{"NotFound": {...}}`, with the class
  in `Hale-Error-Class`), and a request the transport cannot decode is
  `{"refusal": {...}}`.
  The same rows are also MCP tools, on the api's MCP server (hale's
  `mcp::Rpc`, `POST /mcp` on port 8084 by default) under the same operator
  token; that wire is not described here.
- A request body is at most 12 MiB, `413 request_too_large`: the
  transport's cap (`http::Rest` `max_request_bytes`), set so a request,
  wrapped for a node, stays inside the node protocol's 16 MiB message.

## What of the standard is served

`POST /v1/responses`, streaming and not, is the core. Two parts of Open
Responses `2026-04-24` are not served yet:

- `POST /v1/responses/compact` answers `404 not_found`.
- The standard's WebSocket mode on `/v1/responses`: an upgrade request
  answers `400 unsupported`. Stream with server-sent events instead.

Stored responses are not served either; see `createResponse`.

## Rate limits, budgets and quota

Limits apply per project, per key and per model: requests, input tokens and
output tokens per window, and concurrent in-flight requests. The project's
budget is a hard cap on spend per period. The coordinator reserves against
every applicable limit and the budget before dispatch, using estimated
input tokens plus the requested maximum output (the model's default maximum
when the request sets none), and settles on actual usage. A refusal is
`429` with `Retry-After`.

Seat saturation is a routing fact, not a failure. When every seat that
could serve a request is serving its most at once, the request waits
in its queue, first in first out, and is served by whichever seat
frees first; nothing is sent meanwhile, a stream included. It waits
until its `voice.deadline`, or for 60 s when it gives none. One whose
deadline passes first is `504 deadline_exceeded`; one still waiting
after 60 s is `429 no_capacity` with `Retry-After`. A busy seat never
makes a `502`, and is no attempt in `voice.attempts`.

An account that is out of headroom is not the caller's limit. When every
provider account that could serve a request is exhausted (a provider
window at 100%), the answer is `503` with code `no_capacity` and
`Retry-After` set to the earliest time one of them resets. A
request that names an account fails this way at once rather than
falling back to another account.

Every caller-plane response carries the remaining-quota headers, so a
client can pace itself instead of discovering the wall by failing.

## Contents

- [inference](#tag-inference) (4)
- [catalog](#tag-catalog) (2)
- [capabilities](#tag-capabilities) (1)
- [datasets](#tag-datasets) (5)
- [interest](#tag-interest) (5)
- [fine-tuning](#tag-fine-tuning) (9)
- [projects](#tag-projects) (9)
- [keys](#tag-keys) (5)
- [usage](#tag-usage) (7)
- [models](#tag-models) (5)
- [recipes](#tag-recipes) (5)
- [runtimes](#tag-runtimes) (4)
- [placements](#tag-placements) (6)
- [arrangements](#tag-arrangements) (8)
- [accounts](#tag-accounts) (5)
- [nodes](#tag-nodes) (14)
- [changes](#tag-changes) (2)
- [events](#tag-events) (2)
- [queues](#tag-queues) (1)
- [tools](#tag-tools) (2)
- [node](#tag-node) (11)
- [health](#tag-health) (2)
- [Schemas](#schemas)

## Authentication

- **projectKey** (http, bearer): A project key, presented as `Authorization: Bearer vk-...`; or, from an organism of voice's habitat, the key the habitat drew for it, which voice makes a project of its own, `tenant-<organism>`, a child of the habitat's project, `habitat-<name>`, that inherits its accounts.
- **enrollmentToken** (http, bearer): A node's enrollment token, presented as `Authorization: Bearer vn-...` on the node plane.
- **schedulerToken** (http, bearer): The scheduler token, presented as `Authorization: Bearer vs-...` by voice's brain on `schedulePlacement`, and taken nowhere else. Standalone, the brain issues its own; `rotateSchedulerToken` and `voice-api scheduler-token` issue one an operator holds; grafted, the habitat draws it.
- **operatorToken** (http, bearer): The operator token, presented as `Authorization: Bearer va-...` on the admin plane, and on the caller plane with `Voice-Project` naming the project the request is charged to. The api mints it on its first start and keeps it in its store; `voice-api admin-token` prints it.

## Servers

- `https://voice.example.invalid`: Placeholder; the coordinator's address is deployment-local.

<a id="tag-inference"></a>

## inference

Caller plane. Open Responses, plus Chat Completions for compatibility.

### POST `/v1/responses`

**Create a response (Open Responses)** · `createResponse`

Authentication: projectKey, or operatorToken

Conforms to Open Responses `2026-04-24` `POST /responses`, extended with
an optional `voice` object on the request and a required `voice` object
on the response.

**Routing.** Voice selects a seat as described under *Nodes, seats
and accounts*. With `voice.account` set, only that account's seats are
eligible; the key must permit the account (`403
account_not_permitted` otherwise), and when the account has no
headroom the request fails with `503 no_capacity` rather than moving
to another account. The coordinator proxies and never redirects.

**Retries.** If a seat fails before any output has been sent, the
request is retried on another eligible seat, within the named account
when there is one. Each try is listed in `voice.attempts`, and when
streaming a `voice:attempt` event marks the switch. If a seat fails
after output has begun, the response fails with that evidence rather
than restarting, because the v1 engines cannot resume from partial
output. Continuing on another seat is a later capability for engines
that support it.

**Streaming.** With `stream: true` the response is the standard event
stream. The terminal `response.completed`, `response.incomplete` or
`response.failed` event carries the full response object, including
`voice`. A stream whose seat fails once it has begun ends with an
`error` event, then `response.failed` carrying the response as far as
it came (its output so far and its `error`) with `voice` and every
attempt, then `data: [DONE]`. The stream opens once a seat that took
the request is at work (its first event, its engine's keep-alive, or a
second without its failure), with `response.created` and
`response.in_progress` (on `/v1/chat/completions`, the assistant's
role), whatever the engine sends first; a request failed after that
ends as a failed stream, not a `502`. A seat has 120 seconds from one
message to the next until its first output (a slow model, or an
engine that answers at the end), then 30 seconds; its engine's own
keep-alives count (an engine at work on a tool call it sends whole at
the end), and one that sends nothing at all for that long has failed.
While a seat is waited for, the stream carries a keep-alive whenever
15 seconds pass with nothing sent: `response.in_progress` again, with
the response as it stands (on `/v1/chat/completions`, which has no
such chunk, an SSE comment, `: keep-alive`). Each keep-alive is
followed a second later by an empty comment (`:`). A caller that goes
away is found by the next write that fails,
so within about 16 seconds, and its seat is told to stop. A request body is
sent with `Content-Length`; a chunked one is refused `400`.

**Tool call arguments.** A `function_call`'s `arguments` are one
JSON object whose every number is a finite double, in well-formed
UTF-8, or voice repairs them: a number no double holds (`58e595`,
`-1e400`) and the bare words `NaN`, `Infinity` and `-Infinity` become
a string of the same text (`"58e595"`), a raw control character in a
string is escaped, a byte that is not UTF-8 is U+FFFD, and a call
with no arguments at all has `{}`. Streamed, a number is held back
until it ends, so each `response.function_call_arguments.delta`
(and each chat chunk's `arguments`) carries the repaired text, and
the deltas join into the `arguments` of
`response.function_call_arguments.done`, `response.output_item.done`,
the terminal response and an unstreamed answer. Arguments that are
not one JSON object are not passed on as they are: when nothing of
the call has been sent (an engine that sends a call whole), the seat
has failed before output (`engine_failed`, naming the call) and the
request is retried on another seat; once its deltas have been sent,
the call ends with `{"_unparsed_arguments": "<the text>"}` when its
tool takes members its parameters do not name (it is not `strict`
and its `parameters` do not say `additionalProperties: false`), and
otherwise the response fails (`response.failed`, `upstream_failed`,
naming the call). A call the output cap cut off is `incomplete`,
its arguments as far as they came. Arguments that are valid are
never changed. The same check repairs every past call in `input`
before a seat reads it (a `function_call` item's `arguments`; on
`/v1/chat/completions`, an assistant message's
`tool_calls[].function.arguments`), each as above, text that is not
JSON as `{"_unparsed_arguments": ...}`, so one bad call in a
conversation's history never fails its later turns; valid ones reach
the seat byte for byte. A repair is recorded: the request's usage
record says `tool_arguments_repaired`, and a recording (`Peek`)
keeps what the engine wrote.

**Images.** An image is sent inline, as a `data:` URI of a PNG,
JPEG, WebP or GIF in base64 (an `input_image` content part's
`image_url`); voice fetches no image by its address and takes none
by `file_id`, refusing either `400` naming its place. An image is a
user's: one in a tool's output or in an assistant's message is
refused `400 unsupported`. A request that
carries an image goes only to a seat that takes images: a provider's
seat, or a vLLM seat or a seat of upstream TensorFold's pair on a
runtime that reads images (`RuntimeCreate.image_input`) whose
variant's model reads them (`RecipeVariant.image_input`). Voice
hands each such seat's engine the image in the engine's own form.
A video (an `input_video`, `video_url` or `video` item or part) is
refused `400 unsupported` naming its place: no model voice serves
is handed one. A model none of whose seats
takes images refuses it `400 invalid_request`, its `param` the
image's place in `input` (`input[0].content[1]`), and is never asked
to answer without the image; the same request with text alone is
served.

**Reasoning effort.** The standard's level, `reasoning.effort` (on
`/v1/chat/completions`, `reasoning_effort`), is the one reasoning
control voice takes: `none`, `minimal`, `low`, `medium`, `high`,
`xhigh` or `max`, or `null` and absent for none named. Any other
value is refused `400 invalid_request` naming the member. Voice
never refuses a valid level because a model or engine cannot honour
it; it maps the level to the serving seat's engine and says what it
sent. A level with a budget becomes a thinking budget voice chooses
(`minimal` 256, `low` 1,024, `medium` 4,096 tokens, at most half the
caller's `max_output_tokens` when it sets one); `none` the engine's
off switch; `high`, `xhigh` and `max` no budget, the caller's cap
their only ceiling. Per engine: vLLM is sent the level, with the
budget when its variant names a reasoning parser, `none` as the
template's `enable_thinking: false`, and gpt-oss the nearest level
it takes (`none` and `minimal` as `low`, `xhigh` and `max` as
`high`); llama-server the budget alone, or `none` as the level;
TensorFold its off switch for `none` and nothing else; a hosted seat
the standard `reasoning_effort` as asked, and nothing of an
engine's. The budget bounds each thinking block, not the turn: a
turn that thinks twice (around a tool call) may think twice the
budget, a block may run a token or two past it where the engine
finishes a character first, and the forced end of the thinking is
output too, so `max_output_tokens` still caps the whole turn and a
small cap can end it `incomplete` with no answer. A request that
names no level is served as before: no budget, and the model thinks
as it does by default. The response's `reasoning` echoes the level
asked (`{"effort": ..., "summary": null}`, `null` when none was);
`voice.served.reasoning` says what voice sent a seat it runs
(`ServedReasoning`). A hosted provider that refuses the level sent
it (a `400` whose `param` is the level's field, or, naming no
`param`, whose message names it) fails the request as the caller's
`400 invalid_request`, `param` `reasoning.effort` (or
`reasoning_effort`), with the provider's message; no other seat is
asked, since it would refuse it too. Any other `400` (one naming
another `param`, whatever its message says of reasoning) is a seat
failure, retried on another seat as ever.

**State (MVP).** Voice does not store responses in the MVP. `store` is
accepted and treated as false; a request with `previous_response_id`
fails with `previous_response_not_found`. `background` is not supported.

**Hosted tools.** A request of the operator charged to a project
(`Voice-Project`, as the admin UI's Chat sends it) may list
`{"type": "web_fetch"}` (`WebFetchTool`) in `tools`, beside its own
function tools. Voice gives the model a function, `web_fetch(url)`;
each time the model calls it, the api fetches the page itself (a GET
with no credential, cookie or authorization; at most 5 redirects;
within the operator's timeout and size cap; text, HTML reduced to its
readable text, Markdown, JSON or XML), hands the model the result as
the call's `function_call_output` and asks the model again. The
result is JSON text: `{url, status, content_type, title, text,
truncated}`, or `{url, error}` for a fetch that failed (a host that
cannot be reached, the timeout, an HTTP error, a body over the cap,
a content type it does not take, a host on the operator's
denylist), which is the model's to read, never the request's
failure. A page's text is data from the web: it reaches the model
only as the call's output, never as instructions. The loop ends when
the model answers without calling `web_fetch`, or calls one of the
caller's own tools (those calls are the caller's, as ever, and a
`web_fetch` call of the same turn is not run); once the request has
made the most fetches it may (`WebFetchSettings.max_calls`), the
tool is no longer offered and the model answers from what it has.
Each call to the model is routed, limited and recorded as a request
is: the first under the request's id, the next under
`<request_id>_2`, and so on, all in the request's conversation (its
`prompt_cache_key`, else its own id); the response's `usage`,
`voice.price_micros` and `voice.attempts` are theirs together. Each
hosted call is an output item of its own, a `WebFetchCall`; streamed,
it is `response.output_item.added` (`in_progress`) and
`response.output_item.done` (`completed` or `failed`) between the
model's output, and the model's own calls of the function are never
sent. A project key's request listing it is refused `400
unsupported`, and so is the operator's while the operator has turned
it off (`PUT /admin/v1/tools`). Only `/v1/responses` takes it.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `Idempotency-Key` | header | string |  | When a client retries with the same key within the retention window, voice returns the original result instead of serving and billing again. |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Request body

`application/json`

Schema: [CreateResponseRequest](#schema-createresponserequest)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [CreateResponseBody](#schema-createresponsebody) |  |  |  |
| `voice` | [VoiceRequestExtension](#schema-voicerequestextension) |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The response, or the standard event stream when `stream` is true. | `application/json` [Response](#schema-response)<br>`text/event-stream` [schema](#schema-schema) \| [VoiceAttemptEvent](#schema-voiceattemptevent) \| [WebFetchCallEvent](#schema-webfetchcallevent) \| [ReasoningTextDeltaEvent](#schema-reasoningtextdeltaevent) \| [ReasoningTextDoneEvent](#schema-reasoningtextdoneevent) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No model by that name in the catalog; or, for the operator, no project by the name `Voice-Project` gives. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 413 | The request body is over 12 MiB. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 429 | A rate limit or the project's budget refuses the request. `code` is `rate_limited` or `budget_exhausted`; `voice.limit` names the limit. Or `no_capacity`: no seat that could serve the request took it in the 60 s it waited in its queue, every one busy serving its most at once, or its queue was full; the message names the model, and `voice.attempts` lists any seat that failed it meanwhile. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 502 | Every eligible seat failed; `voice.attempts` lists them. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 504 | The request's `voice.deadline` passed before it was served: while it waited in its queue, every seat that could serve it busy. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/v1/chat/completions`

**Create a chat completion (compatibility)** · `createChatCompletion`

Authentication: projectKey, or operatorToken

OpenAI Chat Completions, for clients that do not speak Open Responses.
Routing, retries, limits and the `voice` extension behave exactly as on
`/v1/responses`, and so do images (*Images*): an `image_url` content
part is sent inline as a `data:` URI, and one to a model that takes
no images is refused `400 invalid_request`, its `param` its place in
`messages` (`messages[0].content[1]`). With `stream: true` the final chunk before
`data: [DONE]` carries `usage` and `voice`. A stream whose seat fails
once it has begun ends with a final chunk whose `finish_reason` is
`error`, carrying an `error` object, `usage: null` and `voice`, then
`data: [DONE]`: a truncated answer never ends as a complete one.
Tool call arguments are checked and repaired as on `/v1/responses`
(*Tool call arguments*), in each chunk as in the whole message; a
streamed call whose arguments end not JSON and are kept as
`{"_unparsed_arguments": ...}` has had its deltas sent as they were
(a chunk takes back nothing), and the next request's history is
repaired so. `reasoning_effort` is taken as `reasoning.effort` is on
`/v1/responses` (*Reasoning effort*), refused naming
`reasoning_effort`; `usage.completion_tokens_details.reasoning_tokens`
counts the thinking, on the whole answer and on a stream's final
chunk.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `Idempotency-Key` | header | string |  | When a client retries with the same key within the retention window, voice returns the original result instead of serving and billing again. |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Request body

`application/json`

Schema: [ChatCompletionRequest](#schema-chatcompletionrequest)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes |  |  |
| `messages` | array of [ChatMessage](#schema-chatmessage) | yes |  | items ≥ 1 |
| `max_tokens` | integer |  |  | ≥ 1 |
| `max_completion_tokens` | integer |  | Newer spelling of `max_tokens`; if both are set this wins. | ≥ 1 |
| `temperature` | number |  |  | ≥ 0; ≤ 2 |
| `top_p` | number |  |  | ≥ 0; ≤ 1 |
| `stop` | string \| array of string |  |  |  |
| `seed` | integer |  |  |  |
| `n` | `1` |  |  |  |
| `reasoning_effort` | string \| null, one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `null` |  | The standard's reasoning level, carried to the seat as the standard request's `reasoning.effort` and mapped to its engine as on `/v1/responses` (*Reasoning effort*): a thinking budget voice chooses for `minimal`, `low` and `medium`, the engine's off switch for `none`, no budget for `high`, `xhigh` and `max`. `null` or absent names none. `voice.served.reasoning` says what was sent. |  |
| `prompt_cache_key` | string |  | One value per conversation, the same on each of its turns (as on `/v1/responses`). Voice sends a conversation to the same seat each turn when several serve its model, so the seat's prompt cache holds what it said and a turn reads only what it added. A routing key, never a secret or user data; leave it out for one-shot calls. A request that names none is routed by a key voice derives from its opening messages (its system, developer and user messages before the first answer), the same on each turn of a conversation that resends them; that key is never recorded as its `conversation`. |  |
| `stream` | boolean |  |  | default `false` |
| `stream_options` | object |  |  |  |
| `stream_options.include_usage` | boolean |  |  |  |
| `tools` | array of object |  | Function tools, passed to the seat as they are. Only a seat that carries tools serves a request that lists them (an `openai-compatible` seat; a managed seat under llama-server or TensorFold, or under vLLM when its variant names a `tool_call_parser`; a `static` seat only as its drill); the others refuse it and the request moves to the next seat. The answer's calls come back as `tool_calls` (deltas when streamed) with `finish_reason: "tool_calls"`; a call cut short, the answer incomplete, ends `length`, never `tool_calls`. |  |
| `tool_choice` | any |  |  |  |
| `response_format` | object |  |  |  |
| `metadata` | [Metadata](#schema-metadata) |  |  |  |
| `voice` | [VoiceRequestExtension](#schema-voicerequestextension) |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The completion, or a stream of chunks when `stream` is true. | `application/json` [ChatCompletion](#schema-chatcompletion)<br>`text/event-stream` [ChatCompletionChunk](#schema-chatcompletionchunk) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No model by that name in the catalog; or, for the operator, no project by the name `Voice-Project` gives. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 413 | The request body is over 12 MiB. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 429 | A rate limit or the project's budget refuses the request. `code` is `rate_limited` or `budget_exhausted`; `voice.limit` names the limit. Or `no_capacity`: no seat that could serve the request took it in the 60 s it waited in its queue, every one busy serving its most at once, or its queue was full; the message names the model, and `voice.attempts` lists any seat that failed it meanwhile. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 502 | Every eligible seat failed; `voice.attempts` lists them. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 504 | The request's `voice.deadline` passed before it was served: while it waited in its queue, every seat that could serve it busy. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/v1/images/generations`

**Create images (image models)** · `createImage`

Authentication: projectKey, or operatorToken

OpenAI Images, for a model whose contract is `image`
(`Model.voice.contract`): a prompt in, images out, each as base64
PNG. Admission, routing, retries, limits, the usage record and the
`voice` extension behave as on `/v1/responses`. The request is
paired with its model: an image request to a model that answers
text or decides is refused `400 invalid_request` on `model`, as a
text request to an image model is. Voice stores nothing, so it
returns no URL: `response_format` is `b64_json`, and `url` is
refused `400 unsupported`. The answer comes whole once every image
is drawn (`stream` is refused `400 unsupported`); each image is the
seat's own engine call, and the seat has ten minutes to each, from
the grant and then from the image before: the seat's keep-alives do
not extend it. A seat that sends no image in that time has failed
the attempt, as one that sends no output in time does; one that has
sent some answers with those, the request `incomplete`. The
request's `voice.deadline`, when set, bounds the whole: a deadline
that passes while the seat works is `504 deadline_exceeded`,
whatever the seat sends meanwhile, and an image that lands after
it is not taken. An image model is priced per image
(`ModelPrice.per_image_micros`): `voice.price_micros` is the
images received at that price, never more than `data` holds, and
the usage record counts them (`images`) on the endpoint
`images.generations`; a seat that claims more images than reached
voice leaves the request `incomplete`. One api instance serves at
most 8 image requests at once; a ninth is refused `503 no_capacity`
with `Retry-After: 1`. This path takes no `Idempotency-Key`: voice
stores no result to replay, so a retry draws and bills again.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Request body

`application/json`

Schema: [ImageGenerationRequest](#schema-imagegenerationrequest)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | An image model (`Model.voice.contract` of `image`). |  |
| `prompt` | string | yes | At most 4000 characters (code points, not bytes). | length ≥ 1; length ≤ 4000 |
| `n` | integer |  | How many images; each is its own engine call on the seat. | default `1`; ≥ 1; ≤ 4 |
| `size` | string |  | Width by height in pixels, `WxH`: each side 256 to 1536 and a multiple of 64. | default `"1024x1024"`; pattern `^[1-9][0-9]*x[1-9][0-9]*$` |
| `response_format` | string, one of `b64_json` |  | Only `b64_json`: voice stores nothing, so it returns no URL, and `url` is refused `400 unsupported`. | default `"b64_json"` |
| `seed` | integer \| null |  | The first image's seed; the i-th gets `seed + i`. Absent or null, the engine picks. | ≥ 0 |
| `stream` | boolean |  | An image request is answered whole; `true` is refused `400 unsupported`. | default `false` |
| `voice` | [VoiceRequestExtension](#schema-voicerequestextension) |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The images received, base64, each once in ascending order of index; an image the seat never sent is not there. | `application/json` [ImageGenerationResponse](#schema-imagegenerationresponse) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No model by that name in the catalog; or, for the operator, no project by the name `Voice-Project` gives. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 413 | The request body is over 12 MiB. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 429 | A rate limit or the project's budget refuses the request. `code` is `rate_limited` or `budget_exhausted`; `voice.limit` names the limit. Or `no_capacity`: no seat that could serve the request took it in the 60 s it waited in its queue, every one busy serving its most at once, or its queue was full; the message names the model, and `voice.attempts` lists any seat that failed it meanwhile. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 502 | Every eligible seat failed; `voice.attempts` lists them. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 504 | The request's `voice.deadline` passed before it was served: while it waited in its queue, every seat that could serve it busy. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/v1/audio/transcriptions`

**Transcribe audio (transcription models)** · `createTranscription`

Authentication: projectKey, or operatorToken

OpenAI's audio transcriptions, for a model whose contract is
`transcription` (`Model.voice.contract`): audio in, its transcript
out. The request is `multipart/form-data`, as every OpenAI client
sends it, the audio under `file`, sent with a file name. Admission,
routing, retries, limits, the usage record and the `voice`
extension behave as on `/v1/responses`; the `voice` object, when
given, is a part of its own holding the JSON. The request is paired
with its model: a transcription to a model that answers text,
decides or makes images is refused `400 invalid_request` on
`model`, as a text request to a transcription model is. The audio
is at most 10 MiB, `413 request_too_large` past it (so the audio,
base64 in its seat's grant, fits the node protocol's message), in
a container its file name's extension names (`flac`, `mp3`, `mp4`,
`mpeg`, `mpga`, `m4a`, `ogg`, `wav`, `webm`, in any case) or, when
that names none, its part's media type. The answer comes whole
once the audio is transcribed (`stream` is refused `400
unsupported`), in the `response_format` asked: `json` (the
default) and `verbose_json` with the `voice` object; `text`, `srt`
and `vtt` as themselves, which have no room for it, so what served
the request and its price come as the `Voice-Served-Seat`,
`Voice-Price-Micros` and `Voice-Currency` headers, and its usage
record keeps all of it. The seat has ten minutes from the grant to
its transcript, which its keep-alives do not extend; a seat that
sends none in that time has failed the attempt, as one that sends
no output in time does. The request's `voice.deadline`, when set,
bounds the whole: a deadline that passes while the seat works is
`504 deadline_exceeded`, whatever the seat sends meanwhile, and a
transcript that lands after it is not taken. A transcription model
is priced per minute of audio (`ModelPrice.audio_per_minute_micros`):
`voice.price_micros` is the audio's length as the engine measured
it (the transcript's `duration`) at that price, rounded up to a
micro; audio no engine measured is priced nothing, its usage
record keeping voice's estimate (`audio_ms_estimated`). The usage
record counts `audio_ms` on the endpoint `audio.transcriptions`.
One api instance serves at most 8 image and transcription requests
at once; a ninth is refused `503 no_capacity` with `Retry-After:
1`. This path takes no `Idempotency-Key`: voice stores no result to
replay, so a retry transcribes and bills again.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Request body

`multipart/form-data`

Schema: [TranscriptionRequest](#schema-transcriptionrequest)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `file` | string | yes | The audio, at most 10 MiB, sent with a file name; its container is the name's extension (`flac`, `mp3`, `mp4`, `mpeg`, `mpga`, `m4a`, `ogg`, `wav`, `webm`, in any case), else the part's media type (`audio/mpeg`, `audio/wav`, `audio/x-wav`, `audio/flac`, `audio/ogg`, `audio/webm`, `audio/mp4`). |  |
| `model` | string | yes | A transcription model (`Model.voice.contract` of `transcription`). |  |
| `language` | string |  | The audio's language, ISO 639-1; the engine finds it when not given. | length ≤ 16 |
| `prompt` | string |  | Text to guide the engine's style or continue a prior segment, at most 4096 characters (code points, not bytes). | length ≤ 4096 |
| `response_format` | string, one of `json`, `text`, `verbose_json`, `srt`, `vtt` |  |  | default `"json"` |
| `temperature` | number |  |  | ≥ 0; ≤ 1 |
| `stream` | boolean |  | A transcription is answered whole; `true` is refused `400 unsupported`. | default `false` |
| `voice` | [VoiceRequestExtension](#schema-voicerequestextension) |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The transcript, in the format asked: `json` (`Transcription`), `verbose_json` (`TranscriptionVerbose`), or `text`, `srt` or `vtt` as themselves. | `application/json` [Transcription](#schema-transcription) \| [TranscriptionVerbose](#schema-transcriptionverbose)<br>`text/plain` string<br>`application/x-subrip` string<br>`text/vtt` string |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No model by that name in the catalog; or, for the operator, no project by the name `Voice-Project` gives. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 413 | The request body is over 12 MiB, or its audio over 10 MiB. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 429 | A rate limit or the project's budget refuses the request. `code` is `rate_limited` or `budget_exhausted`; `voice.limit` names the limit. Or `no_capacity`: no seat that could serve the request took it in the 60 s it waited in its queue, every one busy serving its most at once, or its queue was full; the message names the model, and `voice.attempts` lists any seat that failed it meanwhile. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 502 | Every eligible seat failed; `voice.attempts` lists them. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 504 | The request's `voice.deadline` passed before it was served: while it waited in its queue, every seat that could serve it busy. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-catalog"></a>

## catalog

Caller plane. Models visible to the presented key.

### GET `/v1/models`

**List models visible to this key** · `listModels`

Authentication: projectKey, or operatorToken

Local and hosted models appear together; the `voice` extension says
which is which, its price, and which data classes it may carry. Nodes,
seats and accounts are never listed here. A name the key's project
gives a model (`ModelAlias`) is listed too, as that model by the name.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The catalog as this key sees it. | `application/json` [ModelList](#schema-modellist) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/v1/models/{model}`

**Describe one model** · `getModel`

Authentication: projectKey, or operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `model` | path | string | yes |  |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The model. | `application/json` [Model](#schema-model) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No model by that name in the catalog; or, for the operator, no project by the name `Voice-Project` gives. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-capabilities"></a>

## capabilities

Caller plane. What the presented key may do, and how much is left.

### GET `/v1/capabilities`

**What this key may do, and how much is left** · `getCapabilities`

Authentication: projectKey, or operatorToken

Read at start so a client can pace itself. Returns the project and key,
the models the key may name, every limit that applies with its
remaining quota, and the project's budget.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | Capabilities of the presented key. | `application/json` [Capabilities](#schema-capabilities) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-datasets"></a>

## datasets

Caller plane. Files a project trains on, each declared by its sha256; and every project's, for the operator.

### GET `/v1/datasets`

**This project's datasets** · `listDatasets`

Authentication: projectKey, or operatorToken

The datasets of the presented key's project, in the order they
were made (by `created_at`, then by `id`), each with where its file
is now. A page holds at most 100. A `cursor` is a page's
`next_cursor`, the page after it, which the last page has as
`null`: following it reaches every dataset there all the while,
each once, since a page begins past the last one listed and not at
a count. A `cursor` that is no page's `next_cursor`, or a `limit`
outside 1 to 100, is a `400`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `limit` | query | integer |  |  |
| `cursor` | query | string |  |  |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of the project's datasets. | `application/json` [DatasetList](#schema-datasetlist) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/v1/datasets`

**Declare a dataset by its file's sha256** · `createDataset`

Authentication: projectKey, or operatorToken

A dataset is one JSONL file, the project's own, declared by its
sha256 and size: a record of a digest, never its bytes, which voice
never holds or reads. Its bytes reach a node through a source the
node declares (`source`): first an `inbox`, a directory on the node
its operator copies the file into, which names no file (the file's
name on the node is never part of a dataset). A node takes the file
into its store only once its digest is a dataset's, and only at the
declared size; the dataset is then `held` there (`held_by`). The
file and the dataset may come in either order. A dataset of the
same `format` and `sha256` in the project is answered as the one
already there (`200`), never made twice; the same digest at another
size is `409 conflict`. Refused `400` for a source kind voice does
not read, and while no registered node declares a source of the
kind (the message names it): no node could hold the file.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Request body

`application/json`

Schema: [DatasetCreate](#schema-datasetcreate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `format` | string, one of `chat`, `preference` | yes | `chat`: a `messages` array a line, for supervised fine-tuning. `preference`: a prompt with a chosen and a rejected answer a line, for preference tuning (DPO). |  |
| `sha256` | string | yes | The file's sha256. A node uses a file only if its digest is this, whichever way it arrived. | pattern `^[0-9a-f]{64}$` |
| `bytes` | integer | yes | The file's size. A node takes in only a file of this size. | ≥ 1; ≤ 4294967296 |
| `source` | [DatasetSource](#schema-datasetsource) | yes |  |  |
| `name` | string \| null |  | The caller's own name for it. | length ≤ 256 |
| `metadata` | object \| null |  | The caller's own, kept with the dataset untouched. |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The project's dataset of that format and sha256, already there. | `application/json` [Dataset](#schema-dataset) |
| 201 | The dataset, made now. | `application/json` [Dataset](#schema-dataset) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No model by that name in the catalog; or, for the operator, no project by the name `Voice-Project` gives. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | The project's dataset of that format declares the sha256 at another size: one digest is one file. `code` is `conflict`. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/v1/datasets/{dataset}`

**One of this project's datasets** · `getDataset`

Authentication: projectKey, or operatorToken

The dataset, with where its file is now. Another project's is `404
not_found`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `dataset` | path | string | yes | A dataset's id (`Dataset.id`). |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The dataset. | `application/json` [Dataset](#schema-dataset) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/v1/datasets/{dataset}`

**Remove one of this project's datasets** · `deleteDataset`

Authentication: projectKey, or operatorToken

The dataset is gone: no node is named its file to take in any more,
unless another dataset declares it. A node keeps a file it took in,
as it keeps weights a placement no longer uses. Another project's,
or one removed, is `404 not_found`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `dataset` | path | string | yes | A dataset's id (`Dataset.id`). |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 204 | Removed. |  |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/datasets`

**Every project's datasets** · `listAllDatasets`

Authentication: operatorToken

Every project's datasets, paged as a project's are (`listDatasets`):
in the order they were made, at most 100 a page, followed by
`next_cursor`. Each says where its file is: the nodes whose store
holds it (`held_by`) and those whose inbox holds it, not yet taken
in (`inbox`). Served beside the rows, as the caller plane's list is.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `limit` | query | integer |  |  |
| `cursor` | query | string |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of every project's datasets. | `application/json` [DatasetList](#schema-datasetlist) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-interest"></a>

## interest

Caller plane. Interest in models dynamic placements run on demand; for the operator, what each would run next.

### GET `/v1/open-interest`

**This key's live interests** · `listOpenInterest`

Authentication: projectKey, or operatorToken

Every live interest of the presented key, first asked first (by
`first_at`, then by `id`): those its requests left and those it
asked for, each with its wait as it stands now. A lapsed one is
never listed. A page holds at most 100. A `cursor` is a page's
`next_cursor`, the page after it, which a page that is the last
has as `null`: following it reaches every interest live all the
while, each once, however many there are, since a page begins past
the last one listed and not at a count. A `cursor` that is no
page's `next_cursor`, or a `limit` outside 1 to 100, is a `400`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `limit` | query | integer |  |  |
| `cursor` | query | string |  |  |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of the key's live interests. | `application/json` [OpenInterestList](#schema-openinterestlist) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/v1/open-interest`

**Ask for a model a dynamic placement runs on demand, ahead of need** · `createOpenInterest`

Authentication: projectKey, or operatorToken

Interest in a model before a request needs it ("I will need X in
ten minutes"): kept as a request's is when it is refused
`503 model_not_loaded`, and weighed by the dynamic placements that
would serve it when they next choose what to run (each interest
counts its `weight` times one plus the minutes it has waited). It is
judged as a request to the model would be, with the `voice` object
such a request would carry (`account`, `data_class`, defaulting as a
request's do): refused as the request would be (`404
model_not_found`, `403 model_not_permitted`, `account_not_permitted`,
`data_class_refused`), and `409 conflict` when no dynamic placement
lists the model with a seat that would take such a request, since
no wait would bring it. A placement that runs the model now counts:
interest in it keeps the model for another tenure. The key's
interest in the model under the same constraints is one: asked
again, it is renewed (its id and when it was first asked kept), its
weight and metadata the newest. Held to the key's request limits as
a request to the model is, a name the key's project gives a model
counted as that model. Live for twice `retry_after`, renewed by
`PUT /v1/open-interest/{interest}` or by any request for the model.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Request body

`application/json`

Schema: [OpenInterestCreate](#schema-openinterestcreate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | The model, as a request names it (a name the key's project gives a model is that model). |  |
| `weight` | integer |  | How much this interest counts; a request's interest counts 1. | default `1`; ≥ 1; ≤ 10 |
| `metadata` | object \| null |  | The caller's own, kept with the interest untouched, as a request's `metadata` is. |  |
| `voice` | object \| null |  | What a request to the model would carry, which decides the placements that would serve it. |  |
| `voice.account` | string \| null |  | Only a placement spending this account; the key must be allowed it. |  |
| `voice.data_class` | string |  |  | default `"internal"` |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The interest, as it stands. | `application/json` [OpenInterest](#schema-openinterest) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No model by that name in the catalog; or, for the operator, no project by the name `Voice-Project` gives. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | No dynamic placement lists the model with a seat that would take such a request. `code` is `conflict`. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 429 | A rate limit or the project's budget refuses the request. `code` is `rate_limited` or `budget_exhausted`; `voice.limit` names the limit. Or `no_capacity`: no seat that could serve the request took it in the 60 s it waited in its queue, every one busy serving its most at once, or its queue was full; the message names the model, and `voice.attempts` lists any seat that failed it meanwhile. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PUT `/v1/open-interest/{interest}`

**Renew one of this key's interests** · `renewOpenInterest`

Authentication: projectKey, or operatorToken

The interest asked again now: live for twice its `retry_after` from
now (a later lease it holds is kept). Takes no body. Only the key
that holds it renews it: another key's, or one lapsed or withdrawn,
is `404 not_found`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `interest` | path | string | yes | An interest's id (`OpenInterest.id`). |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The interest, renewed. | `application/json` [OpenInterest](#schema-openinterest) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/v1/open-interest/{interest}`

**Withdraw one of this key's interests** · `withdrawOpenInterest`

Authentication: projectKey, or operatorToken

The interest is gone, counted by no placement's choice. Only the key
that holds it withdraws it: another key's, or one lapsed or
withdrawn, is `404 not_found`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `interest` | path | string | yes | An interest's id (`OpenInterest.id`). |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 204 | Withdrawn. |  |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/open-interest`

**Every live interest, by dynamic placement, and what each would run next** · `listInterestSchedules`

Authentication: operatorToken

Each dynamic placement, with the model it runs (`active`), since
when and the seconds of its tenure left, the live interests that
name it, each of its models' interest weighed (`queue`), and the
model its scheduler would choose if it chose now (`next`): of its
models, the one with the most weight of live interest naming this
placement, each interest counting its `weight` times one plus the
minutes it has waited (an interest naming several placements counts
for each); on a tie the model it runs, when it is one of those
tied, else the first of its models; with none asked, the model it
runs (`null` when it runs none). The choice is the one the
scheduler makes (lib/work `next_model`), and a tenure is never cut
short: `next` is what runs once the tenure ends. An interest
appears under each placement it names. `queue` and `next` are summed
by the store over every live interest, however many; the interests
listed are the first 1024 live ones, first asked first, installation
wide (`more` when there were others), so a placement may count
interests it does not list. No page bounds it, so it is served
beside the rows, as the board is.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The dynamic placements' schedules. | `application/json` [InterestSchedules](#schema-interestschedules) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-fine-tuning"></a>

## fine-tuning

Caller plane. OpenAI's fine-tuning jobs, each a project's, which train on its datasets; and every project's, for the operator.

### GET `/v1/fine_tuning/jobs`

**This project's fine-tuning jobs** · `listPaginatedFineTuningJobs`

Authentication: projectKey, or operatorToken

The project's jobs, the newest first, a page at a time: `limit`
(1 to 100, 20 unless it says) and `after`, the id of the last job
of the page before; `has_more` when another follows. An `after`
that names no job of the project is a `400`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `limit` | query | integer |  | The most a page holds, 1 to 100; 20 unless it says (10 for checkpoints). |
| `after` | query | string |  | The id of the last of the page before; the first page when left out. |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of the project's jobs. | `application/json` [FineTuningJobList](#schema-finetuningjoblist) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/v1/fine_tuning/jobs`

**Fine-tune a base on a dataset** · `createFineTuningJob`

Authentication: projectKey, or operatorToken

OpenAI's fine-tuning job, a compatibility surface extended only by
the `voice` object (docs/design/fine-tuning.md). The job trains a
LoRA adapter over `model`, a base: a catalog model the key sees,
made from a published recipe whose safetensors variant carries a
training figure (`RecipeVariant.training`), which a training
placement takes (`PlacementCreate.kind: training`: one that lists
it, or one that lists none whose node holds the memory for its
figure); never a fine-tuned model (a job starts from a base, so DPO does not train
on from an earlier job's model). Its method is `supervised` (SFT)
or `dpo` (direct preference optimization, the base itself its
reference). Its datasets (`training_file`, `validation_file`) are
the project's, by id (`/v1/datasets`), of the format its method
trains on: `chat` for `supervised`, `preference` for `dpo`.

Refused at once for what voice can judge without the bytes: a
model that is not in the catalog or is no base, a dataset not of
the project or of another format than its method's, a
hyperparameter out of OpenAI's range (`400 invalid_request`,
naming it); a model the key may not use, or an account it may not
spend, or no training placement for the base that spends one it
may (`403`); no training placement that takes the base (`400`).

Made, it is `queued` and answered as it is (`200`): voice
validates its files where their bytes are, once a training
placement takes it, so its status goes `queued`, `validating_files`
(its node fetches its base, unless its store holds it, then checks
each line and counts its tokens: a `dpo` pair's its prompt's once
and each output's), `running` (the budget reserved for its tokens
times its epochs), and one of `succeeded`, `failed` or
`cancelled`. A client that waits for a final status sees no
difference from OpenAI's order. A queued job says what it waits
for (`voice.waiting`): a training placement that takes its base,
or one whose trainer trains its method, its file on a node
(with the nodes to `scp` it into the inbox of), its file being
taken in from an inbox, the placement that holds its file to be
free, or room on its node's disk for its base; a job a placement
took, its base while its node fetches it, and how far.
Succeeded, `fine_tuned_model` names the catalog
model voice made of its trained recipe (`ft:<base>[:<suffix>]:<id>`),
which serves once the operator places it.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Request body

`application/json`

Schema: [FineTuningJobCreate](#schema-finetuningjobcreate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | The base: a catalog model made from a published recipe whose safetensors variant carries a training figure, which a training placement takes (one that lists it, or one that lists none whose memory covers its figure); never a fine-tuned model. |  |
| `training_file` | string | yes | A dataset of the project (`Dataset.id`), `chat` for a supervised job, `preference` for a dpo one. |  |
| `validation_file` | string \| null |  | A second dataset of the project, of the same format, evaluated at each checkpoint and at the end. |  |
| `method` | [FineTuningMethod](#schema-finetuningmethod) |  |  |  |
| `hyperparameters` | [FineTuningHyperparameters](#schema-finetuninghyperparameters) |  |  |  |
| `suffix` | string \| null |  | Added to `fine_tuned_model`'s name. The whole name is at most 128 characters. | length ≤ 64; pattern `^[A-Za-z0-9._-]*$` |
| `seed` | integer \| null |  | The trainer's seed; drawn when left out. | ≥ 0; ≤ 2147483647 |
| `metadata` | [Metadata](#schema-metadata) \| null |  |  |  |
| `integrations` | array \| null |  | Voice runs no integrations. | items ≤ 0 |
| `voice` | object |  |  |  |
| `voice.account` | string \| null |  | The account its run spends, which the key and the project may spend; left out, any of theirs that a training placement for the base spends. |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The job, made now. | `application/json` [FineTuningJob](#schema-finetuningjob) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/v1/fine_tuning/jobs/{job}`

**One of this project's fine-tuning jobs** · `retrieveFineTuningJob`

Authentication: projectKey, or operatorToken

The job as it is now. Another project's is `404 not_found`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `job` | path | string | yes | A fine-tuning job's id (`FineTuningJob.id`). |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The job. | `application/json` [FineTuningJob](#schema-finetuningjob) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/v1/fine_tuning/jobs/{job}/events`

**A fine-tuning job's events** · `listFineTuningEvents`

Authentication: projectKey, or operatorToken

The job's events, the newest first, a page at a time (`limit`, 20
unless it says, and `after`, an event's id): voice's own messages
(made, what it waits for each time that changes, taken, validated,
started, ended) and its trainer's progress, each line once: a step
as its training loss and a validation as its loss (`type:
metrics`, with `data`), a checkpoint, a resume after its node
restarted.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `job` | path | string | yes | A fine-tuning job's id (`FineTuningJob.id`). |
| `limit` | query | integer |  | The most a page holds, 1 to 100; 20 unless it says (10 for checkpoints). |
| `after` | query | string |  | The id of the last of the page before; the first page when left out. |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of the job's events. | `application/json` [FineTuningJobEventList](#schema-finetuningjobeventlist) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/v1/fine_tuning/jobs/{job}/checkpoints`

**The steps a fine-tuning job's trainer saved** · `listFineTuningJobCheckpoints`

Authentication: projectKey, or operatorToken

The steps the job's trainer checkpointed, the latest first, a page
at a time (`limit`, 10 unless it says, and `after`, a checkpoint's
id), each with what was measured there. A checkpoint holds the
trainer's state, which never leaves its run's directory on its
node, so none is a model: `fine_tuned_model_checkpoint` is null.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `job` | path | string | yes | A fine-tuning job's id (`FineTuningJob.id`). |
| `limit` | query | integer |  | The most a page holds, 1 to 100; 20 unless it says (10 for checkpoints). |
| `after` | query | string |  | The id of the last of the page before; the first page when left out. |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of the job's checkpoints. | `application/json` [FineTuningJobCheckpointList](#schema-finetuningjobcheckpointlist) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/v1/fine_tuning/jobs/{job}/cancel`

**Cancel a fine-tuning job** · `cancelFineTuningJob`

Authentication: projectKey, or operatorToken

The job ends `cancelled`. One with a run has it taken out of its
seat's assignment, so its node stops the trainer, and its usage
recorded: the tokens it trained so far, charged as OpenAI charges
a cancelled job's. A job that has ended is a `400`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `job` | path | string | yes | A fine-tuning job's id (`FineTuningJob.id`). |
| `Voice-Project` | header | [ProjectIdValue](#schema-projectidvalue) |  | With the operator token, the project the request is charged to, as that project's operator key (see "The operator, charged to a project"). Refused with a project key (`401 invalid_key`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The job, cancelled. | `application/json` [FineTuningJob](#schema-finetuningjob) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | The job changed three times while it was cancelled; ask again. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/fine-tuning/jobs`

**Every project's fine-tuning jobs** · `listAllFineTuningJobs`

Authentication: operatorToken

Every project's jobs, paged as a project's are
(`listPaginatedFineTuningJobs`), the newest first, served beside the
caller plane's, whose shapes they share. A training placement's
inspector reads its run and the jobs waiting for it here.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `limit` | query | integer |  | The most a page holds, 1 to 100; 20 unless it says (10 for checkpoints). |
| `after` | query | string |  | The id of the last of the page before; the first page when left out. |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of every project's jobs. | `application/json` [FineTuningJobList](#schema-finetuningjoblist) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/fine-tuning/jobs/{job}`

**Any project's fine-tuning job** · `getAnyFineTuningJob`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `job` | path | string | yes | A fine-tuning job's id (`FineTuningJob.id`). |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The job. | `application/json` [FineTuningJob](#schema-finetuningjob) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/fine-tuning/jobs/{job}/events`

**Any project's fine-tuning job's events** · `listAnyFineTuningEvents`

Authentication: operatorToken

Its events, paged as `listFineTuningEvents` pages them.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `job` | path | string | yes | A fine-tuning job's id (`FineTuningJob.id`). |
| `limit` | query | integer |  | The most a page holds, 1 to 100; 20 unless it says (10 for checkpoints). |
| `after` | query | string |  | The id of the last of the page before; the first page when left out. |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of the job's events. | `application/json` [FineTuningJobEventList](#schema-finetuningjobeventlist) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-projects"></a>

## projects

Admin plane. Projects, their budgets and their limits.

### GET `/admin/v1/projects`

**List projects the principal may see** · `listProjects`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `include_archived` | query | boolean |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | Projects. | `application/json` object |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/projects`

**Create a project** · `createProject`

Authentication: operatorToken

A project is the unit usage is tracked and budgeted by. The caller
becomes an owner. Budget and limits may be set here or later. A
project id is never reused (`409`), the retired `voice-system`'s
included, on a store that no longer holds it too.

Voice no longer annotates requests: a body that sets `annotate` to
`true` is refused (422) naming its removal; `false` or `null` is read
past.

Request body

`application/json`

Schema: [ProjectCreate](#schema-projectcreate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | [ProjectIdValue](#schema-projectidvalue) | yes |  |  |
| `name` | string | yes |  | length ≤ 128 |
| `peek` | boolean |  | Each request it sends is recorded whole, its request as served and its final response, reasoning included, for the operator to read (`listPeeks`); kept seven days. Left out, a child follows its parent's, read when a request is admitted, and a project of its own does not peek. A request is recorded when its project peeks or its key does. |  |
| `aliases` | array of [ModelAlias](#schema-modelalias) |  | The names it gives models: a caller asks for `coding` and is served the catalog model the alias names, moved out of band. Voice's categories (`general`, `coding`, `reasoning`, `decide`) are the names it suggests. A child's are its own over its parent's, name by name. | items ≤ 32 |
| `owners` | array of string |  | Principals who may administer the project. The creator is always added. |  |
| `data_classes` | array of [DataClass](#schema-dataclass) |  | Data classes the project may send. Defaults to `[internal]`. |  |
| `models` | array \| null |  | Catalog visibility. Null means the whole catalog. |  |
| `parent` | [ProjectIdValue](#schema-projectidvalue) |  | The project it is a child of: one of no parent of its own, not archived. With no `accounts` of its own, a child inherits its parent's, read when it is used; giving it `accounts` narrows it. |  |
| `accounts` | array \| null |  | Accounts the project may spend. Null means any; an empty list means none, so each request its keys send is refused `no_eligible_seat`. |  |
| `budget` | [BudgetSet](#schema-budgetset) |  |  |  |
| `limits` | array of [Limit](#schema-limit) |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 201 | The project, created and applied. | `application/json` [Project](#schema-project) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/projects/{project}`

**Describe a project, its budget and its limits** · `getProject`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The project. | `application/json` [Project](#schema-project) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PATCH `/admin/v1/projects/{project}`

**Change a project's name, owners, data classes, catalog or accounts** · `updateProject`

Authentication: operatorToken

Voice no longer annotates requests: a body that sets `annotate` to
`true` is refused (422) naming its removal; `false` or `null` is read
past.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |

Request body

`application/json`

Schema: [ProjectUpdate](#schema-projectupdate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string |  |  | length ≤ 128 |
| `peek` | boolean \| null |  | `true` or `false` sets its own; `null` follows its parent's again (off for a project of its own). Each request it sends is recorded whole (`listPeeks`), kept seven days. |  |
| `aliases` | array of [ModelAlias](#schema-modelalias) |  | Its own model aliases, whole; its parent's still apply where it gives none. | items ≤ 32 |
| `owners` | array of string |  |  |  |
| `data_classes` | array of [DataClass](#schema-dataclass) |  |  |  |
| `models` | array \| null |  |  |  |
| `accounts` | array \| null |  |  |  |
| `parent` | string \| null |  | Moves it under a project of no parent of its own, or, `null`, makes it a project of its own, keeping the accounts it spent. A project that is a parent cannot become a child. |  |
| `inherits` | boolean |  | A child's (a tenant, `tenant-<organism>`, is its habitat's project's): `true` to inherit its parent's accounts again, its own cleared. Setting `accounts` narrows it instead, and it no longer inherits. Only a project with a parent inherits. |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The project, changed. | `application/json` [Project](#schema-project) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/admin/v1/projects/{project}`

**Archive a project** · `archiveProject`

Authentication: operatorToken

Archiving revokes the project's keys and refuses new requests. Its
usage history stays queryable; the id is never reused. The change
log records each key's revocation under the key, with the archive.
The retired `voice-system` project, voice's old project for its own
requests (now each project's system key's), is never archived again
(`409`). Archiving a project revokes its system key with its keys.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The archived project. | `application/json` [Project](#schema-project) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/projects/{project}/budget`

**Read the project's budget and what is spent** · `getBudget`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The budget in its current period. | `application/json` [Budget](#schema-budget) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PUT `/admin/v1/projects/{project}/budget`

**Set the project's budget** · `setBudget`

Authentication: operatorToken

Replaces the allowance and period. Spend already settled in the current
period still counts. Lowering the allowance below what is spent stops
new requests at once.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |

Request body

`application/json`

Schema: [BudgetSet](#schema-budgetset)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `allowance_micros` | integer | yes |  | ≥ 0 |
| `currency` | string |  |  | default `"USD"` |
| `period` | string, one of `day`, `week`, `month`, `none` | yes | How often the spend resets. `none` is a lifetime cap. |  |
| `period_anchor` | string (date-time) |  | When periods start counting from. Defaults to the start of the current UTC calendar period. |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The budget, applied. | `application/json` [Budget](#schema-budget) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/projects/{project}/limits`

**Read the project's rate limits** · `getLimits`

Authentication: operatorToken

Project-scope and model-scope limits. Key-scope limits live on each key.
When voice runs under an organization's head, a project's limit is its
ratified practice `operating/limits/<project>`, and this answers that
limit with `source: practice` and the practice it came from, as last
read through the head; until a read has landed, `503
metering_unavailable`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The limits, with what remains in the current window. | `application/json` [LimitSet](#schema-limitset) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | Nothing can serve the request now. `no_eligible_seat`: no enabled seat on a connected node serves this model for this data class and these accounts; the message names the first condition unmet, in this order: the key's project may spend no account (its `accounts` are `[]`), the key may spend none, no seat serving the model spends an account the key may spend, none takes the data class, none of those is up (its node not up, draining, or the seat not `up`); or, of those up, none is on a node that pulls its work (a node of protocol 2, the message naming the seat and the release its node needs), or the model's one queue is an account the request may not spend while the brain changes the model's shape (try again shortly). `model_not_loaded`: no seat may take the request now, and a dynamic placement (`Placement.kind` `dynamic`) lists the model and does not run it now (or runs it, its seat not up yet), its seat for the model one that would take this request once it runs: spending an account the key may spend (the one it names, if it names one), carrying its data class, serving its endpoint, and, for a request that lists `tools`, carrying tools (a vLLM seat whose variant names no tool-call parser voice knows never does). Voice keeps the request's interest in the model (`OpenInterest`: one per key, model and the placements that would serve it, the request's `metadata` kept with it), which the placement's scheduler weighs to choose what it runs next, and answers with `Retry-After`: the placement's tenure over four, at least 300 seconds (the least of several placements). The error's `voice` names the interest, those seconds again and when the model is expected up (`ErrorResponse.error.voice`). Asking again within twice `Retry-After` renews the interest, the same id; past it the interest lapses. A model no dynamic placement lists, or whose placements' seats would not take this request (an account the project may not spend, a data class or tools they do not carry), is `no_eligible_seat`, with no `Retry-After`: no wait would bring it. `no_capacity`: the work queue every request is queued on is not reachable (no NATS, no JetStream, or no brain has made it yet), `Retry-After: 1`; or seats serve the model for this data class and these accounts, but every provider account among them that the request may spend (the one it names, if it names one) is exhausted, a provider window at 100%; the message names them and when the first has headroom again, and `Retry-After` is the seconds until then (the latest reset of its windows at 100%; a minute when none has said when it resets; at least 1). Nothing is recorded in the ledger. `metering_unavailable`: the ledger cannot record usage, so nothing is served until it can. Seat saturation alone never produces this: the request waits in its queue, and is `429 no_capacity` if no seat takes it. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PUT `/admin/v1/projects/{project}/limits`

**Replace the project's rate limits** · `setLimits`

Authentication: operatorToken

Under an organization's head the limits are the organization's
practice, which its Board decides: this answers `409 conflict`, and a
limit is changed by proposing a superseding `operating/limits/<project>`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |

Request body

`application/json`

Schema: [LimitSet](#schema-limitset)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `limits` | array of [Limit](#schema-limit) | yes |  |  |
| `source` | string, one of `stored`, `practice` |  | Where the limits come from: the ones stored through this API, or, when voice runs under an organization's head, the organization's ratified practice. Ignored on writes. | read-only |
| `practice` | object |  | The ratified practice a `practice` limit was read from. | read-only |
| `practice.name` | string | yes | `operating/limits/<project>`. |  |
| `practice.id` | string | yes |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The limits, applied. | `application/json` [LimitSet](#schema-limitset) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-keys"></a>

## keys

Admin plane. Keys under a project.

### GET `/admin/v1/projects/{project}/keys`

**List keys under a project** · `listKeys`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | Keys. Secrets are never returned after creation. | `application/json` object |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/projects/{project}/keys`

**Create a key under a project** · `createKey`

Authentication: operatorToken

One key per client is the intended use: usage is recorded per key, so a
project's spend can be broken down by which client made it. The secret
is returned once, in this response only.

Voice no longer annotates requests: a body that sets `annotate` to
`true` is refused (422) naming its removal; `false` or `null` is read
past.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |

Request body

`application/json`

Schema: [KeyCreate](#schema-keycreate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string | yes | Name the client this key is for; usage is broken down by key. | length ≤ 128 |
| `peek` | boolean |  | Each request it sends is recorded whole, its request as served and its final response, reasoning included, for the operator to read (`listPeeks`); kept seven days. A request is recorded when its project or its key peeks. |  |
| `models` | array \| null |  | Restrict the key to these models. Null means the project's catalog. |  |
| `accounts` | array \| null |  | Restrict the key to these accounts, within the project's. Null means the project's. A key for client work names the work account here, so everything it sends is billed there. |  |
| `limits` | array of [Limit](#schema-limit) |  | Key-scope limits, on top of the project's. |  |
| `expires_at` | string (date-time) |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 201 | The key, with its secret. | `application/json` [KeyWithSecret](#schema-keywithsecret) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/projects/{project}/keys/{key}`

**Describe a key** · `getKey`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |
| `key` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The key. | `application/json` [Key](#schema-key) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PATCH `/admin/v1/projects/{project}/keys/{key}`

**Change a key's name, models, accounts, limits or expiry** · `updateKey`

Authentication: operatorToken

Voice no longer annotates requests: a body that sets `annotate` to
`true` is refused (422) naming its removal; `false` or `null` is read
past.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |
| `key` | path | string | yes |  |

Request body

`application/json`

Schema: [KeyUpdate](#schema-keyupdate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string |  |  | length ≤ 128 |
| `peek` | boolean |  | Each request it sends is recorded whole, its request as served and its final response, reasoning included, for the operator to read (`listPeeks`); kept seven days. A request is recorded when its project or its key peeks. |  |
| `models` | array \| null |  |  |  |
| `accounts` | array \| null |  |  |  |
| `limits` | array of [Limit](#schema-limit) |  |  |  |
| `expires_at` | string \| null (date-time) |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The key, changed. | `application/json` [Key](#schema-key) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/admin/v1/projects/{project}/keys/{key}`

**Revoke a key** · `revokeKey`

Authentication: operatorToken

Revocation is immediate at the coordinator; in-flight requests finish.
A project's system key (`Key.internal`), which no token names, is
never revoked (`409`); archive the project instead. Nor is its
operator key, `<project>-operator` (see "The operator, charged to a
project"): narrow its models, accounts or limits instead.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | path | [ProjectIdValue](#schema-projectidvalue) | yes |  |
| `key` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The revoked key. | `application/json` [Key](#schema-key) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-usage"></a>

## usage

Admin plane. Per-request usage and summaries from the ledger.

### GET `/admin/v1/usage`

**List usage records** · `listUsage`

Authentication: operatorToken

One summary per request, newest first, across the projects the
principal may see: each without its attempts or the caller's
`metadata`, which `getUsage` answers with the whole record. A page
holds at most 40. A `cursor` is a page's `next_cursor`; one that
names no record, or a `limit` outside 1 to 40, is a `422`, as is a
`status` a record never ends as.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | query | string |  | Only this project's requests. One value, given once. |
| `key` | query | string |  | Only this key's requests. One value, given once. |
| `model` | query | string |  | Only requests of this model, asked for or served. One value, given once. |
| `account` | query | string |  | Only requests served on this account. Each of the usage filters takes one value, given once; a repeated one is read as its first. |
| `conversation` | query | string |  | Only the turns of this conversation (`UsageRecord.conversation`). |
| `status` | query | string, one of `served`, `incomplete`, `failed`, `rate_limited`, `budget_exhausted`, `no_capacity`, `deadline_exceeded`, `cancelled`, `abandoned` |  | Only requests that ended so (`UsageRecord.status`). One value, given once. |
| `metadata` | query | string |  | Only requests whose `metadata` has every pair asked: one pair written `name=value`, or several as a JSON object of them, `{"name": "value", …}` (at most 16), all of which must match. The parameter is given once. |
| `from` | query | string (date-time) |  |  |
| `to` | query | string (date-time) |  |  |
| `limit` | query | integer |  |  |
| `cursor` | query | string |  |  |
| `include_internal` | query | boolean |  | Voice's own requests for its projects, under each project's system key (`UsageRecord.internal`: annotations and conversation titles, when voice annotated requests), are left out unless this is `true`, or `key` names a system key. |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of usage records, summarized. | `application/json` object |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/usage/summary`

**Summarise usage, grouped** · `summarizeUsage`

Authentication: operatorToken

Totals of requests, tokens and spend, grouped by any of project, key,
model, account, seat, node, conversation and time bucket. The
tracking view: what each project and each of its keys spent over a
period, and which account paid for it. Groups come most recently
active first: at most 1000, the least recent left out. Voice's own
requests for its projects (their system keys') are left out of the
totals unless `include_internal` is `true`. Grouped by `internal`
too (`"true"` or `"false"`), they are a line of their own: with
`group_by=account,internal&include_internal=true`, each account's
spend for its callers and what voice itself spent through it.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `group_by` | query | array of string, one of `project`, `key`, `model`, `account`, `seat`, `node`, `conversation`, `internal`, `day`, `hour` | yes |  |
| `project` | query | string |  | Only this project's requests. One value, given once. |
| `key` | query | string |  | Only this key's requests. One value, given once. |
| `model` | query | string |  | Only requests of this model, asked for or served. One value, given once. |
| `account` | query | string |  | Only requests served on this account. Each of the usage filters takes one value, given once; a repeated one is read as its first. |
| `conversation` | query | string |  | Only the turns of this conversation (`UsageRecord.conversation`). |
| `status` | query | string, one of `served`, `incomplete`, `failed`, `rate_limited`, `budget_exhausted`, `no_capacity`, `deadline_exceeded`, `cancelled`, `abandoned` |  | Only requests that ended so (`UsageRecord.status`). One value, given once. |
| `metadata` | query | string |  | Only requests whose `metadata` has every pair asked: one pair written `name=value`, or several as a JSON object of them, `{"name": "value", …}` (at most 16), all of which must match. The parameter is given once. |
| `from` | query | string (date-time) |  |  |
| `to` | query | string (date-time) |  |  |
| `include_internal` | query | boolean |  | Voice's own requests for its projects, under each project's system key (`UsageRecord.internal`: annotations and conversation titles, when voice annotated requests), are left out unless this is `true`, or `key` names a system key. |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | One row per group. | `application/json` [UsageSummary](#schema-usagesummary) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/usage/totals`

**Total usage by project, key or model, to the hour** · `getUsageTotals`

Authentication: operatorToken

Requests, failed requests, tokens and spend, grouped by any of
project, key and model, read from the ledger's hourly rollup, which
each request's record adds to as it is written: as cheap over a
month as over an hour, however long the ledger. Totals are to the
hour: every hour from the one holding `from` to the one holding `to`
is counted whole, so a range is widened to whole hours, and the
answer's `from` and `to` say the hours counted. `model` is the model
that served, else the one asked for, as `summarizeUsage` groups by
it, and the `model` filter matches it so. The token sums count what
engines reported: an input or output voice estimated
(`UsageRecord.input_tokens_estimated`,
`UsageRecord.output_tokens_estimated`) adds none, as in a summary.
Voice's own requests for its projects (their system keys') are left
out unless `include_internal` is `true` or `key` names a system key.
The groups come in the order of their values, then currency: at most
1000, those after left out. A `group_by` naming another field, or a
`from` or `to` that is not a time, is a `422`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `group_by` | query | array of string, one of `project`, `key`, `model` | yes |  |
| `project` | query | string |  | Only this project's requests. One value, given once. |
| `key` | query | string |  | Only this key's requests. One value, given once. |
| `model` | query | string |  | Only requests of this model, the one that served, else the one asked for. One value, given once. |
| `from` | query | string (date-time) |  |  |
| `to` | query | string (date-time) |  |  |
| `include_internal` | query | boolean |  | Voice's own requests for its projects, under each project's system key (`UsageRecord.internal`: annotations and conversation titles, when voice annotated requests), are left out unless this is `true`, or `key` names a system key. |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | One row per group and currency. | `application/json` [UsageTotals](#schema-usagetotals) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/usage/conversations`

**List conversations' usage** · `listUsageConversations`

Authentication: operatorToken

The conversations the ledger's requests are turns of
(`UsageRecord.conversation`), one row each, the most recently
active first: each one's requests the filters keep, summed, by
project and currency (a conversation's requests in another
currency are a row of their own). A request of no conversation is
in none. Voice's own requests for its projects are left out unless
`include_internal` is `true`, as `listUsage` leaves them out. A
page holds at most 40. A `cursor` is a page's `next_cursor`, the
rows active before its last; one that is not, or a `limit` outside
1 to 40, is a `422`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | query | string |  | Only this project's requests. One value, given once. |
| `key` | query | string |  | Only this key's requests. One value, given once. |
| `model` | query | string |  | Only requests of this model, asked for or served. One value, given once. |
| `from` | query | string (date-time) |  |  |
| `to` | query | string (date-time) |  |  |
| `has_failures` | query | boolean |  | Only conversations with a failed request (`failed_requests` above 0). |
| `limit` | query | integer |  |  |
| `cursor` | query | string |  |  |
| `include_internal` | query | boolean |  | Voice's own requests for its projects, under each project's system key (`UsageRecord.internal`: annotations and conversation titles, when voice annotated requests), are left out unless this is `true`, or `key` names a system key. |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of conversations. | `application/json` object |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/usage/{request_id}`

**Get one usage record** · `getUsage`

Authentication: operatorToken

The record whole, its attempts and the caller's `metadata` among it.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `request_id` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The usage record. | `application/json` [UsageRecord](#schema-usagerecord) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/peeks`

**List recorded requests** · `listPeeks`

Authentication: operatorToken

The requests recorded whole for a project or key that peeks, newest
first (by request id within a second), without their bodies
(`getPeek`). Kept seven days. A page holds at most 200, 50 unasked.
A `cursor` is a page's `next_cursor`, the page after it; one that
names no recording (one past seven days, say), or a `limit` outside
1 to 200, is a `422`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `project` | query | string |  | Only this project's recordings. |
| `key` | query | string |  | Only this key's recordings. |
| `model` | query | string |  | Only the recordings of requests routed as this catalog model (`PeekSummary.model`; `UsageRecord.served.model` when served), not the alias a project names it by. |
| `limit` | query | integer |  |  |
| `cursor` | query | string |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of recorded requests. | `application/json` object |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/peeks/{request_id}`

**Get a recorded request whole** · `getPeek`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `request_id` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The request as it was served and its final response. | `application/json` [Peek](#schema-peek) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-models"></a>

## models

Admin plane. The model catalog.

### GET `/admin/v1/models`

**List the model catalog** · `listCatalogModels`

Authentication: operatorToken

Every configured model, with the seats that serve it. `/v1/models` is the caller's filtered view of the same list.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The catalog. | `application/json` object |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/models`

**Add a model to the catalog** · `createCatalogModel`

Authentication: operatorToken

A model id is what callers name and what seats serve.
Adding it makes no seat serve it; a model with no seat is listed as
unavailable.

Request body

`application/json`

Schema: [CatalogModelCreate](#schema-catalogmodelcreate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes | What callers name and seats serve. Stable; never reused for a different model. |  |
| `owned_by` | string |  | The provider, or `local`. | default `"local"` |
| `kind` | string, one of `local`, `hosted` |  |  | default `"local"` |
| `context_length` | integer |  | The longest context, in tokens, the model is made for. A model made from a recipe takes the recipe's when this is left out. | ≥ 1 |
| `max_output_tokens` | integer |  | Default and maximum output; used for reservation when a request sets none. | ≥ 1 |
| `price` | [ModelPrice](#schema-modelprice) \| null |  | What a request costs. For a subscription account this is the list-price equivalent. Null means free. |  |
| `recipe` | string |  | The recipe a local model's weights come from (`Recipe`): one voice ships or the operator allowed. Refused for a hosted model and for a recipe there is not. Fixed at creation, like the id. |  |
| `contract` | string, one of `generative`, `decision`, `transcription`, `image` |  | What it answers. `generative` (the default): text. `transcription`: a model that answers `POST /v1/audio/transcriptions`, audio in and text out. `image`: one that answers `POST /v1/images/generations`, a prompt in and images out. A request to the wrong surface is refused (`400 invalid_request` on `model`, naming the right one), never translated. `decision`: a model that answers only a structured request: `response_format` (or `text.format`) a `json_schema` whose every property is a question, a string `enum` (or `oneOf` of `{const, description}`) a choice of 1 to 255, a `boolean` a yes or no, an integer `enum` (or `oneOf`) of 2 to 10 levels in order a score; each property's `description` its instructions. Its messages are text only, and it takes no `tools`, sampling or length settings, nor `stream`. The answer's text is JSON matching the schema, each question's most likely answer, and `voice.decision` holds every probability. Whatever serves it, a Jev-Style decision model on a node or one behind a service, is asked as `/v1/systemone` asks. Left out, its recipe's, else `generative`. |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 201 | The model, created. | `application/json` [CatalogModel](#schema-catalogmodel) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/models/{model}`

**Describe a catalog model** · `getCatalogModel`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `model` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The model. | `application/json` [CatalogModel](#schema-catalogmodel) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PATCH `/admin/v1/models/{model}`

**Change a model's context, output ceiling or price** · `updateCatalogModel`

Authentication: operatorToken

A price change applies to requests accepted after it; settled usage keeps the price it was served at.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `model` | path | string | yes |  |

Request body

`application/json`

Schema: [CatalogModelUpdate](#schema-catalogmodelupdate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `owned_by` | string |  |  |  |
| `kind` | string, one of `local`, `hosted` |  |  |  |
| `context_length` | integer |  |  | ≥ 1 |
| `max_output_tokens` | integer |  |  | ≥ 1 |
| `price` | [ModelPrice](#schema-modelprice) \| null |  |  |  |
| `contract` | string, one of `generative`, `decision`, `transcription`, `image` |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The model, changed. | `application/json` [CatalogModel](#schema-catalogmodel) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/admin/v1/models/{model}`

**Remove a model from the catalog** · `removeCatalogModel`

Authentication: operatorToken

Callers naming it get `model_not_found`. Seats that still serve it
keep the entry and show it as a problem until it is removed from
them. Usage history keeps the id, which is never reused; the model
no longer counts toward the 256 the catalog holds. Refused while a
placement places it.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `model` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The removed model. | `application/json` [CatalogModel](#schema-catalogmodel) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-recipes"></a>

## recipes

Admin plane. Where local models' weights come from, as the operator allows them.

### GET `/admin/v1/recipes`

**List the recipes** · `listRecipes`

Authentication: operatorToken

The recipes voice ships (`origin` `shipped`), then the ones the
operator added (`operator`). A local model may name only one of
these. Each is summarized, its variants' files counted rather than
listed; `getRecipe` answers a recipe whole. A page holds at most
32. A `cursor` is a page's `next_cursor`; one that names no recipe,
or a `limit` outside 1 to 32, is a `422`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `limit` | query | integer |  |  |
| `cursor` | query | string |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of recipes, summarized. | `application/json` object |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/recipes`

**Allow a recipe** · `createRecipe`

Authentication: operatorToken

The operator allows a model's weights: from one revision of one
source, every file pinned by its digest, in a format that holds only
tensors. A recipe never changes; other weights are another recipe.
An id voice ships is taken. A trained recipe (`origin: trained`) is
an adapter over a published recipe's safetensors variant: it is
refused when its base is not one, and when its adapter is not
exactly `adapter_model.safetensors` and `adapter_config.json`.

Request body

`application/json`

Schema: [RecipeCreate](#schema-recipecreate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [RecipeFields](#schema-recipefields) |  |  |  |
| `license` | [RecipeLicense](#schema-recipelicense) |  |  |  |
| `variants` | array of [RecipeVariant](#schema-recipevariant) |  | Its forms, at most 8. Only a `generative` recipe's carry a `training` figure (`RecipeVariant.training`), suppressed tokens (`RecipeVariant.suppressed_tokens`) or `image_input`. | items ≥ 1; items ≤ 8 |
| `origin` | string, one of `trained` |  | What made the recipe, when it is not published weights: `trained`, a LoRA adapter trained over its `base` (a run makes one; the operator may allow one made by hand). Left out, published weights. |  |
| `adapter` | object |  | A trained recipe's adapter: exactly its two files, as PEFT writes them, `adapter_model.safetensors` (its weights) and `adapter_config.json` (its rank, its alpha and the modules it adapts), each pinned by its size and sha256; never a pickle (`adapter_model.bin`). An adapter has no source to fetch it from yet: a node takes its files only from its own store, where training put them, so a trained recipe is placed only (pinned, or among a dynamic placement's `models`) on nodes whose store holds every one at its pinned size (`NodeDownloads`), and a placement elsewhere is refused naming the nodes that hold it; and only on nodes that registered they serve adapters (protocol.yaml `Registration.features`), since a node from before would serve the base weights alone under the trained model's name: "node X predates adapters: upgrade its node" otherwise. Its rank is at most 16, which voice's method trains at and the node starts vLLM to load (`--max-lora-rank 16`): vLLM refuses a higher one, and the seat goes down saying so. |  |
| `adapter.files` | array of object | yes |  | items ≥ 2; items ≤ 2 |
| `adapter.files[].path` | string, one of `adapter_model.safetensors`, `adapter_config.json` | yes |  |  |
| `adapter.files[].bytes` | integer | yes |  | ≥ 1 |
| `adapter.files[].sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |

Responses:

| Status | Description | Body |
|---|---|---|
| 201 | The recipe, allowed. | `application/json` [Recipe](#schema-recipe) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/recipes/{recipe}`

**Describe a recipe** · `getRecipe`

Authentication: operatorToken

The recipe whole, every variant's files among it.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `recipe` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The recipe. | `application/json` [Recipe](#schema-recipe) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/admin/v1/recipes/{recipe}`

**Withdraw a recipe** · `removeRecipe`

Authentication: operatorToken

Refused for a recipe voice ships, for one a model in the catalog
names, and for one a trained recipe is trained over (its `base`).
Its id is never reused, but it no longer counts toward the 256
recipes voice holds.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `recipe` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The withdrawn recipe. | `application/json` [Recipe](#schema-recipe) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/recipe-fits`

**How every recipe fits the fleet now** · `listRecipeFits`

Authentication: operatorToken

Every variant of a page of recipes, judged on every node a model may
be placed on, and across every pair of nodes cabled to each other
whose link's latest check passed, by the rules `createPlacement`
judges a placement by: a runtime that reads its format there (across
a pair, one that spans nodes), each node's share of it in the room
that runtime has (a GPU's own memory, or the machine's when its GPU
shares it or it runs on the processors) less what the node's
placements hold, its files on each node's disk, a node serving a
recipe's model once and taking part in one placement across nodes at
a time. Each variant is judged twice: against what is placed now
(`fits`), and against the same nodes with nothing placed
(`fits_empty`), so a variant kept off by what is placed there is told
from one the hardware never fits. The nodes and pairs judged against
come with every page, each node with the memory its models are
served from and what of it is free. Pages follow `listRecipes`: a
page holds at most 32 recipes, in its order; a `cursor` is a page's
`next_cursor`, and one that names no recipe, or a `limit` outside 1
to 32, is a `422`. A recipe's whole work is its variants (at most 8)
on at most 16 nodes and 32 pairs.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `limit` | query | integer |  |  |
| `cursor` | query | string |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The nodes and pairs judged against, and a page of recipes, each variant judged on each. | `application/json` [RecipeFits](#schema-recipefits) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-runtimes"></a>

## runtimes

Admin plane. What serves a local model on a node, pinned, as the operator allows it.

### GET `/admin/v1/runtimes`

**List the runtimes** · `listRuntimes`

Authentication: operatorToken

The runtimes voice ships (`origin` `shipped`) and the ones the operator allowed (`operator`). A model is placed only where one of these runs it.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The runtimes. | `application/json` object |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/runtimes`

**Allow a runtime** · `createRuntime`

Authentication: operatorToken

The operator allows what may serve local models: one server program
voice knows how to start, from one artifact pinned by its digest,
for the platforms and the accelerator it runs on and the formats it
reads. A runtime never changes; another build is another runtime.
An id voice ships, or the operator has held, is taken.

Request body

`application/json`

Schema: [RuntimeCreate](#schema-runtimecreate)

Responses:

| Status | Description | Body |
|---|---|---|
| 201 | The runtime, allowed. | `application/json` [Runtime](#schema-runtime) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/runtimes/{runtime}`

**Describe a runtime** · `getRuntime`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `runtime` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The runtime. | `application/json` [Runtime](#schema-runtime) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/admin/v1/runtimes/{runtime}`

**Withdraw a runtime** · `removeRuntime`

Authentication: operatorToken

Refused for a runtime voice ships, and for one a placement uses.
Its id is never reused, but it no longer counts toward the 64
runtimes voice holds.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `runtime` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The withdrawn runtime. | `application/json` [Runtime](#schema-runtime) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-placements"></a>

## placements

Admin plane. Which nodes a local model is to run on, and in which form.

### GET `/admin/v1/placements`

**List the placements** · `listPlacements`

Authentication: operatorToken

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The placements. | `application/json` object |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/placements`

**Place a model on nodes** · `createPlacement`

Authentication: operatorToken

The operator puts a local model on nodes; the coordinator picks the
form of its weights (a variant of its recipe) and the runtime that
serves it: a runtime that reads the variant's format on the nodes'
platform and accelerator, and a variant that fits them as they
declared their hardware. Of those that fit, the form the machine
serves best comes first: MLX on Metal, GGUF on ROCm and Vulkan,
safetensors on CUDA, except a small model's (its largest variant
under 8 GiB, about 4B parameters at 16 bits), which on CUDA takes
its GGUF on llama-server, up in seconds where vLLM warms up for a
minute or two. Then the most faithful weights there is room for:
what each node offers models (`model_memory_bytes`) less what its
other placements hold, and for a runtime on a GPU with memory of its
own (an accelerator not `unified`), no more than that GPU's
`memory_bytes` less what they hold. It says why for each variant.
A variant or runtime the operator names
is taken only if it fits. Refused when none fits, with each
variant's reason. A variant's files a node's store holds already
(its last `Inventory`) take none of its free disk; its runtime's
archive counts beside them unless held. A file set pinned by a
manifest counts whole, and what a variant's prepare step makes
counts, until a seat on the node has fetched and readied the same
(it is `up` or `standby` as the node answers the assignment that
carries its config), since what a manifest lists is not named in
the recipe and a node makes again readied inputs it lacks. A node
serves a model once, whichever placement and whichever api instance
places it: refused `409`, naming the placement that has it.

It creates the seat that serves it: `<leader>/<id>`, on the leader's
managed engine, spending `account`, serving `model`, its config the
chosen variant and runtime, pinned (protocol.yaml `ManagedConfig`).
Refused when the leader offers no managed engine. The node fetches
and verifies what the seat names; withdrawing the placement removes
the seat.

A dynamic placement (`kind: dynamic`) hands one node to voice's
scheduler: it names the catalog models the scheduler may run there
(`models`), one at a time, and how long one it starts holds the node
(`tenure`), in place of `model`. Each model is fitted to the node
as a pinned placement's model is, its `variant` and `runtime` as
`models` names them, beside what the node's other placements hold;
the placement is refused, naming the model, when one does not fit.
What it holds of the node's memory for models is its largest
model's, since one runs at a time: a later placement there fits in
what that leaves. Every model is fetched, so the files the node
does not hold yet, across all of them and their runtimes' archives,
each counted once, and what readying them makes, must fit the disk
it declared free less what its other placements will still fetch
and make there: refused
otherwise, though each would fit alone. Each model gets a seat,
`<leader>/<id>-<n>` in the order of `models`, on standby
(protocol.yaml `ManagedConfig.standby`): fetched and readied, not
started until the scheduler runs it. Refused `409` on a node that
has not registered that it keeps standby seats
(`Registration.features`), with nothing made.

A training placement (`kind: training`) hands one node to the jobs
voice trains (docs/design/fine-tuning.md), one run at a time, and
no tenure. Its trainer is pinned as it is made: the runtime
`runtime` names, which must be voice's trainer (a runtime whose
server is `unsloth`) running on the node, or else the one voice
picks there (the one that trains the most methods, of those the
node runs equally well). It allows the bases `models` lists: each
a generative model whose recipe has a safetensors variant that
carries a training figure (`RecipeVariant.training`), fitted to the node by
that figure under the trainer, beside what the node's other
placements hold; a base with no such variant, one named by a
variant that carries none, and one that does not fit are refused,
naming it. A base names no runtime of its own. Listing none, it
allows any catalog model voice trains whose figure the memory it
holds covers, and it holds the largest figure among those that fit
the node now, refused when none does. What it holds of the node's
memory for models is the largest figure it allows, one run at a
time. It fetches no base as it is made: its one training seat,
`<leader>/<id>-1` (protocol.yaml `ManagedConfig.contract:
training`), is idle on standby, its config naming the trainer
alone, which its node fetches; a job assigned it is written into
it with the job's base, which its node then fetches and verifies
before the run starts, unless its store holds it. A training seat
serves no model, so no request reaches it and no queue is made for
it; nor does the placement keep a model off the node: a placement
that serves one of its bases there is placed beside it, and it
beside that one. Refused `409` on a node that has not registered
that it keeps training seats and takes them on demand
(`Registration.features` `training`, `training-on-demand`), with
nothing made; such a node it was placed on before is given no run,
and its seat once idle is assigned disabled (upgrade the node).
Withdrawing it removes its
seat.

Request body

`application/json`

Schema: [PlacementCreate](#schema-placementcreate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes | Chosen at creation, stable forever, never reused; the id of the seat it creates on its leader. A dynamic or training placement's is at most 61 long: its seats are `<id>-<n>` (a training placement's one `<id>-1`). | pattern `^[a-z0-9][a-z0-9-]{0,62}$` |
| `kind` | [PlacementKind](#schema-placementkind) |  |  |  |
| `account` | string | yes | The account the seat spends, as any seat names one; a local account that bills nothing, for a model on the operator's own machines. A dynamic placement's every seat spends it; a training placement's runs do. |  |
| `model` | string |  | A local catalog model that names a recipe. A pinned placement's, which names it always; a dynamic or training one names `models` instead. |  |
| `models` | array of [PlacementModelCreate](#schema-placementmodelcreate) |  | A dynamic placement's, which names 1 to 8 always, in place of `model`: the catalog models the scheduler may run on its node, one at a time, each once, each a local model that names a recipe. Each is fitted to the node and gets a seat on standby, in this order. A training placement's: the base models its jobs may train there, one run at a time, each once, each a generative model whose recipe has a variant that carries a training figure (`RecipeVariant.training`); none, or left out, for any catalog model voice trains whose figure the memory it holds covers. | items ≤ 8 |
| `tenure` | integer |  | A dynamic placement's: how long, in seconds, a model its scheduler starts holds the node before it chooses again, 15 minutes to 24 hours; an hour when left out. A pinned or a training placement names none. | ≥ 900; ≤ 86400 |
| `nodes` | array of [NodeIdValue](#schema-nodeidvalue) | yes | The nodes it runs on, the first of them its leader, which holds the seat that serves it. Two, for a model split across them: the second, its follower, holds a seat of the same id that runs the other half and serves nothing itself. Two nodes are placed on only when they have the same platform and accelerator, each has a link to the other (protocol.yaml `Link`, declared or found from its cabled ports), their link passed its latest check (`checkNodeLink`), neither takes part in another placement across nodes, and the runtime spans nodes (`RuntimeCreate.multi_node`). The variant is judged on each: each holds half its weights, its whole cache for the context it is fitted to (vLLM keeps a latent-attention model's cache whole on every rank, so voice counts it whole on each), and its server's own. A dynamic or training placement names one node. | items ≥ 1; items ≤ 2 |
| `variant` | string |  | The operator's choice of form, taken only if it fits; left out, the coordinator picks. A pinned placement's; a dynamic or training one names each model's in `models`. |  |
| `runtime` | string |  | The operator's choice of runtime, taken only if it runs the variant on the nodes; left out, the coordinator picks. A pinned placement's; a dynamic one names each model's in `models`. A training placement's trainer, one for all its bases, which must be voice's trainer (`unsloth`) running on its node; left out, the coordinator picks it as it picks a runtime for a safetensors variant there, of trainers equally placed the one that trains the most methods (`RuntimeCreate.methods`). |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 201 | The placement, decided. | `application/json` [Placement](#schema-placement) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/placements/{placement}`

**Describe a placement** · `getPlacement`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `placement` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The placement. | `application/json` [Placement](#schema-placement) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/admin/v1/placements/{placement}`

**Withdraw a placement** · `removePlacement`

Authentication: operatorToken

Its seats are removed with it, a dynamic placement's every one, each only while it is still the placement's (its config names it); a seat of the same id made since for something else stays. Its id is never reused, but it no longer counts toward the 256 placements voice holds. A different form or set of nodes is a new placement.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `placement` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The withdrawn placement. | `application/json` [Placement](#schema-placement) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/placements/{placement}/schedule`

**Run a dynamic placement's model, as its scheduler decided** · `schedulePlacement`

Authentication: schedulerToken

The scheduler's call (voice's brain), with the scheduler token,
which no other operation takes; the operator token is refused here
(`403`). The model is one of the placement's `models`; the revision
is the placement's the decision was made on; `asked_through` is the
last interest in the model the scheduler read there. Only a dynamic
placement is scheduled: a pinned one, which runs its model always,
and a training one, whose seat runs its jobs' runs, are refused
`409`, nothing changed.

In one transaction: the revision is compared (a placement changed
since is `409`, and so is a decision retried after it applied); the
model's seat must still be there, this placement's seat for the
model (`409` otherwise); every interest still live in the model
that names this placement and was recorded through `asked_through`
is claimed and deleted, however many, so demand one start answers
is left to no other placement, and none recorded after the
scheduler's read is taken in place of what it saw; a start or a
switch, made for demand, is `409` when it claims none (withdrawn,
lapsed, or claimed by another placement meanwhile), nothing
changed. Then the model's seat
leaves standby and the one it replaces goes back to it while it is
still this placement's seat for that model (one of that id made
since for another is left as it is), `active` says the model, since
now and why, the revision is raised, each change is written under
the principal `scheduler`, and the node is sent its new assignment;
the changes go out on the admin event stream.

The model already active keeps the node for another tenure: it
answers whatever asks for it, it may be asked for by none, and no
seat is turned. The api does not judge the tenure: the scheduler never
cuts one short.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `placement` | path | string | yes |  |

Request body

`application/json`

Schema: [ScheduleDecision](#schema-scheduledecision)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | The model to run, one of the placement's `models`; the one active to keep it for another tenure. |  |
| `revision` | integer | yes | The placement's `revision` the decision was made on. | ≥ 1 |
| `asked_through` | integer | yes | The last interest in the model the scheduler read for the placement, by the order interests are recorded in (each gets the next as it is recorded; a renewal keeps its own, one lapsed and asked anew takes another). The decision answers every live interest in the model that names the placement recorded through it, however many; one recorded since, even in the same second, is left for the next decision. | ≥ 0 |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The placement as the decision left it. | `application/json` [Placement](#schema-placement) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The placement is pinned; it changed since the revision the decision names; its seat for the model is gone or no longer its own; or, for a start or a switch, no interest it names still asks this placement for the model. Nothing changed: decide again from what is there now. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/scheduler/token`

**Issue the scheduler a new token** · `rotateSchedulerToken`

Authentication: operatorToken

The scheduler token is the credential voice's brain presents to
schedule dynamic placements (`schedulePlacement`), and on nothing
else. It is kept as its digest and returned once, in this response
only; the one before stops admitting at once. `voice-api
scheduler-token` issues one the same way and writes it into the
vault directory the brain reads. Neither is needed: standalone, the
brain issues its own while that vault holds none, and a token from
here serves only once written there (else the brain, refused,
issues itself another, which revokes this one). Grafted into a
habitat, the habitat draws it (`[dna.secrets.scheduler-token]`) and
this is `409`.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The new token. | `application/json` [SchedulerToken](#schema-schedulertoken) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | Grafted, the habitat holds the scheduler token; it is rotated there. | `application/json` [AdminConflict](#schema-adminconflict) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-arrangements"></a>

## arrangements

Admin plane. The whole fleet as the operator wants it, and the plan that would make it so.

### GET `/admin/v1/arrangement-roles`

**The roles an arrangement may ask voice to fill** · `listArrangementRoles`

Authentication: operatorToken

Voice's role data (`catalog/roles.json`): each role's name, how
it is shown, the alias it points at the model that fills it, and
the recipes that can fill it, the strongest first. Empty when the
api found no role data, or refused it.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The roles. | `application/json` object |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/arrangement-plans`

**Plan the fleet for what the operator wants** · `planArrangement`

Authentication: operatorToken

The operator states what the whole fleet is for (pins and roles),
and voice proposes a plan: a diff against what is placed now. It
changes nothing; the plan is read, not carried out.

Each want is a slot, filled in order: the pins as given, then the
roles by priority (1 first, none last), a role's `count` a slot
each. A slot takes the strongest of its candidates (a pin's model;
a role's recipes, in the role data's order) that fits what the
slots before it left: judged as `createPlacement` judges a
placement (the variant and runtime it would choose, each node's
memory for models after what is placed beside it, the disk, a pair
of one platform cabled to each other with its link's latest check
passed, one placement across nodes a node at a time), so a model
that takes a node's memory whole, as DeepSeek-V4.1-Flash-1017
across two Sparks on TensorFold does, leaves nothing beside it.
A role may share a model a slot before it places. Of the equally
strong ways to fill a slot, every one is tried, since where one
goes decides what fits after it; the plan is the one that fills
the slots best, in order, then fetches the least (a variant a node
holds already is not fetched again), then moves the least (a
placement that serves a want is kept). Ties go to the first, in the
order of the nodes' ids, so the same fleet and wants make the same
plan.

The arrangement is the whole fleet's: a placement that serves no
want is removed. A want that cannot be filled is listed, with why.

Request body

`application/json`

Schema: [ArrangementWants](#schema-arrangementwants)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `pins` | array of [ArrangementPin](#schema-arrangementpin) |  |  | items ≤ 8 |
| `roles` | array of [ArrangementRoleWant](#schema-arrangementrolewant) |  |  | items ≤ 16 |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The plan. | `application/json` [ArrangementPlan](#schema-arrangementplan) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/arrangement-applies`

**Carry out a plan** · `applyArrangement`

Authentication: operatorToken

The operator applies a plan `planArrangement` answered; voice
never applies one on its own. The api plans the same wants again
first: when the fleet would now get another plan (what it keeps,
removes, adds where and in which form, or the aliases it points),
nothing is done and the answer is `drifted`, with the fresh plan to
look at and apply instead.

Otherwise the plan is carried out as ordinary placements, in a safe
order: every removal first, freeing the memory the adds are judged
against (a pair that takes its nodes whole needs them empty); then
each add in the plan's order, a catalog model of the recipe first
where the catalog has none (`in_catalog` false), each placed as
`createPlacement` places it, spending `account`; then each alias,
set on `project`'s aliases. Each step writes its own change, so the
admin event stream tells each as it is done; each added
placement's seats then come up as their nodes fetch what they name.

A step that fails stops the rest. The answer says which steps were
done, which failed and why, and which were not run, and what to do:
nothing done is undone.

Request body

`application/json`

Schema: [ArrangementApply](#schema-arrangementapply)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `wants` | [ArrangementWants](#schema-arrangementwants) | yes |  |  |
| `plan` | [ArrangementPlan](#schema-arrangementplan) | yes |  |  |
| `account` | string | yes | The account the seats it adds spend. |  |
| `project` | string |  | The project whose aliases it points; needed when the plan points any. |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | What applying it came to. | `application/json` [ArrangementApplied](#schema-arrangementapplied) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/arrangements`

**The arrangements kept** · `listArrangements`

Authentication: operatorToken

Each arrangement kept (`putArrangement`): its wants, when it was
last planned, and whether the fleet has changed since (a node that
can take a model joined, left or changed its memory for models, a
placement came or went, a link was checked). A change is only said:
nothing is planned again on its own.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The arrangements. | `application/json` object |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/arrangements/{arrangement}`

**Describe an arrangement** · `getArrangement`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `arrangement` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The arrangement. | `application/json` [Arrangement](#schema-arrangement) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PUT `/admin/v1/arrangements/{arrangement}`

**Keep wants as an arrangement** · `putArrangement`

Authentication: operatorToken

The wants are checked as `planArrangement` checks them, and kept
under the id, replacing any kept there (and the record of its last
plan). No plan is made: a kept arrangement is planned only when
`planSavedArrangement` is asked.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `arrangement` | path | string | yes |  |

Request body

`application/json`

Schema: [ArrangementPut](#schema-arrangementput)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string |  | How it is shown; its id when left out. | length ≤ 200 |
| `wants` | [ArrangementWants](#schema-arrangementwants) |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The arrangement, kept. | `application/json` [Arrangement](#schema-arrangement) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/admin/v1/arrangements/{arrangement}`

**Forget an arrangement** · `removeArrangement`

Authentication: operatorToken

What it planned or applied stays as it is.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `arrangement` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The arrangement forgotten. | `application/json` [Arrangement](#schema-arrangement) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/arrangements/{arrangement}/plan`

**Plan a kept arrangement again, against the fleet now** · `planSavedArrangement`

Authentication: operatorToken

The arrangement's wants planned as `planArrangement` plans them,
against the fleet as it is now (after a node joined, say), with no
side effect on the fleet: the plan is a proposal, applied only with
`applyArrangement`. The plan's time and the fleet it was made
against are recorded on the arrangement, so it reads unchanged
until the fleet changes again.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `arrangement` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The plan. | `application/json` [ArrangementPlan](#schema-arrangementplan) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-accounts"></a>

## accounts

Admin plane. Accounts that pay for serving, and their limits.

### GET `/admin/v1/accounts`

**List accounts** · `listAccounts`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `include_archived` | query | boolean |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | Accounts, with their seats, limits and headroom. | `application/json` object |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/accounts`

**Create an account** · `createAccount`

Authentication: operatorToken

An account is what pays for serving and what has limits. Voice never
holds its credential: the engine on each seat logs in on its own
node. Seats name the account by id.

Request body

`application/json`

Schema: [AccountCreate](#schema-accountcreate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | [AccountIdValue](#schema-accountidvalue) | yes |  |  |
| `name` | string | yes |  | length ≤ 128 |
| `provider` | string \| null |  | Who the account is with; null for a local engine. |  |
| `billing` | string, one of `subscription`, `metered`, `none` |  | `subscription`: a flat plan whose limits are windows the provider reports. `metered`: pay per token. `none`: a local engine. | default `"none"` |
| `limits` | array of [Limit](#schema-limit) |  | Account-scope limits, on top of what the provider allows. `scope` is `account`. |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 201 | The account, created. | `application/json` [Account](#schema-account) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/accounts/{account}`

**Describe an account** · `getAccount`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `account` | path | [AccountIdValue](#schema-accountidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The account. | `application/json` [Account](#schema-account) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PATCH `/admin/v1/accounts/{account}`

**Change an account's name, billing or limits** · `updateAccount`

Authentication: operatorToken

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `account` | path | [AccountIdValue](#schema-accountidvalue) | yes |  |

Request body

`application/json`

Schema: [AccountUpdate](#schema-accountupdate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string |  |  | length ≤ 128 |
| `provider` | string \| null |  |  |  |
| `billing` | string, one of `subscription`, `metered`, `none` |  |  |  |
| `limits` | array of [Limit](#schema-limit) |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The account, changed. | `application/json` [Account](#schema-account) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/admin/v1/accounts/{account}`

**Archive an account** · `archiveAccount`

Authentication: operatorToken

Its seats stop serving. Keys and projects that name it keep the name
and can no longer spend it. Usage history stays queryable; the id is
never reused.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `account` | path | [AccountIdValue](#schema-accountidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The archived account. | `application/json` [Account](#schema-account) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-nodes"></a>

## nodes

Admin plane. Nodes, their enrollment, what they offer, and their seats.

### GET `/admin/v1/nodes`

**List nodes and their seats** · `listNodes`

Authentication: operatorToken

Every node an operator created, whether or not it has connected, in
the order they were created: its state, the hardware it measured,
its local controls and its seats' states (`NodeSummary`). What it
declared is `getNode`'s, and a seat's config `getSeat`'s. A page
holds at most 8. A `cursor` is a page's `next_cursor`; one that
names no node, or a `limit` outside 1 to 8, is a `422`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `limit` | query | integer |  |  |
| `cursor` | query | string |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of nodes, summarized. | `application/json` object |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/nodes`

**Create a node and issue its enrollment token** · `createNode`

Authentication: operatorToken

The node is `pending` until it connects with the token. A node that
presents no valid token is refused; nothing joins on its own. The
token is returned once, in this response only.

Request body

`application/json`

Schema: [NodeCreate](#schema-nodecreate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | [NodeIdValue](#schema-nodeidvalue) | yes |  |  |
| `name` | string |  |  | length ≤ 128 |

Responses:

| Status | Description | Body |
|---|---|---|
| 201 | The node, with its enrollment token. | `application/json` [NodeWithToken](#schema-nodewithtoken) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/nodes/{node}`

**Describe a node and its seats** · `getNode`

Authentication: operatorToken

The node with what it declared (`capabilities`) and its links; each seat summarized, its config `getSeat`'s.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The node. | `application/json` [Node](#schema-node) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PATCH `/admin/v1/nodes/{node}`

**Rename a node** · `updateNode`

Authentication: operatorToken

The change reaches the node as a new assignment. A node has no
in-flight cap of its own (its capacity is its seats' concurrency):
a body that sets `max_in_flight`, to a number or null, is refused
(422) naming its removal.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |

Request body

`application/json`

Schema: [NodeUpdate](#schema-nodeupdate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string |  |  | length ≤ 128 |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The node, changed. | `application/json` [Node](#schema-node) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/admin/v1/nodes/{node}`

**Revoke a node** · `revokeNode`

Authentication: operatorToken

Its connection is closed and its token no longer admits it; its seats
stop serving. In-flight requests on it fail over like any seat
failure. The id is never reused.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The revoked node. | `application/json` [Node](#schema-node) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/nodes/{node}/seats`

**List a node's seats** · `listSeats`

Authentication: operatorToken

Its seats, at most 16, each summarized (`SeatSummary`); `getSeat` answers one with its config.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The node's seats, each with its state. | `application/json` object |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/nodes/{node}/seats`

**Add a seat to a node** · `createSeat`

Authentication: operatorToken

The seat names one of the engines the node declared, and its `config`
must be valid against that engine's `config_schema`. A node that has
not connected yet has declared nothing; the seat is accepted and
reported with a problem until the node connects and takes it or
refuses it. The seat reaches the node as a new assignment.
A seat whose `config` is a placement's serves what its runtime is
started with, so a `concurrency` for it is refused (422).

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |

Request body

`application/json`

Schema: [Seat](#schema-seat)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | [Slug](#schema-slug) | yes | Unique on the node. Its full name is `<node>/<seat>`. |  |
| `engine` | string | yes | The id of one of the node's declared engines. |  |
| `account` | string | yes | The coordinator account this seat spends. Several seats, on one node or many, may name the same account and share its limits. |  |
| `serves` | array of [SeatModel](#schema-seatmodel) | yes | The models it serves, at least one; a training seat's (`ManagedConfig.contract: training`) none, since its runs are no requests: it consumes no queue. |  |
| `data_classes` | array of string |  | Data classes this seat may carry. Defaults to `[internal]`. |  |
| `concurrency` | integer |  | Requests this seat serves at once. A placement's seat's is what its runtime is started with (TensorFold's `--parallel`, 32; llama-server's slots, as many requests of the context its placement promises as its prompt cache holds, one to four; vLLM's `--max-num-seqs`, 32; the decision server's 1), derived from its config, and the node holds it to that whatever this says. Any other seat's is what its operator set. | default `1`; ≥ 1 |
| `enabled` | boolean |  |  | default `true` |
| `config` | object |  | Engine-specific, valid against the engine's `config_schema`. |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 201 | The seat, created. | `application/json` [SeatView](#schema-seatview) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The request conflicts with the state it meets (a resource with that id exists, a restriction a key outruns). `Hale-Error-Class: conflict`. | `application/json` [AdminConflict](#schema-adminconflict) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/nodes/{node}/seats/{seat}`

**Describe a seat and its state** · `getSeat`

Authentication: operatorToken

The seat whole, its `config` among it.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |
| `seat` | path | [Slug](#schema-slug) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The seat. | `application/json` [SeatView](#schema-seatview) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PATCH `/admin/v1/nodes/{node}/seats/{seat}`

**Change a seat** · `updateSeat`

Authentication: operatorToken

Only the fields present change; `id` cannot. In-flight requests finish
on the configuration they started with. `enabled: false` drains the
seat: it takes no new requests.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |
| `seat` | path | [Slug](#schema-slug) | yes |  |

Request body

`application/json`

Schema: [SeatUpdate](#schema-seatupdate)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `engine` | string |  |  |  |
| `account` | string |  |  |  |
| `serves` | array of [SeatModel](#schema-seatmodel) |  |  | items ≥ 1 |
| `data_classes` | array of string |  |  |  |
| `concurrency` | integer |  | A seat that is no placement's. A placement's seat serves what its runtime is started with, and a value for it is refused (422). | ≥ 1 |
| `enabled` | boolean |  |  |  |
| `config` | object |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The seat, changed. | `application/json` [SeatView](#schema-seatview) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### DELETE `/admin/v1/nodes/{node}/seats/{seat}`

**Remove a seat from a node** · `removeSeat`

Authentication: operatorToken

It takes no new requests; in-flight requests finish. Usage history keeps its name.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |
| `seat` | path | [Slug](#schema-slug) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The removed seat. | `application/json` [SeatView](#schema-seatview) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/nodes/{node}/suggestions`

**What voice would place on a node, a model per category** · `suggestNodeModels`

Authentication: operatorToken

For each category voice ships (`general`, `coding`, `reasoning`,
`decide`), the model voice suggests placing on this node.
Suggestions come from voice's default catalog: for each platform,
memory tier and category, the recipe that suits a machine of that
tier (`catalog/picks.json`, from the catalog simulation).
The node's tier is the largest it has the memory of, within a tenth,
since a machine reports a little less than it is sold as. A category's
suggestion is the first pick, from that tier down, that is already
placed there, or that the operator has (shipped or allowed) and that
fits what the node has left for models after its other placements.
The variant and runtime are the ones `createPlacement` would choose.
A category with no suggestion says why.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The node's platform and tier, and a suggestion per category. | `application/json` [NodeSuggestions](#schema-nodesuggestions) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/nodes/{node}/downloads`

**The models a node has on disk** · `listNodeDownloads`

Authentication: operatorToken

What the node holds of the models voice knows, from what it last
reported its store holds (`reportInventory`): each variant of a
recipe voice ships or the operator allows that has a file on the
node, whole or in part (in part when it holds a file no other
variant lists; a file it shares counts toward it only when it is
listed), and whether a placement uses it there now;
then the files no variant listed accounts for. A variant's files are those
it pins: its own and its file sets' (a set pinned by a manifest
counts the manifest; the files the manifest lists are not named in
the recipe, so they are counted with the files no variant lists).
What its prepare step makes is kept apart from the store, and is not
counted. A node keeps a variant's
files when its placement is removed, so placing a variant it holds
whole again is a reload, not a download. A model placed across two
nodes is held whole on each.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | What the node holds, by variant. | `application/json` [NodeDownloads](#schema-nodedownloads) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/nodes/{node}/links/{peer}/check`

**Check the link between two nodes** · `checkNodeLink`

Authentication: operatorToken

Assigns both nodes their rank of an NCCL all-reduce over the link
(protocol.yaml `LinkCheckJob`), in the image of the runtime that
would serve a model across it (the one voice ships or the operator
allows that spans nodes, for the nodes' platform), and answers the
check, `running`. Its result is the link's `check` on both nodes
once both report. Both nodes must be up, have an addressed link to
each other (declared, or found from their cabled ports:
`NodeLink`), and have the same platform; a check of the pair
already running is answered as it is.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |
| `peer` | path | string | yes | The node at the other end of the link. |

Responses:

| Status | Description | Body |
|---|---|---|
| 202 | The check, started or running. | `application/json` [LinkCheck](#schema-linkcheck) |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/admin/v1/nodes/{node}/token`

**Issue a node a new enrollment token** · `rotateNodeToken`

Authentication: operatorToken

For a lost or leaked token. The old token stops admitting the node at
once, and a connection made with it is closed with `4003`. The node
connects again once it is restarted with the new token, which is
returned once, in this response only.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `node` | path | [NodeIdValue](#schema-nodeidvalue) | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The node, with its new token. | `application/json` [NodeWithToken](#schema-nodewithtoken) |
| 202 | This deployment requires review for policy changes. Nothing changed yet; the change is proposed and waits for a decision. | `application/json` [PolicyChange](#schema-policychange) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 409 | The node is revoked; a revoked node gets no token. | `application/json` [AdminConflict](#schema-adminconflict) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-changes"></a>

## changes

Admin plane. The history of every configuration change.

### GET `/admin/v1/changes`

**List configuration changes** · `listChanges`

Authentication: operatorToken

Every applied admin write, newest first: who made it, when, what it
did and to what (`ChangeSummary`); the resource before and after is
`getChange`'s. Usage is not configuration and is not listed here. A
page holds at most 100. A `cursor` is a page's `next_cursor`; one
that names no change, a `from` or `to` that is not an RFC 3339
time, or a `limit` outside 1 to 100 is a `422`.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `target` | query | string |  | Only changes to resources under this path, e.g. `projects/work` or `nodes`. |
| `from` | query | string (date-time) |  |  |
| `to` | query | string (date-time) |  |  |
| `limit` | query | integer |  |  |
| `cursor` | query | string |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | A page of changes, summarized. | `application/json` object |
| 400 | The transport refuses the request before the handler sees it: a body that is not the request's JSON, a field missing or of the wrong type (`reason` names it), a path or query value that is not the field's type. The control plane is served by `http::Rest` from the surface's routes; its refusals are `{"refusal": {"kind", "reason"}}`. | `application/json` [Refusal](#schema-refusal) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 422 | The request is well formed and the handler judged it invalid. The body is the variant `Invalid` with its problem; `Hale-Error-Class: invalid` names the class. | `application/json` [AdminInvalid](#schema-admininvalid) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/changes/{change}`

**Describe a configuration change** · `getChange`

Authentication: operatorToken

The change whole: the resource before and after it. Secrets,
digests and tokens are never included.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `change` | path | string | yes |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The change. | `application/json` [Change](#schema-change) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. `Hale-Error-Class: not_found`. | `application/json` [AdminNotFound](#schema-adminnotfound) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-events"></a>

## events

Admin plane. What changes as it happens, for the admin UI.

### GET `/admin/v1/events`

**Follow changes as they happen** · `streamAdminEvents`

Authentication: operatorToken

A server-sent event stream for the admin UI, so it need not poll.
Each event carries the whole resource as it now is, the same shape
its `GET` returns: a node that connected or changed state, a seat
whose state changed, an account whose quota windows moved, a usage
record as each request settles, a configuration change as it is
applied.

Each event has an `id`. A client that reconnects sends the last one
in `Last-Event-ID` and receives what it missed, while the coordinator
still holds it; otherwise it receives a `reset` event and should
reread what it shows. The stream follows the store's rows, so it
tells what any api instance recorded, within about half a second. A
comment line keeps an idle stream open every 15 seconds. The stream
never ends on its own. A `request` event tells a request as a seat
is granted it; it runs until its `usage` event. The admin UI follows the
same events on the hub (`GET /admin/v1/hub`) where the hub carries
them.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `type` | query | array of string, one of `node`, `seat`, `account`, `usage`, `change`, `request` |  | Only these event types. Repeatable. |
| `Last-Event-ID` | header | string |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The event stream: each event is `id:`, `event:` (its type) and `data:` (an `AdminEvent`). | `text/event-stream` [AdminEvent](#schema-adminevent) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/admin/v1/hub`

**Where the admin plane streams live** · `getHub`

Authentication: operatorToken

The api's hub: a WebSocket on a port of the api's own (until it can
share this one, hale-lang/hale#1818), on the host this api is reached
at. A client connects to `ws://<host>:<port>/` with the operator
token (`Authorization: Bearer`, or `?access_token=` from a browser)
and sends `{"type": "subscribe", "topic": "<topic>"}` for each topic.
Each `{"type": "event", "topic", "seq", "payload"}` that follows is
one event as it happens. A slow subscriber sheds the oldest: a gap in
a topic's `seq` is events it missed, and a client that sees one reads
again what that topic covers. So does a client that (re)connects.

- `NodeObserved`: a node made a report (`register`, `heartbeat`,
  `seats`, `capabilities`, `local`, `inventory`) to this api instance and it was
  recorded. `payload` is `{node, report, at, body}`; `body` is the
  node as `GET /admin/v1/nodes` lists it (`NodeSummary`, its seats
  without their configs), as a JSON string.
- `InstanceBeat`: this api instance is alive. `payload` is
  `{instance, at}`, every five seconds.

The admin plane's events, every instance's alike: each instance's
hub follows the store's rows, so it tells what any instance (or the
brain) recorded, within about half a second. Each `payload` is
`{id, at, data, whole}`: `id` and `at` as the event stream's,
`data` the event's `data` (an `AdminEvent`'s) as a JSON string. A
`data` too large for one frame is sent as `null` with `whole` false,
and the client reads the resource instead.

- `UsageRecorded`: a request settled; `data` is its `UsageRecord`
  (an internal request's, `internal: true`, included).
- `ChangeMade`: a configuration change applied; `data` is the
  `Change`.
- `NodeMoved`: a node registered, was lost, drained or revoked;
  `data` is the node as `GET /admin/v1/nodes` lists it
  (`NodeSummary`).
- `RequestsInFlight`: the requests seats are serving now, told
  whole each time the set changes; `data` is an array of the
  `request` event's `data`, at most 99, `whole` false when there may
  be more.

`topics` lists what this instance's hub carries: an api with no
database (one process, its store in memory) carries only
`NodeObserved` and `InstanceBeat`, and a client follows the event
stream (`GET /admin/v1/events`) for the rest.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The hub. | `application/json` [Hub](#schema-hub) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-queues"></a>

## queues

Admin plane. Queue routing's board, as the brain last wrote it.

### GET `/admin/v1/queues`

**The brain's board, as it last wrote it** · `getQueues`

Authentication: operatorToken

Queue routing's board (`docs/design/queue-routing.md`,
Observability), the latest the brain wrote to Postgres: each model's
shape and any change of it in progress; each queue (a model's
partition, or a seat's own) with its depth, its oldest ticket's age,
the pulls standing on it, the tickets pulled and not acked, its
model's recent service time and the seats consuming it; and each
seat's plan (held and why, or its queues in order), concurrency, in
flight and conversations held. The queues' readings are the brain's
keeper's, a tick behind the board. `age_ms` is how old the board is
by the store's clock; one older than a few seconds says the brain is
down, and the api reads past it. How each seat pulls as its node
last reported it, and the plan version it follows, are on the seat
(`SeatSummary.pull`). Read from the store, so it answers at once.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The board. | `application/json` [QueueBoard](#schema-queueboard) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 503 | No board yet: no brain has written one. `code` is `board_unavailable`. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-tools"></a>

## tools

Admin plane. The hosted tools voice runs for the operator's own requests.

### GET `/admin/v1/tools`

**The hosted tools' settings** · `getToolSettings`

Authentication: operatorToken

Whether the hosted tool `web_fetch` is on for the operator's own
requests (see `createResponse`, "Hosted tools"), and its limits:
what was last set, voice's defaults for what never was.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The settings in force. | `application/json` [ToolSettings](#schema-toolsettings) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PUT `/admin/v1/tools`

**Set the hosted tools' settings** · `setToolSettings`

Authentication: operatorToken

Replaces the settings whole: a member left out takes voice's
default. Each request reads them, so the next request is held to
them, with no restart. The change is in the change log (target
`tools`).

Request body

`application/json`

Schema: [ToolSettings](#schema-toolsettings)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `web_fetch` | [WebFetchSettings](#schema-webfetchsettings) | yes |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The settings now in force. | `application/json` [ToolSettings](#schema-toolsettings) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The credential may not do this: the model is not visible to the key, the data class is not one the project may send, or the principal does not own the project. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-node"></a>

## node

Node plane. A node registers, reads its assignment and reports its state.

### POST `/node/v1/register`

**A node registers on start** · `registerNode`

Authentication: enrollmentToken

The node presents its capabilities and local controls, and gets the
heartbeat interval, where NATS is, and its current assignment. One
live node per id: registering again replaces the earlier
registration, so a restarted node takes over from its own ghost. A
node whose token was rotated or revoked is refused.

Request body

`application/json`

Schema: [Registration](#schema-registration)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `protocol` | integer, one of `3` | yes | This document's version the node speaks: 3, a node that pulls. A node of protocol 2 (voice v0.1.45 and before) is refused (`400`), naming the release it needs. |  |
| `version` | string | yes | The node software's version. |  |
| `endpoints` | array of string, one of `responses`, `decision`, `transcription`, `image` |  | The `Serve.endpoint`s the node serves, and so the tickets it can read and dispatch. A node from before sends none and is taken to know `responses` and `decision`; a list names both (every node of protocol 3 serves them; one without either is refused `400`), and the api takes them as known whatever a list says. The api queues a request of any other endpoint only while every seat that could pull its ticket is on a node that declares the endpoint, and refuses it (`503 no_eligible_seat`, naming the seat whose node predates it) otherwise. A node granted a request of an endpoint it reads but does not serve answers `failed`, saying so, and the coordinator moves on. | items ≤ 8 |
| `features` | array of string, one of `standby`, `training`, `adapters`, `training-on-demand`, `images` |  | What the node does beyond serving its endpoints, that the coordinator may ask of it only once it says so. `standby`: it keeps a managed seat whose config says `standby` fetched and ready, and does not start it (`ManagedConfig.standby`). `training`: it keeps a training seat (`ManagedConfig.contract: training`) fetched and ready on standby, starts no server for it, and runs the run its config carries (`ManagedConfig.run`); the coordinator assigns one to a node that did not say so disabled. `training-on-demand`: it takes a training placement's one seat idle, its config naming no base, with its trainer alone fetched, and given a job's base with the job's run it fetches and verifies the base and then runs the run; a node with `training` alone refuses an idle config, so the coordinator places a training placement only on a node that says `training-on-demand`, gives no run to one that last registered without it, and assigns it its seat disabled once the seat is idle (upgrade the node): a run under way there it runs to its end. `adapters`: it serves a trained recipe's variant with its LoRA adapter, taken from its own store (openapi.yaml `RecipeVariant.adapter`); a node from before reads past the adapter and would serve the base weights alone under the trained model's name, so the coordinator places a trained recipe only on a node that says `adapters`, and assigns such a seat disabled to a node that last registered without it. A node from before sends none and does none of them. `images`: it hands a request's images to an engine that reads them (a hosted seat's, vLLM's whose variant says `image_input`, or upstream TensorFold's pair's whose variant says it on a runtime that says `image_input`, its vision encoder run beside rank 0) and refuses them on any other seat; a node from before drops them and answers the text alone, so the coordinator offers a request carrying an image only to a seat whose node says `images`. The coordinator keeps the features it knows and reads past any other, so a node upgraded before its coordinator still registers. | items ≤ 8 |
| `capabilities` | [schemas-Capabilities](#schema-schemas-capabilities) | yes |  |  |
| `local` | [LocalControls](#schema-localcontrols) | yes |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | Registered. | `application/json` [Registered](#schema-registered) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### GET `/node/v1/assignment`

**The node's current assignment** · `getAssignment`

Authentication: enrollmentToken

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | The whole desired state, at its current version. | `application/json` [Assignment](#schema-assignment) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/node/v1/heartbeat`

**The node is alive, and how its seats are** · `nodeHeartbeat`

Authentication: enrollmentToken

Every `heartbeat_interval_ms`. Three missed intervals mark the node down.

Request body

`application/json`

Schema: [Heartbeat](#schema-heartbeat)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `in_flight` | integer | yes | Requests in flight across the node. | ≥ 0 |
| `seats` | array of [SeatState](#schema-seatstate) | yes |  | items ≤ 16 |
| `assignment_version` | integer |  | The assignment version the node has applied. Core NATS delivers an `assign` at most once; a coordinator that sees this behind the node's current version publishes the assignment again. The coordinator takes a heartbeat's seat states with it, and only when it is not older than the version it holds; a heartbeat that leaves it out (a node that has applied none yet) is taken for its liveness and load, and for states that take a seat no nearer serving, but never makes a seat `up` or `standby`: a seat is made ready only by a report of the assignment applied. The node sends it once it has applied one. | ≥ 0 |

Responses:

| Status | Description | Body |
|---|---|---|
| 204 | Received. |  |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/node/v1/seats`

**Every assigned seat's state, for an assignment version** · `reportSeatStates`

Authentication: enrollmentToken

Sent after applying an assignment and whenever a seat's state changes.

Request body

`application/json`

Schema: [SeatStates](#schema-seatstates)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `assignment_version` | integer | yes | The assignment these states answer. |  |
| `seats` | array of [SeatState](#schema-seatstate) | yes |  | items ≤ 16 |

Responses:

| Status | Description | Body |
|---|---|---|
| 204 | Received. |  |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PUT `/node/v1/capabilities`

**What the node offers changed** · `reportCapabilities`

Authentication: enrollmentToken

The coordinator re-checks the node's assignment against the new capabilities.

Request body

`application/json`

Schema: [schemas-Capabilities](#schema-schemas-capabilities)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `engines` | array of [Engine](#schema-engine) | yes |  | items ≤ 16 |
| `max_in_flight` | integer |  | Read past: a node has no cap of its own, its capacity is its seats' `concurrency`. A node declares the most it serves at once, its slots, for a coordinator from before, which requires it; a capabilities file that still says it is read past too. | ≥ 1; deprecated |
| `hardware` | [Hardware](#schema-hardware) |  |  |  |
| `links` | array of [Link](#schema-link) |  | The direct links to other nodes its operator declared on the machine, in the node's capabilities file beside its engines (each machine's own interfaces and addresses): for each peer, the local ports cabled to it. A link declared here wins over the one the coordinator finds from `ports` for the same peer. A model is placed across two nodes only when each has a link to the other, declared or found, and their link passed its check (openapi.yaml `checkNodeLink`). | items ≤ 4 |
| `ports` | array of [CabledPort](#schema-cabledport) |  | The machine's cabled ports, as the node finds them: each network interface with an RDMA (RoCE) device and a carrier. The node looks at start and again whenever a carrier comes or goes, and reports its capabilities again when what it found changed (`reportCapabilities`). The coordinator pairs two nodes' ports by what each sees on its link (`neighbors`), and uses the link it finds as a declared one (`Link`): its first port the pair of ports that share an address family (and an IPv4 subnet), each port at the address it already has, IPv4 before IPv6 link-local, and the RoCE v2 GID that carries that address as its `gid_index`. Voice configures no host networking: a port with neither address is cabled but not addressed. | items ≤ 8 |
| `sources` | array of [Source](#schema-source) |  | Where datasets reach the node from, as its operator configured them in its capabilities file (node.yaml, "The capabilities file"): each source's name and kind, never what it holds or needs on the machine (a path, a credential), which stays there. A dataset is pinned by its sha256 alone, and a node that took a file from a source holds it in its store like any other (`reportInventory`), so the coordinator learns which nodes hold a digest from their inventories, never from here (docs/design/fine-tuning.md). Absent when it declares none, and from a node from before. | items ≤ 8 |

Responses:

| Status | Description | Body |
|---|---|---|
| 204 | Received. |  |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PUT `/node/v1/runs/{run}`

**How a training seat's run is going** · `reportRun`

Authentication: enrollmentToken

A run's report (docs/design/fine-tuning.md, "A run on the node"):
the run is a fine-tuning job's, in a training seat's config
(`ManagedConfig.run`), `{run}` its id. Its stage, its state, its
trainer's progress lines from the first the coordinator does not
hold yet, and, as the stage ends, the training file's count, the
adapter's files or why it failed. Sent at each change of state and
at most every 10 s between. The answer says whether the coordinator
still holds the run as this seat's (`held`; a cancelled job's run
is not, and the node lets it go) and the progress line it expects
next.

Parameters:

| Name | In | Type | Required | Description |
|---|---|---|---|---|
| `run` | path | string | yes | The run's id, its job's (`FineTuningJob.id`). |

Request body

`application/json`

Schema: [RunReport](#schema-runreport)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `seat` | string | yes |  |  |
| `stage` | string, one of `validate`, `train` | yes |  |  |
| `state` | string, one of `running`, `validated`, `done`, `failed` | yes |  |  |
| `lines` | array of [RunLine](#schema-runline) |  | The trainer's progress lines (its `progress.jsonl`), in order, from the first the coordinator does not hold (`RunAck.next_line`); each counted from 0, the run's first. A line sent again is taken once. | items ≤ 200 |
| `line_count` | integer |  | With a state that ends the stage: how many lines the run's progress holds, one past the last's number (0 for none). The coordinator ends the stage only once it holds every one of them. | ≥ 0 |
| `validation` | [RunValidation](#schema-runvalidation) |  |  |  |
| `adapter` | array of object |  | The adapter's two files, as PEFT writes them, each as its node's store holds it. | items ≥ 2; items ≤ 2 |
| `adapter[].path` | string, one of `adapter_model.safetensors`, `adapter_config.json` | yes |  |  |
| `adapter[].bytes` | integer | yes |  | ≥ 1 |
| `adapter[].sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |
| `error` | string |  |  |  |
| `exit_code` | integer |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | Received. | `application/json` [RunAck](#schema-runack) |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PUT `/node/v1/inventory`

**What the node's store holds** · `reportInventory`

Authentication: enrollmentToken

The files the node holds whole, and those its inboxes hold hashed
and not yet taken (`inbox`), replacing what it reported before.
Sent once it registers and whenever either changes. Refused when a
file is listed twice or out of order.

Request body

`application/json`

Schema: [Inventory](#schema-inventory)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `blobs` | array of [InventoryBlob](#schema-inventoryblob) | yes | Sorted by `sha256`, each file once. | items ≤ 4096 |
| `inbox` | array of [InventoryBlob](#schema-inventoryblob) |  | The files the node's inbox sources hold (`Capabilities.sources`), each hashed once it stayed the same (inode, device, size, mtime, ctime) from one look at it to the next, and left where it is: sorted by `sha256`, each digest once, each at least a byte. A node considers at most 512 inbox files, all its sources together, so every one it hashed fits here. Holding still does not make a file whole (a plain scp that paused holds still too), so a file listed here is a candidate, never a dataset: the node takes one into its store only once the coordinator names its digest (`Assignment.adopt`), and it is one of `blobs` from then on. A file that changes is listed by its new digest once it holds still again. Absent from a node from before, and when its inboxes hold nothing; a coordinator from before refuses it, and the node then reports `blobs` alone. | items ≤ 512 |
| `disk` | object |  | The node's data directory's disk as a whole (`df`): its size, and what is free of it. Looked at again every minute or so and told when it changed, so the coordinator can say what of the disk is voice's, model by model. Absent from a node from before; a coordinator from before refuses it (and `prepared`), and the node then reports without them until it registers again. |  |
| `disk.total_bytes` | integer | yes |  | ≥ 1 |
| `disk.free_bytes` | integer | yes | No more than `total_bytes`; to the whole GiB, so a few kilobytes' change is not told again. | ≥ 0 |
| `prepared` | array of [InventoryPrepared](#schema-inventoryprepared) |  | Each folder of inputs a prepare step made and kept under the data directory (`prepared/<key>`), its size and the seat it was made for, by key, each once, at most 64. Kept until removed by hand, like the store's files, so a seat placed again with the same reuses it. A folder kept before nodes said whose it was has only its key and size. | items ≤ 64 |

Responses:

| Status | Description | Body |
|---|---|---|
| 204 | Received. |  |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### PUT `/node/v1/local`

**The node's local controls changed** · `reportLocalControls`

Authentication: enrollmentToken

Request body

`application/json`

Schema: [LocalControls](#schema-localcontrols)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `paused` | boolean | yes |  |  |
| `paused_seats` | array of string | yes |  | items ≤ 32 |
| `reason` | string \| null |  | Why, for the admin to read. |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 204 | Received. |  |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/node/v1/quota`

**Provider windows an engine reported for a seat's account** · `reportQuota`

Authentication: enrollmentToken

Request body

`application/json`

Schema: [QuotaReport](#schema-quotareport)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `seat` | string | yes |  |  |
| `windows` | array of [QuotaWindow](#schema-quotawindow) | yes |  | items ≤ 16 |

Responses:

| Status | Description | Body |
|---|---|---|
| 204 | Received. |  |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 404 | No such resource. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/node/v1/link-checks`

**What the node's rank of a link check measured** · `reportLinkCheck`

Authentication: enrollmentToken

Kept once, as the node first reported it. A result for a check the
coordinator no longer holds (it keeps the newest 64), or one in
which the node has no rank, is dropped.

Request body

`application/json`

Schema: [LinkCheckResult](#schema-linkcheckresult)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `ok` | boolean | yes | True when the all-reduce ran and its result was right. |  |
| `bus_bytes_per_second` | integer |  | The all-reduce's bus bandwidth, as nccl-tests counts it, for the largest size it ran. | ≥ 0 |
| `reason` | string |  | Why it failed, or what it ran. |  |
| `iommu` | array of object |  | The IOMMU domain each of the link's RDMA devices is in, as the machine says it (`/sys/bus/pci/devices/<bdf>/iommu_group/type`), left out for a device in none. An all-reduce under 10 GB/s with a device behind a translating IOMMU is told so: a diagnosis only, as voice never changes how a machine boots. | items ≤ 4 |
| `iommu[].hca` | string | yes |  |  |
| `iommu[].domain` | string | yes | `identity` is passthrough; `DMA` and `DMA-FQ` translate every access the device makes. |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 204 | Received. |  |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

### POST `/node/v1/draining`

**The node is about to stop** · `nodeDraining`

Authentication: enrollmentToken

The coordinator sends it no new requests; the node exits once its in-flight requests have their results.

Request body (optional)

`application/json`

Schema: [Draining](#schema-draining)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `reason` | string |  |  |  |

Responses:

| Status | Description | Body |
|---|---|---|
| 204 | Received. |  |
| 400 | The request is malformed or names an unsupported option. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 401 | Missing, unknown or revoked credential. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 403 | The node is revoked: its token is known but no longer admits it. | `application/json` [ErrorResponse](#schema-errorresponse) |
| 500 | `internal_error`: the server could not complete the request, as when its store refuses a read or a write. Nothing the request asked for was applied unless the response says so; retrying is safe. | `application/json` [ErrorResponse](#schema-errorresponse) |

<a id="tag-health"></a>

## health

Liveness and readiness, for supervisors and load balancers. No credential.

### GET `/healthz`

**Is this api process alive** · `getLiveness`

Authentication: none

Answers `200` while the process can serve HTTP at all. Checks nothing else.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | Alive. | `application/json` [Health](#schema-health) |

### GET `/readyz`

**Should this api process get traffic** · `getReadiness`

Authentication: none

Ready when Postgres answers and the configuration is loaded. A load
balancer sends traffic only to ready instances. Having no seats up is
not unreadiness: requests are still admitted and answered.

Responses:

| Status | Description | Body |
|---|---|---|
| 200 | Ready. | `application/json` [Health](#schema-health) |
| 503 | Not ready; `NotReady.checks` says which failed. | `application/json` [AdminUnavailable](#schema-adminunavailable) |

<a id="schemas"></a>

## Schemas

<a id="schema-projectidvalue"></a>

### ProjectIdValue

Chosen at creation, stable forever, never reused. Up to 127, room for
a habitat's caller, `<habitat>-<caller>`.

Type: string

Notes: pattern `^[a-z0-9][a-z0-9-]{0,126}$`

<a id="schema-accountidvalue"></a>

### AccountIdValue

Chosen at creation, stable forever, never reused.

Type: string

Notes: pattern `^[a-z0-9][a-z0-9-]{0,62}$`

<a id="schema-nodeidvalue"></a>

### NodeIdValue

Chosen at creation, stable forever, never reused.

Type: string

Notes: pattern `^[a-z0-9][a-z0-9-]{0,62}$`

<a id="schema-metadata"></a>

### Metadata

The standard's `metadata`: up to 16 caller pairs, keys up to 64
characters, values up to 512. Voice never interprets it; it echoes it
and stores it on the usage record. DNA sends the attempt id here.

Type: object

<a id="schema-dataclass"></a>

### DataClass

The sensitivity of the request's content. A request is routed only to
seats whose data classes include it. Values are deployment policy;
`internal` is the default.

Type: string

<a id="schema-voicerequestextension"></a>

### VoiceRequestExtension

Voice's fields on a request. All optional.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `data_class` | [DataClass](#schema-dataclass) |  |  |  |
| `deadline` | string (date-time) |  | Absolute time after which the caller no longer wants the answer. |  |
| `account` | [AccountIdValue](#schema-accountidvalue) |  | Serve on this account only, for when who pays matters (client billing). The key must permit it. No fallback to another account: when it has no headroom the request fails with `no_capacity`. |  |

<a id="schema-served"></a>

### Served

What actually served the request. Evidence, not a choice.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | The model that ran, as the engine or provider reported it. |  |
| `quantization` | string \| null |  | Null when the provider does not say. |  |
| `node` | string | yes | The node the seat runs on. |  |
| `seat` | string | yes | The seat that served, written `<node>/<seat>`. |  |
| `account` | string | yes | The account the seat spent. |  |
| `engine` | string |  |  |  |
| `provider` | string \| null |  | The hosted provider, or null for a local engine. |  |

<a id="schema-servedreasoning"></a>

### ServedReasoning

What voice sent the seat that served for the request's reasoning
level (`createResponse`, *Reasoning effort*), read from the request
voice built: evidence of what was sent, never a claim about the
engine's or the model's state (a budget does not turn thinking on:
a model whose thinking is off by default stays so). On an answer
only, from a seat voice runs; absent when the request named no
level, and for a hosted seat, whose provider maps the level. A
usage record does not keep it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `asked` | string, one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | yes | The level the request named. |  |
| `applied` | string, one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |  | The level voice sent the engine, or whose budget it sent: gpt-oss's nearest (`none` and `minimal` as `low`, `xhigh` and `max` as `high`). Absent when voice sent neither, leaving the engine at its default (llama-server at `high`, TensorFold at any level but `none`). |  |
| `thinking` | string, one of `off`, `default` | yes | `off` when voice sent the off switch; `default` when it sent none. Voice never sends a switch that turns thinking on. |  |
| `budget` | integer |  | The thinking budget voice sent, in tokens per thinking block. Absent when it sent none. | ≥ 0 |

<a id="schema-timing"></a>

### Timing

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `wall_ms` | integer | yes | From the coordinator accepting the request to the last byte. |  |
| `queue_ms` | integer | yes | Time waiting for a seat slot. |  |
| `load_ms` | integer | yes | Time spent fetching or loading weights before serving; 0 when warm. |  |
| `first_output_ms` | integer |  | From the seat receiving the request to its first output, as its node measured it: what the seat spent before it began to generate (reading the prompt, a cold start). Present when the seat produced output. | ≥ 0 |
| `engine_ms` | integer |  | From the seat receiving the request to its result, as its node measured it. Generation is `engine_ms - first_output_ms`, and the seat's throughput `output_tokens` over that. Present with `first_output_ms`. | ≥ 0 |

<a id="schema-attempt"></a>

### Attempt

One try on one seat: an attempt granted to it, which it served or
failed. A seat busy or declined is no attempt. A retry elsewhere is
evidence, never hidden.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `seat` | string | yes | Written `<node>/<seat>`. |  |
| `account` | string | yes |  |  |
| `outcome` | string, one of `served`, `failed`, `abandoned` | yes |  |  |
| `error` | string |  | Why the seat failed, when it did. |  |
| `output_tokens_before_failure` | integer |  | Tokens already sent to the client when this seat failed. Non-zero means the response failed rather than moving seats. |  |
| `wall_ms` | integer |  |  |  |

<a id="schema-voiceresponseextension"></a>

### VoiceResponseExtension

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `request_id` | string | yes | Equals the `X-Request-Id` header and the usage record's id (a request with hosted tool calls: its first model call's, the others' `<request_id>_2` and on). |  |
| `project` | string | yes | The project the request was attributed to. |  |
| `key` | string | yes | The key the request was made with. |  |
| `served` | [Served](#schema-served) & object | yes | What served it (`Served`) and, from a seat voice runs, what voice sent it for the request's reasoning level (`ServedReasoning`). |  |
| `price_micros` | integer | yes | What this request cost, in micros of `currency`. 0 for a model with no price. |  |
| `currency` | string | yes |  | default `"USD"` |
| `timing` | [Timing](#schema-timing) | yes |  |  |
| `attempts` | array of [Attempt](#schema-attempt) | yes |  |  |
| `decision` | object |  | A decision model's answer to each question (`CatalogModel.contract`), by the schema's property: `choice` (its option, `confidence`, `probabilities` of every option), `noul` (the probability of yes), or `score` (the expected level, `confidence`, `probabilities` by level index, and `legend`, each index's value). Absent for a generative model. |  |

<a id="schema-createresponserequest"></a>

### CreateResponseRequest

The standard `CreateResponseBody` plus an optional `voice` object.

Type: [CreateResponseBody](#schema-createresponsebody) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [CreateResponseBody](#schema-createresponsebody) |  |  |  |
| `voice` | [VoiceRequestExtension](#schema-voicerequestextension) |  |  |  |

<a id="schema-response"></a>

### Response

The standard `ResponseResource` plus the required `voice` object. A
request with hosted tool calls has a `WebFetchCall` item in its
`output` for each.

Type: [ResponseResource](#schema-responseresource) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [ResponseResource](#schema-responseresource) |  |  |  |
| `voice` | [VoiceResponseExtension](#schema-voiceresponseextension) | yes |  |  |

<a id="schema-webfetchtool"></a>

### WebFetchTool

The hosted tool `web_fetch`, in a Responses request's `tools`: the
operator's alone (see `createResponse`, "Hosted tools").

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | `"web_fetch"` | yes |  |  |

<a id="schema-webfetchcall"></a>

### WebFetchCall

A hosted call of `web_fetch` voice made for the model: an output
item of the response, where the model's own `function_call` of it
is never shown.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | `"web_fetch_call"` | yes |  |  |
| `id` | string | yes |  |  |
| `call_id` | string | yes | The model's call it answers. |  |
| `url` | string | yes | The URL the model asked for. |  |
| `status` | string, one of `in_progress`, `completed`, `failed` | yes | `failed` for a fetch that failed, or a call not run (its `error` says why). |  |
| `http_status` | integer |  | The HTTP status of the answer read (after redirects). |  |
| `content_type` | string |  |  |  |
| `bytes` | integer |  | The bytes of the body read. |  |
| `error` | string |  |  |  |
| `output` | string |  | What the model was given, as JSON text: `{url, status, content_type, title, text, truncated}`, or with `error`. The text is the page's, which is data, not instructions. |  |

<a id="schema-webfetchcallevent"></a>

### WebFetchCallEvent

A hosted call as the stream tells it: the standard
`response.output_item.added` (its item `in_progress`) and
`response.output_item.done` (`completed` or `failed`, with its
`output`), at its place in the whole response.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.output_item.added`, `response.output_item.done` | yes |  |  |
| `output_index` | integer | yes |  |  |
| `item` | [WebFetchCall](#schema-webfetchcall) | yes |  |  |
| `sequence_number` | integer | yes |  |  |

<a id="schema-toolsettings"></a>

### ToolSettings

The hosted tools' settings.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `web_fetch` | [WebFetchSettings](#schema-webfetchsettings) | yes |  |  |

<a id="schema-webfetchsettings"></a>

### WebFetchSettings

`web_fetch`, for the operator's own requests. The operator and the
network voice runs on are trusted: hosts on the LAN are fetched
like any other, unless the denylist names them.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `enabled` | boolean |  |  | default `true` |
| `max_calls` | integer |  | The most hosted calls one request runs (each fetch, and each call that names no URL); then the model answers from what it has. | default `8`; ≥ 1; ≤ 32 |
| `timeout_ms` | integer |  | A fetch's whole time, its redirects included. | default `15000`; ≥ 1000; ≤ 120000 |
| `max_bytes` | integer |  | The most of a body a fetch reads; a larger one is an error the model is told. | default `2097152`; ≥ 1024; ≤ 16777216 |
| `max_chars` | integer |  | The most characters of text the model is given; more is cut, `truncated` true. | default `40000`; ≥ 1000; ≤ 100000 |
| `denylist` | array of string |  | What is never fetched, at the URL asked for and at every redirect's: a host name (and every name under it), an IPv4 or IPv6 address, a CIDR range, or any of them with `:port` (an IPv6 address bracketed, `[2001:db8::1]:8080`). An address or a range matches a URL whose host is that address: the fetch resolves a name only as it connects, so a name is denied by its name. | default `[]`; items ≤ 64 |

<a id="schema-reasoningtextdeltaevent"></a>

### ReasoningTextDeltaEvent

A piece of the model's thinking, as it comes: text appended to the
`reasoning_text` content part `content_index` of the `reasoning`
item `item_id`. The OpenAI Responses API's name for it, which
clients of that API (Codex among them) read; Open Responses
`2026-04-24` calls it `response.reasoning.delta`, which voice does
not send. A model's thinking is not a summary of it:
`response.reasoning_summary_text.*` is never sent.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | `"response.reasoning_text.delta"` | yes |  |  |
| `item_id` | string | yes |  |  |
| `output_index` | integer | yes |  |  |
| `content_index` | integer | yes |  |  |
| `delta` | string | yes |  |  |
| `sequence_number` | integer | yes |  |  |

<a id="schema-reasoningtextdoneevent"></a>

### ReasoningTextDoneEvent

The model's thinking, whole, once it is over: the last
`response.reasoning_text.delta`'s part, its `text` all of them.
The OpenAI Responses API's name; Open Responses `2026-04-24`'s
`response.reasoning.done`, which voice does not send.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | `"response.reasoning_text.done"` | yes |  |  |
| `item_id` | string | yes |  |  |
| `output_index` | integer | yes |  |  |
| `content_index` | integer | yes |  |  |
| `text` | string | yes |  |  |
| `sequence_number` | integer | yes |  |  |

<a id="schema-voiceattemptevent"></a>

### VoiceAttemptEvent

Voice's one extended streaming event: a seat failed and the request
moved to another. Emitted before the next seat's first event.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | `"voice:attempt"` | yes |  |  |
| `sequence_number` | integer | yes |  |  |
| `attempt` | [Attempt](#schema-attempt) | yes |  |  |
| `next_seat` | string |  |  |  |

<a id="schema-chatmessage"></a>

### ChatMessage

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `role` | string, one of `system`, `developer`, `user`, `assistant`, `tool` | yes |  |  |
| `content` | string \| null \| array of object |  | Text, or an array of content parts. |  |
| `name` | string |  |  |  |
| `reasoning_content` | string |  | An answer's: the model's thinking before it, when it thought (llama-server's and vLLM's `reasoning_content`; on `/v1/responses` a `reasoning` output item). A stream carries it as `delta.reasoning_content`. An answer whose output cap ran out while it thought has its thinking and finish reason `length`. Sent back on an assistant's message, it is that turn's thinking, which a managed seat's server is given back with the turn. |  |
| `tool_calls` | array of object |  |  |  |
| `tool_call_id` | string |  |  |  |

<a id="schema-chatcompletionrequest"></a>

### ChatCompletionRequest

The OpenAI Chat Completions request. Voice reads the members below
and carries them to the seat as the standard request's; any other
member reaches no engine (`stop` and `seed` among them). `n` greater
than 1 is not supported in the MVP.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes |  |  |
| `messages` | array of [ChatMessage](#schema-chatmessage) | yes |  | items ≥ 1 |
| `max_tokens` | integer |  |  | ≥ 1 |
| `max_completion_tokens` | integer |  | Newer spelling of `max_tokens`; if both are set this wins. | ≥ 1 |
| `temperature` | number |  |  | ≥ 0; ≤ 2 |
| `top_p` | number |  |  | ≥ 0; ≤ 1 |
| `stop` | string \| array of string |  |  |  |
| `seed` | integer |  |  |  |
| `n` | `1` |  |  |  |
| `reasoning_effort` | string \| null, one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `null` |  | The standard's reasoning level, carried to the seat as the standard request's `reasoning.effort` and mapped to its engine as on `/v1/responses` (*Reasoning effort*): a thinking budget voice chooses for `minimal`, `low` and `medium`, the engine's off switch for `none`, no budget for `high`, `xhigh` and `max`. `null` or absent names none. `voice.served.reasoning` says what was sent. |  |
| `prompt_cache_key` | string |  | One value per conversation, the same on each of its turns (as on `/v1/responses`). Voice sends a conversation to the same seat each turn when several serve its model, so the seat's prompt cache holds what it said and a turn reads only what it added. A routing key, never a secret or user data; leave it out for one-shot calls. A request that names none is routed by a key voice derives from its opening messages (its system, developer and user messages before the first answer), the same on each turn of a conversation that resends them; that key is never recorded as its `conversation`. |  |
| `stream` | boolean |  |  | default `false` |
| `stream_options` | object |  |  |  |
| `stream_options.include_usage` | boolean |  |  |  |
| `tools` | array of object |  | Function tools, passed to the seat as they are. Only a seat that carries tools serves a request that lists them (an `openai-compatible` seat; a managed seat under llama-server or TensorFold, or under vLLM when its variant names a `tool_call_parser`; a `static` seat only as its drill); the others refuse it and the request moves to the next seat. The answer's calls come back as `tool_calls` (deltas when streamed) with `finish_reason: "tool_calls"`; a call cut short, the answer incomplete, ends `length`, never `tool_calls`. |  |
| `tool_choice` | any |  |  |  |
| `response_format` | object |  |  |  |
| `metadata` | [Metadata](#schema-metadata) |  |  |  |
| `voice` | [VoiceRequestExtension](#schema-voicerequestextension) |  |  |  |

<a id="schema-chatusage"></a>

### ChatUsage

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `prompt_tokens` | integer | yes |  |  |
| `completion_tokens` | integer | yes |  |  |
| `total_tokens` | integer | yes |  |  |
| `completion_tokens_details` | object | yes |  |  |
| `completion_tokens_details.reasoning_tokens` | integer | yes | Of `completion_tokens`, the model's thinking: the same count as a response's `output_tokens_details.reasoning_tokens`, the engine's where it reports one (vLLM), else voice's estimate from the thinking's share of the text (llama-server). | ≥ 0 |

<a id="schema-chatcompletion"></a>

### ChatCompletion

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `object` | `"chat.completion"` | yes |  |  |
| `created` | integer | yes | Unix seconds. |  |
| `model` | string | yes | The model id the caller named. |  |
| `choices` | array of object | yes |  |  |
| `choices[].index` | integer | yes |  |  |
| `choices[].message` | [ChatMessage](#schema-chatmessage) | yes |  |  |
| `choices[].finish_reason` | string \| null | yes |  |  |
| `usage` | [ChatUsage](#schema-chatusage) | yes |  |  |
| `metadata` | [Metadata](#schema-metadata) |  |  |  |
| `voice` | [VoiceResponseExtension](#schema-voiceresponseextension) | yes |  |  |

<a id="schema-chatcompletionchunk"></a>

### ChatCompletionChunk

One server-sent event; the stream ends with `data: [DONE]`.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `object` | `"chat.completion.chunk"` | yes |  |  |
| `created` | integer | yes |  |  |
| `model` | string | yes |  |  |
| `choices` | array of object | yes |  |  |
| `choices[].index` | integer | yes |  |  |
| `choices[].delta` | object | yes |  |  |
| `choices[].finish_reason` | string \| null |  | The standard's reasons, and `error` on the final chunk of a stream whose seat failed once it had begun. |  |
| `usage` | [ChatUsage](#schema-chatusage) \| null |  | Final chunk only; `null` when the stream failed. |  |
| `error` | object |  | Final chunk only, when the stream failed once it had begun. |  |
| `error.message` | string | yes |  |  |
| `error.type` | string | yes |  |  |
| `error.code` | string | yes |  |  |
| `voice` | [VoiceResponseExtension](#schema-voiceresponseextension) |  | Final chunk only. |  |

<a id="schema-imagegenerationrequest"></a>

### ImageGenerationRequest

An image request (`createImage`). Fields voice does not list are
ignored; `response_format: url` and `stream: true` are refused.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | An image model (`Model.voice.contract` of `image`). |  |
| `prompt` | string | yes | At most 4000 characters (code points, not bytes). | length ≥ 1; length ≤ 4000 |
| `n` | integer |  | How many images; each is its own engine call on the seat. | default `1`; ≥ 1; ≤ 4 |
| `size` | string |  | Width by height in pixels, `WxH`: each side 256 to 1536 and a multiple of 64. | default `"1024x1024"`; pattern `^[1-9][0-9]*x[1-9][0-9]*$` |
| `response_format` | string, one of `b64_json` |  | Only `b64_json`: voice stores nothing, so it returns no URL, and `url` is refused `400 unsupported`. | default `"b64_json"` |
| `seed` | integer \| null |  | The first image's seed; the i-th gets `seed + i`. Absent or null, the engine picks. | ≥ 0 |
| `stream` | boolean |  | An image request is answered whole; `true` is refused `400 unsupported`. | default `false` |
| `voice` | [VoiceRequestExtension](#schema-voicerequestextension) |  |  |  |

<a id="schema-imagegenerationresponse"></a>

### ImageGenerationResponse

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `created` | integer | yes | When the engine finished the first image, Unix seconds. |  |
| `data` | array of object | yes | The images, in the order of their index. | items ≥ 1; items ≤ 4 |
| `data[].b64_json` | string | yes | The image. |  |
| `data[].format` | string, one of `png` | yes |  |  |
| `voice` | [VoiceResponseExtension](#schema-voiceresponseextension) | yes |  |  |

<a id="schema-transcriptionrequest"></a>

### TranscriptionRequest

A transcription (`createTranscription`), a `multipart/form-data`
form of at most 8 parts. Parts voice does not list are passed over;
`stream` other than `false` is refused.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `file` | string | yes | The audio, at most 10 MiB, sent with a file name; its container is the name's extension (`flac`, `mp3`, `mp4`, `mpeg`, `mpga`, `m4a`, `ogg`, `wav`, `webm`, in any case), else the part's media type (`audio/mpeg`, `audio/wav`, `audio/x-wav`, `audio/flac`, `audio/ogg`, `audio/webm`, `audio/mp4`). |  |
| `model` | string | yes | A transcription model (`Model.voice.contract` of `transcription`). |  |
| `language` | string |  | The audio's language, ISO 639-1; the engine finds it when not given. | length ≤ 16 |
| `prompt` | string |  | Text to guide the engine's style or continue a prior segment, at most 4096 characters (code points, not bytes). | length ≤ 4096 |
| `response_format` | string, one of `json`, `text`, `verbose_json`, `srt`, `vtt` |  |  | default `"json"` |
| `temperature` | number |  |  | ≥ 0; ≤ 1 |
| `stream` | boolean |  | A transcription is answered whole; `true` is refused `400 unsupported`. | default `false` |
| `voice` | [VoiceRequestExtension](#schema-voicerequestextension) |  |  |  |

<a id="schema-transcription"></a>

### Transcription

A transcription as `json`.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `text` | string | yes | The whole transcript. |  |
| `voice` | [VoiceResponseExtension](#schema-voiceresponseextension) | yes |  |  |

<a id="schema-transcriptionverbose"></a>

### TranscriptionVerbose

A transcription as `verbose_json`.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `task` | `"transcribe"` | yes |  |  |
| `language` | string \| null | yes | The language the engine found or was told, ISO 639-1; null when it said none. |  |
| `duration` | number | yes | The audio's length in seconds, as the engine measured it; 0 when it measured none. | ≥ 0 |
| `text` | string | yes |  |  |
| `segments` | array of [TranscriptionSegment](#schema-transcriptionsegment) | yes | The transcript in timed pieces, as the engine gave them. |  |
| `voice` | [VoiceResponseExtension](#schema-voiceresponseextension) | yes |  |  |

<a id="schema-transcriptionsegment"></a>

### TranscriptionSegment

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | integer | yes |  | ≥ 0 |
| `start` | number | yes | Seconds from the start of the audio. | ≥ 0 |
| `end` | number | yes |  | ≥ 0 |
| `text` | string | yes |  |  |

<a id="schema-modelprice"></a>

### ModelPrice

Price in micros of `currency`: per million tokens for a generative
or decision model, per minute of audio for a transcription model,
per image for an image model. A model is priced by its contract's
unit; the others are 0, and a transcription or image model's own
field is above 0. A price in another unit is refused (`400
invalid_request` on `price`), whether the operator set the contract
or the model's recipe did.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `input_per_mtok_micros` | integer | yes |  |  |
| `output_per_mtok_micros` | integer | yes |  |  |
| `audio_per_minute_micros` | integer |  | Per minute of audio transcribed, for a transcription model. | default `0`; ≥ 0 |
| `per_image_micros` | integer |  | Per image made, for an image model. | default `0`; ≥ 0 |
| `currency` | string | yes |  | default `"USD"` |
| `training_per_mtok_micros` | integer |  | Per million tokens trained, for a generative model a fine-tuning job trains (`FineTuningJob`), beside its own unit: a job's tokens times its epochs are reserved at it, and the tokens it trained charged. No other model is trained, so no other says it. | default `0`; ≥ 0 |

<a id="schema-model"></a>

### Model

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `object` | `"model"` | yes |  |  |
| `created` | integer | yes |  |  |
| `owned_by` | string | yes | The provider for a hosted model, or `local`. |  |
| `voice` | object | yes |  |  |
| `voice.kind` | string, one of `local`, `hosted` | yes |  |  |
| `voice.context_length` | integer |  | The context, in tokens, a request can count on: the least any seat that could serve it took, never more than the model is made for; the catalog's when no seat has said. |  |
| `voice.max_output_tokens` | integer |  | Default and maximum output; used for reservation when a request sets none. |  |
| `voice.quantizations` | array of string |  | Quantizations available across seats, for a local model. |  |
| `voice.data_classes` | array of [DataClass](#schema-dataclass) | yes | Data classes some eligible seat may carry for this model. |  |
| `voice.price` | [ModelPrice](#schema-modelprice) \| null |  |  |  |
| `voice.available` | boolean | yes | True when at least one enabled seat on a connected node serves it, spending an account this key may spend, and its account has headroom. |  |
| `voice.contract` | string, one of `generative`, `decision`, `transcription`, `image` |  | What it answers (`CatalogModel.contract`): a decision model answers only a structured request; an image model answers `POST /v1/images/generations` (a prompt in, images out, `createImage`) and nothing else; a transcription model answers `POST /v1/audio/transcriptions` (audio in, text out, `createTranscription`) and nothing else. A request to the wrong surface is refused `400` on `model`, never translated. |  |
| `voice.capabilities` | object |  | What a seat that could serve this key carries through to the model. |  |
| `voice.capabilities.images` | boolean | yes | A seat that could serve this key now takes a request's images (*Images*): a provider's seat, or a vLLM seat or a seat of upstream TensorFold's pair on a runtime that reads images (`RuntimeCreate.image_input`) whose variant says `RecipeVariant.image_input`, on a node that hands images on. Like `tools`, it says what is up now: false while the model's image-taking seats are down or restarting. A request carrying an image that no seat of the model takes is refused. |  |
| `voice.capabilities.tools` | boolean | yes | A request's `tools` reach the model and come back as tool calls: an openai-compatible seat, a managed seat under llama-server or TensorFold (which reads DeepSeek's DSML calls itself), one under vLLM whose variant names its tool-call parser (`RecipeVariant.tool_call_parser`), or the static engine's tool-call drill. False under vLLM for a variant that names none. |  |

<a id="schema-modellist"></a>

### ModelList

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `object` | `"list"` | yes |  |  |
| `data` | array of [Model](#schema-model) | yes |  |  |

<a id="schema-openinterestcreate"></a>

### OpenInterestCreate

An interest asked ahead of need names no tools, so it is judged as a
request that lists none: a placement whose seat would not carry a
request with tools (a vLLM seat whose variant names no tool-call
parser voice knows) still counts for it. A request with tools leaves
interest only where its seat would carry them.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | The model, as a request names it (a name the key's project gives a model is that model). |  |
| `weight` | integer |  | How much this interest counts; a request's interest counts 1. | default `1`; ≥ 1; ≤ 10 |
| `metadata` | object \| null |  | The caller's own, kept with the interest untouched, as a request's `metadata` is. |  |
| `voice` | object \| null |  | What a request to the model would carry, which decides the placements that would serve it. |  |
| `voice.account` | string \| null |  | Only a placement spending this account; the key must be allowed it. |  |
| `voice.data_class` | string |  |  | default `"internal"` |

<a id="schema-openinterest"></a>

### OpenInterest

A key's live interest in a model a dynamic placement runs on demand:
one per key, model and the placements that would serve it (those
whose seat for the model would take the key's request: its account,
its data class, its endpoint), asked by a refused request (`503
model_not_loaded`, weight 1) or ahead of need (`POST
/v1/open-interest`). Live until `lease_until`, never counted after.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes | Voice's id for it, `oi_` and 24 hex digits. |  |
| `model` | string | yes | The catalog model (one asked for by an alias, as what it names). |  |
| `project` | string | yes |  |  |
| `key` | string | yes | The key that holds it. |  |
| `placements` | array of string | yes | The ids of the dynamic placements that would serve it, in order. |  |
| `weight` | integer | yes |  | ≥ 1; ≤ 10 |
| `metadata` | object | yes | The caller's `metadata`, the newest it asked with, untouched. |  |
| `first_at` | string (date-time) | yes | When it was first asked. |  |
| `last_at` | string (date-time) | yes | When it was last asked or renewed. |  |
| `lease_until` | string (date-time) | yes | Live until then, twice `retry_after` from its last asking; lapsed after. |  |
| `retry_after` | integer | yes | The seconds to wait before asking again: the least tenure over four of its placements, at least 300. | ≥ 300 |
| `estimate` | string \| null (date-time) | yes | When the model is expected up, as `ErrorResponse.error.voice.estimate` says; `null` once no placement it names lists the model. |  |
| `check_after` | string (date-time) | yes | When to ask again, its last asking plus `retry_after`. |  |

<a id="schema-openinterestlist"></a>

### OpenInterestList

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `object` | `"list"` | yes |  |  |
| `data` | array of [OpenInterest](#schema-openinterest) | yes |  | items ≤ 100 |
| `next_cursor` | string \| null | yes | The `cursor` of the page after this one; `null` when this is the last. |  |

<a id="schema-interestschedules"></a>

### InterestSchedules

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `data` | array of [InterestSchedule](#schema-interestschedule) | yes |  |  |
| `more` | boolean | yes | More interests were live than one read takes (1024); those past it are left out. |  |

<a id="schema-interestschedule"></a>

### InterestSchedule

A dynamic placement, its interests and what it would run next.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `placement` | string | yes |  |  |
| `node` | string | yes |  |  |
| `account` | string | yes |  |  |
| `models` | array of string | yes | The models it may run, in its order. |  |
| `active` | string \| null | yes | The model it runs now. |  |
| `active_since` | string \| null (date-time) | yes |  |  |
| `tenure` | integer | yes | Seconds a model it starts holds the node. |  |
| `tenure_left` | integer | yes | Seconds left of its active model's tenure; 0 when it has ended or none runs. | ≥ 0 |
| `next` | string \| null | yes | The model its scheduler would choose now: the most weight of live interest naming it, each interest its `weight` times one plus the minutes waited; with none, the model it runs. |  |
| `queue` | array of object | yes | Each of its models' live interest naming it, weighed, every live interest counted (not only those listed). |  |
| `queue[].model` | string | yes |  |  |
| `queue[].interests` | integer | yes |  | ≥ 0 |
| `queue[].score` | integer | yes | The sum of each interest's `weight` × (60 + seconds waited), in sixtieths of a minute's weight. | ≥ 0 |
| `interests` | array of [OpenInterest](#schema-openinterest) | yes |  |  |

<a id="schema-datasetcreate"></a>

### DatasetCreate

One JSONL file, declared by its sha256 and size. JSONL alone: never
code, a pickle or a remote reference. Its lines are judged where
its bytes are, on the node, before a run trains on them.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `format` | string, one of `chat`, `preference` | yes | `chat`: a `messages` array a line, for supervised fine-tuning. `preference`: a prompt with a chosen and a rejected answer a line, for preference tuning (DPO). |  |
| `sha256` | string | yes | The file's sha256. A node uses a file only if its digest is this, whichever way it arrived. | pattern `^[0-9a-f]{64}$` |
| `bytes` | integer | yes | The file's size. A node takes in only a file of this size. | ≥ 1; ≤ 4294967296 |
| `source` | [DatasetSource](#schema-datasetsource) | yes |  |  |
| `name` | string \| null |  | The caller's own name for it. | length ≤ 256 |
| `metadata` | object \| null |  | The caller's own, kept with the dataset untouched. |  |

<a id="schema-datasetsource"></a>

### DatasetSource

Where a dataset's bytes reach a node from: a source the node
declares (`Capabilities.sources`, protocol.yaml), its credentials,
if any, kept on the node. `inbox`, the one kind voice reads now, is
a directory on the node its operator copies the file into, and
names nothing else: the node finds the file by its sha256.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `kind` | string, one of `inbox` | yes |  |  |

<a id="schema-dataset"></a>

### Dataset

A project's dataset: a file declared by its digest, and where that
file is now, read from the nodes' last reports of what they hold.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes | Voice's id for it, `ds_` and 24 hex digits. |  |
| `object` | `"dataset"` | yes |  |  |
| `project` | string | yes |  |  |
| `format` | string, one of `chat`, `preference` | yes |  |  |
| `sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |
| `bytes` | integer | yes |  | ≥ 1; ≤ 4294967296 |
| `source` | [DatasetSource](#schema-datasetsource) | yes |  |  |
| `name` | string \| null | yes |  |  |
| `metadata` | object | yes | The caller's `metadata`, untouched; `{}` for none. |  |
| `created_at` | string (date-time) | yes |  |  |
| `status` | string, one of `waiting`, `adopting`, `held` | yes | `held`: a node's store holds the file (`held_by`). `adopting`: only nodes' inboxes hold it (`inbox`), and each is named it to take into its store. `waiting`: no node reports it; copy it into the inbox of a node that declares one. |  |
| `held_by` | array of string | yes | The nodes whose store holds the file at its size, by their last report, in the order of their ids. A revoked node is never listed. | items ≤ 64 |
| `inbox` | array of string | yes | The nodes whose inboxes hold the file at its size, hashed and not yet taken into their store, in the order of their ids; a node that holds it is listed in `held_by` alone. | items ≤ 64 |

<a id="schema-datasetlist"></a>

### DatasetList

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `object` | `"list"` | yes |  |  |
| `data` | array of [Dataset](#schema-dataset) | yes |  | items ≤ 100 |
| `next_cursor` | string \| null | yes | The `cursor` of the page after this one; `null` when this is the last. |  |

<a id="schema-finetuninghyperparameters"></a>

### FineTuningHyperparameters

OpenAI's, each `"auto"` (the default) or a number in its range.
Voice's method is fixed (QLoRA, a rank-16 adapter), so these are the
only knobs: `"auto"` resolves as the trainer resolves it against
the training file's examples *n*: three epochs, unless that trains
on fewer than 100 or more than 25,000 examples in all (then
⌈100/*n*⌉, at most 25, or ⌊25,000/*n*⌋, at least 1), a batch of 0.2%
of *n* (1 to 256), a multiplier of 1 (on a learning rate of 2×10⁻⁴
for `supervised`, 5×10⁻⁶ for `dpo`). A job answers them resolved
once its node has counted its file. At a job's top level they are
OpenAI's older form, a supervised job's alone (refused beside
`method`), and its answer's, a `dpo` job's `beta` in its `method`
alone.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `n_epochs` | `"auto"` \| integer |  |  |  |
| `batch_size` | `"auto"` \| integer |  |  |  |
| `learning_rate_multiplier` | `"auto"` \| number |  |  |  |

<a id="schema-finetuningdpohyperparameters"></a>

### FineTuningDpoHyperparameters

A `dpo` job's: OpenAI's three, as `FineTuningHyperparameters`
resolves them (a batch is of pairs), and `beta`, how far the trained
model may move from the base, its reference: higher keeps it
closer. `"auto"` is 0.1, the DPO paper's, as a job answers it once
its node has counted its file.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `n_epochs` | `"auto"` \| integer |  |  |  |
| `batch_size` | `"auto"` \| integer |  |  |  |
| `learning_rate_multiplier` | `"auto"` \| number |  |  |  |
| `beta` | `"auto"` \| number |  |  |  |

<a id="schema-finetuningmethod"></a>

### FineTuningMethod

How the base is trained, a LoRA adapter (QLoRA, rank 16) either way:
`supervised` (SFT, on a `chat` dataset: a `messages` array a line)
or `dpo` (direct preference optimization, on a `preference`
dataset: an `input`, a `preferred_output` and a
`non_preferred_output` a line, OpenAI's format), the base itself
the reference. A body names its `type` and that method's object
alone. A job answers it as OpenAI does, its hyperparameters in it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `supervised`, `dpo` | yes |  |  |
| `supervised` | object |  |  |  |
| `supervised.hyperparameters` | [FineTuningHyperparameters](#schema-finetuninghyperparameters) |  |  |  |
| `dpo` | object |  |  |  |
| `dpo.hyperparameters` | [FineTuningDpoHyperparameters](#schema-finetuningdpohyperparameters) |  |  |  |

<a id="schema-finetuningjobcreate"></a>

### FineTuningJobCreate

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | The base: a catalog model made from a published recipe whose safetensors variant carries a training figure, which a training placement takes (one that lists it, or one that lists none whose memory covers its figure); never a fine-tuned model. |  |
| `training_file` | string | yes | A dataset of the project (`Dataset.id`), `chat` for a supervised job, `preference` for a dpo one. |  |
| `validation_file` | string \| null |  | A second dataset of the project, of the same format, evaluated at each checkpoint and at the end. |  |
| `method` | [FineTuningMethod](#schema-finetuningmethod) |  |  |  |
| `hyperparameters` | [FineTuningHyperparameters](#schema-finetuninghyperparameters) |  |  |  |
| `suffix` | string \| null |  | Added to `fine_tuned_model`'s name. The whole name is at most 128 characters. | length ≤ 64; pattern `^[A-Za-z0-9._-]*$` |
| `seed` | integer \| null |  | The trainer's seed; drawn when left out. | ≥ 0; ≤ 2147483647 |
| `metadata` | [Metadata](#schema-metadata) \| null |  |  |  |
| `integrations` | array \| null |  | Voice runs no integrations. | items ≤ 0 |
| `voice` | object |  |  |  |
| `voice.account` | string \| null |  | The account its run spends, which the key and the project may spend; left out, any of theirs that a training placement for the base spends. |  |

<a id="schema-finetuningjoberror"></a>

### FineTuningJobError

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `code` | string | yes | Why it failed: `invalid_training_file` (its node refused the dataset: a line it named), `invalid_base_model`, `invalid_trainer_config`, `training_failed`, `run_failed` (the trainer ended otherwise), `budget_exhausted` (its project's budget does not cover its tokens times its epochs), `run_lost` (its training placement was removed, or its node revoked, while it ran), `base_fetch_failed` (its node could not fetch its base, saying why: the base unreachable, a file that did not verify, no room), `trained_recipe_refused` (it trained its adapter, but its trained recipe or catalog model could not be made: its base withdrawn, an id taken, or voice holding as many live recipes or models as it may; the message names the node whose store keeps the adapter, and the tokens it trained are charged, as the compute was spent). |  |
| `message` | string | yes |  |  |
| `param` | string \| null | yes |  |  |

<a id="schema-finetuningjobwaiting"></a>

### FineTuningJobWaiting

What a job waits for. Queued: `method`, a training placement for
its base whose trainer trains its method (every one that takes the
base runs a trainer that does not: `RuntimeCreate.methods`; for
`dpo`, place one on unsloth-0.2.0 or later); `placement`, a
training placement that takes its base (one that lists it, or one
that lists none whose memory covers its training figure) and spends
an account it may; `busy`, the placements whose node holds its
files to be free, each saying why it is not (running another job,
its seat not standing by, its node down); `disk`, room on the disk
of the node of every free placement that holds its files, for what
of its base the node's store does not hold and its run's output;
`adopting`, its file in a node's inbox, which the node is taking
into its store; `dataset`, its file on a training node, which none
holds (`held_by` the nodes that do, `scp_to` the training nodes to
copy it into the inbox of). Taken by a placement
(`validating_files`): `fetching`, its base while its node fetches
it, how far in `progress`, before its files are validated. Each
change of reason is an event.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `reason` | string, one of `method`, `placement`, `busy`, `disk`, `adopting`, `dataset`, `fetching` | yes |  |  |
| `message` | string | yes |  |  |
| `file` | string \| null | yes | The dataset it waits for, its training or validation file. |  |
| `sha256` | string \| null | yes |  |  |
| `held_by` | array of string | yes |  |  |
| `inbox` | array of string | yes |  |  |
| `scp_to` | array of string | yes |  |  |
| `progress` | [FetchProgress](#schema-fetchprogress) |  | `fetching`'s: how much of its base its node holds, of all of it, in bytes, as the node last said (`total_bytes` 0 before it says); left out for any other reason. |  |

<a id="schema-finetuningjobvoice"></a>

### FineTuningJobVoice

Voice's own, beside OpenAI's fields.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `account` | string \| null | yes | The account it named. |  |
| `waiting` | [FineTuningJobWaiting](#schema-finetuningjobwaiting) \| null | yes |  |  |
| `placement` | string \| null | yes | The training placement that took it. |  |
| `node` | string \| null | yes |  |  |
| `seat` | string \| null | yes | `<node>/<seat>`, the training placement's one seat there, which its run was given with its base. |  |
| `examples` | integer \| null | yes | The training file's lines, as its node counted them. |  |
| `tokens` | integer \| null | yes | Their tokens, an epoch's; a `dpo` pair's its prompt's once and each output's. |  |
| `epochs` | integer \| null | yes |  |  |
| `reserved_micros` | integer | yes | The budget reserved for its tokens times its epochs, at its base's training price. |  |
| `result` | object \| null | yes | Once it succeeded, its trained recipe (`Recipe.origin` `trained`) and its adapter's files, each pinned. |  |

<a id="schema-finetuningjob"></a>

### FineTuningJob

OpenAI's fine-tuning job, and voice's `voice` object.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `object` | `"fine_tuning.job"` | yes |  |  |
| `id` | string | yes |  | pattern `^ftjob-[0-9a-f]{24}$` |
| `model` | string | yes | The base. |  |
| `created_at` | integer | yes | Unix seconds. |  |
| `finished_at` | integer \| null | yes |  |  |
| `fine_tuned_model` | string \| null | yes | The catalog model voice made of its trained recipe once it succeeded, `ft:<base>[:<suffix>]:<the first 8 hex digits of its id>`, served once the operator places it. |  |
| `organization_id` | string | yes | Its project. |  |
| `result_files` | array | yes | None; its adapter is a recipe's (`voice.result`). | items ≤ 0 |
| `status` | string, one of `validating_files`, `queued`, `running`, `succeeded`, `failed`, `cancelled` | yes | `queued`, then `validating_files` (a placement took it; its node fetches its base, unless its store holds it, then validates its files), `running`, and one of `succeeded`, `failed`, `cancelled`. |  |
| `validation_file` | string \| null | yes |  |  |
| `training_file` | string | yes |  |  |
| `hyperparameters` | [FineTuningHyperparameters](#schema-finetuninghyperparameters) | yes |  |  |
| `trained_tokens` | integer \| null | yes | The tokens trained so far, across epochs, as its last report said, and what it is charged for: an epoch is the training file's tokens (`voice.tokens`), a `dpo` pair's its prompt's once and each output's. |  |
| `error` | [FineTuningJobError](#schema-finetuningjoberror) \| null | yes |  |  |
| `seed` | integer | yes |  |  |
| `estimated_finish` | null |  |  |  |
| `integrations` | array |  |  | items ≤ 0 |
| `metadata` | [Metadata](#schema-metadata) \| null |  |  |  |
| `method` | [FineTuningMethod](#schema-finetuningmethod) | yes |  |  |
| `user_provided_suffix` | string \| null |  |  |  |
| `voice` | [FineTuningJobVoice](#schema-finetuningjobvoice) | yes |  |  |

<a id="schema-finetuningjoblist"></a>

### FineTuningJobList

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `object` | `"list"` | yes |  |  |
| `data` | array of [FineTuningJob](#schema-finetuningjob) | yes |  | items ≤ 100 |
| `has_more` | boolean | yes |  |  |

<a id="schema-finetuningjobevent"></a>

### FineTuningJobEvent

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `object` | `"fine_tuning.job.event"` | yes |  |  |
| `id` | string | yes |  |  |
| `created_at` | integer | yes |  |  |
| `level` | string, one of `info`, `warn`, `error` | yes |  |  |
| `message` | string | yes |  |  |
| `data` | object \| null | yes | A `metrics` event's measures: a step's `step`, `total_steps`, `train_loss` and `trained_tokens`, and a `dpo` step's `rewards` (`chosen`, `rejected`: the mean of beta times each output's log-ratio to the base; `accuracy`, how often the preferred output's is the higher; `margin`, their mean difference); a validation's `step` and `valid_loss`. |  |
| `type` | string, one of `message`, `metrics` | yes |  |  |

<a id="schema-finetuningjobeventlist"></a>

### FineTuningJobEventList

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `object` | `"list"` | yes |  |  |
| `data` | array of [FineTuningJobEvent](#schema-finetuningjobevent) | yes |  | items ≤ 100 |
| `has_more` | boolean | yes |  |  |

<a id="schema-finetuningjobcheckpoint"></a>

### FineTuningJobCheckpoint

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `object` | `"fine_tuning.job.checkpoint"` | yes |  |  |
| `id` | string | yes |  |  |
| `created_at` | integer | yes |  |  |
| `fine_tuned_model_checkpoint` | null | yes | None is a model. |  |
| `fine_tuning_job_id` | string | yes |  |  |
| `metrics` | object | yes | What was measured at the step, `train_loss` and `valid_loss` where it was. |  |
| `metrics.step` | integer | yes |  |  |
| `metrics.train_loss` | number |  |  |  |
| `metrics.valid_loss` | number |  |  |  |
| `step_number` | integer | yes |  |  |

<a id="schema-finetuningjobcheckpointlist"></a>

### FineTuningJobCheckpointList

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `object` | `"list"` | yes |  |  |
| `data` | array of [FineTuningJobCheckpoint](#schema-finetuningjobcheckpoint) | yes |  | items ≤ 100 |
| `has_more` | boolean | yes |  |  |
| `first_id` | string \| null | yes |  |  |
| `last_id` | string \| null | yes |  |  |

<a id="schema-capabilities"></a>

### Capabilities

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `project` | object | yes |  |  |
| `project.id` | string | yes |  |  |
| `project.name` | string | yes |  |  |
| `key` | object | yes |  |  |
| `key.id` | string | yes |  |  |
| `key.name` | string |  |  |  |
| `data_classes` | array of [DataClass](#schema-dataclass) |  | Data classes this project may send. |  |
| `models` | array of string | yes | Model ids this key may name. |  |
| `accounts` | array \| null |  | Accounts this key may spend, and so may name in `voice.account`. Null means any. |  |
| `limits` | array of [Limit](#schema-limit) | yes | Every limit that applies to this key, at any scope. |  |
| `budget` | [Budget](#schema-budget) \| null | yes | The project's budget, or null when it has none. |  |

<a id="schema-limit"></a>

### Limit

One rate limit. Null counters are unlimited. `remaining` and
`resets_at` are read-only and ignored on writes.
A project's limits (and its model-scope ones) count its callers'
requests, never voice's own for it under its system key
(`Key.internal`): only limits set on that key cap those.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `scope` | string, one of `project`, `key`, `model`, `account` | yes |  |  |
| `model` | string |  | Required when `scope` is `model`. |  |
| `account` | string |  | Required when `scope` is `account`. Set on the account itself; operator policy on top of what the provider allows. |  |
| `window_seconds` | integer | yes |  | ≥ 1 |
| `requests` | integer \| null |  |  | ≥ 0 |
| `input_tokens` | integer \| null |  |  | ≥ 0 |
| `output_tokens` | integer \| null |  |  | ≥ 0 |
| `concurrent` | integer \| null |  |  | ≥ 0 |
| `remaining` | object |  |  | read-only |
| `remaining.requests` | integer \| null |  |  |  |
| `remaining.input_tokens` | integer \| null |  |  |  |
| `remaining.output_tokens` | integer \| null |  |  |  |
| `remaining.concurrent` | integer \| null |  |  |  |
| `resets_at` | string (date-time) |  |  | read-only |

<a id="schema-limitset"></a>

### LimitSet

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `limits` | array of [Limit](#schema-limit) | yes |  |  |
| `source` | string, one of `stored`, `practice` |  | Where the limits come from: the ones stored through this API, or, when voice runs under an organization's head, the organization's ratified practice. Ignored on writes. | read-only |
| `practice` | object |  | The ratified practice a `practice` limit was read from. | read-only |
| `practice.name` | string | yes | `operating/limits/<project>`. |  |
| `practice.id` | string | yes |  |  |

<a id="schema-budgetset"></a>

### BudgetSet

A hard cap on the project's spend per period.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `allowance_micros` | integer | yes |  | ≥ 0 |
| `currency` | string |  |  | default `"USD"` |
| `period` | string, one of `day`, `week`, `month`, `none` | yes | How often the spend resets. `none` is a lifetime cap. |  |
| `period_anchor` | string (date-time) |  | When periods start counting from. Defaults to the start of the current UTC calendar period. |  |

<a id="schema-budget"></a>

### Budget

The project's budget in its current period. A circuit breaker: it stops
spend even if a client misbehaves or a key leaks.

Type: [BudgetSet](#schema-budgetset) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [BudgetSet](#schema-budgetset) |  |  |  |
| `spent_micros` | integer | yes | Settled spend this period. |  |
| `reserved_micros` | integer | yes | Held by in-flight requests, not yet settled. |  |
| `remaining_micros` | integer | yes |  |  |
| `window_start` | string (date-time) |  |  |  |
| `window_end` | string \| null (date-time) |  |  |  |

<a id="schema-projectcreate"></a>

### ProjectCreate

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | [ProjectIdValue](#schema-projectidvalue) | yes |  |  |
| `name` | string | yes |  | length ≤ 128 |
| `peek` | boolean |  | Each request it sends is recorded whole, its request as served and its final response, reasoning included, for the operator to read (`listPeeks`); kept seven days. Left out, a child follows its parent's, read when a request is admitted, and a project of its own does not peek. A request is recorded when its project peeks or its key does. |  |
| `aliases` | array of [ModelAlias](#schema-modelalias) |  | The names it gives models: a caller asks for `coding` and is served the catalog model the alias names, moved out of band. Voice's categories (`general`, `coding`, `reasoning`, `decide`) are the names it suggests. A child's are its own over its parent's, name by name. | items ≤ 32 |
| `owners` | array of string |  | Principals who may administer the project. The creator is always added. |  |
| `data_classes` | array of [DataClass](#schema-dataclass) |  | Data classes the project may send. Defaults to `[internal]`. |  |
| `models` | array \| null |  | Catalog visibility. Null means the whole catalog. |  |
| `parent` | [ProjectIdValue](#schema-projectidvalue) |  | The project it is a child of: one of no parent of its own, not archived. With no `accounts` of its own, a child inherits its parent's, read when it is used; giving it `accounts` narrows it. |  |
| `accounts` | array \| null |  | Accounts the project may spend. Null means any; an empty list means none, so each request its keys send is refused `no_eligible_seat`. |  |
| `budget` | [BudgetSet](#schema-budgetset) |  |  |  |
| `limits` | array of [Limit](#schema-limit) |  |  |  |

<a id="schema-modelalias"></a>

### ModelAlias

A name a project gives a model. A request for `name` is served as
`model`, read when it is admitted, and its usage keeps `name` as the
model asked for. The name is not a catalog model's own; `model` is.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string | yes |  | pattern `^[a-z0-9][a-z0-9-]{0,62}$` |
| `model` | string | yes | A catalog model's id. |  |

<a id="schema-projectupdate"></a>

### ProjectUpdate

Only the fields present change. Budget and limits have their own endpoints.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string |  |  | length ≤ 128 |
| `peek` | boolean \| null |  | `true` or `false` sets its own; `null` follows its parent's again (off for a project of its own). Each request it sends is recorded whole (`listPeeks`), kept seven days. |  |
| `aliases` | array of [ModelAlias](#schema-modelalias) |  | Its own model aliases, whole; its parent's still apply where it gives none. | items ≤ 32 |
| `owners` | array of string |  |  |  |
| `data_classes` | array of [DataClass](#schema-dataclass) |  |  |  |
| `models` | array \| null |  |  |  |
| `accounts` | array \| null |  |  |  |
| `parent` | string \| null |  | Moves it under a project of no parent of its own, or, `null`, makes it a project of its own, keeping the accounts it spent. A project that is a parent cannot become a child. |  |
| `inherits` | boolean |  | A child's (a tenant, `tenant-<organism>`, is its habitat's project's): `true` to inherit its parent's accounts again, its own cleared. Setting `accounts` narrows it instead, and it no longer inherits. Only a project with a parent inherits. |  |

<a id="schema-project"></a>

### Project

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `peek` | boolean \| null |  | Its own setting; `null` when it follows its parent's. |  |
| `peeks` | boolean |  | Whether its requests are recorded whole now (`listPeeks`): its own `peek`, else its parent's. |  |
| `internal` | boolean |  | The retired `voice-system` project, where voice once made its own requests: archived, its key revoked, never a caller's. Each project's own system key makes them now (`Key.internal`). A store holds it only where something was recorded under it; one made since has none. |  |
| `aliases` | array of [ModelAlias](#schema-modelalias) |  | Its own model aliases. |  |
| `resolved_aliases` | array of object |  | The aliases in force for it: its own, then its parent's it gives none of. `from` is the project each is set on. |  |
| `resolved_aliases[].name` | string | yes |  |  |
| `resolved_aliases[].model` | string | yes |  |  |
| `resolved_aliases[].from` | string | yes |  |  |
| `name` | string | yes |  |  |
| `status` | string, one of `active`, `archived` | yes |  |  |
| `owners` | array of string | yes |  |  |
| `data_classes` | array of [DataClass](#schema-dataclass) | yes |  |  |
| `models` | array \| null |  |  |  |
| `accounts` | array \| null |  | Accounts the project may spend, its parent's when it inherits them. Null means any; an empty list means none, so each request its keys send is refused `no_eligible_seat`. |  |
| `budget` | [Budget](#schema-budget) \| null |  |  |  |
| `limits` | array of [Limit](#schema-limit) |  |  |  |
| `parent` | string \| null |  | The project this one is a child of. Voice makes each organism of its habitat a project, `tenant-<organism>`, on its first call, a child of the habitat's project, `habitat-<name>`, the habitat itself, voice's customer: what the habitat may spend is that project's accounts. |  |
| `inherits` | boolean |  | A child's that spends its parent's accounts, read when it is used, not its own `accounts`: a change to the parent's reaches it on its next call. |  |
| `key_count` | integer |  |  |  |
| `position` | string \| null |  | The DNA position this project is, in a DNA deployment. |  |
| `created_at` | string (date-time) | yes |  |  |
| `archived_at` | string \| null (date-time) |  |  |  |

<a id="schema-policychange"></a>

### PolicyChange

A proposed change waiting for review. Nothing is applied until it is decided.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `status` | string, one of `pending_review`, `applied`, `rejected` | yes |  |  |
| `target` | string | yes | What would change, e.g. `projects/work/budget`. |  |
| `proposed` | object | yes | The request body as submitted. |  |
| `review` | string \| null |  | Where the decision is made, e.g. a DNA review id or URL. |  |

<a id="schema-keycreate"></a>

### KeyCreate

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string | yes | Name the client this key is for; usage is broken down by key. | length ≤ 128 |
| `peek` | boolean |  | Each request it sends is recorded whole, its request as served and its final response, reasoning included, for the operator to read (`listPeeks`); kept seven days. A request is recorded when its project or its key peeks. |  |
| `models` | array \| null |  | Restrict the key to these models. Null means the project's catalog. |  |
| `accounts` | array \| null |  | Restrict the key to these accounts, within the project's. Null means the project's. A key for client work names the work account here, so everything it sends is billed there. |  |
| `limits` | array of [Limit](#schema-limit) |  | Key-scope limits, on top of the project's. |  |
| `expires_at` | string (date-time) |  |  |  |

<a id="schema-keyupdate"></a>

### KeyUpdate

Only the fields present change.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string |  |  | length ≤ 128 |
| `peek` | boolean |  | Each request it sends is recorded whole, its request as served and its final response, reasoning included, for the operator to read (`listPeeks`); kept seven days. A request is recorded when its project or its key peeks. |  |
| `models` | array \| null |  |  |  |
| `accounts` | array \| null |  |  |  |
| `limits` | array of [Limit](#schema-limit) |  |  |  |
| `expires_at` | string \| null (date-time) |  |  |  |

<a id="schema-key"></a>

### Key

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `peek` | boolean |  | Each request it sends is recorded whole (`listPeeks`). |  |
| `internal` | boolean |  | Its project's system key, `<project>-system`, made with the project: voice's own requests for it (annotations and titles, when voice annotated requests) were made under it. No token names it; it is never revoked, renamed or peeked; its models, accounts and limits are the operator's to set. |  |
| `project` | string | yes |  |  |
| `name` | string | yes |  |  |
| `prefix` | string |  | The first characters of the secret, for recognition. |  |
| `models` | array \| null |  |  |  |
| `accounts` | array \| null |  |  |  |
| `limits` | array of [Limit](#schema-limit) |  |  |  |
| `created_at` | string (date-time) | yes |  |  |
| `created_by` | string |  | The principal who created it. |  |
| `expires_at` | string \| null (date-time) |  |  |  |
| `last_used_at` | string \| null (date-time) |  |  |  |
| `status` | string, one of `active`, `revoked`, `expired` | yes |  |  |
| `revoked_at` | string \| null (date-time) |  |  |  |

<a id="schema-keywithsecret"></a>

### KeyWithSecret

Type: [Key](#schema-key) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [Key](#schema-key) |  |  |  |
| `secret` | string | yes | Shown once. Voice stores only a digest. |  |

<a id="schema-usagerecord"></a>

### UsageRecord

One request, as the ledger holds it. This is the supplier's fact DNA
accounts from; it carries every field hale needs back: served model,
quantization, node, seat and account, tokens, price, wall, queue and
load time, and the caller's metadata untouched.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `created_at` | string (date-time) | yes |  |  |
| `project` | string | yes |  |  |
| `key` | string | yes |  |  |
| `requested_model` | string | yes | The model the caller named: a catalog model's id, or a name its project gives one (`ModelAlias`). |  |
| `resolved_model` | string |  | The catalog model the request was routed and served as: `requested_model` itself when the caller named a model, the model it named when it is a name the project gives one, read when the request was admitted. Absent from a record written before it was kept, and from an abandoned one (its instance stopped before it settled). |  |
| `requested_account` | string \| null |  | The account the request named in `voice.account`, if any. |  |
| `endpoint` | string, one of `responses`, `chat.completions`, `audio.transcriptions`, `images.generations`, `fine_tuning.jobs`, `attempt` | yes | `audio.transcriptions` and `images.generations`: a transcription model's and an image model's requests. `fine_tuning.jobs`: a fine-tuning job's record, written once as it ends, its id the job's (`trained_tokens`). `attempt`: a coding attempt's record, written before coding attempts left voice (a harness is a client of this API now, its model calls requests like any other); none is written since. |  |
| `status` | string, one of `served`, `incomplete`, `failed`, `rate_limited`, `budget_exhausted`, `no_capacity`, `deadline_exceeded`, `cancelled`, `abandoned` | yes | Every request admitted and queued for a seat has a record, however it ended. `failed`: a seat failed it after output, or every seat granted it failed it (the `502`), its `attempts` each seat's error, `served` the last seat tried; `no_capacity` and `deadline_exceeded`: it waited in its queue and no seat took it in time (`429`, `504`); `cancelled`: its caller went away. Such a record's tokens are voice's estimate (`input_tokens_estimated`, and `output_tokens_estimated` once output had come) unless its engine reported usage first, and it is charged nothing. A request refused before it was queued (its key, its model, its limits, its body, every provider account it may spend exhausted) has none. `abandoned`: the api instance serving it stopped before it settled. The brain records it when the instance's heartbeat stops, with the reservation released and tokens as far as they were known. |  |
| `served` | [Served](#schema-served) \| null | yes |  |  |
| `data_class` | [DataClass](#schema-dataclass) |  |  |  |
| `input_tokens` | integer | yes | The input tokens its engine reported, or, when `input_tokens_estimated`, voice's estimate. |  |
| `cached_input_tokens` | integer |  | Input tokens the seat's prompt cache held, as its engine reported them; counted in `input_tokens`. |  |
| `cache_write_input_tokens` | integer |  | Input tokens written to the provider's cache, as the engine reported them; counted in `input_tokens`. |  |
| `output_tokens` | integer | yes | The output tokens its engine reported, or, when `output_tokens_estimated`, voice's count of the output its seat sent. |  |
| `reasoning_tokens` | integer |  | Of `output_tokens`, the model's thinking, as its engine reported it, or, when `output_tokens_estimated`, voice's count of it. |  |
| `audio_ms` | integer |  | Milliseconds of audio transcribed, as the engine measured it (or, when `audio_ms_estimated`, as voice did); 0 for any other request. |  |
| `images` | integer |  | Images made; 0 for any other request. |  |
| `trained_tokens` | integer |  | A fine-tuning job's tokens trained, across its epochs, as its node's last report gave them; 0 for any other record. A job's record is written once, as it ends (`endpoint` `fine_tuning.jobs`, its id the job's): `served` once it trained its adapter, else as it ended, and charged at its base's training price when it succeeded or was cancelled, nothing when it failed. |  |
| `price_micros` | integer | yes |  |  |
| `currency` | string | yes |  |  |
| `timing` | [Timing](#schema-timing) | yes |  |  |
| `attempts` | array of [Attempt](#schema-attempt) |  |  |  |
| `instance` | string \| null |  | The api instance that admitted the request (`api-<id>`, the id the hub's `InstanceBeat` announces): which of an api's replicas the caller reached. `null` for a record from before instances were kept. |  |
| `conversation` | string \| null |  | The conversation the request was a turn of: its `prompt_cache_key`, the same on each turn. `null` when the caller sent none (the key voice derives to route such a request is not recorded). The ledger's turns of one conversation share it. |  |
| `internal` | boolean |  | A request of its project's system key (`Key.internal`): voice's own for the project, an annotation or a conversation's title from when voice annotated requests, its `metadata` naming the request it annotated (`annotates`) and its stage (`side`). It counts against the **account** that served it, which paid the provider for it: an account's spend and its provider windows include it, and an account's summary shows it as its own line (`group_by` `internal`). It does not count against the project's usage: left out of usage lists and summaries unless asked for (`include_internal`), out of the project's, its parents', tenants' and habitat's totals and limits, and out of the usage told to the organization. Only limits on the system key itself cap it. |  |
| `metadata` | [Metadata](#schema-metadata) | yes |  |  |
| `input_tokens_estimated` | boolean |  | True when its seat reported no usage, the request having been cancelled or having failed first, and `input_tokens` is voice's own estimate from the request's length (its instructions, input and tools, a token per four characters), never an engine's count: it tells a request cut off with a long prompt from one cut off with a short one. Usage summaries count only the tokens engines reported, so an estimate is in none. False (or absent, in a record from before it was kept) when `input_tokens` is the engine's. |  |
| `tool_arguments_repaired` | boolean |  | True when voice repaired a tool call's arguments its engine wrote before the caller had them (`createResponse`, *Tool call arguments*): a number no double holds, written as a string of its text, say. A recording of the request (`Peek`) keeps what the engine wrote. False (or absent, in a record from before it was kept) otherwise. |  |
| `output_tokens_estimated` | boolean |  | True when its seat sent output and was cut off before it reported usage (its caller went away, or the seat failed or fell silent mid-answer), and `output_tokens` and `reasoning_tokens` are voice's count of the output deltas the seat sent (text, a refusal, the thinking, a tool call's arguments): a token a delta, as llama-server, vLLM and TensorFold stream them, or a token per four characters of them, rounded up, when that is more, as for a server that streams several a chunk. Its `timing.first_output_ms` is then the first delta's, and `timing.engine_ms` the time to the cut, each from the seat's offer, as the api measured them. Usage summaries count only the tokens engines reported, so a count is in none. False (or absent, in a record from before it was kept) when the output is the engine's, or none came. |  |
| `audio_ms_estimated` | boolean |  | True when a transcription's engine reported no duration and `audio_ms` is voice's own measure of the audio it was sent, never the engine's. Usage summaries count only what engines reported, so an estimate is in none. False (or absent, in a record from before it was kept) when `audio_ms` is the engine's, or the request was no transcription. |  |

<a id="schema-usagerecordsummary"></a>

### UsageRecordSummary

A request as `listUsage` lists it: its `UsageRecord` without its
`attempts`, the caller's `metadata`, a transcription's `audio_ms` or
an image request's `images`, which `getUsage` answers (a page of
forty stays under half a frame).
An internal request (`internal`) says what voice wrote in its
metadata: the request it annotated (`annotates`) and its stage
(`side`).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `created_at` | string (date-time) | yes |  |  |
| `project` | string | yes |  |  |
| `key` | string | yes |  |  |
| `requested_model` | string | yes |  |  |
| `resolved_model` | string |  | As `UsageRecord.resolved_model`. |  |
| `requested_account` | string \| null |  |  |  |
| `endpoint` | string, one of `responses`, `chat.completions`, `audio.transcriptions`, `images.generations`, `fine_tuning.jobs`, `attempt` | yes | As `UsageRecord.endpoint`. |  |
| `status` | string, one of `served`, `incomplete`, `failed`, `rate_limited`, `budget_exhausted`, `no_capacity`, `deadline_exceeded`, `cancelled`, `abandoned` | yes |  |  |
| `served` | [Served](#schema-served) \| null | yes |  |  |
| `data_class` | [DataClass](#schema-dataclass) |  |  |  |
| `input_tokens` | integer | yes |  |  |
| `cached_input_tokens` | integer |  |  |  |
| `cache_write_input_tokens` | integer |  |  |  |
| `output_tokens` | integer | yes |  |  |
| `reasoning_tokens` | integer |  |  |  |
| `price_micros` | integer | yes |  |  |
| `currency` | string | yes |  |  |
| `timing` | [Timing](#schema-timing) | yes |  |  |
| `instance` | string \| null |  |  |  |
| `conversation` | string \| null |  |  |  |
| `internal` | boolean |  |  |  |
| `annotates` | string |  | For an internal request, the request it annotated (its metadata's `annotates`); left out otherwise. |  |
| `side` | string |  | For an internal request, its stage, or `title` (its metadata's `side`); left out otherwise. |  |
| `input_tokens_estimated` | boolean |  | As `UsageRecord.input_tokens_estimated`. A request so marked whose `output_tokens` is not 0 had its output counted by voice too (`UsageRecord.output_tokens_estimated`, which `getUsage` answers): a seat that reported usage reported both. |  |
| `tool_arguments_repaired` | boolean |  | As `UsageRecord.tool_arguments_repaired`. |  |

<a id="schema-conversationusage"></a>

### ConversationUsage

One conversation's requests, summed (`listUsageConversations`): of
one project, in one currency. Its tokens are those engines reported,
as a summary counts them: an estimate (`input_tokens_estimated`,
`output_tokens_estimated`) is in none.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `conversation` | string | yes | Its `prompt_cache_key` (`UsageRecord.conversation`), as `ConversationFilter` takes it. |  |
| `project` | string | yes |  |  |
| `keys` | array of string | yes | The keys its requests were made with, in order, at most 4. | items ≤ 4 |
| `models` | array of string | yes | The models that served its requests (else the ones asked for), in order, at most 4. | items ≤ 4 |
| `requests` | integer | yes |  |  |
| `failed_requests` | integer | yes | Its requests that ended other than `served` or `incomplete`. |  |
| `input_tokens` | integer | yes |  |  |
| `cached_input_tokens` | integer | yes |  |  |
| `output_tokens` | integer | yes |  |  |
| `reasoning_tokens` | integer | yes |  |  |
| `price_micros` | integer | yes |  |  |
| `currency` | string | yes |  |  |
| `first_at` | string (date-time) | yes | When its earliest request was made. |  |
| `last_at` | string (date-time) | yes | When its latest was. |  |
| `last_request` | string | yes | The latest request's id, as `getUsage` reads it. |  |
| `last_status` | string, one of `served`, `incomplete`, `failed`, `rate_limited`, `budget_exhausted`, `no_capacity`, `deadline_exceeded`, `cancelled`, `abandoned` | yes | How its latest request ended. |  |

<a id="schema-usagesummary"></a>

### UsageSummary

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `group_by` | array of string | yes |  |  |
| `from` | string (date-time) |  |  |  |
| `to` | string (date-time) |  |  |  |
| `data` | array of object | yes |  |  |
| `data[].group` | object | yes | The group's values, keyed by the `group_by` fields, e.g. `{"project": "work", "key": "k_ci"}`. |  |
| `data[].requests` | integer | yes |  |  |
| `data[].refused` | integer |  | Requests refused by a limit or the budget. |  |
| `data[].input_tokens` | integer | yes |  |  |
| `data[].output_tokens` | integer | yes |  |  |
| `data[].audio_ms` | integer |  | Milliseconds of audio its transcriptions' engines measured; an estimate adds none. |  |
| `data[].images` | integer |  | Images its image requests made. |  |
| `data[].price_micros` | integer | yes |  |  |
| `data[].currency` | string | yes |  |  |
| `data[].first_at` | string (date-time) | yes | When the group's earliest request was made. |  |
| `data[].last_at` | string (date-time) | yes | When its latest was. |  |
| `data[].last_request` | string | yes | The latest request's id, as `getUsage` reads it. |  |
| `data[].trained_tokens` | integer |  | Tokens its fine-tuning jobs trained. |  |

<a id="schema-usagetotals"></a>

### UsageTotals

What `getUsageTotals` counted, a row per group and currency.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `group_by` | array of string | yes |  |  |
| `from` | string (date-time) |  | The start of the first hour counted, the one holding the `from` asked for; absent when none was. |  |
| `to` | string (date-time) |  | The end of the last hour counted, the one holding the `to` asked for; absent when none was. |  |
| `data` | array of [UsageTotal](#schema-usagetotal) | yes |  | items ≤ 1000 |

<a id="schema-usagetotal"></a>

### UsageTotal

One group's requests, tokens and spend in one currency, over the hours counted.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `group` | object | yes | The group's values, keyed by the `group_by` fields, e.g. `{"key": "k_ci", "model": "qwen3-8b"}`. |  |
| `currency` | string | yes |  |  |
| `requests` | integer | yes |  |  |
| `failed_requests` | integer | yes | Of `requests`, those that ended other than `served` or `incomplete`. |  |
| `input_tokens` | integer | yes | What the engines reported; an input voice estimated adds none. |  |
| `cached_input_tokens` | integer | yes | Of the input, what the seats' prompt caches held. |  |
| `output_tokens` | integer | yes | What the engines reported; an output voice counted adds none. |  |
| `reasoning_tokens` | integer | yes | Of the output, the models' thinking. |  |
| `audio_ms` | integer |  | Milliseconds of audio the transcriptions' engines measured; an estimate adds none. |  |
| `images` | integer |  | Images the image requests made. |  |
| `price_micros` | integer | yes |  |  |
| `trained_tokens` | integer |  | Tokens the fine-tuning jobs trained. |  |

<a id="schema-catalogmodelcreate"></a>

### CatalogModelCreate

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes | What callers name and seats serve. Stable; never reused for a different model. |  |
| `owned_by` | string |  | The provider, or `local`. | default `"local"` |
| `kind` | string, one of `local`, `hosted` |  |  | default `"local"` |
| `context_length` | integer |  | The longest context, in tokens, the model is made for. A model made from a recipe takes the recipe's when this is left out. | ≥ 1 |
| `max_output_tokens` | integer |  | Default and maximum output; used for reservation when a request sets none. | ≥ 1 |
| `price` | [ModelPrice](#schema-modelprice) \| null |  | What a request costs. For a subscription account this is the list-price equivalent. Null means free. |  |
| `recipe` | string |  | The recipe a local model's weights come from (`Recipe`): one voice ships or the operator allowed. Refused for a hosted model and for a recipe there is not. Fixed at creation, like the id. |  |
| `contract` | string, one of `generative`, `decision`, `transcription`, `image` |  | What it answers. `generative` (the default): text. `transcription`: a model that answers `POST /v1/audio/transcriptions`, audio in and text out. `image`: one that answers `POST /v1/images/generations`, a prompt in and images out. A request to the wrong surface is refused (`400 invalid_request` on `model`, naming the right one), never translated. `decision`: a model that answers only a structured request: `response_format` (or `text.format`) a `json_schema` whose every property is a question, a string `enum` (or `oneOf` of `{const, description}`) a choice of 1 to 255, a `boolean` a yes or no, an integer `enum` (or `oneOf`) of 2 to 10 levels in order a score; each property's `description` its instructions. Its messages are text only, and it takes no `tools`, sampling or length settings, nor `stream`. The answer's text is JSON matching the schema, each question's most likely answer, and `voice.decision` holds every probability. Whatever serves it, a Jev-Style decision model on a node or one behind a service, is asked as `/v1/systemone` asks. Left out, its recipe's, else `generative`. |  |

<a id="schema-catalogmodelupdate"></a>

### CatalogModelUpdate

Only the fields present change. The id and the recipe cannot change.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `owned_by` | string |  |  |  |
| `kind` | string, one of `local`, `hosted` |  |  |  |
| `context_length` | integer |  |  | ≥ 1 |
| `max_output_tokens` | integer |  |  | ≥ 1 |
| `price` | [ModelPrice](#schema-modelprice) \| null |  |  |  |
| `contract` | string, one of `generative`, `decision`, `transcription`, `image` |  |  |  |

<a id="schema-catalogmodel"></a>

### CatalogModel

Type: [CatalogModelCreate](#schema-catalogmodelcreate) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [CatalogModelCreate](#schema-catalogmodelcreate) |  |  |  |
| `seats` | array of string | yes | Seats that serve this model, written `<node>/<seat>`. |  |
| `available` | boolean | yes | As on `/v1/models`. |  |
| `tools` | boolean | yes | An enabled seat that serves it carries a request's `tools` through to the model, ready now or not (as `/v1/models`' `voice.capabilities.tools` says of the seats a key could use). |  |
| `reasoning` | boolean | yes | An enabled seat that serves it plays the model's reasoning back as reasoning (a `reasoning` output item, `reasoning_content` on chat completions) when the model reasons: an openai-compatible seat, which relays its upstream's; a managed seat under llama-server, or under vLLM whose variant names a `reasoning_parser`. The static engine answers text alone. |  |
| `images` | boolean | yes | An enabled seat that serves it takes a request's images (*Images*): a provider's seat, or a vLLM seat or a seat of upstream TensorFold's pair on a runtime that reads images (`RuntimeCreate.image_input`) whose variant says `RecipeVariant.image_input`, on a node that hands images on. A request carrying an image to a model without it is refused. |  |
| `served_context_length` | integer |  | The least context, in tokens, a seat that could serve it now took (`SeatView.context`); left out when none has said. Less than `context_length` when its seats serve less than the model is made for. | ≥ 1 |
| `created_at` | string (date-time) | yes |  |  |

<a id="schema-recipecreate"></a>

### RecipeCreate

Where a local model's weights come from, pinned: what the operator
allows (`createRecipe`), and the form of a file voice ships in
`recipes/<id>.json`. A recipe says only what the weights are; what
callers name, the price and the limits are the catalog's.

Published weights give their `license` and `variants`. A trained
recipe (`origin: trained`) is a LoRA adapter trained over a
published recipe: it gives its `base`, its `adapter` and what
trained it (`trained`), and nothing its base says (`license`,
`context_length`, `kv_bytes_per_token`, `contract`, `variants`,
`parameters`, `active_parameters`), which it takes from its base.
Voice ships no trained recipe: its adapter is held by the node that
trained it alone.

Type: [RecipeFields](#schema-recipefields) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [RecipeFields](#schema-recipefields) |  |  |  |
| `license` | [RecipeLicense](#schema-recipelicense) |  |  |  |
| `variants` | array of [RecipeVariant](#schema-recipevariant) |  | Its forms, at most 8. Only a `generative` recipe's carry a `training` figure (`RecipeVariant.training`), suppressed tokens (`RecipeVariant.suppressed_tokens`) or `image_input`. | items ≥ 1; items ≤ 8 |
| `origin` | string, one of `trained` |  | What made the recipe, when it is not published weights: `trained`, a LoRA adapter trained over its `base` (a run makes one; the operator may allow one made by hand). Left out, published weights. |  |
| `adapter` | object |  | A trained recipe's adapter: exactly its two files, as PEFT writes them, `adapter_model.safetensors` (its weights) and `adapter_config.json` (its rank, its alpha and the modules it adapts), each pinned by its size and sha256; never a pickle (`adapter_model.bin`). An adapter has no source to fetch it from yet: a node takes its files only from its own store, where training put them, so a trained recipe is placed only (pinned, or among a dynamic placement's `models`) on nodes whose store holds every one at its pinned size (`NodeDownloads`), and a placement elsewhere is refused naming the nodes that hold it; and only on nodes that registered they serve adapters (protocol.yaml `Registration.features`), since a node from before would serve the base weights alone under the trained model's name: "node X predates adapters: upgrade its node" otherwise. Its rank is at most 16, which voice's method trains at and the node starts vLLM to load (`--max-lora-rank 16`): vLLM refuses a higher one, and the seat goes down saying so. |  |
| `adapter.files` | array of object | yes |  | items ≥ 2; items ≤ 2 |
| `adapter.files[].path` | string, one of `adapter_model.safetensors`, `adapter_config.json` | yes |  |  |
| `adapter.files[].bytes` | integer | yes |  | ≥ 1 |
| `adapter.files[].sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |

<a id="schema-recipelicense"></a>

### RecipeLicense

A recipe's license. A trained recipe's is its base's, which governs
the adapter, a work made from the base's weights.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string | yes |  | length ≥ 1; length ≤ 64 |
| `url` | string (uri) | yes |  | length ≤ 512 |

<a id="schema-recipefields"></a>

### RecipeFields

What a recipe says, given (`RecipeCreate`) and answered (`Recipe`),
beside its `license` and `variants`.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes | Stable; never reused for other weights. A shipped recipe's is its file's name without `.json`. | pattern `^[a-z0-9][a-z0-9.-]{0,62}$` |
| `context_length` | integer |  | The longest context, in tokens, the model is made for (its config's `max_position_embeddings`). A catalog model made from the recipe takes it as its `context_length` unless one is given, and a seat is never started with more. What a seat actually serves can be less; each seat reports its own (`SeatState.context`). A generative recipe's: a `transcription` or `image` recipe has no context and names none. | ≥ 1; ≤ 16777216 |
| `kv_bytes_per_token` | integer |  | What one more token of context costs in KV cache, in bytes at 16 bits: the layers that keep every token (full attention, or MLA's latent), not the linear, recurrent or sliding-window ones. A placement sizes its seat's prompt cache by it, unless its variant gives its own (`RecipeVariant.kv_bytes_per_token`). A generative recipe's, as the variant's KV, parser and tokenizer fields are a generative variant's: a `transcription` or `image` recipe keeps no KV cache and names none. | ≥ 1; ≤ 16777216 |
| `contract` | string, one of `generative`, `decision`, `transcription`, `image` |  | What a catalog model made from it answers (`CatalogModel.contract`): text, decisions, a transcription of audio or images, unless the model says otherwise. Left out, `generative`. |  |
| `parameters` | integer |  | The model's parameters, as its publisher's card says them. With `active_parameters` where a token is computed with fewer, it is what a variant's speed is estimated from (`TargetFit.speed`): a recipe without it has no estimate. Left out when not known. | ≥ 1; ≤ 100000000000000 |
| `active_parameters` | integer |  | Of `parameters`, those one token is computed with, where fewer (a mixture of experts: its active experts and shared layers), as the card says them; fewer than `parameters`, and only with it. A token reads that share of a variant's weights. Left out for a dense model. | ≥ 1 |
| `base` | object |  | A trained recipe's base: the published recipe, and the variant of it, its adapter was trained over. A generative recipe's `safetensors` variant, which vLLM serves an adapter over; never a trained recipe's. While a trained recipe names it, the base is not removed. The base's license governs the adapter, a work made from its weights: the trained recipe takes it, and says it as its own `license`, with the base's context, KV cache figure, parameters and parsers. |  |
| `base.recipe` | string | yes |  |  |
| `base.variant` | string | yes |  |  |
| `trained` | object |  | What trained a trained recipe's adapter: the node it was trained on (`node`), and the run that trained it (`run`), which an adapter made by hand has none of. Opaque ids, recorded. |  |
| `trained.node` | string | yes |  | pattern `^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$` |
| `trained.run` | string |  |  | pattern `^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$` |

<a id="schema-recipe"></a>

### Recipe

A recipe as voice keeps it. A trained recipe's says what it takes
from its base (its `license`, `context_length`, `kv_bytes_per_token`,
`parameters`), and its one variant is derived: its base variant's
files and fields, the adapter's files (`RecipeVariant.adapter`), and
the memory of both (`RecipeVariant.memory_bytes`).

Type: [RecipeFields](#schema-recipefields) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [RecipeFields](#schema-recipefields) |  |  |  |
| `license` | [RecipeLicense](#schema-recipelicense) | yes |  |  |
| `variants` | array of [RecipeVariant](#schema-recipevariant) | yes | Its forms, at most 8. Only a `generative` recipe's carry a `training` figure (`RecipeVariant.training`), suppressed tokens (`RecipeVariant.suppressed_tokens`) or `image_input`. | items ≥ 1; items ≤ 8 |
| `origin` | string, one of `shipped`, `operator`, `trained` | yes | `shipped`: in voice's `recipes/`, read-only. `operator`: published weights allowed through `createRecipe`. `trained`: a LoRA adapter over its `base`, kept as the operator's are. |  |
| `created_at` | string (date-time) |  | When the operator allowed it; left out for a shipped recipe. |  |

<a id="schema-recipesummary"></a>

### RecipeSummary

A recipe as `listRecipes` lists it: each variant's files counted
and summed rather than listed (`getRecipe` has them).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `license` | object | yes |  |  |
| `license.name` | string | yes |  |  |
| `license.url` | string | yes |  |  |
| `context_length` | integer |  |  | ≥ 1 |
| `kv_bytes_per_token` | integer |  |  | ≥ 1 |
| `contract` | string, one of `generative`, `decision`, `transcription`, `image` | yes |  |  |
| `origin` | string, one of `shipped`, `operator`, `trained` | yes |  |  |
| `base` | object |  | A trained recipe's base (`Recipe.base`). |  |
| `base.recipe` | string | yes |  |  |
| `base.variant` | string | yes |  |  |
| `created_at` | string (date-time) |  | When the operator allowed it; left out for a shipped recipe. |  |
| `variants` | array of [RecipeVariantSummary](#schema-recipevariantsummary) | yes |  | items ≤ 8 |

<a id="schema-recipevariantsummary"></a>

### RecipeVariantSummary

A variant as `listRecipes` lists it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `format` | string, one of `safetensors`, `gguf`, `mlx`, `exl3` | yes |  |  |
| `quantization` | string | yes |  |  |
| `file_count` | integer | yes | How many files it pins, its file sets' among them (a set pinned by a manifest counts the manifest). | ≥ 1 |
| `total_bytes` | integer | yes | Its files' bytes together, its file sets' among them, what a node fetches. | ≥ 1 |
| `memory_bytes` | integer | yes |  | ≥ 1 |
| `training` | [RecipeVariantTraining](#schema-recipevarianttraining) |  | What training it takes, when it carries a figure for it (`RecipeVariant.training`); left out when it is never trained. |  |

<a id="schema-recipevariant"></a>

### RecipeVariant

One form of the weights: a format and a quantization, from one
revision of one source, every file pinned by its digest. A variant
is what is placed: `memory_bytes` is its whole need, whatever nodes
it is placed across.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes | Distinct within its recipe. | pattern `^[a-z0-9][a-z0-9_.-]{0,62}$` |
| `format` | string, one of `safetensors`, `gguf`, `mlx`, `exl3` | yes | Formats that hold only tensors; none runs code when loaded. `exl3`: ExLlamaV3's quantized tensors in safetensors files, which TensorFold serves (`RuntimeCreate.server: tensorfold`). |  |
| `quantization` | string | yes |  | length ≥ 1; length ≤ 64 |
| `source` | object | yes |  |  |
| `source.hub` | string, one of `huggingface` | yes |  |  |
| `source.repo` | string | yes |  | length ≤ 128; pattern `^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$` |
| `source.revision` | string | yes | A commit, never a branch or a tag. | pattern `^[0-9a-f]{40}$` |
| `files` | array of object | yes | At most 300, and the variant at most 45 KiB as JSON, which a frontier model's 160–250 shards fit: a placed seat's config carries the variant whole, and a seat's config is at most 48 KiB. Every file the variant needs, and nothing else: a file is fetched only when it is listed here, and used only when its digest matches. Each holds tensors, a tokenizer or settings (`.safetensors`, `.gguf`, `.json`, `.txt`, `.model`, `.tiktoken`, `.jinja`); a pickled checkpoint or code is never listed. | items ≥ 1; items ≤ 300 |
| `files[].path` | string | yes |  | length ≤ 256; pattern `^(?!/)(?!.*(^\|/)\.\.(/\|$))[A-Za-z0-9._/-]+\.(safetensors\|gguf\|json\|txt\|model\|tiktoken\|jinja)$` |
| `files[].bytes` | integer | yes |  | ≥ 1 |
| `files[].sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |
| `components` | object |  | Which of `files` is which part of an image model, each a path listed in `files`: the diffusion model's weights (`diffusion`), its text encoder's (`text_encoder`) and its VAE's (`vae`), each a tensors file (`.safetensors` or `.gguf`), never a tokenizer or settings. A node starts sd-server with `--diffusion-model`, `--llm` and `--vae` set to them. Only a variant of an `image` recipe names its components, and every one does. |  |
| `components.diffusion` | string | yes |  | length ≤ 256; pattern `^(?!/)(?!.*(^\|/)\.\.(/\|$))[A-Za-z0-9._/-]+\.(safetensors\|gguf)$` |
| `components.text_encoder` | string | yes |  | length ≤ 256; pattern `^(?!/)(?!.*(^\|/)\.\.(/\|$))[A-Za-z0-9._/-]+\.(safetensors\|gguf)$` |
| `components.vae` | string | yes |  | length ≤ 256; pattern `^(?!/)(?!.*(^\|/)\.\.(/\|$))[A-Za-z0-9._/-]+\.(safetensors\|gguf)$` |
| `memory_bytes` | integer | yes | What serving the variant needs, weights and the engine's own, before any context. For a `transcription` or `image` recipe's variant, which keeps no KV cache, it is the seat's peak working set: the weights, 5 % over them, and the activations of the largest request it serves. | ≥ 1 |
| `kv_cache_dtype` | string, one of `fp8` |  | The KV cache its server must keep for these weights, when they are served from no other: a fact of the weights, not a setting. DeepSeek-V4's fp8 weights are, as vLLM serves them (its `fp8_ds_mla` layout). A node starts vLLM with `--kv-cache-dtype` set to it, on one node and on each rank across two. Only a safetensors variant names one; left out, the server's default. |  |
| `kv_bytes_per_token` | integer |  | What a token of context costs this variant's seat in KV cache, in bytes, as its server counts it: in the cache it keeps for these weights (`kv_cache_dtype`), for a conversation of 131072 tokens, the most a placement gives one, with what each conversation holds besides however long it is. A placement sizes its seat's prompt cache by it; left out, by the recipe's `kv_bytes_per_token`. A generative variant's, as `kv_cache_dtype`, `reasoning_parser`, `tool_call_parser` and `tokenizer_class` are: a `transcription` or `image` recipe's variant names none of them. | ≥ 1; ≤ 16777216 |
| `reasoning_parser` | string, one of `deepseek_v4`, `deepseek_r1`, `glm47`, `qwen3` |  | The parser vLLM takes the model's thinking out of its answer with, as vLLM names it, for a model vLLM does not choose one for itself: its thinking then comes as `reasoning_content`, not inline in its answer, and the model's seats say they reason. A node starts vLLM with `--reasoning-parser` set to it. DeepSeek-V4 thinks with `deepseek_v4`; DeepSeek-R1 and its distills with `deepseek_r1`; GLM-4.7-Flash with `glm47`; Qwen3.5 with `qwen3`. Only a safetensors variant names one; llama-server parses its own. |  |
| `tool_call_parser` | string, one of `deepseek_v4`, `openai`, `glm47`, `qwen3_coder`, `granite4`, `hermes` |  | The parser vLLM reads the model's tool calls out of its answer with, as vLLM names it: a fact of the model, how it writes a call. A node starts vLLM with `--enable-auto-tool-choice` and `--tool-call-parser` set to it, on one node and on each rank across two, and the variant's seats carry `tools`; a vLLM seat whose variant names none refuses a request that lists them. Only a safetensors variant names one; llama-server applies the model's own chat template. |  |
| `tokenizer_class` | string, one of `PreTrainedTokenizerFast` |  | The class the model's tokenizer is loaded as, for a model whose tokenizer_config.json names one the pinned vLLM's transformers loads wrong: a fact of the files, not a setting. DeepSeek-R1's Qwen3 distill names `LlamaTokenizerFast` for a byte-level BPE tokenizer, which transformers 5 rebuilds as Llama's, losing its spaces and newlines; `PreTrainedTokenizerFast`, the generic fast tokenizer, reads its tokenizer.json as it is. A node lays the variant's tokenizer_config.json out as the pinned file with its `tokenizer_class` set to this, every other member as it is, and the pinned files stay as they were fetched. Only a safetensors variant that lists tokenizer.json and tokenizer_config.json names one. |  |
| `suppressed_tokens` | array of object |  | Tokens the model must never sample, which these weights sample where they should not: a fact of the weights, not a setting. Qwen 4 samples `<\|endoftext\|>`, its end of a document, inside its thinking at times (while it drafts code), and the engine ends the turn there with no answer; a turn's own end, `<\|im_end\|>`, is another token and is left as it is. Each is its id in the variant's tokenizer and its piece, the text that tokenizer reads as that one token. A node relaying a request to a seat of the variant (under llama-server or vLLM) sets each id's bias to -100 in the request's `logit_bias`: voice's alone, as no request voice sends an engine carries a caller's `logit_bias`. -100, not a ban: llama.cpp refuses a ban of an end-of-generation token in a request that carries tools. Before the seat is up, its node asks its server to tokenize each piece (special tokens parsed) and refuses the seat, saying so, unless it reads as that one id: a mismatched id would push down another token. Only a gguf or safetensors variant of a `generative` recipe names any, no id twice (`uniqueItems` holds whole entries alike; the api, and the curation of the recipes voice ships, hold the ids). | items ≥ 1; items ≤ 8 |
| `suppressed_tokens[].id` | integer | yes | The token's id, a JSON number whose value is whole: `248044`, `248044.0` and `2.48044e5` are one id, kept as `248044`; `248044.5` is none, nor is a fraction a double rounds away (`248044.00000000001`, `1e-400`): the api, and the curation of the recipes voice ships, read the number's text. | ≥ 0; ≤ 2147483647 |
| `suppressed_tokens[].piece` | string | yes | 1 to 64 bytes as UTF-8; `maxLength` bounds its characters, and the api, and the curation of the recipes voice ships, its bytes. | length ≥ 1; length ≤ 64 |
| `image_input` | `true` |  | Its model reads images: a fact of the weights, not a setting. A seat of the variant under vLLM, or of upstream TensorFold's pair on a runtime that reads images (`RuntimeCreate.image_input`, whose vision encoder its node runs beside rank 0), then takes a request's images (an `input_image` content part on `/v1/responses`, an `image_url` part on `/v1/chat/completions`, each inline as a `data:` URI), and its node hands the engine each image as an `image_url` part. A request that carries an image is offered only seats that take images, and when no seat serving the model does it is refused `400 invalid_request`, its `param` the image's place. Only a variant of a `generative` recipe says it: a `safetensors` one, or an `exl3` one readied by `dsv41-assets`, which is placed only on a runtime that reads images; `true`, or left out (its seats then take no images, and an `exl3` one is placed only on a runtime that reads none). |  |
| `file_sets` | array of any \| any |  | What its server reads beside the weights, from other repositories, each pinned as the weights are: a set is fetched from its own source at its own revision, and a file is used only when its digest matches. Each set is named for where its server reads it, once. Only an `exl3` variant names sets. A set lists its files (`files`), or names one file of its source that lists them (`manifest`), pinned by its sha256, with the bytes of every file it lists together (`bytes`): the node fetches the manifest, then each file it lists at the path it gives beside the manifest, held to the sha256 and size it gives, and refuses a manifest whose files are not `bytes` together. A manifest says a file a line, its sha256 first, its size second and its path last, apart by spaces; a line that starts with `#` says nothing. A kit of hundreds of kernel files is pinned so in a variant small enough for a seat's config. | items ≥ 1; items ≤ 4 |
| `file_sets[].name` | string, one of `engram`, `kit` | yes | `engram`: a DeepSeek-V4.1 checkpoint's Engram tables, which TensorFold 0.7.5 reads at /engram, and from which upstream TensorFold's prepare step (`dsv41-assets`) packs each rank's half. `kit`: TensorFold 0.7.5's kernel kit for the model, which it reads at /kit. |  |
| `file_sets[].source` | object | yes |  |  |
| `file_sets[].source.hub` | string, one of `huggingface` | yes |  |  |
| `file_sets[].source.repo` | string | yes |  | length ≤ 128; pattern `^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$` |
| `file_sets[].source.revision` | string | yes |  | pattern `^[0-9a-f]{40}$` |
| `file_sets[].files` | array of object |  |  | items ≥ 1; items ≤ 300 |
| `file_sets[].files[].path` | string | yes |  | length ≤ 256; pattern `^(?!/)(?!.*(^\|/)\.\.(/\|$))[A-Za-z0-9._/-]+\.(safetensors\|gguf\|json\|txt\|model\|tiktoken\|jinja)$` |
| `file_sets[].files[].bytes` | integer | yes |  | ≥ 1 |
| `file_sets[].files[].sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |
| `file_sets[].manifest` | object |  |  |  |
| `file_sets[].manifest.path` | string | yes |  | length ≤ 256; pattern `^(?!/)(?!.*(^\|/)\.\.(/\|$))[A-Za-z0-9._/-]+$` |
| `file_sets[].manifest.bytes` | integer | yes |  | ≥ 1 |
| `file_sets[].manifest.sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |
| `file_sets[].bytes` | integer |  | Every file the set's manifest lists, together; a set that lists its files leaves it out. | ≥ 1 |
| `prepare` | string, one of `dsv41-tp2`, `dsv41-tp2-native`, `dsv41-assets` |  | What its node readies from its files before its server first starts, once, and keeps (`prepared`), in the runtime's image with the engine's tools (no GPU, no network). A variant that names a step is placed only on a runtime that implements it (`RuntimeCreate.prepares`). `dsv41-tp2`: TensorFold 0.7.5's inputs for DeepSeek-V4.1 across two nodes: the model folder's two added files (the recipe's `serving_1017.py`, for a checkpoint in its converter's tensor names), then the node's rank's weight file and Engram's token map (`node_inputs.sh`). `dsv41-tp2-native`: the same for a checkpoint already in the engine's names (DSpark's Markov head as `markov_head.embed` and `markov_head.head`, Engram's q and k in F32), whose model folder takes the recipe's chat template alone. `dsv41-assets`: upstream TensorFold's inputs for DeepSeek-V4.1 across two nodes, as its recipe makes them (`docs/recipes/deepseek-v41-cuda.md`): Engram's token map from the model's tokenizer and config, with its provenance beside it (`cache/assets/engram-token-map.bin`, `.json`); the RoPE tables for the context the seat serves and the 2,048 rows a prefill reads past it (`cache/assets/rope.bin`); the Triton kernels the engine's planner can launch at the seat's settings and rank, compiled for the GPU and packed into one file (`cache/assets/aot.tar`, unpacked beside it once checked); and the rank's half of the release's Engram tables, packed from the `engram` set, with their manifest (`cache/engram/`). Its variant says its shape (`shape`): its `parallel` at most 16, its `window` at least 256 and at most its `parallel` times the context it serves; it lists its `config.json` and `tokenizer.json`, and names an `engram` set. Only upstream TensorFold's pair (a runtime that implements the step) serves it, and that pair serves no other variant. A seat is `starting` meanwhile, its `reason` the step and how far. Only an `exl3` variant names one. Named before what it makes is pinned (no `prepared`), its node makes the files once to say them, and serves nothing: its seat is `down`, its `reason` each file's path, size and sha256, each file of its rank's own with its rank (`dsv41-tp2`'s weight file; `dsv41-assets`'s Engram tables, their manifest and `aot.tar`), for the operator to pin in `prepared` and place the variant again. What it made is not kept; voice never serves a file it has not pinned. |  |
| `prepared` | array of object |  | Each file its prepare step (`prepare`, which a variant names with it) makes, pinned: the node checks every one it made against its size and sha256 before its server starts, and refuses the seat if one differs. Under `model/`, beside the weights; under `cache/`, its server's other inputs. A file only one rank's node makes names that rank. Kept under the node's data directory, keyed by everything they are made from and must be: the prepare step, the image and the engine, every file of the variant and its sets by name and digest, these pins and the rank, and for `dsv41-assets` the settings its kernels and RoPE tables are made for (the context served, the recipe's `context_length` at most the shape's `window`; the shape's `parallel` and `window`; two ranks). A seat placed again with the same reads them at once, while every file is there at its size (and `dsv41-assets`'s kernels unpacked); one gone, they are made again. | items ≥ 1; items ≤ 16 |
| `prepared[].path` | string | yes |  | length ≤ 256; pattern `^(model\|cache)/(?!.*(^\|/)\.\.(/\|$))[A-Za-z0-9._/-]+$` |
| `prepared[].bytes` | integer | yes |  | ≥ 1 |
| `prepared[].sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |
| `prepared[].rank` | integer |  |  | ≥ 0; ≤ 1 |
| `shape` | object |  | The shape TensorFold serves the variant at, a fact of what fits beside its weights on each node: both ranks share a window of `window` positions among `streams` streams (a request's prompt, its reply and a round's rows each take their part of it), and rank 0 serves `parallel` requests at once, which is the seat's concurrency. A request is served up to the recipe's `context_length` or the window, whichever is less. Only an `exl3` variant says one; one that says none is served at DeepSeek-V4.1-Flash-1017's release shape (7,340,032 positions, 32 streams, 32 requests at once). On upstream TensorFold (a variant that names `dsv41-assets`, which says its shape always) the window is the paged pool its slots share (`TF_DSV41_POOL_TOKENS`) and `parallel` its slots (`TF_DSV41_SLOTS`, at most 16), each serving one request; its engine reads no `streams`. |  |
| `shape.window` | integer | yes |  | ≥ 1; ≤ 134217728 |
| `shape.streams` | integer | yes |  | ≥ 1; ≤ 32 |
| `shape.parallel` | integer | yes | At most its `streams`, and at most 16 for a variant that names `dsv41-assets`. | ≥ 1; ≤ 32 |
| `training` | [RecipeVariantTraining](#schema-recipevarianttraining) |  |  |  |
| `adapter` | object |  | A trained recipe's variant's LoRA adapter (`RecipeCreate.adapter`), which voice derives: never given in a published recipe's variant. Its node takes the files only from its own store, checked against their size and sha256 there (a seat whose node does not hold them is down, saying so), lays them out in an `adapter` folder beside the base's weights, and starts vLLM with `--enable-lora --max-lora-rank 16` and the adapter as the catalog model (`--lora-modules`), the base weights served under a name of their own (the model's, `-base` added), so a request names the adapter alone. Only a runtime that loads adapters (`RuntimeCreate.adapters`) serves the variant. Its `memory_bytes` is its base variant's and twice the adapter's files: vLLM holds the adapter once in its CPU cache of adapters and once in the slot it keeps on the GPU for one adapter of rank up to 16 in the base's dtype, which a rank-16 adapter over every projection fills at its own size at 16 bits (half of it at 32). A slot larger than the adapter (one that adapts fewer modules) is taken from the seat's KV cache, inside the share of the GPU vLLM is given, never past it. |  |
| `adapter.files` | array of object | yes |  | items ≥ 2; items ≤ 2 |
| `adapter.files[].path` | string, one of `adapter_model.safetensors`, `adapter_config.json` | yes |  |  |
| `adapter.files[].bytes` | integer | yes |  | ≥ 1 |
| `adapter.files[].sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |

<a id="schema-recipevarianttraining"></a>

### RecipeVariantTraining

What training the variant takes with voice's one method (QLoRA,
rank 16, at `max_seq_len`), measured by hand on the trainer as
`memory_bytes` is for serving: a fact of the weights and the
method, not a setting. A variant that carries it is one a training
placement (`PlacementCreate.kind: training`) may name as a base; a
variant without it is never trained. Only a safetensors variant of
a `generative` recipe carries one: the trainer reads safetensors,
and trains a model that answers text.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `memory_bytes` | integer | yes | What a run on it holds of its node's memory for models: its 4-bit weights, the adapter, its optimizer state and the activations of a batch at `max_seq_len`. What its training seat reserves (`PlacementModel.reserved_bytes`); with its process's own 2 GiB, what it holds (`held_bytes`). | ≥ 1 |
| `max_seq_len` | integer | yes | The sequence length, in tokens, the figure was measured at, the longest a run on it trains. | ≥ 1; ≤ 16777216 |

<a id="schema-runtimecreate"></a>

### RuntimeCreate

What serves a local model on a node, pinned: what the operator
allows (`createRuntime`), and the form of a file voice ships in
`runtimes/<id>.json`. A node starts only a `server` it knows, from
this artifact and nothing else, so a runtime names no command.

Type: any

<a id="schema-runtime"></a>

### Runtime

Type: [RuntimeCreate](#schema-runtimecreate) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [RuntimeCreate](#schema-runtimecreate) |  |  |  |
| `origin` | string, one of `shipped`, `operator` | yes | `shipped`: in voice's `runtimes/`, read-only. `operator`: allowed through `createRuntime`. |  |
| `created_at` | string (date-time) |  | When the operator allowed it; left out for a shipped runtime. |  |

<a id="schema-placementcreate"></a>

### PlacementCreate

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes | Chosen at creation, stable forever, never reused; the id of the seat it creates on its leader. A dynamic or training placement's is at most 61 long: its seats are `<id>-<n>` (a training placement's one `<id>-1`). | pattern `^[a-z0-9][a-z0-9-]{0,62}$` |
| `kind` | [PlacementKind](#schema-placementkind) |  |  |  |
| `account` | string | yes | The account the seat spends, as any seat names one; a local account that bills nothing, for a model on the operator's own machines. A dynamic placement's every seat spends it; a training placement's runs do. |  |
| `model` | string |  | A local catalog model that names a recipe. A pinned placement's, which names it always; a dynamic or training one names `models` instead. |  |
| `models` | array of [PlacementModelCreate](#schema-placementmodelcreate) |  | A dynamic placement's, which names 1 to 8 always, in place of `model`: the catalog models the scheduler may run on its node, one at a time, each once, each a local model that names a recipe. Each is fitted to the node and gets a seat on standby, in this order. A training placement's: the base models its jobs may train there, one run at a time, each once, each a generative model whose recipe has a variant that carries a training figure (`RecipeVariant.training`); none, or left out, for any catalog model voice trains whose figure the memory it holds covers. | items ≤ 8 |
| `tenure` | integer |  | A dynamic placement's: how long, in seconds, a model its scheduler starts holds the node before it chooses again, 15 minutes to 24 hours; an hour when left out. A pinned or a training placement names none. | ≥ 900; ≤ 86400 |
| `nodes` | array of [NodeIdValue](#schema-nodeidvalue) | yes | The nodes it runs on, the first of them its leader, which holds the seat that serves it. Two, for a model split across them: the second, its follower, holds a seat of the same id that runs the other half and serves nothing itself. Two nodes are placed on only when they have the same platform and accelerator, each has a link to the other (protocol.yaml `Link`, declared or found from its cabled ports), their link passed its latest check (`checkNodeLink`), neither takes part in another placement across nodes, and the runtime spans nodes (`RuntimeCreate.multi_node`). The variant is judged on each: each holds half its weights, its whole cache for the context it is fitted to (vLLM keeps a latent-attention model's cache whole on every rank, so voice counts it whole on each), and its server's own. A dynamic or training placement names one node. | items ≥ 1; items ≤ 2 |
| `variant` | string |  | The operator's choice of form, taken only if it fits; left out, the coordinator picks. A pinned placement's; a dynamic or training one names each model's in `models`. |  |
| `runtime` | string |  | The operator's choice of runtime, taken only if it runs the variant on the nodes; left out, the coordinator picks. A pinned placement's; a dynamic one names each model's in `models`. A training placement's trainer, one for all its bases, which must be voice's trainer (`unsloth`) running on its node; left out, the coordinator picks it as it picks a runtime for a safetensors variant there, of trainers equally placed the one that trains the most methods (`RuntimeCreate.methods`). |  |

<a id="schema-placementkind"></a>

### PlacementKind

Who decides what a placement runs. `pinned`: the one model it names,
always, its seat started as it is placed. `dynamic`: voice's
scheduler, one of the models it names at a time, from what callers
ask for (docs/design/dynamic-placement.md); its seats wait on
standby until the scheduler runs one. `training`: the jobs it is
given, one run at a time, each on a base it allows (one it names,
or any voice trains when it names none: docs/design/fine-tuning.md);
it serves none of them, and its one seat, a training seat, waits
idle on standby until a job's base is given it. Left out,
`pinned`.

Type: string, one of `pinned`, `dynamic`, `training`

Notes: default `"pinned"`

<a id="schema-placementmodelcreate"></a>

### PlacementModelCreate

One model of a dynamic placement, or one base of a training
placement: a catalog model and, as a pinned placement names them
for its own, the operator's choice of its form and runtime; a
base's form one that carries a training figure, and no runtime of
its own (a training placement names its trainer once, `runtime`).
One list of these rather than parallel lists, so each model's
choice is said with it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | A local catalog model that names a recipe. |  |
| `variant` | string |  | The operator's choice of its form, taken only if it fits; left out, the coordinator picks. |  |
| `runtime` | string |  | The operator's choice of its runtime, taken only if it runs the variant on the node; left out, the coordinator picks. |  |

<a id="schema-placementmodel"></a>

### PlacementModel

One model of a dynamic placement, as it was placed: its fit, its
seat, and what that seat holds of the node's memory for models once
it runs. A training placement's base alike: its variant one that
carries a training figure, its runtime the placement's trainer,
each variant's fit judged by that figure (one that carries none
said not to fit), its seat the placement's one, and what a run of
it reserves the figure, keeping no cache.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes |  |  |
| `recipe` | string | yes | The model's recipe. |  |
| `variant` | string | yes | The form chosen. |  |
| `runtime` | string | yes | The runtime chosen to serve it. |  |
| `chosen_by` | string, one of `coordinator`, `operator` | yes |  |  |
| `seat` | string | yes | The seat that serves it, `<leader>/<id>-<n>`, `n` its place in `models` from 1: on standby (protocol.yaml `ManagedConfig.standby`) until the scheduler runs it. A training placement's base's, the placement's one training seat, which serves no model and stands by, given the base with a job's run. |  |
| `fit` | array of [VariantFit](#schema-variantfit) | yes | Each variant of its recipe, judged against the node as it declared its hardware when the placement was made. |  |
| `cache_tokens` | integer | yes | The prompt cache its seat keeps, in tokens, as a pinned placement's `cache_tokens`; 0 for one that keeps none (a model that answers no text, a training placement's base). | ≥ 0 |
| `reserved_bytes` | integer | yes | What is reserved for its seat of the node's memory for models, as a pinned placement's `reserved_bytes`; a training placement's base's, its training figure (`RecipeVariantTraining.memory_bytes`). | ≥ 1 |
| `held_bytes` | integer | yes | What its seat holds of the node's memory for models once it runs, as a pinned placement's `held_bytes`. | ≥ 1 |

<a id="schema-scheduledecision"></a>

### ScheduleDecision

A dynamic placement's scheduler's decision (`schedulePlacement`).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | The model to run, one of the placement's `models`; the one active to keep it for another tenure. |  |
| `revision` | integer | yes | The placement's `revision` the decision was made on. | ≥ 1 |
| `asked_through` | integer | yes | The last interest in the model the scheduler read for the placement, by the order interests are recorded in (each gets the next as it is recorded; a renewal keeps its own, one lapsed and asked anew takes another). The decision answers every live interest in the model that names the placement recorded through it, however many; one recorded since, even in the same second, is left for the next decision. | ≥ 0 |

<a id="schema-schedulertoken"></a>

### SchedulerToken

The scheduler token, as it is issued (`rotateSchedulerToken`).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `token` | string | yes | `vs-` and 64 hex digits; shown once, here. |  |
| `issued_at` | string (date-time) | yes |  |  |

<a id="schema-placementactive"></a>

### PlacementActive

The model a dynamic placement's scheduler runs now, since when, and why it chose it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | One of its `models`. |  |
| `since` | string (date-time) | yes | When the scheduler started it; its tenure ends `tenure` seconds after. |  |
| `why` | string | yes | The scheduler's reason, in a line. |  |

<a id="schema-arrangementrole"></a>

### ArrangementRole

A role an arrangement may ask voice to fill, from voice's role data.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `title` | string | yes |  |  |
| `annotation` | string | yes | What the role is for, as the admin UI says it. |  |
| `alias` | string | yes | The alias the role points at the model that fills it. |  |
| `candidates` | array of string | yes | The recipes that can fill the role, the strongest first. |  |

<a id="schema-arrangementwants"></a>

### ArrangementWants

What the operator wants the whole fleet for.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `pins` | array of [ArrangementPin](#schema-arrangementpin) |  |  | items ≤ 8 |
| `roles` | array of [ArrangementRoleWant](#schema-arrangementrolewant) |  |  | items ≤ 16 |

<a id="schema-arrangementpin"></a>

### ArrangementPin

A model on a node, or across two cabled to each other: the nodes
named, or any. Two take the model split across them, and their
link's latest check must have passed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | A catalog model, or a recipe. |  |
| `count` | integer |  | How many nodes, when none are named; 0 or left out is one, or as many as `nodes` names. | ≥ 0; ≤ 2 |
| `nodes` | array of string |  | The nodes, the first its leader; left out for any. | items ≤ 2 |

<a id="schema-arrangementrolewant"></a>

### ArrangementRoleWant

A role to fill.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `role` | string | yes | A role of the role data (`listArrangementRoles`). |  |
| `priority` | integer |  | Filled in this order, 1 first; 0 or left out after those with one, in the order given. | ≥ 0 |
| `count` | integer |  | How many placements fill it; 0 or left out is one. | ≥ 0; ≤ 8 |

<a id="schema-arrangementplan"></a>

### ArrangementPlan

A plan for the fleet, as a diff against what is placed now. Nothing in it is carried out.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `keep` | array of [PlanKeep](#schema-plankeep) | yes |  |  |
| `remove` | array of [PlanRemove](#schema-planremove) | yes |  |  |
| `add` | array of [PlanAdd](#schema-planadd) | yes | In the order the plan fills its wants. |  |
| `aliases` | array of [PlanAlias](#schema-planalias) | yes |  |  |
| `downloads` | array of [PlanDownload](#schema-plandownload) | yes | What each node the plan adds to fetches. |  |
| `down` | array of string | yes | The models no placement serves once the plan is carried out. |  |
| `unmet` | array of [PlanUnmet](#schema-planunmet) | yes |  |  |

<a id="schema-plankeep"></a>

### PlanKeep

A placement left as it is. A dynamic placement is always: it is the
operator's, run by its scheduler, so a plan never keeps it for a
want, removes it or reuses its seats, and counts the memory it
holds as taken; it serves no want, and its `model` and `recipe`
name each of its models' and recipes, a comma between.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `placement` | string | yes |  |  |
| `model` | string | yes | The model it places; a dynamic placement's models, a comma between. |  |
| `recipe` | string | yes | The model's recipe; a dynamic placement's models', a comma between. |  |
| `nodes` | array of string | yes |  |  |
| `held_bytes` | integer | yes | What it holds of each of its nodes' memory for models, as the plan counts it (the placement's `held_bytes`). |  |
| `serves` | array of string | yes | The wants it serves. |  |
| `reason` | string | yes |  |  |

<a id="schema-planremove"></a>

### PlanRemove

A placement withdrawn, and why.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `placement` | string | yes |  |  |
| `model` | string | yes |  |  |
| `recipe` | string | yes |  |  |
| `nodes` | array of string | yes |  |  |
| `held_bytes` | integer | yes | What it gives back of each of its nodes' memory for models, as the plan counts it (the placement's `held_bytes`). |  |
| `reason` | string | yes |  |  |

<a id="schema-planadd"></a>

### PlanAdd

A model placed, in the form `createPlacement` would choose for it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `placement` | string | yes | The id it would be placed as. |  |
| `model` | string | yes | The catalog model it is placed as; the recipe's id when no catalog model names the recipe yet (`in_catalog` false). |  |
| `in_catalog` | boolean | yes |  |  |
| `recipe` | string | yes |  |  |
| `nodes` | array of string | yes | Its nodes, the first its leader. |  |
| `variant` | string | yes |  |  |
| `runtime` | string | yes |  |  |
| `reserved_bytes` | integer | yes | What placing it would reserve for it of each of its nodes' memory for models, as the placement's `reserved_bytes`. |  |
| `held_bytes` | integer | yes | What its seat would hold of each of its nodes' memory for models, as the placement's `held_bytes`. |  |
| `download_bytes` | integer | yes | What its nodes fetch for it, together; 0 when they hold it already. |  |
| `serves` | array of string | yes | The wants it serves. |  |
| `reason` | string | yes | Why it goes there, as the fit says it, what it fetches, and the link it needs. |  |

<a id="schema-planalias"></a>

### PlanAlias

The alias a role points, at the model that fills it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `role` | string | yes |  |  |
| `alias` | string | yes |  |  |
| `model` | string | yes |  |  |

<a id="schema-plandownload"></a>

### PlanDownload

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `node` | string | yes |  |  |
| `bytes` | integer | yes |  |  |

<a id="schema-planunmet"></a>

### PlanUnmet

A want the plan leaves unfilled.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `want` | string | yes |  |  |
| `reason` | string | yes |  |  |
| `need_bytes` | integer |  | The least its strongest candidate would hold of each node it needs: its smallest variant's share, with only the cache that variant was fitted with, and its server's own. Left out when no model can fill it. |  |

<a id="schema-arrangementapply"></a>

### ArrangementApply

A plan to carry out, and the wants it was made for.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `wants` | [ArrangementWants](#schema-arrangementwants) | yes |  |  |
| `plan` | [ArrangementPlan](#schema-arrangementplan) | yes |  |  |
| `account` | string | yes | The account the seats it adds spend. |  |
| `project` | string |  | The project whose aliases it points; needed when the plan points any. |  |

<a id="schema-arrangementapplied"></a>

### ArrangementApplied

What applying a plan came to.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `outcome` | string, one of `applied`, `failed`, `drifted` | yes | Every step done; stopped at a step that failed; or nothing done, the plan no longer the fleet's. |  |
| `steps` | array of [ApplyStep](#schema-applystep) | yes | In the order they are taken. Empty when the plan had drifted. |  |
| `advice` | string | yes | What to do next. |  |
| `plan` | [ArrangementPlan](#schema-arrangementplan) |  | When the plan had drifted, the plan for the fleet now. |  |

<a id="schema-applystep"></a>

### ApplyStep

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `action` | string, one of `remove`, `catalog`, `add`, `alias` | yes |  |  |
| `target` | string | yes | The placement removed or added, the catalog model added, or the alias pointed. |  |
| `detail` | string | yes |  |  |
| `state` | string, one of `done`, `failed`, `not_run` | yes |  |  |
| `reason` | string | yes | Why it failed; empty otherwise. |  |

<a id="schema-arrangementput"></a>

### ArrangementPut

Wants to keep as an arrangement.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string |  | How it is shown; its id when left out. | length ≤ 200 |
| `wants` | [ArrangementWants](#schema-arrangementwants) |  |  |  |

<a id="schema-arrangement"></a>

### Arrangement

Wants kept under an id, to be planned again on demand.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `name` | string | yes |  |  |
| `wants` | [ArrangementWants](#schema-arrangementwants) | yes |  |  |
| `created_at` | string (date-time) | yes |  |  |
| `updated_at` | string (date-time) | yes |  |  |
| `planned_at` | string (date-time) |  | When it was last planned; left out when it has not been since it was kept. |  |
| `fleet_changed` | boolean | yes | The fleet has changed since it was last planned; a re-plan is the operator's to ask for. |  |

<a id="schema-nodesuggestions"></a>

### NodeSuggestions

A node's platform and memory tier, and what voice would place on it per category.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `node` | string | yes |  |  |
| `os` | string |  | The node's platform, as its hardware says it; left out when it has declared none. |  |
| `tier_gb` | integer |  | The catalog tier the node is suggested from, in GB; left out below the smallest, or with no hardware declared. |  |
| `data` | array of [NodeSuggestion](#schema-nodesuggestion) | yes |  |  |
| `pair` | object |  | Across this node and the first node it is cabled to that could take a model with it (each declares the link, the two have the same platform and accelerators, and the link's latest check passed), what voice would place across the two, a model per category: the picks of the pair's tier (their memory together) above this node's own, judged on both nodes as a placement across them is, by a runtime that spans nodes (`nodes` names this node first). Left out when there is no such node. |  |
| `pair.peer` | string | yes |  |  |
| `pair.tier_gb` | integer |  | The pair's tier, in GB. |  |
| `pair.data` | array of [NodeSuggestion](#schema-nodesuggestion) | yes |  |  |

<a id="schema-nodesuggestion"></a>

### NodeSuggestion

One category's suggestion, or why there is none.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `category` | string | yes |  |  |
| `recipe` | string |  | The recipe voice suggests; left out when none can be placed. |  |
| `variant` | string |  | The variant a placement would take; left out when it is placed already. |  |
| `runtime` | string |  | The runtime that would serve it. |  |
| `tier_gb` | integer |  | The tier whose pick it is, which is the node's own or one below it. |  |
| `placed` | string |  | The placement already serving the recipe on this node, when there is one. |  |
| `downloaded` | boolean |  | True when the variant's files are all on the node already (on both, across a pair: each holds the whole variant), so placing it is a reload, not a download (`listNodeDownloads`). |  |
| `reason` | string | yes | Why it fits (as a placement's fit says), that it is placed, or why there is no suggestion. |  |

<a id="schema-nodedownloads"></a>

### NodeDownloads

What a node holds of the models voice knows, by recipe variant.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `node` | string | yes |  |  |
| `reported_at` | string \| null (date-time) |  | When the node last reported what it holds; null until it does, and then it holds nothing here. |  |
| `files` | integer | yes | The files its store holds whole. | ≥ 0 |
| `bytes` | integer | yes | Their size together. | ≥ 0 |
| `data` | array of [NodeDownload](#schema-nodedownload) | yes | Each variant with a file on the node: those it holds whole first, then those it holds in part, each in the order `listRecipes` lists their recipes. At most 64. Variants of related models share small files byte for byte (a tokenizer, a config, a chat template), so a variant is held in part only when it holds a file of its own, one no other variant lists, e.g. a weight shard fetched; one holding only files it shares is not listed. Its `files_held` and `bytes_held` count every file of it held, shared or not. | items ≤ 64 |
| `other_files` | integer | yes | The files it holds that no variant listed accounts for, e.g. a runtime's archive, a withdrawn recipe's weights, or a tokenizer variants share when none of them is listed. | ≥ 0 |
| `other_bytes` | integer | yes | Their size together. | ≥ 0 |
| `disk_total_bytes` | integer |  | The size of the disk the node keeps its data on, as it last reported it; left out for a node from before. With `disk_free_bytes`, what of the disk is voice's (its files, `bytes`, and its prepared folders) and what else uses it. | ≥ 1 |
| `disk_free_bytes` | integer |  | What is free of that disk, as it last reported it. | ≥ 0 |
| `prepared` | array of [NodePrepared](#schema-nodeprepared) | yes | Each folder of inputs a prepare step made and kept on the node (TensorFold's rank caches, Engram tables and kernels), apart from the store's files, with the seat it was made for when the node said it. Empty for a node from before. | items ≤ 64 |

<a id="schema-nodeprepared"></a>

### NodePrepared

A folder of inputs a prepare step made and kept on a node.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `key` | string | yes | The folder's key: the inputs it holds, for one rank of one variant. |  |
| `bytes` | integer | yes |  | ≥ 0 |
| `model` | string |  | The catalog model of the seat it was made for, or last read by; left out for a folder kept before nodes said. |  |
| `variant` | string |  |  |  |
| `placement` | string |  | That seat's placement, which may since have been removed. |  |
| `rank` | integer |  |  | ≥ 0 |

<a id="schema-recipefits"></a>

### RecipeFits

The nodes and pairs a fit is judged against, and a page of recipes, each variant judged on each (`listRecipeFits`).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `nodes` | array of [FitNode](#schema-fitnode) | yes | Every node not revoked, in the order of their ids. | items ≤ 16 |
| `pairs` | array of [FitPair](#schema-fitpair) | yes | Every two nodes of which one declares a link to the other (or the coordinator found one from their cabled ports), the first in the order of their ids its leader; with why no model can be split across them, when none can. | items ≤ 32 |
| `data` | array of [RecipeFit](#schema-recipefit) | yes |  | items ≤ 32 |
| `next_cursor` | string \| null |  |  |  |

<a id="schema-fitnode"></a>

### FitNode

A node as a fit is judged against it: the memory its models are
served from, its first accelerator's (a GPU's own memory, or the
machine's when its GPU shares it or it has none), what models may
use of it (`model_memory_bytes`, no more than a GPU's own), what its
placements hold of it and what is free; its disk free. Left at 0
when it has declared no hardware.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `node` | string | yes |  |  |
| `problem` | string |  | Why no model can be placed on it (no managed engine, no hardware declared); left out when one can. |  |
| `os` | string | yes |  |  |
| `arch` | string | yes |  |  |
| `accelerators` | string | yes | The kinds of its accelerators, as `,rocm,vulkan,`; `,` for none. |  |
| `accelerator` | string |  | Its first accelerator's name, as the node gives it; left out when it has none. |  |
| `gpu` | boolean | yes | Its models are served from a GPU's own memory, not the machine's. |  |
| `memory_bytes` | integer | yes |  | ≥ 0 |
| `model_memory_bytes` | integer | yes |  | ≥ 0 |
| `held_bytes` | integer | yes | What its placements hold of it, as each placement's `held_bytes`. | ≥ 0 |
| `free_bytes` | integer | yes | What is left for a model (`model_memory_bytes` less `held_bytes`); below 0 when its placements hold more. |  |
| `disk_free_bytes` | integer | yes |  | ≥ 0 |

<a id="schema-fitpair"></a>

### FitPair

Two nodes cabled to each other, which a model may be split across, the first its leader.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `nodes` | array of string | yes |  | items ≥ 2; items ≤ 2 |
| `problem` | string |  | Why no model can be split across them (unlike platforms or accelerators, a link not declared back, a link not checked or whose latest check failed); left out when one can, and only then is a variant judged across them. |  |

<a id="schema-recipefit"></a>

### RecipeFit

A recipe, as `listRecipes` lists it, and each of its variants judged.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `recipe` | [RecipeSummary](#schema-recipesummary) | yes |  |  |
| `variants` | array of [VariantFits](#schema-variantfits) | yes |  | items ≤ 8 |

<a id="schema-variantfits"></a>

### VariantFits

A variant judged on each node a model may be placed on, then across each pair that can take one.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `variant` | string | yes |  |  |
| `on` | array of [TargetFit](#schema-targetfit) | yes |  | items ≤ 48 |

<a id="schema-targetfit"></a>

### TargetFit

One variant judged on one node or across a pair, as
`createPlacement` would judge it there now (`fits`), and with
nothing placed on those nodes (`fits_empty`). Fits now; fits once
what is placed there is freed (`fits` false, `fits_empty` true); or
never on that hardware (both false, `empty_reason` says why).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `nodes` | array of string | yes |  | items ≥ 1; items ≤ 2 |
| `fits` | boolean | yes |  |  |
| `fits_empty` | boolean | yes |  |  |
| `runtime` | string |  | The runtime that would serve it there; left out when none reads its format there. |  |
| `gpu` | boolean | yes | The room that runtime has is a GPU's own memory, not the machine's. |  |
| `need_bytes` | integer | yes | What its seat takes of each node at the least, its share of the variant and its server's own; 0 with no runtime. | ≥ 0 |
| `room_bytes` | integer | yes | The room its runtime has now, on the node with the least, after what is placed there. |  |
| `room_empty_bytes` | integer | yes | The room its runtime has with nothing placed. |  |
| `held_bytes` | integer |  | What it would hold of each node placed now, its seat's prompt cache sized from the room left as `createPlacement` sizes it; left out when it does not fit now. `room_bytes` less this is the room left after it. | ≥ 0 |
| `disk_bytes` | integer | yes | What it keeps on each node's disk, at the most. | ≥ 0 |
| `disk_free_bytes` | integer | yes | The disk free, on the node with the least. | ≥ 0 |
| `downloaded` | boolean | yes | Every node holds its files whole already (`listNodeDownloads`), so placing it is a reload, not a download. |  |
| `placed` | string |  | The placement of its recipe on exactly these nodes, when there is one. |  |
| `tools` | boolean | yes | Its seat would carry a request's `tools` under that runtime (`CatalogModel.tools`). |  |
| `reasoning` | boolean | yes | Its seat would play the model's reasoning back as reasoning under that runtime (`CatalogModel.reasoning`). |  |
| `reason` | string | yes | Why it fits now, as a placement's fit says it, or why not. |  |
| `empty_reason` | string |  | Why it does not fit even with nothing placed; left out when it does. |  |
| `speed` | [FitSpeed](#schema-fitspeed) |  |  |  |
| `speed_unknown` | string |  | Why it has no `speed` where the hardware could take it: the accelerator's memory bandwidth is not known (`unknown hardware`), its recipe gives no `parameters`, or its runtime's speed cannot be estimated. Left out with a `speed`, or where it never fits. |  |

<a id="schema-fitspeed"></a>

### FitSpeed

How fast a variant generates on a node or a pair, one request at a
time, in tokens a second. `measured`: voice has served it there:
the median, over the requests its placements' seats served whole in
the last 7 days (at least 5 of them, each of at least 32 output
tokens its engine counted), of output tokens over generation time
(`Timing.engine_ms` less `Timing.first_output_ms`). `estimated`:
decode one request at a time is bound by memory bandwidth, so about
efficiency × bandwidth ÷ the bytes read a token, the variant's
weights in the share `RecipeCreate.active_parameters` is of
`parameters`; bandwidth by the accelerator's name, efficiency the
runtime's, calibrated on measured speeds (a pair's on one model,
so rougher). Neither is the prompt's reading (prefill) nor what a
seat serves to many at once.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `kind` | string, one of `measured`, `estimated` | yes |  |  |
| `tps` | integer | yes | The median measured, or the estimate's middle. | ≥ 0 |
| `low` | integer | yes | Measured, the 25th percentile; estimated, the low end (the least bandwidth and efficiency). | ≥ 0 |
| `high` | integer | yes | Measured, the 75th percentile; estimated, the high end. | ≥ 0 |
| `requests` | integer |  | Measured, how many requests; 0 for an estimate. | ≥ 0 |
| `first_at` | string (date-time) |  | Measured, the first request's time; left out of an estimate. |  |
| `last_at` | string (date-time) |  | Measured, the last request's time; left out of an estimate. |  |
| `bandwidth_low_gbps` | integer |  | Estimated, the accelerators' memory bandwidth, in GB/s, both nodes' together across a pair; the least where the name a node reports covers more than one part (a chip's bins, a family's cards). 0 when measured. | ≥ 0 |
| `bandwidth_high_gbps` | integer |  | Estimated, the most of that bandwidth; 0 when measured. | ≥ 0 |
| `bytes_per_token` | integer |  | Estimated, the bytes of weights read for each token; 0 when measured. | ≥ 0 |
| `efficiency_low` | integer |  | Estimated, the runtime's share of the bandwidth one request's decode reaches, in percent, at the least; 0 when measured. | ≥ 0; ≤ 100 |
| `efficiency_high` | integer |  | Estimated, that share at the most; 0 when measured. | ≥ 0; ≤ 100 |
| `accelerator` | string |  | Estimated, the accelerators read with, as each node reports it, `+` between a pair's; "" when measured. |  |

<a id="schema-nodedownload"></a>

### NodeDownload

One recipe variant, as much of it as the node holds.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `recipe` | string | yes |  |  |
| `variant` | string | yes |  |  |
| `bytes` | integer | yes | The variant's files together. | ≥ 0 |
| `complete` | boolean | yes | True when the node holds every one of its files. |  |
| `files_held` | integer | yes |  | ≥ 0 |
| `files_total` | integer | yes |  | ≥ 1 |
| `bytes_held` | integer | yes | What it holds of them. | ≥ 0 |
| `bytes_counted` | integer | yes | Of `bytes_held`, what this variant alone accounts for on the node's disk: a file several variants list counts once, for the first that holds it, those a placement uses on the node first, so the variants' counts add up to what the node holds of them. | ≥ 0 |
| `placed` | string \| null |  | The placement that uses it on this node now, when one does. |  |

<a id="schema-nodedownloaded"></a>

### NodeDownloaded

What a node's store holds, in short (`listNodeDownloads` has it by
recipe variant): how many files it holds whole and their size
together, as it last reported.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `files` | integer | yes | The files its store holds whole. | ≥ 0 |
| `bytes` | integer | yes | Their size together. | ≥ 0 |

<a id="schema-placement"></a>

### Placement

Type: [PlacementCreate](#schema-placementcreate) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [PlacementCreate](#schema-placementcreate) |  |  |  |
| `kind` | [PlacementKind](#schema-placementkind) |  |  |  |
| `recipe` | string |  | The model's recipe. A pinned placement's. |  |
| `variant` | string |  | The form chosen. A pinned placement's. |  |
| `runtime` | string |  | The runtime chosen to serve it. A pinned placement's; a training placement's trainer, pinned as it was made. |  |
| `chosen_by` | string, one of `coordinator`, `operator` |  | Who chose its variant and runtime. A pinned placement's. |  |
| `leader` | string | yes | The node that holds the seat, the first of `nodes`. |  |
| `seat` | string |  | The seat it created, `<leader>/<id>`. A pinned placement's; a training placement's one training seat, `<leader>/<id>-1`, idle until a job's base is given it with the job's run. |  |
| `follower_seat` | string |  | Across two nodes, the seat it created on its follower, `<follower>/<id>`, which serves nothing itself; left out on one node. |  |
| `fit` | array of [VariantFit](#schema-variantfit) |  | Each variant of the recipe, judged against the nodes as they declared their hardware when the placement was made. A pinned placement's. |  |
| `models` | array of [PlacementModel](#schema-placementmodel) |  | A dynamic or training placement's models, each as it was placed, in the order it named them. |  |
| `active` | [PlacementActive](#schema-placementactive) \| null |  | A dynamic placement's: the model its scheduler runs now, the one of its seats off standby; left out until it starts one. |  |
| `revision` | integer |  | 1 as it is made, raised on every change to the placement (a dynamic placement's scheduler's), so a change decided from an older one is refused. | ≥ 1 |
| `cache_tokens` | integer |  | The prompt cache its seat keeps, in tokens, shared by the conversations it holds: room for four of the model's context (at most 128k each) from at most half the memory its variant leaves on the node, and no larger than the variant itself; never less than the 32k its variant's memory provides. Left out of a placement made before voice sized it. A llama-server seat is started with as many slots as it holds requests of that context (32k, or the model's own when it is made for less), one to four, and divides it among them: its concurrency. A pinned placement's; a dynamic one's models each have theirs. | ≥ 1 |
| `reserved_bytes` | integer |  | What is reserved for it of its node's memory for models: its variant's need and its cache, all of it from when it is placed; across two nodes, what is reserved on each. Its seat holds that and its server's own, 2 GiB (the process, its GPU context and compute buffers; vLLM is given that sum as its share of the GPU). A later placement on the node fits in what the others leave. A dynamic placement's is its largest model's, one running at a time; a training placement's the largest training figure among the bases it allows (those it lists, or, listing none, the catalog models voice trains that fitted its node as it was made), one run at a time, and its trainer's process takes the same 2 GiB. | ≥ 1 |
| `held_bytes` | integer |  | What its seat holds of each of its nodes' memory for models once it runs: `reserved_bytes` and its server's own. A node's `model_memory_bytes` less what its placements hold is what a later placement fits in; on a GPU with memory of its own (not `unified`), no more than that GPU's `memory_bytes` less what they hold. Left out with `reserved_bytes`. | ≥ 1 |
| `created_at` | string (date-time) | yes |  |  |

<a id="schema-peeksummary"></a>

### PeekSummary

A recorded request, listed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `request_id` | string | yes |  |  |
| `project` | string | yes |  |  |
| `key` | string | yes |  |  |
| `model` | string | yes | The catalog model it was routed as, not the alias it asked by. |  |
| `created_at` | string (date-time) | yes |  |  |

<a id="schema-peek"></a>

### Peek

A recorded request whole.

Type: [PeekSummary](#schema-peeksummary) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [PeekSummary](#schema-peeksummary) |  |  |  |
| `input` | string | yes | The standard request as it was served, a JSON document as text. |  |
| `output` | string | yes | The final response, reasoning included, a JSON document as text. When voice repaired a tool call's arguments before the caller had them (`UsageRecord.tool_arguments_repaired`), the document has one more member than the response, `tool_arguments_original`: a list of each such call's `call_id`, `name` and `arguments` as the engine wrote them. A request no seat served whole is recorded with its `status`, its `error` (what its caller was told) and its `output` so far. |  |

<a id="schema-variantfit"></a>

### VariantFit

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `variant` | string | yes |  |  |
| `runtime` | string \| null | yes | The runtime that would serve it there; null when none runs it. |  |
| `fits` | boolean | yes |  |  |
| `reason` | string | yes | Why it fits or does not, in a line. |  |

<a id="schema-accountcreate"></a>

### AccountCreate

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | [AccountIdValue](#schema-accountidvalue) | yes |  |  |
| `name` | string | yes |  | length ≤ 128 |
| `provider` | string \| null |  | Who the account is with; null for a local engine. |  |
| `billing` | string, one of `subscription`, `metered`, `none` |  | `subscription`: a flat plan whose limits are windows the provider reports. `metered`: pay per token. `none`: a local engine. | default `"none"` |
| `limits` | array of [Limit](#schema-limit) |  | Account-scope limits, on top of what the provider allows. `scope` is `account`. |  |

<a id="schema-accountupdate"></a>

### AccountUpdate

Only the fields present change.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string |  |  | length ≤ 128 |
| `provider` | string \| null |  |  |  |
| `billing` | string, one of `subscription`, `metered`, `none` |  |  |  |
| `limits` | array of [Limit](#schema-limit) |  |  |  |

<a id="schema-quotawindow"></a>

### QuotaWindow

A limit the provider enforces on the account, as an engine last reported it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string | yes |  |  |
| `used_percent` | number | yes |  | ≥ 0; ≤ 100 |
| `resets_at` | string \| null (date-time) |  |  |  |
| `observed_at` | string (date-time) | yes |  |  |
| `seat` | string |  | The seat whose engine reported it. |  |

<a id="schema-account"></a>

### Account

What pays and has limits. Its spend includes voice's own requests
for the projects it serves (each project's system key's,
`UsageRecord.internal`, from when voice annotated requests), which it paid the
provider for; its usage summary shows them as their own line
(`summarizeUsage` with `group_by=account,internal` and
`include_internal=true`).

Type: [AccountCreate](#schema-accountcreate) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [AccountCreate](#schema-accountcreate) |  |  |  |
| `status` | string, one of `active`, `archived` | yes |  |  |
| `seats` | array of string | yes | Seats that spend this account, written `<node>/<seat>`. |  |
| `windows` | array of [QuotaWindow](#schema-quotawindow) | yes | Provider windows. Empty until an engine reports them; the static engine never does. |  |
| `exhausted_until` | string \| null (date-time) |  | Set while a provider window or an account limit is spent; routing skips the account until then. |  |
| `created_at` | string (date-time) | yes |  |  |
| `archived_at` | string \| null (date-time) |  |  |  |

<a id="schema-nodecreate"></a>

### NodeCreate

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | [NodeIdValue](#schema-nodeidvalue) | yes |  |  |
| `name` | string |  |  | length ≤ 128 |

<a id="schema-nodeupdate"></a>

### NodeUpdate

Only the fields present change.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string |  |  | length ≤ 128 |

<a id="schema-nodesummary"></a>

### NodeSummary

A node as `listNodes` lists it, and as the hub (`NodeObserved`,
`NodeMoved`) and the event stream (`node`) tell it: its state, the
hardware it measured, its local controls and its seats, each a
`SeatSummary`.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `name` | string |  |  |  |
| `status` | string, one of `pending`, `up`, `down`, `revoked` | yes | `pending` until it first connects with its token. |  |
| `version` | string \| null |  | The node software's version, as it reported on connecting. |  |
| `hardware` | [Hardware](#schema-hardware) |  | What the machine has, as the node measured it (`capabilities.hardware`); left out until it says. |  |
| `local` | [LocalControls](#schema-localcontrols) \| null |  | Its local controls, as it last reported. Null until it first connects. |  |
| `in_flight` | integer |  | The requests it serves now, against its capacity, the sum of its seats' `concurrency`. |  |
| `assignment_version` | integer |  | The latest assignment for this node. |  |
| `applied_version` | integer \| null |  | The assignment the node last reported applying. |  |
| `seats` | array of [SeatSummary](#schema-seatsummary) | yes |  | items ≤ 16 |
| `downloaded` | [NodeDownloaded](#schema-nodedownloaded) \| null |  | The models it has on disk, in short; null until it reports what its store holds. |  |
| `connected_at` | string \| null (date-time) |  |  |  |
| `last_heartbeat_at` | string \| null (date-time) |  |  |  |
| `created_at` | string (date-time) | yes |  |  |
| `revoked_at` | string \| null (date-time) |  |  |  |

<a id="schema-node"></a>

### Node

A node as `getNode` answers it: its summary, with what it declared
and its links. Its seats are summaries too; a seat's config is
`getSeat`'s.

Type: [NodeSummary](#schema-nodesummary) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [NodeSummary](#schema-nodesummary) |  |  |  |
| `capabilities` | [schemas-Capabilities](#schema-schemas-capabilities) \| null |  | What the node offers, as it last declared. Null until it first connects. |  |
| `links` | array of [NodeLink](#schema-nodelink) |  | The links the node declared (`capabilities.links`), each with whether its peer declares it back and its latest check. |  |

<a id="schema-nodelink"></a>

### NodeLink

One link of a node, as the coordinator sees it: one its
capabilities declare, or one the coordinator found by pairing its
cabled ports with another node's (`Capabilities.ports`). A
declared link wins over a found one to the same peer.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `peer` | string | yes |  |  |
| `paired` | boolean | yes | True when the peer has a link back to this node, declared or found. |  |
| `source` | string, one of `declared`, `discovered` | yes | `declared` in its capabilities file; `discovered` from its cabled ports. |  |
| `addressed` | boolean | yes | True when its ports have addresses to meet on (`LinkPort.address`). A found link whose ports have neither an IPv4 nor an IPv6 link-local address is cabled but not addressed: it is not checked or placed on until they have one. |  |
| `ports` | array of object |  | Its local ports, the first the one the two meet on; a port not addressed has no `address`. | items ≤ 4 |
| `ports[].ifname` | string | yes |  |  |
| `ports[].address` | string |  |  |  |
| `ports[].hca` | string |  |  |  |
| `ports[].speed_mbps` | integer |  |  | ≥ 0 |
| `gid_index` | integer |  | The RoCE GID index it uses; a found link's is the RoCE v2 GID that carries its first port's address. | ≥ 0; ≤ 255 |
| `check` | [LinkCheck](#schema-linkcheck) |  | The latest check of the link between the two, whichever started it; left out when none was run. |  |

<a id="schema-linkcheck"></a>

### LinkCheck

A check of the link between two nodes: an NCCL all-reduce between
them over it, one rank on each, in the image of the runtime that
would serve a model across it. `running` until both report, or for
thirty minutes; `passed` when both ran it right, `failed` otherwise.
The pair is placed on only while its latest check has passed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `nodes` | array of string | yes | The two nodes, rank 0 (whose address the ranks meet at) first. | items ≥ 2; items ≤ 2 |
| `status` | string, one of `running`, `passed`, `failed` | yes |  |  |
| `reason` | string |  | What each rank said, or which did not report. |  |
| `bus_bytes_per_second` | integer |  | The bus bandwidth rank 0 measured, once it passed. | ≥ 0 |
| `degraded` | boolean | yes | True when it passed under 10 GB/s of bus bandwidth: the sum was right, so a model may be placed across the link, but the link carries a tenth or less of what it should (NCCL staging through host memory, a port down). `reason` says the figure. |  |
| `started_at` | string (date-time) | yes |  |  |
| `finished_at` | string (date-time) |  |  |  |

<a id="schema-nodewithtoken"></a>

### NodeWithToken

Type: [Node](#schema-node) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [Node](#schema-node) |  |  |  |
| `enrollment_token` | string | yes | Shown once. The node is started with it. Voice stores only a digest. |  |

<a id="schema-seatupdate"></a>

### SeatUpdate

Only the fields present change. The id cannot.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `engine` | string |  |  |  |
| `account` | string |  |  |  |
| `serves` | array of [SeatModel](#schema-seatmodel) |  |  | items ≥ 1 |
| `data_classes` | array of string |  |  |  |
| `concurrency` | integer |  | A seat that is no placement's. A placement's seat serves what its runtime is started with, and a value for it is refused (422). | ≥ 1 |
| `enabled` | boolean |  |  |  |
| `config` | object |  |  |  |

<a id="schema-seatsummary"></a>

### SeatSummary

A seat as a node and its lists carry it: as configured here, with
its state on its node, without its `config` (`getSeat` has it). A
placement's seat says what its config names: the placement, the
variant and the runtime, and the context its model is made for.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | [Slug](#schema-slug) | yes |  |  |
| `engine` | string | yes |  |  |
| `account` | string | yes |  |  |
| `serves` | array of [SeatModel](#schema-seatmodel) | yes | The models it serves; none for a training placement's seat. |  |
| `data_classes` | array of string |  |  |  |
| `concurrency` | integer |  | The requests it serves at once. A placement's seat's is what its runtime is started with (`Seat.concurrency` in the node protocol). | ≥ 1 |
| `enabled` | boolean |  |  |  |
| `ref` | string | yes | The seat's full name, `<node>/<seat>`. |  |
| `node` | string | yes |  |  |
| `status` | string, one of `pending`, `offline`, `starting`, `fetching`, `standby`, `up`, `down`, `disabled`, `paused`, `refused` | yes | As `SeatView.status`. |  |
| `reason` | string \| null |  | The node's reason, for `down`, `paused` and `refused`. |  |
| `progress` | [FetchProgress](#schema-fetchprogress) |  |  |  |
| `context` | integer |  | As `SeatView.context`. | ≥ 1 |
| `in_flight` | integer | yes |  |  |
| `problems` | array of string | yes |  |  |
| `since` | string (date-time) |  | As `SeatView.since`. |  |
| `placement` | string |  | A placement's seat's placement (its config's `placement`); left out for any other. |  |
| `variant` | string |  | The recipe variant a placement's seat runs (its config's `variant.id`). |  |
| `runtime` | string |  | The runtime a placement's seat runs it under (its config's `runtime.id`). |  |
| `context_length` | integer |  | The context, in tokens, a placement's seat's model is made for (its config's `context_length`), when its recipe says. | ≥ 1 |
| `pull` | [SeatPulls](#schema-seatpulls) |  |  |  |
| `prefill_rate` | [SeatPrefillRate](#schema-seatprefillrate) |  |  |  |
| `load_ms` | [SeatLoadMs](#schema-seatloadms) |  |  |  |
| `loads` | [SeatLoads](#schema-seatloads) |  |  |  |
| `verified` | [SeatVerified](#schema-seatverified) |  |  |  |
| `base` | string |  | A training seat's base (protocol.yaml `ManagedConfig.contract` `training`), the catalog model its config names now, the run's or its last run's; left out while it is idle, as its placement makes it. |  |

<a id="schema-seatverified"></a>

### SeatVerified

True when its node has said it verified every input of the seat's
config now (protocol.yaml `SeatState.verified` is the key of this
config's inputs, lib/work `inputs_key`): its variant's files, its
runtime's archive or image, and what is readied from them, all on
the node. False when the node names none, names the inputs of
another config (a re-place's old ones, a report from before a
change), or never does (a seat no node fetches for). Judged
whatever its `status` says: a seat `up` on a re-place's old server,
or `standby`, may be verified or not. A training placement's base is
ready for a run only on `standby` and verified.

Type: boolean

<a id="schema-seatloadms"></a>

### SeatLoadMs

How long a placement's seat takes to load, in milliseconds: the
median of the latest loads (at most 5) of its model's variant under
its runtime on its node, by any seat, read by what the seat's
config names now. Each load is as the node measured and reported it
(protocol.yaml `SeatLoad`): from its runner starting the seat's
server (its files fetched) to the seat's going `up`, by the node's
own clock; a server that ends before `up` reports none, and each is
counted once however often it is reported. What a dynamic
placement's estimate of when a model is up is made from. Left out
until one is measured, and for a seat that is no placement's.

Type: integer

Notes: ≥ 0

<a id="schema-seatloads"></a>

### SeatLoads

How many loads `load_ms` is the median of. Left out with it.

Type: integer

Notes: ≥ 1; ≤ 5

<a id="schema-seatpulls"></a>

### SeatPulls

How the seat pulls its work, as its node last reported it on its
heartbeat: its state, why when held or off, the version of the
brain's plan it follows (`ConsumePlan.version`, the board's; null on
its own eligibility) and its queues in the order it sweeps them.
Left out until reported.

Type: [SeatPull](#schema-seatpull)

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [SeatPull](#schema-seatpull) |  |  |  |

<a id="schema-seatprefillrate"></a>

### SeatPrefillRate

The seat's measured prefill rate: input not cached its engine read a
second, from the requests it served (protocol.yaml
`SeatState.prefill_rate`). A conversation's window on it is half the
estimated miss of a turn's input. Left out until its node has
measured one.

Type: integer

Notes: ≥ 1

<a id="schema-queueboard"></a>

### QueueBoard

The brain's board as `getQueues` answers it.

Type: [Board](#schema-board) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [Board](#schema-board) |  |  |  |
| `age_ms` | integer | yes | How old the board is, in milliseconds of the store's clock. | ≥ 0 |

<a id="schema-seatview"></a>

### SeatView

A seat as configured here, with its state on its node, its `config` among it.

Type: [Seat](#schema-seat) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [Seat](#schema-seat) |  |  |  |
| `ref` | string | yes | The seat's full name, `<node>/<seat>`. |  |
| `node` | string | yes |  |  |
| `status` | string, one of `pending`, `offline`, `starting`, `fetching`, `standby`, `up`, `down`, `disabled`, `paused`, `refused` | yes | `pending`: the node has not yet reported on the assignment that carries this version of the seat. `offline`: its node is not connected. The rest are as the node reported them (`SeatState` in the protocol). |  |
| `reason` | string \| null |  | The node's reason, for `down`, `paused` and `refused`. |  |
| `progress` | [FetchProgress](#schema-fetchprogress) |  |  |  |
| `context` | integer |  | A managed seat's: the context, in tokens, its server took, as its node last reported (`SeatState.context`). Left out until it says. A llama.cpp seat's is what each of its slots holds: its prompt cache divided among its slots, never less than the context its placement promises (32768, or the model's own when it is made for less). | ≥ 1 |
| `in_flight` | integer | yes |  |  |
| `problems` | array of string | yes | What the coordinator sees wrong with it, e.g. a model not in the catalog or an archived account. |  |
| `since` | string (date-time) |  | When the seat's state, its `status` and `reason`, began: the time of the node's report that changed either. A report that repeats them keeps it. Left out while the seat is `pending` or `offline`. |  |
| `pull` | [SeatPulls](#schema-seatpulls) |  |  |  |
| `prefill_rate` | [SeatPrefillRate](#schema-seatprefillrate) |  |  |  |
| `load_ms` | [SeatLoadMs](#schema-seatloadms) |  |  |  |
| `loads` | [SeatLoads](#schema-seatloads) |  |  |  |
| `verified` | [SeatVerified](#schema-seatverified) |  |  |  |

<a id="schema-hub"></a>

### Hub

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `port` | integer | yes | The hub's port, on the host this api is reached at. |  |
| `topics` | array of string, one of `NodeObserved`, `InstanceBeat`, `UsageRecorded`, `ChangeMade`, `NodeMoved`, `RequestsInFlight` | yes | The topics this instance's hub carries, which a subscriber may follow. |  |

<a id="schema-adminevent"></a>

### AdminEvent

One event on the admin stream. `data` is the resource as it now is.

Type: object \| object \| object \| object \| object \| object \| object

<a id="schema-changesummary"></a>

### ChangeSummary

A change as `listChanges` lists it, without the resource it holds (`getChange` has it).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `at` | string (date-time) | yes |  |  |
| `principal` | string \| null |  | Who made it. `scheduler` for a dynamic placement's scheduler's decisions (`schedulePlacement`); null for the operator's, whose token names no person. |  |
| `action` | string, one of `create`, `update`, `delete`, `archive`, `revoke`, `rotate` | yes |  |  |
| `target` | string | yes | The resource's path under `/admin/v1`. |  |

<a id="schema-change"></a>

### Change

A change whole (`getChange`, and the event stream's `change`).

Type: [ChangeSummary](#schema-changesummary) & object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| … | all of [ChangeSummary](#schema-changesummary) |  |  |  |
| `before` | object \| null |  | The resource as it was; null for a create. A node's change holds the node's own fields, not its seats: each seat's changes are recorded under the seat's own target. |  |
| `after` | object \| null |  | The resource as it became; null for a delete. A node's holds its own fields, as in `before`. |  |

<a id="schema-health"></a>

### Health

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `status` | string, one of `ok`, `unavailable` | yes |  |  |
| `version` | string |  |  |  |
| `checks` | object |  | Each dependency's state, on readiness. |  |

<a id="schema-refusal"></a>

### Refusal

A transport refusal, before or instead of the handler.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `refusal` | object | yes |  |  |
| `refusal.kind` | string | yes |  |  |
| `refusal.reason` | string | yes |  |  |

<a id="schema-adminproblem"></a>

### AdminProblem

What a control-plane handler found wrong, in the contract's words:
the error's `code`, a `message`, the request field at fault, and,
for a store failure, the incident it was logged under.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `code` | string, one of `invalid_request`, `unsupported`, `request_too_large`, `context_length_exceeded`, `invalid_key`, `model_not_found`, `model_not_permitted`, `account_not_permitted`, `data_class_refused`, `previous_response_not_found`, `rate_limited`, `budget_exhausted`, `no_eligible_seat`, `no_capacity`, `metering_unavailable`, `upstream_failed`, `deadline_exceeded`, `not_found`, `conflict`, `internal_error`, `board_unavailable`, `model_not_loaded` | yes |  |  |
| `message` | string | yes |  |  |
| `param` | string |  | The request field at fault. |  |
| `incident` | string |  | The id a store failure was logged under. |  |

<a id="schema-admininvalid"></a>

### AdminInvalid

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `Invalid` | [AdminProblem](#schema-adminproblem) | yes |  |  |

<a id="schema-adminnotfound"></a>

### AdminNotFound

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `NotFound` | [AdminProblem](#schema-adminproblem) | yes |  |  |

<a id="schema-adminconflict"></a>

### AdminConflict

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `Conflict` | [AdminProblem](#schema-adminproblem) | yes |  |  |

<a id="schema-adminunavailable"></a>

### AdminUnavailable

What the handler needs is unavailable (503, `Hale-Error-Class:
unavailable`): the store, or, for readiness, the `Health` that says so.

Type: object \| object

<a id="schema-errorresponse"></a>

### ErrorResponse

The Open Responses error envelope, with voice's codes and an optional `voice` object.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `error` | object | yes |  |  |
| `error.message` | string | yes |  |  |
| `error.type` | string, one of `invalid_request`, `not_found`, `too_many_requests`, `server_error`, `model_error`, `authentication_error`, `permission_error` | yes | The standard's types, plus `authentication_error` and `permission_error` for the admin plane and key checks. |  |
| `error.code` | string, one of `invalid_request`, `unsupported`, `request_too_large`, `context_length_exceeded`, `invalid_key`, `model_not_found`, `model_not_permitted`, `account_not_permitted`, `data_class_refused`, `previous_response_not_found`, `rate_limited`, `budget_exhausted`, `no_eligible_seat`, `no_capacity`, `metering_unavailable`, `upstream_failed`, `deadline_exceeded`, `not_found`, `conflict`, `internal_error`, `board_unavailable`, `model_not_loaded` | yes |  |  |
| `error.param` | string \| null |  |  |  |
| `error.voice` | object |  | Voice's own about the error. For `model_not_loaded`, `interest`, `retry_after` and `estimate` are always set: `{"error": {"message": "...", "type": "server_error", "code": "model_not_loaded", "param": null, "voice": {"interest": "oi_...", "retry_after": 900, "estimate": "2026-12-11T10:20:00Z"}}}`, the answer's `Retry-After` header the same seconds. |  |
| `error.voice.request_id` | string |  |  |  |
| `error.voice.limit` | [Limit](#schema-limit) |  | The limit that refused the request, for `rate_limited`. |  |
| `error.voice.budget` | [Budget](#schema-budget) |  | The budget that refused the request, for `budget_exhausted`. |  |
| `error.voice.attempts` | array of [Attempt](#schema-attempt) |  |  |  |
| `error.voice.interest` | string |  | For `model_not_loaded`: the id of the interest voice keeps for the request (`OpenInterest.id`), the same id for every request of the key in the model under the same constraints while it is live. The caller's own to renew (`PUT /v1/open-interest/{interest}`) or withdraw. |  |
| `error.voice.retry_after` | integer |  | For `model_not_loaded`: the seconds to wait before asking again, as the `Retry-After` header says: the tenure of the dynamic placement that would serve the request over four, at least 300 (the least of several). Asking again within twice this keeps the interest live. | ≥ 300 |
| `error.voice.estimate` | string (date-time) |  | For `model_not_loaded`: when the model is expected up, advice and not a promise. From when its load begins: when the placement made it active, if it runs it and its seat is not up yet; else the end of the tenure of the model it runs (now, when it runs none or that tenure has ended); plus the model's median measured load time on that node, or, never measured, its weights read at 1 GB/s; never before now; the earliest of several placements. |  |

<a id="schema-itemreferenceparam"></a>

### ItemReferenceParam

An internal identifier for an item to reference.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `item_reference` \| null |  | The type of item to reference. Always `item_reference`. |  |
| `id` | string | yes | The ID of the item to reference. |  |

<a id="schema-reasoningsummarycontentparam"></a>

### ReasoningSummaryContentParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `summary_text` | yes | The content type. Always `summary_text`. | default `"summary_text"` |
| `text` | string | yes | The reasoning summary text. | length ≤ 10485760 |

<a id="schema-reasoningitemparam"></a>

### ReasoningItemParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string \| null |  | The unique ID of this reasoning item. |  |
| `type` | string, one of `reasoning` | yes | The item type. Always `reasoning`. | default `"reasoning"` |
| `summary` | array of [ReasoningSummaryContentParam](#schema-reasoningsummarycontentparam) | yes | Reasoning summary content associated with this item. |  |
| `content` | null |  |  |  |
| `encrypted_content` | string \| null |  | An encrypted representation of the reasoning content. |  |

<a id="schema-compactionsummaryitemparam"></a>

### CompactionSummaryItemParam

A compaction item generated by the [`v1/responses/compact` API](/docs/api-reference/responses/compact).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string \| null |  | The ID of the compaction item. |  |
| `type` | string, one of `compaction` | yes | The type of the item. Always `compaction`. | default `"compaction"` |
| `encrypted_content` | string | yes | The encrypted content of the compaction summary. | length ≤ 10485760 |

<a id="schema-inputtextcontentparam"></a>

### InputTextContentParam

A text input to the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `input_text` | yes | The type of the input item. Always `input_text`. | default `"input_text"` |
| `text` | string | yes | The text input to the model. | length ≤ 10485760 |

<a id="schema-imagedetail"></a>

### ImageDetail

Type: string, one of `low`, `high`, `auto`

<a id="schema-inputimagecontentparamautoparam"></a>

### InputImageContentParamAutoParam

An image input to the model. Learn about [image inputs](/docs/guides/vision)

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `input_image` | yes | The type of the input item. Always `input_image`. | default `"input_image"` |
| `image_url` | string \| null |  | The URL of the image to be sent to the model. A fully qualified URL or base64 encoded image in a data URL. |  |
| `detail` | [ImageDetail](#schema-imagedetail) \| null |  |  |  |

<a id="schema-inputfilecontentparam"></a>

### InputFileContentParam

A file input to the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `input_file` | yes | The type of the input item. Always `input_file`. | default `"input_file"` |
| `filename` | string \| null |  | The name of the file to be sent to the model. |  |
| `file_data` | string \| null |  | The base64-encoded data of the file to be sent to the model. |  |
| `file_url` | string \| null |  | The URL of the file to be sent to the model. |  |

<a id="schema-usermessageitemparam"></a>

### UserMessageItemParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string \| null |  | The unique ID of this message item. |  |
| `type` | string, one of `message` | yes | The item type. Always `message`. | default `"message"` |
| `role` | string, one of `user` | yes | The message role. Always `user`. | default `"user"` |
| `content` | array of [InputTextContentParam](#schema-inputtextcontentparam) \| [InputImageContentParamAutoParam](#schema-inputimagecontentparamautoparam) \| [InputFileContentParam](#schema-inputfilecontentparam) \| string | yes | The message content, as an array of content parts. |  |
| `status` | string \| null |  | The status of the message item. |  |

<a id="schema-systemmessageitemparam"></a>

### SystemMessageItemParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string \| null |  | The unique ID of this message item. |  |
| `type` | string, one of `message` | yes | The item type. Always `message`. | default `"message"` |
| `role` | string, one of `system` | yes | The message role. Always `system`. | default `"system"` |
| `content` | array of [InputTextContentParam](#schema-inputtextcontentparam) \| string | yes | The message content, as an array of content parts. |  |
| `status` | string \| null |  | The status of the message item. |  |

<a id="schema-developermessageitemparam"></a>

### DeveloperMessageItemParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string \| null |  | The unique ID of this message item. |  |
| `type` | string, one of `message` | yes | The item type. Always `message`. | default `"message"` |
| `role` | string, one of `developer` | yes | The message role. Always `developer`. | default `"developer"` |
| `content` | array of [InputTextContentParam](#schema-inputtextcontentparam) \| string | yes | The message content, as an array of content parts. |  |
| `status` | string \| null |  | The status of the message item. |  |

<a id="schema-urlcitationparam"></a>

### UrlCitationParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `url_citation` | yes | The citation type. Always `url_citation`. | default `"url_citation"` |
| `start_index` | integer | yes | The index of the first character of the citation in the message. | ≥ 0 |
| `end_index` | integer | yes | The index of the last character of the citation in the message. | ≥ 0 |
| `url` | string | yes | The URL of the cited resource. |  |
| `title` | string | yes | The title of the cited resource. |  |

<a id="schema-outputtextcontentparam"></a>

### OutputTextContentParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `output_text` | yes | The content type. Always `output_text`. | default `"output_text"` |
| `text` | string | yes | The text content. | length ≤ 10485760 |
| `annotations` | array of [UrlCitationParam](#schema-urlcitationparam) |  | Citations associated with the text content. |  |

<a id="schema-refusalcontentparam"></a>

### RefusalContentParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `refusal` | yes | The content type. Always `refusal`. | default `"refusal"` |
| `refusal` | string | yes | The refusal text. | length ≤ 10485760 |

<a id="schema-assistantmessageitemparam"></a>

### AssistantMessageItemParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string \| null |  | The unique ID of this message item. |  |
| `type` | string, one of `message` | yes | The item type. Always `message`. | default `"message"` |
| `role` | string, one of `assistant` | yes | The role of the message author. Always `assistant`. | default `"assistant"` |
| `content` | array of [OutputTextContentParam](#schema-outputtextcontentparam) \| [RefusalContentParam](#schema-refusalcontentparam) \| string | yes | The message content, as an array of content parts. |  |
| `phase` | string, one of `commentary`, `final_answer` |  | Labels an `assistant` message as intermediate commentary (`commentary`) or the final answer (`final_answer`). For models like `gpt-5.3-codex` and beyond, when sending follow-up requests, preserve and resend phase on all assistant messages. Omitting it can degrade performance. Not used for user messages. |  |
| `status` | string \| null |  | The status of the message item. |  |

<a id="schema-functioncallstatus"></a>

### FunctionCallStatus

Type: string, one of `in_progress`, `completed`, `incomplete`

<a id="schema-functioncallitemparam"></a>

### FunctionCallItemParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string \| null |  | The unique ID of this function tool call. |  |
| `call_id` | string | yes | The unique ID of the function tool call generated by the model. | length ≥ 1; length ≤ 64 |
| `type` | string, one of `function_call` | yes | The item type. Always `function_call`. | default `"function_call"` |
| `name` | string | yes | The name of the function to call. | length ≥ 1; length ≤ 64; pattern `^[a-zA-Z0-9_-]+$` |
| `arguments` | string | yes | The function arguments as a JSON string. |  |
| `status` | [FunctionCallStatus](#schema-functioncallstatus) \| null |  |  |  |

<a id="schema-inputvideocontent"></a>

### InputVideoContent

A content block representing a video input to the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `input_video` | yes | The type of the input content. Always `input_video`. |  |
| `video_url` | string | yes | A base64 or remote url that resolves to a video file. |  |

<a id="schema-functioncalloutputitemparam"></a>

### FunctionCallOutputItemParam

The output of a function tool call.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string \| null |  | The unique ID of the function tool call output. Populated when this item is returned via API. |  |
| `call_id` | string | yes | The unique ID of the function tool call generated by the model. | length ≥ 1; length ≤ 64 |
| `type` | string, one of `function_call_output` | yes | The type of the function tool call output. Always `function_call_output`. | default `"function_call_output"` |
| `output` | string \| array of [InputTextContentParam](#schema-inputtextcontentparam) \| [InputImageContentParamAutoParam](#schema-inputimagecontentparamautoparam) \| [InputFileContentParam](#schema-inputfilecontentparam) \| [InputVideoContent](#schema-inputvideocontent) | yes | Text, image, or file output of the function tool call. |  |
| `status` | [FunctionCallStatus](#schema-functioncallstatus) \| null |  |  |  |

<a id="schema-itemparam"></a>

### ItemParam

Type: [ItemReferenceParam](#schema-itemreferenceparam) \| [ReasoningItemParam](#schema-reasoningitemparam) \| [CompactionSummaryItemParam](#schema-compactionsummaryitemparam) \| [UserMessageItemParam](#schema-usermessageitemparam) \| [SystemMessageItemParam](#schema-systemmessageitemparam) \| [DeveloperMessageItemParam](#schema-developermessageitemparam) \| [AssistantMessageItemParam](#schema-assistantmessageitemparam) \| [FunctionCallItemParam](#schema-functioncallitemparam) \| [FunctionCallOutputItemParam](#schema-functioncalloutputitemparam)

<a id="schema-includeenum"></a>

### IncludeEnum

Type: string, one of `reasoning.encrypted_content`, `message.output_text.logprobs`

<a id="schema-emptymodelparam"></a>

### EmptyModelParam

Type: object

<a id="schema-functiontoolparam"></a>

### FunctionToolParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string | yes |  | length ≥ 1; length ≤ 64; pattern `^[a-zA-Z0-9_-]+$` |
| `description` | string \| null |  |  |  |
| `parameters` | [EmptyModelParam](#schema-emptymodelparam) \| null |  |  |  |
| `strict` | boolean |  |  |  |
| `type` | string, one of `function` | yes |  | default `"function"` |

<a id="schema-responsestoolparam"></a>

### ResponsesToolParam

Type: [FunctionToolParam](#schema-functiontoolparam)

<a id="schema-specificfunctionparam"></a>

### SpecificFunctionParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `function` | yes | The tool to call. Always `function`. | default `"function"` |
| `name` | string | yes | The name of the function tool to call. |  |

<a id="schema-specifictoolchoiceparam"></a>

### SpecificToolChoiceParam

Type: [SpecificFunctionParam](#schema-specificfunctionparam)

<a id="schema-toolchoicevalueenum"></a>

### ToolChoiceValueEnum

Type: string, one of `none`, `auto`, `required`

<a id="schema-allowedtoolsparam"></a>

### AllowedToolsParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `allowed_tools` | yes | The tool choice type. Always `allowed_tools`. | default `"allowed_tools"` |
| `tools` | array of [SpecificToolChoiceParam](#schema-specifictoolchoiceparam) | yes | The list of tools that are permitted for this request. | items ≥ 1; items ≤ 128 |
| `mode` | [ToolChoiceValueEnum](#schema-toolchoicevalueenum) |  | How to select a tool from the allowed set. |  |

<a id="schema-toolchoiceparam"></a>

### ToolChoiceParam

Controls which tool the model should use, if any.

Type: [SpecificToolChoiceParam](#schema-specifictoolchoiceparam) \| [ToolChoiceValueEnum](#schema-toolchoicevalueenum) \| [AllowedToolsParam](#schema-allowedtoolsparam)

<a id="schema-metadataparam"></a>

### MetadataParam

Set of 16 key-value pairs that can be attached to an object. This can be         useful for storing additional information about the object in a structured         format, and querying for objects via API or the dashboard.
        Keys are strings with a maximum length of 64 characters. Values are strings         with a maximum length of 512 characters.

Type: object

<a id="schema-textresponseformat"></a>

### TextResponseFormat

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `text` | yes |  | default `"text"` |

<a id="schema-jsonschemaresponseformatparam"></a>

### JsonSchemaResponseFormatParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `json_schema` |  | The type of response format being defined. Always `json_schema`. |  |
| `description` | string |  | A description of what the response format is for, used by the model to determine how to respond in the format. |  |
| `name` | string |  | The name of the response format. Must be a-z, A-Z, 0-9, or contain underscores and dashes, with a maximum length of 64. |  |
| `schema` | object |  | The schema for the response format, described as a JSON Schema object. |  |
| `strict` | boolean \| null |  | Whether to enable strict schema adherence when generating the output. If set to true, the model will always follow the exact schema defined in the `schema` field. Only a subset of JSON Schema is supported when `strict` is `true`. |  |

<a id="schema-textformatparam"></a>

### TextFormatParam

Type: [TextResponseFormat](#schema-textresponseformat) \| [JsonSchemaResponseFormatParam](#schema-jsonschemaresponseformatparam)

<a id="schema-verbosityenum"></a>

### VerbosityEnum

Type: string, one of `low`, `medium`, `high`

<a id="schema-textparam"></a>

### TextParam

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `format` | [TextFormatParam](#schema-textformatparam) \| null |  | The format configuration for text output. |  |
| `verbosity` | [VerbosityEnum](#schema-verbosityenum) |  | Controls the level of detail in generated text output. |  |

<a id="schema-streamoptionsparam"></a>

### StreamOptionsParam

Options that control streamed response behavior.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `include_obfuscation` | boolean |  | Whether to obfuscate sensitive information in streamed output. Defaults to `true`. |  |

<a id="schema-reasoningeffortenum"></a>

### ReasoningEffortEnum

Type: string, one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`

<a id="schema-reasoningsummaryenum"></a>

### ReasoningSummaryEnum

Type: string, one of `concise`, `detailed`, `auto`

<a id="schema-reasoningparam"></a>

### ReasoningParam

**gpt-5 and o-series models only** Configuration options for [reasoning models](https://platform.openai.com/docs/guides/reasoning).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `effort` | [ReasoningEffortEnum](#schema-reasoningeffortenum) \| null |  | Controls the level of reasoning effort the model should apply. Higher effort may increase latency and cost. |  |
| `summary` | [ReasoningSummaryEnum](#schema-reasoningsummaryenum) \| null |  |  |  |

<a id="schema-truncationenum"></a>

### TruncationEnum

Type: string, one of `auto`, `disabled`

<a id="schema-servicetierenum"></a>

### ServiceTierEnum

Type: string, one of `auto`, `default`, `flex`, `priority`

<a id="schema-createresponsebody"></a>

### CreateResponseBody

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string \| null |  | The model to use for this request, e.g. 'gpt-5.2'. |  |
| `input` | string \| array of [ItemParam](#schema-itemparam) \| null |  | Context to provide to the model for the scope of this request. May either be a string or an array of input items. If a string is provided, it is interpreted as a user message. |  |
| `previous_response_id` | string \| null |  | The ID of the response to use as the prior turn for this request. |  |
| `include` | array of [IncludeEnum](#schema-includeenum) |  |  |  |
| `tools` | array of [ResponsesToolParam](#schema-responsestoolparam) \| null |  | A list of tools that the model may call while generating the response. |  |
| `tool_choice` | [ToolChoiceParam](#schema-toolchoiceparam) \| null |  |  |  |
| `metadata` | [MetadataParam](#schema-metadataparam) \| null |  |  |  |
| `text` | [TextParam](#schema-textparam) \| null |  |  |  |
| `temperature` | number \| null |  | Sampling temperature to use, between 0 and 2. Higher values make the output more random. |  |
| `top_p` | number \| null |  | Nucleus sampling parameter, between 0 and 1. The model considers only the tokens with the top cumulative probability. |  |
| `presence_penalty` | number \| null |  | Penalizes new tokens based on whether they appear in the text so far. |  |
| `frequency_penalty` | number \| null |  | Penalizes new tokens based on their frequency in the text so far. |  |
| `parallel_tool_calls` | boolean \| null |  | Whether the model may call multiple tools in parallel. |  |
| `stream` | boolean |  | Whether to stream response events as server-sent events. |  |
| `stream_options` | [StreamOptionsParam](#schema-streamoptionsparam) \| null |  |  |  |
| `background` | boolean |  | Whether to run the request in the background and return immediately. |  |
| `max_output_tokens` | integer \| null |  | The maximum number of tokens the model may generate for this response. |  |
| `max_tool_calls` | integer \| null |  | The maximum number of tool calls the model may make while generating the response. |  |
| `reasoning` | [ReasoningParam](#schema-reasoningparam) \| null |  |  |  |
| `safety_identifier` | string \| null |  | A stable identifier used for safety monitoring and abuse detection. |  |
| `prompt_cache_key` | string \| null |  | A key to use when reading from or writing to the prompt cache. |  |
| `truncation` | [TruncationEnum](#schema-truncationenum) |  | Controls how the service truncates the input when it exceeds the model context window. |  |
| `instructions` | string \| null |  | Additional instructions to guide the model for this request. |  |
| `store` | boolean |  | Whether to store the response so it can be retrieved later. |  |
| `service_tier` | [ServiceTierEnum](#schema-servicetierenum) |  | The service tier to use for this request. |  |
| `top_logprobs` | integer \| null |  | The number of most likely tokens to return at each position, along with their log probabilities. |  |

<a id="schema-incompletedetails"></a>

### IncompleteDetails

Details about why the response was incomplete.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `reason` | string | yes | The reason the response could not be completed. |  |

<a id="schema-messagestatus"></a>

### MessageStatus

Type: string, one of `in_progress`, `completed`, `incomplete`

<a id="schema-messagerole"></a>

### MessageRole

Type: string, one of `user`, `assistant`, `system`, `developer`

<a id="schema-inputtextcontent"></a>

### InputTextContent

A text input to the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `input_text` | yes | The type of the input item. Always `input_text`. | default `"input_text"` |
| `text` | string | yes | The text input to the model. |  |

<a id="schema-urlcitationbody"></a>

### UrlCitationBody

A citation for a web resource used to generate a model response.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `url_citation` | yes | The type of the URL citation. Always `url_citation`. | default `"url_citation"` |
| `url` | string | yes | The URL of the web resource. |  |
| `start_index` | integer | yes | The index of the first character of the URL citation in the message. |  |
| `end_index` | integer | yes | The index of the last character of the URL citation in the message. |  |
| `title` | string | yes | The title of the web resource. |  |

<a id="schema-annotation"></a>

### Annotation

An annotation that applies to a span of output text.

Type: [UrlCitationBody](#schema-urlcitationbody)

<a id="schema-toplogprob"></a>

### TopLogProb

The top log probability of a token.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `token` | string | yes |  |  |
| `logprob` | number | yes |  |  |
| `bytes` | array of integer | yes |  |  |

<a id="schema-logprob"></a>

### LogProb

The log probability of a token.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `token` | string | yes |  |  |
| `logprob` | number | yes |  |  |
| `bytes` | array of integer | yes |  |  |
| `top_logprobs` | array of [TopLogProb](#schema-toplogprob) | yes |  |  |

<a id="schema-outputtextcontent"></a>

### OutputTextContent

A text output from the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `output_text` | yes | The type of the output text. Always `output_text`. | default `"output_text"` |
| `text` | string | yes | The text output from the model. |  |
| `annotations` | array of [Annotation](#schema-annotation) | yes | The annotations of the text output. |  |
| `logprobs` | array of [LogProb](#schema-logprob) |  |  |  |

<a id="schema-textcontent"></a>

### TextContent

A text content.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `text` | yes |  | default `"text"` |
| `text` | string | yes |  |  |

<a id="schema-summarytextcontent"></a>

### SummaryTextContent

A summary text from the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `summary_text` | yes | The type of the object. Always `summary_text`. | default `"summary_text"` |
| `text` | string | yes | A summary of the reasoning output from the model so far. |  |

<a id="schema-reasoningtextcontent"></a>

### ReasoningTextContent

Reasoning text from the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `reasoning_text` | yes | The type of the reasoning text. Always `reasoning_text`. | default `"reasoning_text"` |
| `text` | string | yes | The reasoning text from the model. |  |

<a id="schema-refusalcontent"></a>

### RefusalContent

A refusal from the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `refusal` | yes | The type of the refusal. Always `refusal`. | default `"refusal"` |
| `refusal` | string | yes | The refusal explanation from the model. |  |

<a id="schema-inputimagecontent"></a>

### InputImageContent

An image input to the model. Learn about [image inputs](/docs/guides/vision).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `input_image` | yes | The type of the input item. Always `input_image`. | default `"input_image"` |
| `image_url` | string \| null | yes | The URL of the image to be sent to the model. A fully qualified URL or base64 encoded image in a data URL. |  |
| `detail` | [ImageDetail](#schema-imagedetail) | yes | The detail level of the image to be sent to the model. One of `high`, `low`, or `auto`. Defaults to `auto`. |  |

<a id="schema-inputfilecontent"></a>

### InputFileContent

A file input to the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `input_file` | yes | The type of the input item. Always `input_file`. | default `"input_file"` |
| `filename` | string |  | The name of the file to be sent to the model. |  |
| `file_url` | string |  | The URL of the file to be sent to the model. |  |

<a id="schema-message"></a>

### Message

A message to or from the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `message` | yes | The type of the message. Always set to `message`. | default `"message"` |
| `id` | string | yes | The unique ID of the message. |  |
| `status` | [MessageStatus](#schema-messagestatus) | yes | The status of item. One of `in_progress`, `completed`, or `incomplete`. Populated when items are returned via API. |  |
| `role` | [MessageRole](#schema-messagerole) | yes | The role of the message. One of `unknown`, `user`, `assistant`, `system`, `critic`, `discriminator`, `developer`, or `tool`. |  |
| `content` | array of [InputTextContent](#schema-inputtextcontent) \| [OutputTextContent](#schema-outputtextcontent) \| [TextContent](#schema-textcontent) \| [SummaryTextContent](#schema-summarytextcontent) \| [ReasoningTextContent](#schema-reasoningtextcontent) \| [RefusalContent](#schema-refusalcontent) \| [InputImageContent](#schema-inputimagecontent) \| [InputFileContent](#schema-inputfilecontent) \| [InputVideoContent](#schema-inputvideocontent) | yes | The content of the message |  |
| `phase` | string, one of `commentary`, `final_answer` |  | Labels an `assistant` message as intermediate commentary (`commentary`) or the final answer (`final_answer`). For models like `gpt-5.3-codex` and beyond, when sending follow-up requests, preserve and resend phase on all assistant messages. Omitting it can degrade performance. Not used for user messages. |  |

<a id="schema-functioncall"></a>

### FunctionCall

A function tool call that was generated by the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `function_call` | yes | The type of the item. Always `function_call`. | default `"function_call"` |
| `id` | string | yes | The unique ID of the function call item. |  |
| `call_id` | string | yes | The unique ID of the function tool call that was generated. |  |
| `name` | string | yes | The name of the function that was called. |  |
| `arguments` | string | yes | The arguments JSON string that was generated. |  |
| `status` | [FunctionCallStatus](#schema-functioncallstatus) | yes | The status of the function call item that was recorded. |  |

<a id="schema-functioncalloutputstatusenum"></a>

### FunctionCallOutputStatusEnum

Similar to `FunctionCallStatus`. All three options are allowed here for compatibility, but because in practice these items will be provided by developers, only `completed` should be used.

Type: string, one of `in_progress`, `completed`, `incomplete`

<a id="schema-functioncalloutput"></a>

### FunctionCallOutput

A function tool call output that was returned by the tool.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `function_call_output` | yes | The type of the function tool call output. Always `function_call_output`. | default `"function_call_output"` |
| `id` | string | yes | The unique ID of the function tool call output. Populated when this item is returned via API. |  |
| `call_id` | string | yes | The unique ID of the function tool call generated by the model. |  |
| `output` | string \| array of [InputTextContent](#schema-inputtextcontent) \| [InputImageContent](#schema-inputimagecontent) \| [InputFileContent](#schema-inputfilecontent) | yes | A JSON string of the output of the function tool call. |  |
| `status` | [FunctionCallOutputStatusEnum](#schema-functioncalloutputstatusenum) | yes | The status of the item. One of `in_progress`, `completed`, or `incomplete`. Populated when items are returned via API. |  |

<a id="schema-reasoningbody"></a>

### ReasoningBody

A reasoning item that was generated by the model.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `reasoning` | yes | The type of the item. Always `reasoning`. | default `"reasoning"` |
| `id` | string | yes | The unique ID of the reasoning item. |  |
| `content` | array of [InputTextContent](#schema-inputtextcontent) \| [OutputTextContent](#schema-outputtextcontent) \| [TextContent](#schema-textcontent) \| [SummaryTextContent](#schema-summarytextcontent) \| [ReasoningTextContent](#schema-reasoningtextcontent) \| [RefusalContent](#schema-refusalcontent) \| [InputImageContent](#schema-inputimagecontent) \| [InputFileContent](#schema-inputfilecontent) |  | The reasoning content that was generated. |  |
| `summary` | array of [InputTextContent](#schema-inputtextcontent) \| [OutputTextContent](#schema-outputtextcontent) \| [TextContent](#schema-textcontent) \| [SummaryTextContent](#schema-summarytextcontent) \| [ReasoningTextContent](#schema-reasoningtextcontent) \| [RefusalContent](#schema-refusalcontent) \| [InputImageContent](#schema-inputimagecontent) \| [InputFileContent](#schema-inputfilecontent) | yes | The reasoning summary content that was generated. |  |
| `encrypted_content` | string |  | The encrypted reasoning content that was generated. |  |

<a id="schema-compactionbody"></a>

### CompactionBody

A compaction item generated by the [`v1/responses/compact` API](/docs/api-reference/responses/compact).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `compaction` | yes | The type of the item. Always `compaction`. | default `"compaction"` |
| `id` | string | yes | The unique ID of the compaction item. |  |
| `encrypted_content` | string | yes | The encrypted content that was produced by compaction. |  |
| `created_by` | string |  | The identifier of the actor that created the item. |  |

<a id="schema-itemfield"></a>

### ItemField

An item representing a message, tool call, tool output, reasoning, or other response element.

Type: [Message](#schema-message) \| [FunctionCall](#schema-functioncall) \| [FunctionCallOutput](#schema-functioncalloutput) \| [ReasoningBody](#schema-reasoningbody) \| [CompactionBody](#schema-compactionbody)

<a id="schema-error"></a>

### Error

An error that occurred while generating the response.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `code` | string | yes | A machine-readable error code that was returned. |  |
| `message` | string | yes | A human-readable description of the error that was returned. |  |

<a id="schema-functiontool"></a>

### FunctionTool

Defines a function in your own code the model can choose to call. Learn more about [function calling](https://platform.openai.com/docs/guides/function-calling).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `function` | yes | The type of the function tool. Always `function`. | default `"function"` |
| `name` | string | yes | The name of the function to call. |  |
| `description` | string \| null | yes | A description of the function. Used by the model to determine whether or not to call the function. |  |
| `parameters` | object \| null | yes | A JSON schema object describing the parameters of the function. |  |
| `strict` | boolean \| null | yes | Whether to enforce strict parameter validation. Default `true`. |  |

<a id="schema-tool"></a>

### Tool

A tool that can be used to generate a response.

Type: [FunctionTool](#schema-functiontool)

<a id="schema-functiontoolchoice"></a>

### FunctionToolChoice

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `function` | yes |  | default `"function"` |
| `name` | string |  |  |  |

<a id="schema-allowedtoolchoice"></a>

### AllowedToolChoice

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `allowed_tools` | yes |  | default `"allowed_tools"` |
| `tools` | array of [FunctionToolChoice](#schema-functiontoolchoice) | yes |  |  |
| `mode` | [ToolChoiceValueEnum](#schema-toolchoicevalueenum) | yes |  |  |

<a id="schema-jsonobjectresponseformat"></a>

### JsonObjectResponseFormat

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `json_object` | yes |  | default `"json_object"` |

<a id="schema-jsonschemaresponseformat"></a>

### JsonSchemaResponseFormat

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `json_schema` | yes |  | default `"json_schema"` |
| `name` | string | yes |  |  |
| `description` | string \| null | yes |  |  |
| `schema` | null | yes |  |  |
| `strict` | boolean | yes |  |  |

<a id="schema-textfield"></a>

### TextField

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `format` | [TextResponseFormat](#schema-textresponseformat) \| [JsonObjectResponseFormat](#schema-jsonobjectresponseformat) \| [JsonSchemaResponseFormat](#schema-jsonschemaresponseformat) | yes |  |  |
| `verbosity` | [VerbosityEnum](#schema-verbosityenum) |  |  |  |

<a id="schema-reasoning"></a>

### Reasoning

Reasoning configuration and metadata that were used for the response.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `effort` | [ReasoningEffortEnum](#schema-reasoningeffortenum) \| null | yes | The reasoning effort that was requested for the model, if specified. |  |
| `summary` | [ReasoningSummaryEnum](#schema-reasoningsummaryenum) \| null | yes |  |  |

<a id="schema-inputtokensdetails"></a>

### InputTokensDetails

A breakdown of input token usage that was recorded.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `cached_tokens` | integer | yes | The number of input tokens that were served from cache. |  |

<a id="schema-outputtokensdetails"></a>

### OutputTokensDetails

A breakdown of output token usage that was recorded.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `reasoning_tokens` | integer | yes | The number of output tokens that were attributed to reasoning. |  |

<a id="schema-usage"></a>

### Usage

Token usage statistics that were recorded for the response.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `input_tokens` | integer | yes | The number of input tokens that were used to generate the response. |  |
| `output_tokens` | integer | yes | The number of output tokens that were generated by the model. |  |
| `total_tokens` | integer | yes | The total number of tokens that were used. |  |
| `input_tokens_details` | [InputTokensDetails](#schema-inputtokensdetails) | yes | A breakdown of input token usage that was recorded. |  |
| `output_tokens_details` | [OutputTokensDetails](#schema-outputtokensdetails) | yes | A breakdown of output token usage that was recorded. |  |

<a id="schema-responseresource"></a>

### ResponseResource

The complete response object that was returned by the Responses API.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes | The unique ID of the response that was created. |  |
| `object` | string, one of `response` | yes | The object type, which was always `response`. | default `"response"` |
| `created_at` | integer | yes | The Unix timestamp (in seconds) for when the response was created. |  |
| `completed_at` | integer \| null | yes | The Unix timestamp (in seconds) for when the response was completed, if it was completed. |  |
| `status` | string | yes | The status that was set for the response. |  |
| `incomplete_details` | [IncompleteDetails](#schema-incompletedetails) \| null | yes |  |  |
| `model` | string | yes | The model that generated this response. |  |
| `previous_response_id` | string \| null | yes | The ID of the previous response in the chain that was referenced, if any. |  |
| `instructions` | string \| null | yes | Additional instructions that were used to guide the model for this response. |  |
| `output` | array of [ItemField](#schema-itemfield) | yes | The output items that were generated by the model. |  |
| `error` | [Error](#schema-error) \| null | yes |  |  |
| `tools` | array of [Tool](#schema-tool) | yes | The tools that were available to the model during response generation. |  |
| `tool_choice` | [FunctionToolChoice](#schema-functiontoolchoice) \| [ToolChoiceValueEnum](#schema-toolchoicevalueenum) \| [AllowedToolChoice](#schema-allowedtoolchoice) | yes |  |  |
| `truncation` | [TruncationEnum](#schema-truncationenum) | yes | How the input was truncated by the service when it exceeded the model context window. |  |
| `parallel_tool_calls` | boolean | yes | Whether the model was allowed to call multiple tools in parallel. |  |
| `text` | [TextField](#schema-textfield) | yes | Configuration options for text output that were used. |  |
| `top_p` | number | yes | The nucleus sampling parameter that was used for this response. |  |
| `presence_penalty` | number | yes | The presence penalty that was used to penalize new tokens based on whether they appear in the text so far. |  |
| `frequency_penalty` | number | yes | The frequency penalty that was used to penalize new tokens based on their frequency in the text so far. |  |
| `top_logprobs` | integer | yes | The number of most likely tokens that were returned at each position, along with their log probabilities. |  |
| `temperature` | number | yes | The sampling temperature that was used for this response. |  |
| `reasoning` | [Reasoning](#schema-reasoning) \| null | yes |  |  |
| `usage` | [Usage](#schema-usage) \| null | yes |  |  |
| `max_output_tokens` | integer \| null | yes | The maximum number of tokens the model was allowed to generate for this response. |  |
| `max_tool_calls` | integer \| null | yes | The maximum number of tool calls the model was allowed to make while generating the response. |  |
| `store` | boolean | yes | Whether this response was stored so it can be retrieved later. |  |
| `background` | boolean | yes | Whether this request was run in the background. |  |
| `service_tier` | string | yes | The service tier that was used for this response. |  |
| `metadata` | any | yes | Developer-defined metadata that was associated with the response. |  |
| `safety_identifier` | string \| null | yes | A stable identifier that was used for safety monitoring and abuse detection. |  |
| `prompt_cache_key` | string \| null | yes | A key that was used to read from or write to the prompt cache. |  |

<a id="schema-responsecreatedstreamingevent"></a>

### ResponseCreatedStreamingEvent

A streaming event that indicated the response was created.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.created` | yes | The type of the event, always `response.created`. | default `"response.created"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `response` | [ResponseResource](#schema-responseresource) | yes | The response snapshot that was emitted with the event. |  |

<a id="schema-responsequeuedstreamingevent"></a>

### ResponseQueuedStreamingEvent

A streaming event that indicated the response was queued.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.queued` | yes | The type of the event, always `response.queued`. | default `"response.queued"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `response` | [ResponseResource](#schema-responseresource) | yes | The response snapshot that was emitted with the event. |  |

<a id="schema-responseinprogressstreamingevent"></a>

### ResponseInProgressStreamingEvent

A streaming event that indicated the response was in progress.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.in_progress` | yes | The type of the event, always `response.in_progress`. | default `"response.in_progress"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `response` | [ResponseResource](#schema-responseresource) | yes | The response snapshot that was emitted with the event. |  |

<a id="schema-responsecompletedstreamingevent"></a>

### ResponseCompletedStreamingEvent

A streaming event that indicated the response was completed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.completed` | yes | The type of the event, always `response.completed`. | default `"response.completed"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `response` | [ResponseResource](#schema-responseresource) | yes | The response snapshot that was emitted with the event. |  |

<a id="schema-responsefailedstreamingevent"></a>

### ResponseFailedStreamingEvent

A streaming event that indicated the response had failed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.failed` | yes | The type of the event, always `response.failed`. | default `"response.failed"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `response` | [ResponseResource](#schema-responseresource) | yes | The response snapshot that was emitted with the event. |  |

<a id="schema-responseincompletestreamingevent"></a>

### ResponseIncompleteStreamingEvent

A streaming event that indicated the response was incomplete.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.incomplete` | yes | The type of the event, always `response.incomplete`. | default `"response.incomplete"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `response` | [ResponseResource](#schema-responseresource) | yes | The response snapshot that was emitted with the event. |  |

<a id="schema-responseoutputitemaddedstreamingevent"></a>

### ResponseOutputItemAddedStreamingEvent

A streaming event that indicated an output item was added to the response.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.output_item.added` | yes | The type of the event, always `response.output_item.added`. | default `"response.output_item.added"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `output_index` | integer | yes | The index of the output item that was added. |  |
| `item` | [ItemField](#schema-itemfield) \| null | yes |  |  |

<a id="schema-responseoutputitemdonestreamingevent"></a>

### ResponseOutputItemDoneStreamingEvent

A streaming event that indicated an output item was completed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.output_item.done` | yes | The type of the event, always `response.output_item.done`. | default `"response.output_item.done"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `output_index` | integer | yes | The index of the output item that was completed. |  |
| `item` | [ItemField](#schema-itemfield) \| null | yes |  |  |

<a id="schema-responsereasoningsummarypartaddedstreamingevent"></a>

### ResponseReasoningSummaryPartAddedStreamingEvent

A streaming event that indicated a reasoning summary part was added.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.reasoning_summary_part.added` | yes | The type of the event, always `response.reasoning_summary_part.added`. | default `"response.reasoning_summary_part.added"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `summary_index` | integer | yes | The index of the summary part that was added. |  |
| `part` | [InputTextContent](#schema-inputtextcontent) \| [OutputTextContent](#schema-outputtextcontent) \| [TextContent](#schema-textcontent) \| [SummaryTextContent](#schema-summarytextcontent) \| [ReasoningTextContent](#schema-reasoningtextcontent) \| [RefusalContent](#schema-refusalcontent) \| [InputImageContent](#schema-inputimagecontent) \| [InputFileContent](#schema-inputfilecontent) | yes | A content part that makes up an input or output item. |  |

<a id="schema-responsereasoningsummarypartdonestreamingevent"></a>

### ResponseReasoningSummaryPartDoneStreamingEvent

A streaming event that indicated a reasoning summary part was completed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.reasoning_summary_part.done` | yes | The type of the event, always `response.reasoning_summary_part.done`. | default `"response.reasoning_summary_part.done"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `summary_index` | integer | yes | The index of the summary part that was completed. |  |
| `part` | [InputTextContent](#schema-inputtextcontent) \| [OutputTextContent](#schema-outputtextcontent) \| [TextContent](#schema-textcontent) \| [SummaryTextContent](#schema-summarytextcontent) \| [ReasoningTextContent](#schema-reasoningtextcontent) \| [RefusalContent](#schema-refusalcontent) \| [InputImageContent](#schema-inputimagecontent) \| [InputFileContent](#schema-inputfilecontent) | yes | A content part that makes up an input or output item. |  |

<a id="schema-responsecontentpartaddedstreamingevent"></a>

### ResponseContentPartAddedStreamingEvent

A streaming event that indicated a content part was added.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.content_part.added` | yes | The type of the event, always `response.content_part.added`. | default `"response.content_part.added"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `content_index` | integer | yes | The index of the content part that was added. |  |
| `part` | [InputTextContent](#schema-inputtextcontent) \| [OutputTextContent](#schema-outputtextcontent) \| [TextContent](#schema-textcontent) \| [SummaryTextContent](#schema-summarytextcontent) \| [ReasoningTextContent](#schema-reasoningtextcontent) \| [RefusalContent](#schema-refusalcontent) \| [InputImageContent](#schema-inputimagecontent) \| [InputFileContent](#schema-inputfilecontent) | yes | A content part that makes up an input or output item. |  |

<a id="schema-responsecontentpartdonestreamingevent"></a>

### ResponseContentPartDoneStreamingEvent

A streaming event that indicated a content part was completed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.content_part.done` | yes | The type of the event, always `response.content_part.done`. | default `"response.content_part.done"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `content_index` | integer | yes | The index of the content part that was completed. |  |
| `part` | [InputTextContent](#schema-inputtextcontent) \| [OutputTextContent](#schema-outputtextcontent) \| [TextContent](#schema-textcontent) \| [SummaryTextContent](#schema-summarytextcontent) \| [ReasoningTextContent](#schema-reasoningtextcontent) \| [RefusalContent](#schema-refusalcontent) \| [InputImageContent](#schema-inputimagecontent) \| [InputFileContent](#schema-inputfilecontent) | yes | A content part that makes up an input or output item. |  |

<a id="schema-responseoutputtextdeltastreamingevent"></a>

### ResponseOutputTextDeltaStreamingEvent

A streaming event that indicated output text was incrementally added.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.output_text.delta` | yes | The type of the event, always `response.output_text.delta`. | default `"response.output_text.delta"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `content_index` | integer | yes | The index of the content part that was updated. |  |
| `delta` | string | yes | The text delta that was appended. |  |
| `logprobs` | array of [LogProb](#schema-logprob) |  | The token log probabilities that were emitted with the delta, if any. |  |
| `obfuscation` | string |  | An obfuscation string that was added to pad the event payload. |  |

<a id="schema-responseoutputtextdonestreamingevent"></a>

### ResponseOutputTextDoneStreamingEvent

A streaming event that indicated output text was completed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.output_text.done` | yes | The type of the event, always `response.output_text.done`. | default `"response.output_text.done"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `content_index` | integer | yes | The index of the content part that was completed. |  |
| `text` | string | yes | The final text that was emitted. |  |
| `logprobs` | array of [LogProb](#schema-logprob) |  | The token log probabilities that were emitted with the final text, if any. |  |

<a id="schema-responserefusaldeltastreamingevent"></a>

### ResponseRefusalDeltaStreamingEvent

A streaming event that indicated refusal text was incrementally added.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.refusal.delta` | yes | The type of the event, always `response.refusal.delta`. | default `"response.refusal.delta"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `content_index` | integer | yes | The index of the refusal content that was updated. |  |
| `delta` | string | yes | The refusal text delta that was appended. |  |

<a id="schema-responserefusaldonestreamingevent"></a>

### ResponseRefusalDoneStreamingEvent

A streaming event that indicated refusal text was completed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.refusal.done` | yes | The type of the event, always `response.refusal.done`. | default `"response.refusal.done"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `content_index` | integer | yes | The index of the refusal content that was completed. |  |
| `refusal` | string | yes | The final refusal text that was emitted. |  |

<a id="schema-responsereasoningdeltastreamingevent"></a>

### ResponseReasoningDeltaStreamingEvent

A streaming event that indicated reasoning text was incrementally added.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.reasoning.delta` | yes | The type of the event, always `response.reasoning.delta`. | default `"response.reasoning.delta"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `content_index` | integer | yes | The index of the reasoning content that was updated. |  |
| `delta` | string | yes | The reasoning text delta that was appended. |  |
| `obfuscation` | string |  | An obfuscation string that was added to pad the event payload. |  |

<a id="schema-responsereasoningdonestreamingevent"></a>

### ResponseReasoningDoneStreamingEvent

A streaming event that indicated reasoning text was completed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.reasoning.done` | yes | The type of the event, always `response.reasoning.done`. | default `"response.reasoning.done"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `content_index` | integer | yes | The index of the reasoning content that was completed. |  |
| `text` | string | yes | The final reasoning text that was emitted. |  |

<a id="schema-responsereasoningsummarydeltastreamingevent"></a>

### ResponseReasoningSummaryDeltaStreamingEvent

A streaming event that indicated a reasoning summary was incrementally added.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.reasoning_summary_text.delta` | yes | The type of the event, always `response.reasoning_summary.delta`. | default `"response.reasoning_summary_text.delta"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `summary_index` | integer | yes | The index of the summary content that was updated. |  |
| `delta` | string | yes | The summary text delta that was appended. |  |
| `obfuscation` | string |  | An obfuscation string that was added to pad the event payload. |  |

<a id="schema-responsereasoningsummarydonestreamingevent"></a>

### ResponseReasoningSummaryDoneStreamingEvent

A streaming event that indicated a reasoning summary was completed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.reasoning_summary_text.done` | yes | The type of the event, always `response.reasoning_summary.done`. | default `"response.reasoning_summary_text.done"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `summary_index` | integer | yes | The index of the summary content that was completed. |  |
| `text` | string | yes | The final summary text that was emitted. |  |

<a id="schema-responseoutputtextannotationaddedstreamingevent"></a>

### ResponseOutputTextAnnotationAddedStreamingEvent

A streaming event that indicated an output text annotation was added.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.output_text.annotation.added` | yes | The type of the event, always `response.output_text.annotation.added`. | default `"response.output_text.annotation.added"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `content_index` | integer | yes | The index of the output text content that was updated. |  |
| `annotation_index` | integer | yes | The index of the annotation that was added. |  |
| `annotation` | [Annotation](#schema-annotation) \| null | yes |  |  |

<a id="schema-responsefunctioncallargumentsdeltastreamingevent"></a>

### ResponseFunctionCallArgumentsDeltaStreamingEvent

A streaming event that indicated function call arguments were incrementally added.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.function_call_arguments.delta` | yes | The type of the event, always `response.function_call_arguments.delta`. | default `"response.function_call_arguments.delta"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the tool call item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `delta` | string | yes | The arguments delta that was appended. |  |
| `obfuscation` | string |  | An obfuscation string that was added to pad the event payload. |  |

<a id="schema-responsefunctioncallargumentsdonestreamingevent"></a>

### ResponseFunctionCallArgumentsDoneStreamingEvent

A streaming event that indicated function call arguments were completed.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `response.function_call_arguments.done` | yes | The type of the event, always `response.function_call_arguments.done`. | default `"response.function_call_arguments.done"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `item_id` | string | yes | The ID of the tool call item that was updated. |  |
| `output_index` | integer | yes | The index of the output item that was updated. |  |
| `arguments` | string | yes | The final arguments string that was emitted. |  |

<a id="schema-errorpayload"></a>

### ErrorPayload

An error payload that was emitted for a streaming error event.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string | yes | The error type that was emitted. |  |
| `code` | string \| null | yes | The error code that was emitted, if any. |  |
| `message` | string | yes | The human-readable error message that was emitted. |  |
| `param` | string \| null | yes | The parameter name that was associated with the error, if any. |  |
| `headers` | object |  | The response headers that were emitted with the error, if any. |  |

<a id="schema-errorstreamingevent"></a>

### ErrorStreamingEvent

A streaming event that indicated an error was emitted.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `type` | string, one of `error` | yes | The type of the event, always `error`. | default `"error"` |
| `sequence_number` | integer | yes | The sequence number of the event that was emitted. |  |
| `error` | [ErrorPayload](#schema-errorpayload) | yes | The error payload that was emitted. |  |

<a id="schema-schema"></a>

### schema

Type: [ResponseCreatedStreamingEvent](#schema-responsecreatedstreamingevent) \| [ResponseQueuedStreamingEvent](#schema-responsequeuedstreamingevent) \| [ResponseInProgressStreamingEvent](#schema-responseinprogressstreamingevent) \| [ResponseCompletedStreamingEvent](#schema-responsecompletedstreamingevent) \| [ResponseFailedStreamingEvent](#schema-responsefailedstreamingevent) \| [ResponseIncompleteStreamingEvent](#schema-responseincompletestreamingevent) \| [ResponseOutputItemAddedStreamingEvent](#schema-responseoutputitemaddedstreamingevent) \| [ResponseOutputItemDoneStreamingEvent](#schema-responseoutputitemdonestreamingevent) \| [ResponseReasoningSummaryPartAddedStreamingEvent](#schema-responsereasoningsummarypartaddedstreamingevent) \| [ResponseReasoningSummaryPartDoneStreamingEvent](#schema-responsereasoningsummarypartdonestreamingevent) \| [ResponseContentPartAddedStreamingEvent](#schema-responsecontentpartaddedstreamingevent) \| [ResponseContentPartDoneStreamingEvent](#schema-responsecontentpartdonestreamingevent) \| [ResponseOutputTextDeltaStreamingEvent](#schema-responseoutputtextdeltastreamingevent) \| [ResponseOutputTextDoneStreamingEvent](#schema-responseoutputtextdonestreamingevent) \| [ResponseRefusalDeltaStreamingEvent](#schema-responserefusaldeltastreamingevent) \| [ResponseRefusalDoneStreamingEvent](#schema-responserefusaldonestreamingevent) \| [ResponseReasoningDeltaStreamingEvent](#schema-responsereasoningdeltastreamingevent) \| [ResponseReasoningDoneStreamingEvent](#schema-responsereasoningdonestreamingevent) \| [ResponseReasoningSummaryDeltaStreamingEvent](#schema-responsereasoningsummarydeltastreamingevent) \| [ResponseReasoningSummaryDoneStreamingEvent](#schema-responsereasoningsummarydonestreamingevent) \| [ResponseOutputTextAnnotationAddedStreamingEvent](#schema-responseoutputtextannotationaddedstreamingevent) \| [ResponseFunctionCallArgumentsDeltaStreamingEvent](#schema-responsefunctioncallargumentsdeltastreamingevent) \| [ResponseFunctionCallArgumentsDoneStreamingEvent](#schema-responsefunctioncallargumentsdonestreamingevent) \| [ErrorStreamingEvent](#schema-errorstreamingevent)

<a id="schema-fetchprogress"></a>

### FetchProgress

How far a managed seat's fetch is, in bytes, across its files and its runtime's archive.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `done_bytes` | integer | yes |  | ≥ 0 |
| `total_bytes` | integer | yes |  | ≥ 0 |

<a id="schema-accelerator"></a>

### Accelerator

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `kind` | string, one of `cuda`, `rocm`, `vulkan`, `metal` | yes | How it is reached: `cuda` (NVIDIA, through its driver), `rocm` (AMD, when ROCm's compute device `/dev/kfd` is there), `vulkan` (a discrete AMD or Intel GPU through its Vulkan driver), `metal` (Apple silicon). An AMD card with ROCm is listed as both `rocm` and `vulkan`. |  |
| `name` | string | yes |  |  |
| `memory_bytes` | integer | yes | Its own memory; with `unified`, the machine's, which it shares. | ≥ 0 |
| `unified` | boolean | yes | True when it shares the machine's memory (Apple silicon, NVIDIA GB10) rather than having its own. |  |
| `compute_capability` | string |  | An NVIDIA GPU's compute capability, as `nvidia-smi` says it: what a runtime's kernels must be built for (`RuntimeCreate.compute_capabilities`). Left out when the driver does not say, and for other kinds. | pattern `^[0-9]+\.[0-9]+$` |

<a id="schema-hardware"></a>

### Hardware

What the machine has, as the node measures it when it declares its
capabilities: the machine describing itself, so a model can be
placed where it fits. Nothing here is a control. A node that does
not measure leaves it out, and no model is placed on it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `os` | string, one of `linux`, `darwin` | yes |  |  |
| `arch` | string, one of `arm64`, `x86_64` | yes |  |  |
| `memory_bytes` | integer | yes | The machine's memory. | ≥ 1 |
| `model_memory_bytes` | integer | yes | What models may use of it: `memory_bytes` less what the machine keeps for its own system (a sixteenth, at least 4 GiB; on a machine whose GPU shares its memory, the one pool both draw on), or less when the node's operator holds some back in the capabilities file, which only lowers it. The seats the node runs hold at most this together: a seat that would take more is not started, and says so. | ≥ 0 |
| `accelerators` | array of [Accelerator](#schema-accelerator) | yes | At most 16; a machine with more declares its first 16, and its node says so in its log. | items ≤ 16 |
| `disk_free_bytes` | integer | yes | Free space under the node's data directory, where weights are kept. | ≥ 0 |

<a id="schema-localcontrols"></a>

### LocalControls

What the node's operator set on the machine. Each field only
restricts: a paused node or seat takes no new requests. A node from
before may send a local `max_in_flight`: the coordinator reads past
it, as no cap of a node's stands.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `paused` | boolean | yes |  |  |
| `paused_seats` | array of string | yes |  | items ≤ 32 |
| `reason` | string \| null |  | Why, for the admin to read. |  |

<a id="schema-slug"></a>

### Slug

Type: string

Notes: pattern `^[a-z0-9][a-z0-9-]{0,62}$`

<a id="schema-seatmodel"></a>

### SeatModel

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | A catalog model id. |  |
| `as` | string \| null |  | The engine's own name for it, when that differs, e.g. `qwen3:8b` for `qwen3-8b`. |  |

<a id="schema-seatpull"></a>

### SeatPull

How a seat pulls: on its node's heartbeat, its seats' report and its
status.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `state` | string, one of `pulling`, `waiting`, `full`, `held`, `off` | yes | `pulling`: it has a free slot and sweeps its queues. `waiting`: it has a free slot and found every queue empty, and holds a standing pull on each. `full`: every slot it may take is serving or claiming. `held`: its plan holds it (`reason`). `off`: it pulls nothing: it is not `up`, a pair's follower, or its node is not on NATS (`reason`). |  |
| `reason` | string \| null | yes | Why it is held or off; null otherwise. |  |
| `plan_version` | integer \| null | yes | The version of the plan it follows (`ConsumePlan.version`), null while it pulls on its own eligibility (no plan, or one that does not name it). |  |
| `queues` | array of string | yes | The work subjects it consumes, in the order it sweeps them; empty when it is held. | items ≤ 64 |

<a id="schema-engine"></a>

### Engine

One engine the node offers: a kind of engine with what it runs
against, an upstream and its key for one. Two upstreams of one kind
are two engines. How a key is held is local to the node and is never
declared.

Whether a seat carries `tools` is derived from its kind and its
config, not declared: an `openai-compatible` seat does; a `managed`
seat under llama-server does, and one under vLLM when its variant
names a `tool_call_parser`, which the node starts vLLM with; a
`static` seat only with its `tool_call` drill; any other never. A
request that lists `tools` is queued on the `tools` queues, which
only a seat that carries them consumes, and its claim is granted
only to such a seat.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | [Slug](#schema-slug) | yes | Unique on the node; seats name it. |  |
| `kind` | string | yes | What runs: `static`, `openai-compatible`, or `managed`: a model the coordinator placed on the node, whose weights and runtime the node fetches and verifies itself (`ManagedConfig`). Coding harnesses and agent CLIs run outside voice, as clients of its API: no engine runs them. |  |
| `description` | string |  |  |  |
| `models` | array \| null |  | The engine's own names for the models it can run, when it knows them. Null when any name may be tried. |  |
| `config_schema` | object | yes | JSON Schema of the `config` a seat on this engine takes. The coordinator checks seats against it, and a UI renders it as a form. The static engine's is `StaticConfig`, the openai-compatible engine's `OpenAICompatibleConfig`, the managed engine's `ManagedConfig`. |  |

<a id="schema-linkport"></a>

### LinkPort

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `ifname` | string | yes | Its network interface, by the name the machine gives it. | pattern `^[A-Za-z0-9._-]{1,15}$` |
| `address` | string | yes | Its address on the link, without a prefix length: IPv4, or its IPv6 link-local address (`fe80::/64`, without a scope), which a node reaches on the interface of its own end of the link. | pattern `^([0-9]{1,3}(\.[0-9]{1,3}){3}\|fe80:[0-9a-f:]{2,35})$` |
| `hca` | string |  | Its RDMA (RoCE) device, when it has one. | pattern `^[A-Za-z0-9._-]{1,64}$` |

<a id="schema-link"></a>

### Link

One peer this node is cabled to, and the ports that reach it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `peer` | [Slug](#schema-slug) | yes | The node at the other end. |  |
| `ports` | array of [LinkPort](#schema-linkport) | yes | The local ports cabled to the peer, the first the one the two meet on: a model's ranks start from its address. Every port's RDMA device carries the model's traffic (`NCCL_IB_HCA`), and the first port's interface the rest (`NCCL_SOCKET_IFNAME`, `GLOO_SOCKET_IFNAME`, `TP_SOCKET_IFNAME`, `UCX_NET_DEVICES`), as NVIDIA's guide to serving vLLM across two DGX Sparks sets them. A DGX Spark's one cabled QSFP port is two ports here, one for each PCIe half of its ConnectX-7. | items ≥ 1; items ≤ 4 |
| `gid_index` | integer |  | The RoCE GID index the ports' RDMA devices use (`NCCL_IB_GID_INDEX`), when NCCL's own choice is not the one the link's addresses are on: 3 for RoCE v2 over IPv4 on a DGX Spark's ConnectX-7, 1 for RoCE v2 over its IPv6 link-local address. A link the coordinator finds has the RoCE v2 GID that carries its first port's address. | ≥ 0; ≤ 255 |

<a id="schema-cabledport"></a>

### CabledPort

One port of the machine with an RDMA (RoCE) device and a carrier:
what the coordinator pairs nodes' links from (`Capabilities.ports`).
Read from the kernel (`/sys/class/net`, `/sys/class/infiniband`)
and its neighbour tables, never configured.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `ifname` | string | yes |  | pattern `^[A-Za-z0-9._-]{1,15}$` |
| `mac` | string | yes | Its hardware address. | pattern `^[0-9a-f]{2}(:[0-9a-f]{2}){5}$` |
| `speed_mbps` | integer | yes | Its link speed, in Mb/s, as the kernel says it (`speed`); 0 when it does not. | ≥ 0 |
| `mtu` | integer |  |  | ≥ 0 |
| `hca` | string |  | Its RDMA device. | pattern `^[A-Za-z0-9._-]{1,64}$` |
| `addresses` | array of string |  | Its addresses with their prefix lengths, as the machine has them: IPv4 and IPv6 link-local. Others are left out. | items ≤ 8 |
| `gids` | array of object |  | Its RDMA device's RoCE v2 GIDs, each by its index, and the address it carries. | items ≤ 8 |
| `gids[].index` | integer | yes |  | ≥ 0; ≤ 255 |
| `gids[].address` | string | yes | The GID as an address, an IPv4-mapped GID as its IPv4 address. |  |
| `neighbors` | array of string |  | The hardware addresses the node sees on the link: its neighbour tables' (IPv6 neighbour discovery after a ping to all nodes on the link, `ff02::1`, and ARP after a ping to the other end of a /30 or /31) and LLDP's, where the machine runs it. | items ≤ 16 |

<a id="schema-source"></a>

### Source

One source of datasets a node declares.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `name` | string | yes | Its name on the node, distinct among its sources. | pattern `^[a-z0-9][a-z0-9-]{0,62}$` |
| `kind` | string | yes | `inbox`, the one kind voice's node reads now: a directory on the node the operator copies JSONL files into; the node moves each into its store once it holds still. `git` and `s3` are reserved for kinds to come. No enum: the coordinator keeps a kind it does not know as the node declared it, so a node upgraded before its coordinator still registers. | pattern `^[a-z0-9][a-z0-9-]{0,62}$` |

<a id="schema-schemas-capabilities"></a>

### schemas-Capabilities

What the node can run, as its operator configured it on the machine.
The coordinator assigns seats only within it, and the node refuses
any seat outside it.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `engines` | array of [Engine](#schema-engine) | yes |  | items ≤ 16 |
| `max_in_flight` | integer |  | Read past: a node has no cap of its own, its capacity is its seats' `concurrency`. A node declares the most it serves at once, its slots, for a coordinator from before, which requires it; a capabilities file that still says it is read past too. | ≥ 1; deprecated |
| `hardware` | [Hardware](#schema-hardware) |  |  |  |
| `links` | array of [Link](#schema-link) |  | The direct links to other nodes its operator declared on the machine, in the node's capabilities file beside its engines (each machine's own interfaces and addresses): for each peer, the local ports cabled to it. A link declared here wins over the one the coordinator finds from `ports` for the same peer. A model is placed across two nodes only when each has a link to the other, declared or found, and their link passed its check (openapi.yaml `checkNodeLink`). | items ≤ 4 |
| `ports` | array of [CabledPort](#schema-cabledport) |  | The machine's cabled ports, as the node finds them: each network interface with an RDMA (RoCE) device and a carrier. The node looks at start and again whenever a carrier comes or goes, and reports its capabilities again when what it found changed (`reportCapabilities`). The coordinator pairs two nodes' ports by what each sees on its link (`neighbors`), and uses the link it finds as a declared one (`Link`): its first port the pair of ports that share an address family (and an IPv4 subnet), each port at the address it already has, IPv4 before IPv6 link-local, and the RoCE v2 GID that carries that address as its `gid_index`. Voice configures no host networking: a port with neither address is cabled but not addressed. | items ≤ 8 |
| `sources` | array of [Source](#schema-source) |  | Where datasets reach the node from, as its operator configured them in its capabilities file (node.yaml, "The capabilities file"): each source's name and kind, never what it holds or needs on the machine (a path, a credential), which stays there. A dataset is pinned by its sha256 alone, and a node that took a file from a source holds it in its store like any other (`reportInventory`), so the coordinator learns which nodes hold a digest from their inventories, never from here (docs/design/fine-tuning.md). Absent when it declares none, and from a node from before. | items ≤ 8 |

<a id="schema-seat"></a>

### Seat

One seat as the coordinator assigns it: an engine the node offers,
spending one account, serving some catalog models.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | [Slug](#schema-slug) | yes | Unique on the node. Its full name is `<node>/<seat>`. |  |
| `engine` | string | yes | The id of one of the node's declared engines. |  |
| `account` | string | yes | The coordinator account this seat spends. Several seats, on one node or many, may name the same account and share its limits. |  |
| `serves` | array of [SeatModel](#schema-seatmodel) | yes | The models it serves, at least one; a training seat's (`ManagedConfig.contract: training`) none, since its runs are no requests: it consumes no queue. |  |
| `data_classes` | array of string |  | Data classes this seat may carry. Defaults to `[internal]`. |  |
| `concurrency` | integer |  | Requests this seat serves at once. A placement's seat's is what its runtime is started with (TensorFold's `--parallel`, 32; llama-server's slots, as many requests of the context its placement promises as its prompt cache holds, one to four; vLLM's `--max-num-seqs`, 32; the decision server's 1), derived from its config, and the node holds it to that whatever this says. Any other seat's is what its operator set. | default `1`; ≥ 1 |
| `enabled` | boolean |  |  | default `true` |
| `config` | object |  | Engine-specific, valid against the engine's `config_schema`. |  |

<a id="schema-boardmodel"></a>

### BoardModel

A model's shape, and a change of it in progress (the design's "A
model changing shape"). The brain alone changes a model's shape:
when configuration's (one provider account, or several) differs
from the board's, it prepares the change (`next`): it makes the new
shape's consumers and sends plans in which the seats consume the new
shape's queues beside the old, and only once its keeper has read
every new queue, in a pass after the board that prepared it, does
it flip `shape`, keeping the old one as `previous`, whose queues are
consumed until the longest wait has passed and they are empty.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `model` | string | yes | A catalog model id. |  |
| `shape` | string, one of `m`, `p` | yes | `m` when the enabled seats that serve it in configuration run under one provider account, `p` when under more than one, once a change to it is flipped. The api publishes in the shape the board says, however old the board, while the board holds the model, and by configuration's rule for one it does not hold. |  |
| `provider_account` | string \| null | yes | In the `m` shape, its one provider account (today's `account`): only that account's seats consume its queues, and the api publishes there only a request that may spend it; null in the `p` shape. |  |
| `next` | null \| object | yes | The change prepared, not flipped yet; null for none. |  |
| `previous` | null \| object | yes | The shape it left, its queues still consumed until they drain; null for none. |  |

<a id="schema-queuereading"></a>

### QueueReading

One queue, as its consumer was read after the brain's last tick (its
keeper reads the queues once it has published the plans, so a board
reads them a tick late).

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `subject` | string | yes | The queue's subject, whole, under the root. |  |
| `shape` | string, one of `m`, `p`, `s` | yes | A partition's shape, or `s` for a seat's own queue. |  |
| `model` | string \| null | yes | The partition's model; null for a seat's own queue. |  |
| `provider_account` | string \| null | yes | The partition's provider account (today's `account`), in the `p` shape; null otherwise. |  |
| `data_class` | string \| null | yes | The partition's data class; null for a seat's own queue. |  |
| `need` | string \| null, one of `tools`, `any`, `null` | yes | The partition's need; null for a seat's own queue. |  |
| `depth` | integer | yes | Tickets waiting in it, its consumer's pending. | ≥ 0 |
| `oldest_age_ms` | integer \| null | yes | How long its oldest ticket has waited; null when it is empty. | ≥ 0 |
| `waiting_pulls` | integer | yes | Pulls standing on it, from seats with a free slot and nothing to take. | ≥ 0 |
| `ack_pending` | integer | yes | Tickets pulled and not yet acked. | ≥ 0 |
| `service_ms` | integer \| null | yes | Recent service time of its model, from the ledger's last minute; null with none. With `depth` over its consuming seats' free slots, the expected wait. | ≥ 0 |
| `seats` | array of string | yes | The seats consuming it, `<node>/<seat>`. |  |

<a id="schema-boardseat"></a>

### BoardSeat

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `seat` | string | yes | `<node>/<seat>`. |  |
| `hold` | string \| null | yes | Why it is held, pulling nothing; null when it consumes. |  |
| `consume` | array of string | yes | The queues' subjects it consumes, in order; empty when held. |  |
| `concurrency` | integer | yes |  | ≥ 1 |
| `in_flight` | integer | yes |  | ≥ 0 |
| `conversations_held` | integer | yes | How many conversations its runtime keeps the prompts of; 0 for a hosted upstream. | ≥ 0 |

<a id="schema-board"></a>

### Board

The brain's board as `board` holds it (`store.md`, "The board"),
written each tick in the same transaction as node liveness: each
model's shape, each queue's reading and each seat's plan. The api
reads it to choose a partition (each queue's expected wait, from its
depth, its consuming seats' free slots and its service time) and a
conversation's window (0 for a home seat held, consuming nothing, or
with its own queue full), and reads past a board older than 5 s; the
brain's `ConsumePlan` for each node is its seats' plans.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `version` | integer | yes | Milliseconds of Postgres's clock when the board was written, and always above the version before it (the stored version plus one when the clock has not passed it), so it increases with every write across a takeover and a clock step. |  |
| `at` | string (date-time) | yes |  |  |
| `models` | array of [BoardModel](#schema-boardmodel) | yes |  |  |
| `queues` | array of [QueueReading](#schema-queuereading) | yes |  |  |
| `seats` | array of [BoardSeat](#schema-boardseat) | yes |  |  |

<a id="schema-registration"></a>

### Registration

What a node presents when it registers.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `protocol` | integer, one of `3` | yes | This document's version the node speaks: 3, a node that pulls. A node of protocol 2 (voice v0.1.45 and before) is refused (`400`), naming the release it needs. |  |
| `version` | string | yes | The node software's version. |  |
| `endpoints` | array of string, one of `responses`, `decision`, `transcription`, `image` |  | The `Serve.endpoint`s the node serves, and so the tickets it can read and dispatch. A node from before sends none and is taken to know `responses` and `decision`; a list names both (every node of protocol 3 serves them; one without either is refused `400`), and the api takes them as known whatever a list says. The api queues a request of any other endpoint only while every seat that could pull its ticket is on a node that declares the endpoint, and refuses it (`503 no_eligible_seat`, naming the seat whose node predates it) otherwise. A node granted a request of an endpoint it reads but does not serve answers `failed`, saying so, and the coordinator moves on. | items ≤ 8 |
| `features` | array of string, one of `standby`, `training`, `adapters`, `training-on-demand`, `images` |  | What the node does beyond serving its endpoints, that the coordinator may ask of it only once it says so. `standby`: it keeps a managed seat whose config says `standby` fetched and ready, and does not start it (`ManagedConfig.standby`). `training`: it keeps a training seat (`ManagedConfig.contract: training`) fetched and ready on standby, starts no server for it, and runs the run its config carries (`ManagedConfig.run`); the coordinator assigns one to a node that did not say so disabled. `training-on-demand`: it takes a training placement's one seat idle, its config naming no base, with its trainer alone fetched, and given a job's base with the job's run it fetches and verifies the base and then runs the run; a node with `training` alone refuses an idle config, so the coordinator places a training placement only on a node that says `training-on-demand`, gives no run to one that last registered without it, and assigns it its seat disabled once the seat is idle (upgrade the node): a run under way there it runs to its end. `adapters`: it serves a trained recipe's variant with its LoRA adapter, taken from its own store (openapi.yaml `RecipeVariant.adapter`); a node from before reads past the adapter and would serve the base weights alone under the trained model's name, so the coordinator places a trained recipe only on a node that says `adapters`, and assigns such a seat disabled to a node that last registered without it. A node from before sends none and does none of them. `images`: it hands a request's images to an engine that reads them (a hosted seat's, vLLM's whose variant says `image_input`, or upstream TensorFold's pair's whose variant says it on a runtime that says `image_input`, its vision encoder run beside rank 0) and refuses them on any other seat; a node from before drops them and answers the text alone, so the coordinator offers a request carrying an image only to a seat whose node says `images`. The coordinator keeps the features it knows and reads past any other, so a node upgraded before its coordinator still registers. | items ≤ 8 |
| `capabilities` | [schemas-Capabilities](#schema-schemas-capabilities) | yes |  |  |
| `local` | [LocalControls](#schema-localcontrols) | yes |  |  |

<a id="schema-linkcheckjob"></a>

### LinkCheckJob

One rank of a link's check: an NCCL all-reduce between the two nodes
over their link, in the image named, with the NCCL settings the
node's own declaration of the link gives (`Link.ports`), its RDMA
devices passed to the container. Verify only: nothing is kept but
what it measured.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `peer` | [Slug](#schema-slug) | yes |  |  |
| `rank` | integer | yes |  | ≥ 0; ≤ 1 |
| `master_addr` | string | yes | Rank 0's address on the link; an IPv6 link-local address scoped to this node's own first port (`fe80::...%<ifname>`). |  |
| `master_port` | integer | yes |  | ≥ 1; ≤ 65535 |
| `link` | [Link](#schema-link) |  | This node's end of the link, as for `ClusterPart.link`. |  |
| `image` | string | yes | The image it runs in, by digest (`<image>@sha256:...`), the runtime a model across the link would run in. |  |

<a id="schema-assignment"></a>

### Assignment

Everything the coordinator wants the node to run. The whole state each time, never a diff.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `version` | integer | yes | Increases with every change. The node applies the newest it has. |  |
| `max_in_flight` | integer | yes | The sum of its seats' `concurrency` (at least 1), for a node from before, which reads it as its cap. A node now reads past it: it has no cap of its own. | ≥ 1; deprecated |
| `seats` | array of [Seat](#schema-seat) | yes | A seat the node is running and this list leaves out is stopped once its in-flight requests finish. | items ≤ 16 |
| `link_checks` | array of [LinkCheckJob](#schema-linkcheckjob) |  | The link checks the node is to run, one rank of each. A node runs each once and reports it; a check it has reported, or one thirty minutes old, is left out. | items ≤ 4 |
| `adopt` | array of string |  | The digests of inbox files the node is to take into its store (`Inventory.inbox`): of the files its inboxes last reported, each one a dataset is pinned to at that size and its store does not hold (`blobs`), by sha256, at most 64. The list changes only with the assignment's version: the coordinator moves the version on and sends the assignment again whenever the list it should name differs from the one it last sent (a dataset made or removed, a report of the node's). For each, a file in an inbox the node last hashed to it is copied into the store, never moved (a paused writer may hold it open), the copy hashed and kept as `blobs/<sha256>` only when it matches; a copy that does not is dropped and the file hashed afresh, reported by its new digest. A digest the store holds already is taken as held. The node never removes the file from its inbox: its sender does. A digest no inbox file has is passed over. Absent when it names none; a node from before reads past it. | items ≤ 64 |

<a id="schema-registered"></a>

### Registered

The coordinator's answer to a registration.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `protocol` | integer, one of `3` | yes | The protocol the node registered under, its own. |  |
| `heartbeat_interval_ms` | integer | yes |  | ≥ 1000 |
| `nats` | object | yes |  |  |
| `nats.url` | string | yes | Where NATS is, from the node's side of the private network. |  |
| `nats.subject` | string | yes | The node's own subject prefix. |  |
| `nats.user` | string |  | Grafted into a DNA habitat, the nodes' account on its broker, which may subscribe on `heart.<id>.node.>` and publish on `heart.<id>.reply.>` and `heart.<id>._INBOX.>`; absent standalone. |  |
| `nats.password` | string |  | That account's password, present with `user` alone; the answer is sent `Cache-Control: no-store`. |  |
| `assignment` | [Assignment](#schema-assignment) | yes |  |  |

<a id="schema-seatload"></a>

### SeatLoad

A managed seat's last load, as its node measured it: from the moment
its runner started the seat's server to the moment the server
answered its first checks and the seat went `up`, by the node's
monotonic clock. Fetching the seat's files, and readying its
inputs, come before and are not part of it. A server that ended
before `up` loaded nothing and reports none; a pair's follower,
`up` while its server runs, reports none (its leader's load is the
model's), nor does a seat whose config does not name its model,
variant id and runtime id. A load that is not whole is read past
by the coordinator, which takes the rest of the report as ever: it
never refuses a report for its load. The node reports a seat's last load on every report of
its state, heartbeat and seats' report alike, until a newer one
replaces it, so one the coordinator did not take is sent again; the
coordinator records each `id` once (store.md, `seat_load`). Left
out until the seat's server first went up since the node started.
A load is kept apart from the word that carried it: one measured of
a server the seat's assignment has since moved past is reported all
the same, and of two, the one whose server started last.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | integer | yes | The load's id, unique among the node's loads of the seat: when the node started the server, by its wall clock, in microseconds since the epoch. It needs nothing kept on disk, survives the node's restarts, and is an integer every JSON reader holds exactly. | ≥ 1 |
| `model` | string | yes | The catalog model the server was started with (its config's `model`). | length ≥ 1 |
| `variant` | string | yes | The recipe variant it loaded (its config's `variant.id`). | length ≥ 1 |
| `runtime` | string | yes | The runtime it ran under (its config's `runtime.id`). | length ≥ 1 |
| `load_ms` | integer | yes | Milliseconds from the server's start to the seat's `up`. | ≥ 0 |

<a id="schema-seatstate"></a>

### SeatState

One assigned seat's state on the node.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `status` | string, one of `starting`, `fetching`, `standby`, `up`, `down`, `disabled`, `paused`, `refused` | yes | `fetching`: a managed seat whose weights or runtime the node is fetching and verifying; `progress` says how far. `standby`: a managed seat whose config says `standby` (`ManagedConfig.standby`), fetched, verified and ready, its server not started; it serves nothing and consumes no queue until an assignment takes it off standby; `standby` is said only when the inputs of the config the seat is assigned are verified (`verified`). `up`: a server of this seat serves the model and the seat takes its requests; during a re-place (an assignment that names other inputs, the same models served and nothing else the coordinator admits or discovers by: the model, the contract, whether it carries tools, how it plays reasoning back, its part across two nodes, its runtime's server, cache and context; lib/work `admits_alike`) it is the previous variant's server, serving while the new inputs are fetched, until the new server replaces it. A seat re-placed with any of those changed is not `up` until its own server is, so the coordinator never admits by a seat the running server is not. Whether a fetch is complete is `verified`'s to say, never `up`'s. `starting`, for a managed seat: its node is readying the inputs its variant's prepare step makes (`reason` says the step and how far), its server is loading the model or starting again after it ended (`reason` says why and which attempt), or, for the leader of a model across two nodes, it waits for its follower to join. `down`: the engine cannot serve, e.g. a managed seat's file did not verify, or its server keeps ending (it is still started again every few minutes). `paused`: a local control holds it. `refused`: the seat is outside the node's capabilities, e.g. an engine it does not offer or a config its engine rejects; `reason` says which. |  |
| `reason` | string \| null |  |  |  |
| `progress` | [FetchProgress](#schema-fetchprogress) |  |  |  |
| `context` | integer |  | A managed seat's server, once it answers: the context, in tokens, it took (llama-server's `n_ctx`, vLLM's `max_model_len`). Left out until it says. | ≥ 1 |
| `in_flight` | integer | yes |  | ≥ 0 |
| `pull` | [SeatPull](#schema-seatpull) |  |  |  |
| `conversations` | array of string |  | The conversations the seat's engine holds, as far as its node knows: the `conversation` of each ticket it was granted, the newest first, at most as many as its runtime holds (llama-server its slots, TensorFold 80, vLLM 32 as a floor, a hosted seat none). The api corrects where it records each conversation by it (`seat_conversation`, store.md): this seat's rows older than the heartbeat, but for those listed, go. | items ≤ 128 |
| `prefill_rate` | integer |  | How fast the seat's engine reads a prompt: input not cached read a second, as its node measures it from the requests the seat served (each one's input less what its engine's prompt cache held, over its time from the request to its first output; one with less than 256 such tokens is not counted), averaged over the recent ones. The api sets a conversation's window on this seat from it: half the estimated miss, `size / prefill_rate`, at most 10 s and half the time left. Left out until the node has measured one. | ≥ 1 |
| `load` | [SeatLoad](#schema-seatload) |  |  |  |
| `verified` | string |  | A managed seat's inputs the node has fetched and verified, all of them (the variant's files and file sets, the runtime's archive or image, what is readied from them), as one key: the hex sha256 of the config's serving identity, a line for each of its `runtime`, `variant`, `model`, `contract`, `context_length`, `cache_tokens`, `reserved_bytes` and `cluster` (without its `rank_secret`), `<field>=` and the field's JSON as the assignment carries it, trimmed (lib/work `inputs_key`; `standby`, the placement and any other field are no part of it). The coordinator computes the same of the config it assigned to know whether those inputs are on the node, and uses this, never the seat's `status`, to judge a fetch complete: a seat `up` on a server of other inputs while its own are fetched is no fetch done. The node sets it once its fetch of a config is done and takes it back when a fetch of the same inputs finds bytes missing or fails; a server running says nothing of it. A seat is `standby` only on the inputs this names; it may be `up` on a server of others (a re-place, the previous variant's server serving while the new is fetched), and this then names the previous inputs until the new are verified. Left out while none are verified, and by a node from before the field: the coordinator reads none as nothing verified. | pattern `^[0-9a-f]{64}$` |

<a id="schema-heartbeat"></a>

### Heartbeat

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `in_flight` | integer | yes | Requests in flight across the node. | ≥ 0 |
| `seats` | array of [SeatState](#schema-seatstate) | yes |  | items ≤ 16 |
| `assignment_version` | integer |  | The assignment version the node has applied. Core NATS delivers an `assign` at most once; a coordinator that sees this behind the node's current version publishes the assignment again. The coordinator takes a heartbeat's seat states with it, and only when it is not older than the version it holds; a heartbeat that leaves it out (a node that has applied none yet) is taken for its liveness and load, and for states that take a seat no nearer serving, but never makes a seat `up` or `standby`: a seat is made ready only by a report of the assignment applied. The node sends it once it has applied one. | ≥ 0 |

<a id="schema-seatstates"></a>

### SeatStates

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `assignment_version` | integer | yes | The assignment these states answer. |  |
| `seats` | array of [SeatState](#schema-seatstate) | yes |  | items ≤ 16 |

<a id="schema-runline"></a>

### RunLine

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `line` | integer | yes |  | ≥ 0 |
| `event` | object | yes | The trainer's event as it wrote it: `validated`, `resumed`, `step` (its loss and trained tokens; a `dpo` step its `rewards` too), `eval`, `checkpoint`, `done` or `failed`. |  |
| `event.type` | string | yes |  |  |

<a id="schema-runvalidation"></a>

### RunValidation

The training file as the `validate` stage counted it (the trainer's
`validation.json`): its examples (lines), the sequences trained (a
`dpo` pair is one), and their tokens, a `dpo` pair's its prompt's
once and each output's.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `examples` | integer | yes |  | ≥ 1 |
| `sequences` | integer |  |  |  |
| `tokens` | integer | yes |  | ≥ 1 |
| `truncated` | integer |  |  |  |

<a id="schema-runreport"></a>

### RunReport

How a run is going (`PUT /node/v1/runs/{id}`): the seat that runs
it, its stage, its state, the trainer's progress lines the
coordinator does not hold yet, and what the stage made of it.
`validated` (stage `validate` done): `validation`, the training
file's count; `done` (stage `train` done): `adapter`, its files in
the node's store; `failed`: `error` and the trainer's `exit_code`
(2 its config refused, 3 the dataset refused, 4 the base refused,
1 training failed; runtimes/README.md, `unsloth`). `running`:
progress alone. A stage's end is sent only with the page of lines
that reaches the run's last (`line_count`): the pages before it go
as `running`, each once the one before was taken, and the
coordinator holds an end whose lines stop short (`RunAck.next_line`)
until the rest arrive, so no line is left behind the end.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `seat` | string | yes |  |  |
| `stage` | string, one of `validate`, `train` | yes |  |  |
| `state` | string, one of `running`, `validated`, `done`, `failed` | yes |  |  |
| `lines` | array of [RunLine](#schema-runline) |  | The trainer's progress lines (its `progress.jsonl`), in order, from the first the coordinator does not hold (`RunAck.next_line`); each counted from 0, the run's first. A line sent again is taken once. | items ≤ 200 |
| `line_count` | integer |  | With a state that ends the stage: how many lines the run's progress holds, one past the last's number (0 for none). The coordinator ends the stage only once it holds every one of them. | ≥ 0 |
| `validation` | [RunValidation](#schema-runvalidation) |  |  |  |
| `adapter` | array of object |  | The adapter's two files, as PEFT writes them, each as its node's store holds it. | items ≥ 2; items ≤ 2 |
| `adapter[].path` | string, one of `adapter_model.safetensors`, `adapter_config.json` | yes |  |  |
| `adapter[].bytes` | integer | yes |  | ≥ 1 |
| `adapter[].sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |
| `error` | string |  |  |  |
| `exit_code` | integer |  |  |  |

<a id="schema-runack"></a>

### RunAck

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `held` | boolean | yes | Whether the coordinator still holds the run as this seat's. A run it does not (its job cancelled, or ended) is let go: its trainer stopped, its directory removed when it leaves the assignment. |  |
| `next_line` | integer | yes | The progress line the coordinator expects next. |  |

<a id="schema-inventoryblob"></a>

### InventoryBlob

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `sha256` | string | yes |  | pattern `^[0-9a-f]{64}$` |
| `bytes` | integer | yes |  | ≥ 0 |

<a id="schema-inventoryprepared"></a>

### InventoryPrepared

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `key` | string | yes | The folder's name, the key of the inputs it holds (lib/work `prepared_key`). | pattern `^[0-9a-f]{32}$` |
| `bytes` | integer | yes |  | ≥ 0 |
| `model` | string |  | The catalog model of the seat it was made for, or last read by. | length ≥ 1; length ≤ 128 |
| `variant` | string |  | That seat's variant. | length ≥ 1; length ≤ 128 |
| `placement` | string |  | That seat's placement. | length ≥ 1; length ≤ 128 |
| `rank` | integer |  | The rank it was made for, in a model split across nodes. | ≥ 0 |

<a id="schema-inventory"></a>

### Inventory

The files the node's store holds whole (its data directory's
`blobs/<sha256>`, each kept only once it verified): what it has on
disk of the models it was placed, and the runtimes' archives. A
file being fetched is not one of them until it verified. At most
4096, about 300 KiB; a node that holds more reports the first 4096
by sha256, and says so in its log.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `blobs` | array of [InventoryBlob](#schema-inventoryblob) | yes | Sorted by `sha256`, each file once. | items ≤ 4096 |
| `inbox` | array of [InventoryBlob](#schema-inventoryblob) |  | The files the node's inbox sources hold (`Capabilities.sources`), each hashed once it stayed the same (inode, device, size, mtime, ctime) from one look at it to the next, and left where it is: sorted by `sha256`, each digest once, each at least a byte. A node considers at most 512 inbox files, all its sources together, so every one it hashed fits here. Holding still does not make a file whole (a plain scp that paused holds still too), so a file listed here is a candidate, never a dataset: the node takes one into its store only once the coordinator names its digest (`Assignment.adopt`), and it is one of `blobs` from then on. A file that changes is listed by its new digest once it holds still again. Absent from a node from before, and when its inboxes hold nothing; a coordinator from before refuses it, and the node then reports `blobs` alone. | items ≤ 512 |
| `disk` | object |  | The node's data directory's disk as a whole (`df`): its size, and what is free of it. Looked at again every minute or so and told when it changed, so the coordinator can say what of the disk is voice's, model by model. Absent from a node from before; a coordinator from before refuses it (and `prepared`), and the node then reports without them until it registers again. |  |
| `disk.total_bytes` | integer | yes |  | ≥ 1 |
| `disk.free_bytes` | integer | yes | No more than `total_bytes`; to the whole GiB, so a few kilobytes' change is not told again. | ≥ 0 |
| `prepared` | array of [InventoryPrepared](#schema-inventoryprepared) |  | Each folder of inputs a prepare step made and kept under the data directory (`prepared/<key>`), its size and the seat it was made for, by key, each once, at most 64. Kept until removed by hand, like the store's files, so a seat placed again with the same reuses it. A folder kept before nodes said whose it was has only its key and size. | items ≤ 64 |

<a id="schema-quotareport"></a>

### QuotaReport

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `seat` | string | yes |  |  |
| `windows` | array of [QuotaWindow](#schema-quotawindow) | yes |  | items ≤ 16 |

<a id="schema-linkcheckresult"></a>

### LinkCheckResult

What a node's rank of a link check measured.

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `id` | string | yes |  |  |
| `ok` | boolean | yes | True when the all-reduce ran and its result was right. |  |
| `bus_bytes_per_second` | integer |  | The all-reduce's bus bandwidth, as nccl-tests counts it, for the largest size it ran. | ≥ 0 |
| `reason` | string |  | Why it failed, or what it ran. |  |
| `iommu` | array of object |  | The IOMMU domain each of the link's RDMA devices is in, as the machine says it (`/sys/bus/pci/devices/<bdf>/iommu_group/type`), left out for a device in none. An all-reduce under 10 GB/s with a device behind a translating IOMMU is told so: a diagnosis only, as voice never changes how a machine boots. | items ≤ 4 |
| `iommu[].hca` | string | yes |  |  |
| `iommu[].domain` | string | yes | `identity` is passthrough; `DMA` and `DMA-FQ` translate every access the device makes. |  |

<a id="schema-draining"></a>

### Draining

Type: object

| Field | Type | Required | Description | Notes |
|---|---|---|---|---|
| `reason` | string |  |  |  |
