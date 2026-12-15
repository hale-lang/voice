# Dynamic placement

Implementation status: built, every slice merged: this design
[#294](https://github.com/hale-lang/voice/pull/294); load times
[#296](https://github.com/hale-lang/voice/pull/296) (migration 54); standby
seats and the `standby` feature
[#297](https://github.com/hale-lang/voice/pull/297) (migration 55); the
dynamic placement, one placement per model on a node and the seats'
`verified` inputs [#298](https://github.com/hale-lang/voice/pull/298)
(migration 56); interest and `503 model_not_loaded`
[#299](https://github.com/hale-lang/voice/pull/299) (migration 57); the
scheduler and its token [#300](https://github.com/hale-lang/voice/pull/300)
(migration 58); the UI's schedule
[#311](https://github.com/hale-lang/voice/pull/311); the brain issuing its
own scheduler token, so an install or an upgrade needs no step for
dynamic placements to run (this change; "Its credential"). Notes marked
"As built" say where what shipped differs from what follows.

Proposed, 2026-12-11. Decided with the operator the same day. wand's side
(a caller that waits on `Retry-After` and says so on its turn) is built,
and nothing on the habitat's side is needed.

A **dynamic placement** is a placement the operator makes, like any other,
that hands a node to voice's scheduler: it names the node and the catalog
models the scheduler may run there, and the scheduler decides which of them
runs, and when, from what callers ask for. A request for one of those
models while another runs is not refused outright: voice records the
caller's **interest** and answers `503` with a `Retry-After` the caller
waits on. When the scheduler next decides, the model most asked for is
started and holds the node for a fixed **tenure**; then the next is chosen.

This replaces the sketch in queue-routing.md, "Phase 2: loading and
unloading by demand": the operator delegates a node explicitly rather than
the brain loading any model anywhere, and demand is the interest callers
leave, not inferred from refusals.

## What the operator decided

- **A dynamic placement is a placement.** The operator makes it on the
  admin plane or in the UI, as a placement today; it names a node, the
  models the scheduler may run on it, the provider account its seats
  spend, and a tenure. Nothing outside voice's control plane changes
  (hale-lang/hale#2381 and #2382, filed for a habitat-side node mode, are
  not needed).
- **Downloads are the placement's, never the scheduler's.** Making a
  dynamic placement fetches every one of its models' weights to the node,
  as making a placement does today. The scheduler only starts and stops
  servers on weights already there.
- **Interest is recorded by every endpoint that calls a model**
  (`/v1/responses`, `/v1/chat/completions`, `/v1/images/generations`,
  `/v1/audio/transcriptions`), when it would answer `503` for want of a
  seat. There is no cap on interests: a key's request limits already bound
  how fast it can ask.
- **A tenure, not a drain.** A model the scheduler starts holds the node
  for the placement's tenure (default 1 h). Starting it clears its open
  interest. When the tenure ends the scheduler chooses again; a model that
  is set aside is stopped as a placement is removed today, and a caller
  still working simply asks again, is refused, and leaves interest for the
  next choice. With nothing else asked for, the scheduler may keep the
  model it has. A tenure is never cut short: interest that comes during
  one changes only the next choice.
- **`Retry-After` is the tenure over four, at least 5 minutes** (15 min for
  the default hour).
- **Never in git.** Interests and the scheduler's decisions live in
  Postgres only. Each decision is told on the admin event stream as every
  placement change is.
- **One node first.** A dynamic placement spans one node; a model split
  across two nodes (a pair) is the next step after this.

## The pieces

### The dynamic placement

`PlacementCreate` gains `kind`: `pinned` (today's, the default) or
`dynamic`. A dynamic one names `models` (catalog models, each local and
made from a recipe), `nodes` (one), `account` and `tenure` (seconds, 15 min
to 24 h, default 3600) in place of `model`.

At creation each model is fitted to the node as a placement's model is
(`fit_recipe`, the same variant and runtime choice, `variant`/`runtime`
per model when the operator names them), and refused if any does not fit.
The node's memory it holds is the **largest** of its models' footprints,
since one runs at a time: a pinned placement made after it cannot take
that memory, and it cannot be made where that memory is not free.

As built (#298): `models` takes 1 to 8 entries, each `{model, variant?,
runtime?}`, and `nodes` exactly one. A node serves a model through one
live placement only (`placement_claim`, migration 56): a pinned placement
of a model a dynamic one lists on that node is refused, and so is the
reverse. A third kind, `training`, came after
([fine-tuning.md](./fine-tuning.md), #307).

Disk is checked for all of them together, since every model is fetched:
the distinct files the node does not hold yet, across every model's
variant, must fit the node's free disk less what downloads already under
way on it will take. Two uncached 60 GB models on a node with 100 GB free
are refused, though each would pass alone.

Each model gets a seat, as a placement's model does, whose config says
`standby: true` (protocol.yaml `ManagedConfig`). The placement's body keeps
which model is **active**, since when, and the decision that made it so.

### Standby seats on the node

A managed seat whose config says `standby` is fetched, verified and
prepared as any managed seat, and then not started: its status is
`standby` (a new `SeatState.status`), and it consumes no queue. When the
scheduler activates it the api sets `standby: false` on that one seat and
`true` on the one it replaces, in one assignment; the node stops the old
server and starts the new one as it does for any seat change. A node from
before `standby` would start every seat: the api assigns a dynamic
placement only to a node that registered it knows standby
(`Registration`, as endpoints are registered).

As built (#297, #298): a node registers `features: ["standby"]`; a
standby seat for a node that has not is refused `409`, naming the node,
and a node that re-registers from an older release is sent its standby
seats disabled, with a problem on the seat saying why. Flipping `standby`
never fetches again: it is not part of the seat's serving identity. A
seat's `verified` (`SeatState.verified`, migration 56) says which inputs
the node has fetched and verified, whatever its status.

### Interest

Recorded in `admit` (`api/inference.hl`), at the refusal for want of a
seat, when a dynamic placement lists the model, that model is not the
active one (or is, but its seat is not up yet), **and the placement's
seat for it would admit this request once running**: the same account,
data-class and endpoint (contract) rules `admit` applies to a seat
(`eligible`), applied to the prospective seat. A key whose project may
not spend the placement's account, or a data class the seat would not
carry, gets today's refusal, not a promise of a wait that ends in it.
Explicit interest (`POST /v1/open-interest`) is held to the same rule.
Then:

- **the placements that would serve it**: the row keeps the ids of the
  dynamic placements whose prospective seat passed that rule for this
  request (its account, its data class, its endpoint), so a request that
  named account A is never counted, or consumed, by a placement that
  spends B;
- **one row per key, model and that set**: a key asking again for the same
  model under the same constraints renews its interest instead of adding
  one; the same key asking for the model on A and then on B, both
  waiting, holds two rows, each answered only by its own placements;
- the row keeps the model, the project, the key, the caller's `metadata`
  untouched (wand names its run, task, step, agent, role and turn), when it
  was first asked, and `lease_until`, now plus twice the `Retry-After`, so
  a caller retrying on schedule keeps it live; no read counts a lapsed
  one, and the brain, the one singleton, deletes them once a minute in its
  tick;
- the answer is `503 model_not_loaded` with `Retry-After`, and in the
  standard error body the interest's id and the estimate (below), so a
  caller that reads the body can show it: `error.voice` is
  `{"interest": "oi_...", "retry_after": 900, "estimate":
  "2026-12-11T10:20:00Z"}` (openapi.yaml `ErrorResponse`).

A request for a model no dynamic placement lists is answered as today
(`503 no_eligible_seat`, no `Retry-After`): no wait would bring it.

**Endpoints**, on the caller plane under the key, for what the implicit
path cannot say:

- `POST /v1/open-interest`: interest ahead of need ("I will need X in ten
  minutes"): `model`, `weight` (1 to 10, default 1), `metadata`, and the
  `voice` object a request to the model would carry (`account`,
  `data_class`), defaulting as a request's do, from which its placements
  are judged as an implicit interest's are. Answers the interest, its
  placements, its estimate and `check_after`; a model no dynamic placement
  lists for such a request is `409 conflict` (the model is there and the
  request well made; no wait would bring it).
- `GET /v1/open-interest`: the key's live interests; and
  `GET /admin/v1/open-interest`: every live interest and each dynamic
  placement's schedule, for the policy page.
- `PUT /v1/open-interest/{id}` renews the lease; `DELETE` withdraws it.

As built (#299): the `Retry-After` with several compatible placements is
the least of theirs, and the estimate the earliest. `GET
/v1/open-interest` is paged (`limit`, `cursor`); `PUT` and `DELETE` are
the owning key's alone.

### The scheduler

The brain, the one singleton voice has (its advisory lock), decides, and
drives the change through the api's admin plane as any client does: the
api stays the one front and the one writer of placements, seats and what
nodes are told. Each tick the brain checks each dynamic placement and
decides when:

- its active model's tenure has ended, or
- it has no active model and some interest is live (checked at most every
  30 s, so an idle node is started within half a minute of the first
  interest).

Interest during a tenure never switches the model: the tenure's end is a
prerequisite of every switch, and what came during it only decides what
runs next.

As built (#300, brain/schedule.hl): each tick the working brain reads
every dynamic placement in one query (store `DYNAMIC_PLACEMENTS`), and,
for each placement due and not inside its tenure, its models' summed
live interest (`PLACEMENT_SCORES`). A placement is decided at most once
every 30 s, the brain makes at most one call a tick, and each tick's scan
starts past the placement it last called for, so one that keeps failing
holds back none after it. The brain schedules only when started with
`--api` and with the token in its vault; until then it says so in its
log.

**The choice**: among the placement's models, the one with the most weight
of live interest **that names this placement**, each interest counting its
`weight` times one plus the minutes it has waited, so an old request is
not starved by a busy newer model (as built, in whole numbers: `weight ×
(60 + seconds waited)`, lib/work). An interest that names several
placements counts for each; the first to start its model consumes it.
On a tie the active model stays, when it is one of those tied, so equal
demand never unloads what runs; else the first of the placement's models
is chosen. With no live interest for any other model, the active model
keeps the node for another tenure, or, with none for it either, is left
as it is (not stopped: nothing wants the memory).

It reads what it decides from as it reads the fleet today, from Postgres
(the live interests, the seats and their states, the load times, and the
placement with its **revision**, a number every change to the placement
raises). It acts by calling `POST /admin/v1/placements/{id}/schedule`
with the model to run, the revision it decided on, and when it read
what it decided from (as built: `asked_through`, the highest `seq` of the
interests in that model it read; each interest takes the next `seq` when
recorded, a renewal keeps its own, migration 58). The api takes it as
any placement change: it
checks the placement is dynamic and the model one of its own, and then,
in one Postgres transaction, compares the revision (a stale one is
refused `409`), claims every interest still live that names this
placement and model and was recorded through the last the scheduler read
(however many: demand one start answers is left to no other placement,
and none recorded since is taken in place of what it read),
and, for a start or switch made for
demand, commits only if it claimed at least one (none left, withdrawn or
consumed by another placement meanwhile: refused `409`, the revision and
the tenure untouched, and the brain chooses again); then it sets the new
model's seat out of standby and the old
one's back into it, deletes the interests it claimed, records the active
model and why in the placement's body, raises the revision, writes the
change and bumps the node's assignment; then it tells the node. The
comparison is in the transaction, not the api's in-process gate, so it
holds across api instances, and a brain that retries after a lost answer
gets `409` for a decision already applied. On a `409` the brain decides
again at its next tick.

**Its credential.** The brain calls with a scheduler token, which the api
accepts on that endpoint alone, so a leaked one can only reorder dynamic
placements. The brain keeps it as it keeps its database password, in the
vault, handed to the HTTP client and never read by the brain's own code
(lib/law `brain_holds_no_secret`, which allows a secret inside a driver).
The api issues it as it issues a node's enrollment token, and the
operator can rotate it.

As built: the one call is lib/scheduler_client's, which reads the token
from the vault and reveals it there alone, into the request's header, as
pond's Postgres driver reveals its password; the law names the library
among its `drivers` (approved by the operator, 2026-12-11;
docs/constitution.md), since a sealed `BodyReader { bearer }` counts as
the brain's own code. The token is `vs-...`, kept as its digest (migration
58); `POST /admin/v1/scheduler/token` answers a new one once, and
`voice-api scheduler-token` writes one into the vault directory the brain
reads (compose's `scheduler-vault`). Grafted, the habitat draws it
(`[dna.secrets.scheduler-token]`) into the vault it hands the api and the
brain, and the api issues none. Every change the scheduler makes is
written under the principal `scheduler`.

The scheduler token is good on the schedule row alone: elsewhere on the
admin plane it is refused `403`, and on the admin event stream, the
board and the caller plane `401`. The operator token is refused `403` on
the schedule row. Running `voice-api scheduler-token` again rotates the
token, as `POST /admin/v1/scheduler/token` does.

As built, later: the token issued by hand was a step no install or
upgrade took, so on a real install the vault stayed empty and dynamic
placements never ran, the brain saying so in its log. Voice is off the
shelf, so standalone the brain now issues its own while the vault holds
none: lib/scheduler_client mints it, keeps its digest in
`scheduler_token` in place of the one in force, as the api keeps one it
issues, with its change under the principal `scheduler`, and holds the
token in memory alone, in a sealed locus. It writes only from the
brain's own session and only while that session holds the brain's lock,
in the one statement, so a standby or a brain that lost the lock issues
none and never revokes the working brain's. It issues one at the first
pass of each term (a restart, or a takeover, revokes the one before),
and another when the api refuses its own (`401`, at most one a minute).
A token in the vault, the habitat's grafted or one `voice-api
scheduler-token` wrote standalone, is presented in place of it, and the
brain issues none while it is there; the entry is read at each pass, so
one filled while the brain runs is taken from its next pass. Grafted, the
habitat's token alone authenticates the scheduler and the brain never
issues one; a habitat that grafted voice before the secret was declared
draws it from hale #2465 (hale v0.45.x), on the organism's upgrade.
`voice-api scheduler-token` and the brain's own issue take one Postgres
advisory lock, and the brain reads the vault again under it, so the
brain never issues over a token the command kept and has not published.
No migration: the row and the digest are migration 58's.

### Load times and the estimate

Each node measures each load of a seat's server: from its runner starting
the server (a new seat's, or one leaving `standby`) to the seat's `up`, on
its own clock, and reports it with the seat's state (protocol.yaml
`SeatLoad`); the api records it once, per node, model variant and runtime
(a variant's id is its recipe's own, so the model is part of the key), in
`seat_load` (migration 54). Its fetch is not part of it. As built (#296):
the report is `SeatState.load {id, model, variant, runtime, load_ms}`,
the `id` being when the server was started, and the measured time is the
median of the last five loads. A
caller's estimate is when the model would be up: the end of the active
model's tenure (or now, if the node is idle or keeping a model nobody
wants), plus its median measured load time on that node, or, never
measured, its weights read at 1 GB/s. The estimate is advice; the
`Retry-After` is what a caller waits.

### The UI

The Placements screen's form gains the dynamic kind: the node, the models
(several), the account and the tenure. A dynamic placement's inspector
shows the active model, its tenure left, the interest queue and the next
choice as the scheduler would make it now, from
`GET /admin/v1/open-interest`. One policy page, not two.

## Not in this

- **Pairs.** A dynamic placement over two nodes (TP2 on two Sparks) is the
  next step; nothing here assumes one node beyond the check at creation.
- **Spare memory.** Riding on whatever pinned placements leave, and a node
  wholly the scheduler's with several models at once, are later presets of
  the same object (a node's free memory as the budget, a knapsack over
  it); one active model per dynamic placement first.
- **A "model ready" event.** Polling on `Retry-After` is the contract.

## Slices

All merged (the status above). Each a pull request, in order, each with its part of the contract
(openapi.yaml, protocol.yaml, store.md) beside its code:

1. This design and DIRECTION.md.
2. Load times: `seat_load`, written as seats come up; shown on a seat.
3. Standby seats on the node (`ManagedConfig.standby`,
   `SeatState.status: standby`), and the registration that says so.
4. The dynamic placement on the api: kind, fit, the memory it holds, its
   seats in standby; the UI form.
5. Interest: the table, `admit`'s refusal, the sweeper, the endpoints.
6. The scheduler in the brain, the schedule endpoint and its credential
   on the api, the events.
7. The UI's queue and schedule on the dynamic placement.

## Open questions

1. **The interest's weight on the implicit path.** *Recommend 1*; a caller
   that wants more says so with `POST /v1/open-interest`. As built: 1.
2. **A project's share.** Should one project's interests be capped at a
   share of the score, so one busy project cannot hold a node? *Recommend
   not first*: one node, one tenure at a time, and the age weighting
   already move the choice on; add it when a second tenant shares a node.
   As built: no cap.
