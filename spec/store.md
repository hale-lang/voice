# The store

Postgres holds everything durable, and the api and the brain both read and
write it, so its tables and the transactions over them are a contract
between them. This document is that contract: the state laws docs/internals.md
states in prose, written as SQL. The migrations in the shared store seed
are its executable form and must match it.

What is *not* here: prompts and responses (never stored), and anything a
node keeps locally. The brain's board is here (migration 47); NATS
carries each node's part of it, its plan (`protocol.yaml` `ConsumePlan`).

Postgres 14 or newer: the brain's session relies on
`idle_session_timeout` to end when a brain stops (Reclaim, The board),
and the brain refuses an older server.

Conventions: ids are the API's slugs and opaque strings (`text`); money is
integer micros; times are `timestamptz`; JSON the API defines is stored as
`jsonb` in the API's own shape, so a row reads back as the resource.

## Configuration

Written only by the admin plane, each write one transaction that also
appends to `change`.

```sql
create table catalog_model (
  id                text primary key,
  owned_by          text not null default 'local',
  kind              text not null check (kind in ('local', 'hosted')),
  context_length    integer,
  max_output_tokens integer,
  price             jsonb,             -- ModelPrice, or null for free
  created_at        timestamptz not null default now(),
  removed_at        timestamptz
);

create table account (
  id          text primary key,
  name        text not null,
  provider    text,
  billing     text not null check (billing in ('subscription', 'metered', 'none')),
  status      text not null default 'active' check (status in ('active', 'archived')),
  created_at  timestamptz not null default now(),
  archived_at timestamptz
);

create table project (
  id           text primary key,
  name         text not null,
  status       text not null default 'active' check (status in ('active', 'archived')),
  owners       text[] not null,
  data_classes text[] not null default '{internal}',
  models       text[],                 -- null: the whole catalog
  accounts     text[],                 -- null: any
  position     text,
  created_at   timestamptz not null default now(),
  archived_at  timestamptz
);

create table budget (
  project          text primary key references project,
  allowance_micros bigint not null check (allowance_micros >= 0),
  currency         text not null default 'USD',
  period           text not null check (period in ('day', 'week', 'month', 'none')),
  period_anchor    timestamptz not null
);

-- One rate limit. Exactly one of project, key, model_id, account is set,
-- matching scope.
create table "limit" (
  id             bigserial primary key,
  scope          text not null check (scope in ('project', 'key', 'model', 'account')),
  project        text references project,
  key            text,
  model_id       text,
  account        text references account,
  window_seconds integer not null check (window_seconds >= 1),
  requests       integer,
  input_tokens   bigint,
  output_tokens  bigint,
  concurrent     integer
);

create table api_key (
  id            text primary key,
  project       text not null references project,
  name          text not null,
  prefix        text not null,
  secret_digest bytea not null,        -- the secret is never stored
  models        text[],
  accounts      text[],
  status        text not null default 'active' check (status in ('active', 'revoked', 'expired')),
  created_at    timestamptz not null default now(),
  created_by    text,
  expires_at    timestamptz,
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
alter table "limit" add foreign key (key) references api_key;

create table node (
  id                 text primary key,
  name               text,
  token_digest       bytea not null,   -- the enrollment token is never stored
  max_in_flight      integer check (max_in_flight >= 1),  -- the coordinator's cap, or null
  status             text not null default 'pending' check (status in ('pending', 'up', 'down', 'revoked')),
  assignment_version integer not null default 0,          -- bumped by any change to the node or its seats
  created_at         timestamptz not null default now(),
  revoked_at         timestamptz
);

create table seat (
  node         text not null references node,
  id           text not null,
  engine       text not null,
  account      text not null references account,
  serves       jsonb not null,         -- [SeatModel]
  data_classes text[] not null default '{internal}',
  concurrency  integer not null default 1 check (concurrency >= 1),
  enabled      boolean not null default true,
  config       jsonb not null default '{}',
  primary key (node, id)
);

create table change (
  id        bigserial primary key,
  at        timestamptz not null default now(),
  principal text,
  action    text not null check (action in ('create', 'update', 'delete', 'archive', 'revoke', 'rotate')),
  target    text not null,
  before    jsonb,
  after     jsonb
);

create table policy_change (
  id       text primary key,
  status   text not null check (status in ('pending_review', 'applied', 'rejected')),
  target   text not null,
  proposed jsonb not null,
  review   text
);
```

## The fleet as reported

Written by the node plane and by api instances about themselves. Read by
the brain to judge its seats and plan the board, and by the admin plane
to show it.

```sql
create table node_state (
  node              text primary key references node,
  version           text,              -- the node software's version
  capabilities      jsonb not null,    -- Capabilities, as declared
  local             jsonb not null,    -- LocalControls, as reported
  registered_at     timestamptz not null,
  last_heartbeat_at timestamptz,
  in_flight         integer not null default 0,
  applied_version   integer            -- the assignment the node last reported on
);

create table seat_state (
  node        text not null,
  seat        text not null,
  status      text not null check (status in ('starting', 'up', 'down', 'disabled', 'paused', 'refused')),
  reason      text,
  in_flight   integer not null default 0,
  reported_at timestamptz not null,
  primary key (node, seat)
);

create table quota_window (
  account     text not null references account,
  name        text not null,           -- five_hour, seven_day, ...
  used_percent numeric not null,
  resets_at   timestamptz,
  observed_at timestamptz not null,
  seat        text,                    -- <node>/<seat> that reported it
  primary key (account, name)
);

create table api_instance (
  id                text primary key,
  started_at        timestamptz not null default now(),
  last_heartbeat_at timestamptz not null default now()
);
```

A node is `up` while its heartbeat is younger than three intervals, `down`
after; the brain applies that, and marks `abandoned` any request an
instance held when its own heartbeat lapsed (below).

## Counters and reservations

One row per limit per window, one row per budget per period, and one row
per request in flight. Every change is a conditional update, so two
instances never over-commit.

```sql
create table limit_state (
  limit_id      bigint not null references "limit",
  window_start  timestamptz not null,
  requests      integer not null default 0,
  input_tokens  bigint not null default 0,
  output_tokens bigint not null default 0,
  concurrent    integer not null default 0,
  primary key (limit_id, window_start)
);

create table budget_state (
  project         text not null references project,
  period_start    timestamptz not null,
  spent_micros    bigint not null default 0,
  reserved_micros bigint not null default 0,
  primary key (project, period_start)
);

create table request (
  id                text primary key,
  created_at        timestamptz not null default now(),
  instance          text not null references api_instance,
  project           text not null,
  key               text not null,
  requested_model   text not null,
  requested_account text,
  endpoint          text not null,
  data_class        text not null,
  reserved_input    bigint not null,
  reserved_output   bigint not null,
  reserved_micros   bigint not null,
  price             jsonb,             -- the model's price when reserved; settlement uses it
  limits            bigint[] not null, -- the limit ids reserved against
  period_start      timestamptz not null,
  status            text not null default 'in_flight' check (status in ('in_flight', 'settled', 'abandoned')),
  metadata          jsonb not null default '{}'
);
create index on request (instance) where status = 'in_flight';
```

## The ledger

Append-only. One row per request, in the API's `UsageRecord` shape, so a
row is the resource.

```sql
create table usage (
  id           text primary key,      -- the request id
  created_at   timestamptz not null,
  project      text not null,
  key          text not null,
  account      text,                   -- the account that served, if any
  requested_model text not null,
  status       text not null,
  served       jsonb,                  -- Served, or null
  input_tokens bigint not null default 0,
  cached_input_tokens bigint not null default 0,
  cache_write_input_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  reasoning_tokens bigint not null default 0,
  price_micros bigint not null default 0,
  currency     text not null default 'USD',
  record       jsonb not null          -- the whole UsageRecord, as the API returns it
);
create index on usage (project, created_at desc);
create index on usage (account, created_at desc);
```

Summaries (`GET /admin/v1/usage/summary`) are aggregates over `usage`;
totals (`GET /admin/v1/usage/totals`) are read from its hourly rollup
(migration 40), which each insert adds to. The admin event stream's `usage` events are its rows past the subscriber's
place. `seq` (migration 0006) numbers rows in the order they were written: a
page is "older than" a row, and the stream follows "newer than" the last.

## The transactions

These are the state laws. Each is one transaction, and each conditional
`update` is what makes a limit hold across instances: a row that does not
change means the request does not fit.

### Reserve

Before serving. `$est_in` is the estimated input, `$max_out` the requested
maximum output (the model's default when the request sets none), `$cost`
their price in micros at the model's current price, `$limits` every limit
that applies (the project's, the key's, the model's, and those of the
accounts the request may spend).

```sql
begin;

-- each applicable limit, in its current window; a window row is created on
-- first use
insert into limit_state (limit_id, window_start)
  select id, date_bin(make_interval(secs => window_seconds), now(), 'epoch')
  from "limit" where id = any($limits)
on conflict do nothing;

update limit_state s
   set requests = s.requests + 1,
       input_tokens = s.input_tokens + $est_in,
       output_tokens = s.output_tokens + $max_out,
       concurrent = s.concurrent + 1
  from "limit" l
 where s.limit_id = l.id and l.id = any($limits)
   and s.window_start = date_bin(make_interval(secs => l.window_seconds), now(), 'epoch')
   and (l.requests      is null or s.requests + 1 <= l.requests)
   and (l.input_tokens  is null or s.input_tokens + $est_in <= l.input_tokens)
   and (l.output_tokens is null or s.output_tokens + $max_out <= l.output_tokens)
   and (l.concurrent    is null or s.concurrent + 1 <= l.concurrent);
-- if fewer rows changed than limits apply: rollback; 429 naming the first
-- limit that did not fit

insert into budget_state (project, period_start) values ($project, $period_start)
on conflict do nothing;

update budget_state s
   set reserved_micros = s.reserved_micros + $cost
  from budget b
 where s.project = b.project and s.project = $project and s.period_start = $period_start
   and s.spent_micros + s.reserved_micros + $cost <= b.allowance_micros;
-- if no row changed: rollback; 429 budget_exhausted

insert into request (id, instance, project, key, requested_model, requested_account,
                     endpoint, data_class, reserved_input, reserved_output,
                     reserved_micros, price, limits, period_start, metadata)
values ($id, $instance, $project, $key, $model, $account, $endpoint, $data_class,
        $est_in, $max_out, $cost, $price, $limits, $period_start, $metadata);

commit;
```

A rollback holds nothing: the window and period rows may remain, at their
previous counts.

### Settle

After the node's `result`, or after every attempt failed. `$in`, `$out`
and `$micros` are the actual usage and its price at the reserved price;
for a refused or failed request they are zero.

```sql
begin;

update limit_state s
   set input_tokens = s.input_tokens - r.reserved_input + $in,
       output_tokens = s.output_tokens - r.reserved_output + $out,
       concurrent = s.concurrent - 1
  from request r, "limit" l
 where r.id = $id and l.id = any(r.limits) and s.limit_id = l.id
   and s.window_start = date_bin(make_interval(secs => l.window_seconds), r.created_at, 'epoch');

update budget_state s
   set reserved_micros = s.reserved_micros - r.reserved_micros,
       spent_micros = s.spent_micros + $micros
  from request r
 where r.id = $id and s.project = r.project and s.period_start = r.period_start;

insert into usage (id, created_at, project, key, account, requested_model, status, served,
                   input_tokens, cached_input_tokens, cache_write_input_tokens,
                   output_tokens, reasoning_tokens, price_micros, currency, record)
values (...);
-- the trigger usage_hourly_add adds the row to its hour (migration 40)

update request set status = 'settled' where id = $id;

commit;
```

`requests` in the window is not decremented: a request counts against the
window it was made in whether or not it succeeded, which is what a request
limit means.

### Heartbeat

Every api instance, every interval:

```sql
update api_instance set last_heartbeat_at = now() where id = $instance;
```

The node plane's heartbeat and reports write `node_state`, `seat_state`
and `quota_window` with plain upserts, each its own small transaction. A
node's heartbeat is written with Postgres's `now()`, the clock the brain
judges it by, never the api host's. A report of a node's seats (its
heartbeat, or its seats' report) is one statement: it updates the node's
`node_state` row, locking it, only when the assignment version it names
is not older than `applied_version`, raising that, and writes the seats'
`seat_state` rows only from the row it updated; so reports of one node
taken by two api instances at once are taken in order, and one a newer
report overtook (delayed, or retried) writes no state. A report that
names no version (a heartbeat may leave it out) is taken, the version
left, but writes no seat to a ready status (`up`, `standby`) it does not
already hold: its ready states only update a row that holds that status as
the update finds it, never insert one, so a seat deleted while the report
waited is not made again; only a report of the assignment applied makes a
seat ready. Nor does a versioned report make a seat ready unless the store
holds the seat (its row locked for share while the report writes) and
the report's version is not below the seat's `config_version`, the
assignment version stamped on the seat in the transaction that makes or
changes it: the delayed word of a seat removed and made again under the
same id, or of its config before, makes it no readier. A seat's deletion
removes its `seat_state` row in the same transaction, as its making does
any left. Each row keeps the version of the report that wrote it
(`report_version`), and a ready status counts only while that is not
below its seat's `config_version`, so a seat changed in place is not ready
on its old config's word. The
seats' loads (`seat_load`) are recorded whatever the report's version,
each once by its id.

### Reclaim

The brain, each tick. An instance whose heartbeat is older than three
intervals, and not reclaimed yet, is dead; every request it held is
settled with zero usage as `abandoned`, and the instance row is marked
reclaimed. The row stays while a request names it (`request.instance`
references it) and goes when none does. Purging reclaimed rows once their
requests are gone is not done yet. An instance that heartbeats again is
alive again.

```sql
begin;
-- first, and only while it is still dead: an instance that beat again
-- since it was read keeps what it holds (no row: roll back)
update api_instance set reclaimed_at = now() where id = $dead
  and reclaimed_at is null
  and last_heartbeat_at < now() - interval '15 seconds';
-- for each request r where r.instance = $dead and r.status = 'in_flight':
--   the Settle transaction with $in = $out = $micros = 0 and
--   usage.status = 'abandoned', then
update request set status = 'abandoned' where id = $id;
-- then
delete from api_instance where id = $dead
  and not exists (select 1 from request where instance = $dead);
commit;
```

Each dead instance is its own transaction. One whose reclaim fails is
rolled back and left for the next tick; the tick goes on.

Node liveness is the same rule applied to `node_state.last_heartbeat_at`,
and the brain writes `node.status`.

### Assignment

Any admin write to a node or its seats, in the same transaction as the
change, bumps `node.assignment_version`. The api publishes the node's new
assignment on `voice.node.<id>.assign`; a node that is offline gets it
when it registers.

### A placement's revision

A placement's body carries `revision`: 1 as it is made, raised by one on
every change to it (a dynamic placement's scheduler's, which acts on what
it read). A change is written only at the revision its writer read, the
new body at the next, compared in the update itself, so of two writers
that read one revision one writes and the other changes no row and is
refused; Postgres re-reads a row another transaction changed before it
writes it. No column: the body is the placement, and a body from before
the field is at revision 1.

```sql
update placement set body = $body
 where id = $id and removed_at is null
   and coalesce((body->>'revision')::bigint, 1) = $read;  -- $body's revision is $read + 1
```

### A dynamic placement's schedule

The scheduler's decision (`POST /admin/v1/placements/{id}/schedule`;
docs/design/dynamic-placement.md, The scheduler) is one transaction
(`Store.schedule_placement`): the placement's body written at the revision
the decision was made on, as above, which also holds the placement's row
until the commit, so its decisions apply one at a time; then the model's
seat, read and locked to the commit, which must still be there and still
name the placement and the model in its config, else the write is rolled
back; then every interest still live in the model that names the
placement and was recorded through the decision's `asked_through` (the
`seq` of the last its scheduler read, migration 58) claimed by deleting
it, however many, so demand one start answers is left to no other
placement, and one recorded after the read, even in the same second, is
never taken in place of what was read. A start or a switch, made for demand, is rolled
back when it deleted none: nothing is written, the revision and the tenure
stand. Of two placements naming one interest, the second one's delete
waits on the first's row lock and, once the first commits, finds the row
gone. Then the model's seat leaves standby and the one it replaces goes
back to it, while it is still this placement's seat for the model it
ran (a seat of that id made since for another is left as it is), each in
the database's own JSON, so an operator's change to
another member of the seat's config stands; the node's assignment is
raised when a seat turned (Assignment, above), and each seat turned
stamped with it (`config_version`), as any seat change is, so a seat
taken out of standby is not ready (`status_for`) until its node reports
under the assignment that carries it; and the placement's change
and each seat's are written with `principal` `scheduler`. A keep (the
active model again) may answer none and turns no seat.

```sql
update placement set body = $body
 where id = $id and removed_at is null
   and coalesce((body->>'revision')::bigint, 1) = $read;           -- none: stale, rolled back
select coalesce((config->>'standby')::boolean, false) from seat
 where node = $node and id = $seat
   and config->>'placement' = $id and config->>'model' = $model for update;  -- none: rolled back
delete from interest
 where seq <= $asked_through and lease_until > $now and model = $model
   and placements @> jsonb_build_array($id);                        -- none, for demand: rolled back
update seat set config = config - 'standby' where node = $node and id = $seat;  -- where on standby
update seat set config = config || '{"standby": true}'
 where node = $node and id = $off
   and config->>'placement' = $id and config->>'model' = $off_model;
update node set assignment_version = assignment_version + 1 where id = $node;
update seat s set config_version = n.assignment_version from node n
 where n.id = s.node and s.node = $node and s.id in ($seat, $off);  -- each one turned
insert into change (at, principal, action, target, before, after) values (..., 'scheduler', 'update', ...);
```

`change.principal` is who made a change: `scheduler` for these, null for
the operator's (the operator token names no person).

## The brain's read

Each tick, the brain judges each seat from `seat`, `seat_state`, `node`,
`node_state`, `quota_window` and `account`: a seat that is not enabled,
reported `up`, on a node that is `up`, for an account that is active and
not exhausted, is held. It writes the board, with node liveness, in one
transaction (The board, below), and reclaims dead api instances (Reclaim,
above). Its scheduler reads every dynamic placement (`placement` whose
body's `kind` is `dynamic`, not removed) and the live interest summed by
placement and model (the aggregate `interest_scores` is), at the store's
clock; for a decision it makes, the ids of the live interests that name
the placement and the model; and acts only through the api (A dynamic
placement's schedule, above).

### The board

Queue routing's plan (`docs/design/queue-routing.md`; `internal.yaml`,
`Board`): one row, each model's shape, each queue's reading and each seat's
plan. Its version is milliseconds of Postgres's clock, and never below the
version before it, so it only grows across a takeover or a clock step. The
working brain writes it each tick in the same transaction as node
liveness, after a savepoint, so a failure of its own costs liveness
nothing; `body` is
the board's `models`, `queues` and `seats`. The api reads it when it
queues a request, with its age by the store's clock
(`extract(epoch from now() - at)`), and reads past one older than 5 s;
`GET /admin/v1/queues` reads the row.

```sql
insert into board (id, version, at, body)
values (true, (extract(epoch from now()) * 1000)::bigint, now(), $board)
on conflict (id) do update
  set version = greatest(board.version + 1, (extract(epoch from now()) * 1000)::bigint),
      at = now(), body = excluded.body
returning version;
```

### Where a conversation is

The seat a conversation's last turn was granted to, so its next turn goes
first to the seat whose engine holds its prompt cache. A conversation is
the first 32 lower-case hex digits of the sha256 of the request's affinity
key (`protocol.yaml`, `Ticket.conversation`), never the key itself. The
api writes the row when it grants an attempt to a seat whose engine holds
conversations, and reads it at admission, one row by its key. A seat's
node corrects its rows by the conversations it reports its engine holds
(`SeatState.conversations`, on each heartbeat): the seat's rows from
before the heartbeat was sent (an interval before it came, so a grant the
node does not know of yet stays) go, but for those it lists, which point
at it unless a later grant moved them. Each api instance prunes, at most
once a minute, the rows nothing told again for a day.

```sql
-- at the grant
insert into seat_conversation (conversation, seat, at) values ($conversation, $seat, now())
on conflict (conversation) do update set seat = excluded.seat, at = excluded.at;
-- at admission
select seat, at from seat_conversation where conversation = $conversation;
-- a heartbeat's conversations for $seat, sent after $heard, in one transaction
delete from seat_conversation where seat = $seat and at < $heard and conversation <> all ($held);
insert into seat_conversation (conversation, seat, at) select c, $seat, $heard from unnest($held) c
on conflict (conversation) do update set seat = excluded.seat, at = excluded.at
where seat_conversation.at < excluded.at;
-- pruned by age
delete from seat_conversation where at < now() - interval '1 day';
```

## Migrations

The schema above is migration 1 of the shared store seed, registered with
[`pond/migrations`](https://github.com/hale-lang/pond/tree/main/migrations)
and run as the one-shot `migrate` step the api and the brain wait on. A
change to this document is a new migration, never an edit to an applied
one. Each migration's SQL is a file in [`store/migrations/`](../store/migrations/),
and together, in order, they are this document's SQL, block for block (CI's
`store` job checks it).

### Migration 2: a draining node

A node that posts `draining` is offered no new request until it registers
again; the flag is part of what it reported, so it lives in `node_state`.

```sql
alter table node_state add column draining boolean not null default false;
```

### Migration 3: what a limit belongs to

A limit belongs to a project, a key or an account, as its `scope` says, and
a model-scope limit is a project's limit on one model: `project` and
`model_id` together. Migration 1's comment on `"limit"` ("exactly one of
project, key, model_id, account is set") is wrong for that scope; this
constraint replaces it as the rule.

```sql
alter table "limit" add constraint limit_holder check (
  (scope = 'project' and project is not null and key is null and model_id is null and account is null)
  or (scope = 'key' and key is not null and project is null and model_id is null and account is null)
  or (scope = 'account' and account is not null and project is null and key is null and model_id is null)
  or (scope = 'model' and project is not null and model_id is not null and key is null and account is null)
);
```

### Migration 4: a reclaimed api instance

A dead instance's row stays while its requests name it, so the brain marks
it reclaimed rather than deleting it (Reclaim, above), and does not reclaim
it again.

```sql
alter table api_instance add column reclaimed_at timestamptz;
```

### Migration 5: the route table, in Postgres

The route table moves from NATS into one row the brain writes and the
api reads (dropped by migration 50): NATS's `max_payload` bounded what the
table could hold, and a version from the brain host's clock could go
backwards across a takeover.

```sql
create table route_table (
  id      boolean primary key default true check (id),
  version bigint not null,
  at      timestamptz not null,
  body    jsonb not null
);
```

### Migration 6: the ledger's order

Each usage row is numbered as it is written, so a page of the ledger is
"older than" a row and the admin event stream follows "newer than" the last
row it told.

```sql
alter table usage add column seq bigserial;
create unique index usage_seq on usage (seq);
```

### Migration 7: the operator token

The admin plane's one credential (`/admin/v1`), minted by the first api to
start over the store and kept in one row, so every api instance answers to
the same token and a restart keeps it. `voice-api admin-token` reads it.
An api mints it as the first writer wins, and reads back the row kept:

```sql
create table operator_token (
  id    boolean primary key default true check (id),
  token text not null
);
```

```sql
insert into operator_token (token) values ($fresh)
on conflict (id) do nothing;
```

### Migration 8: recipes

The recipes the operator allows (`createRecipe`): each one's `RecipeCreate`
as the api checked it. The recipes voice ships are files the api reads, not
rows. A removed recipe keeps its row, so its id is never reused, but no
place: voice holds at most 256 live recipes, and a read of them all
(`recipes`) and the bound (`SELECT count(*) FROM recipe WHERE removed_at IS
NULL`, under the advisory lock `room` takes) count only those. Whether an
id was ever held, a withdrawn one among them, is asked of the row by id
(`recipe`, `recipes_held`: an id the operator held, live or withdrawn,
shadows a shipped recipe of that id for good). The same holds of the
catalog: at most 256 live models, a removed one keeping its row and id.
A local model may name a recipe by id; the api refuses one that is neither
shipped nor allowed, and the id is not a foreign key because a shipped
recipe has no row. A model's recipe is fixed at creation, like its id.

```sql
create table recipe (
  id         text primary key,
  body       jsonb not null,             -- RecipeCreate, as the api checked it
  created_at timestamptz not null default now(),
  removed_at timestamptz
);
alter table catalog_model add column recipe text;
```

### Migration 9: placements

A local model put on nodes (`createPlacement`): the `Placement` the api
decided, with the variant it chose and each variant's fit, as of the
hardware the nodes declared when it was made. `model` is kept beside the
body so a model's placements are found without reading every body; a
dynamic placement's is empty, its models each in its body (`models`), and
so is a training placement's, its bases in its body (`models`, `kind:
training`). A removed placement keeps its row, so its id is never reused,
but no place: voice holds at most 256 live placements, and a read of them
all (`placements`) and the bound (`SELECT count(*) FROM placement WHERE
removed_at IS NULL`, under the advisory lock `room` takes) count only
those. Whether an id was ever held, a removed one among them, is asked of
the row by id (`placement`, `placements_held`: a plan's placement takes an
id none has held, `planArrangement`).

```sql
create table placement (
  id         text primary key,
  model      text not null,              -- the catalog model it places
  body       jsonb not null,             -- Placement, as the api decided it
  created_at timestamptz not null default now(),
  removed_at timestamptz
);
```

### Migration 10: runtimes

The runtimes the operator allows (`createRuntime`): each one's
`RuntimeCreate` as the api checked it. The runtimes voice ships are files
the api reads, not rows, and an id the operator has held, live or
withdrawn, is the operator's for good: asked of the row by id (`runtime`,
`runtimes_held`), as a read of them all (`runtimes`) holds the live ones
only. A withdrawn runtime keeps its row and id but no place: voice holds
at most 64 live runtimes, the bound (`SELECT count(*) FROM runtime WHERE
removed_at IS NULL`, under the advisory lock `room` takes) counting only
those. A placement names the runtime it chose in its body.

```sql
create table runtime (
  id         text primary key,
  body       jsonb not null,             -- RuntimeCreate, as the api checked it
  created_at timestamptz not null default now(),
  removed_at timestamptz
);
```

### Migration 11: a managed seat's fetch

A managed seat is `fetching` while its node fetches and verifies its
weights and runtime (protocol.yaml `SeatState`), with how far in bytes;
the bytes are null for every other seat.

```sql
alter table seat_state drop constraint seat_state_status_check;
alter table seat_state add constraint seat_state_status_check
  check (status in ('starting', 'fetching', 'up', 'down', 'disabled', 'paused', 'refused'));
alter table seat_state add column done_bytes bigint, add column total_bytes bigint;
```

### Migration 12: tenant defaults

What voice creates a tenant's project with, when an organism of its habitat
first calls it with the key the habitat drew for it (api/tenants.hl): the
`TenantDefaults` the operator last set (`PUT /admin/v1/tenants/defaults`).
No row means none was set: a tenant may spend no account until the
operator sets the defaults or grants its project accounts.

```sql
create table tenant_defaults (
  id    boolean primary key default true check (id),
  body  jsonb not null
);
```

### Migration 13: the habitat's grant, inherited live

The habitat is voice's customer: the operator says once what it may spend,
its grant (`PUT /admin/v1/habitat`, the Habitat screen), and each tenant
inherits it when it is used, until the operator narrows that tenant on its
own project. The tenant defaults of migration 12, copied into a tenant at
its first call, become the grant; a tenant voice made that holds no account
of its own (a key it created, prefix `tenant`) now inherits; one that got
accounts copied keeps them, narrowed, until set to inherit.

```sql
alter table tenant_defaults rename to habitat_grant;
alter table project add column inherits boolean not null default false;
update project p set inherits = true
  where p.accounts = '{}'
    and exists (select 1 from api_key k where k.project = p.id and k.prefix = 'tenant');
```

### Migration 14: a project's parent

The habitat is a project like any customer, `habitat-<name>`, and each of
its organisms' tenants a child of it, inheriting its accounts live until an
operator narrows it. The api makes the habitat's project the first time it
knows the habitat's name (`HALE_DNA_HABITAT_NAME`), with migration 13's grant
as its accounts, and makes it the parent of every inheriting tenant that has
none; migration 13's table is read for that alone.

```sql
alter table project add column parent text references project;
```

### Migration 15: the context a seat serves

A managed seat's server reports the context, in tokens, it took once it
answers (`SeatState.context` in the protocol); the seat's state keeps it,
null until it says.

```sql
alter table seat_state add column context integer;
```

### Migration 16: peek

A project or a key may peek: each request it sends is recorded whole, its
standard request as served and its final response, for the operator to read
(`/admin/v1/peeks`). A recording is kept seven days.

```sql
alter table project add column peek boolean not null default false;
alter table api_key add column peek boolean not null default false;
create table peek (
  request_id text primary key,
  project text not null references project,
  key text not null,
  model text not null,
  created_at timestamptz not null,
  input text not null,
  output text not null
);
create index peek_by_project on peek (project, created_at desc);
```

### Migration 17: peek follows the parent

A project's `peek` is its own setting or, null, its parent's, read when a
request is admitted: one setting on a habitat's project covers every caller
under it, made since or yet to be, unless one sets its own. What was stored
`false` becomes null, still off for a project of its own.

```sql
alter table project alter column peek drop not null;
alter table project alter column peek drop default;
update project set peek = null where peek = false;
```

### Migration 18: requests in flight

A request offered to a seat has a row for as long as that attempt runs,
written anew for each attempt; the admin event stream tells each new row as
a `request` event, so a live view keeps a request lit until its usage is
recorded. A row an api left behind (it stopped mid-request) is only ever
read for its `seq`, and is gone when the same request id is written again.

```sql
create table in_flight (
  seq bigserial not null,
  request_id text primary key,
  project text not null,
  key text not null,
  model text not null,
  seat text not null,
  account text not null,
  started_at timestamptz not null
);
create index in_flight_by_seq on in_flight (seq);
```

### Migration 19: model aliases

A project names its own models: each alias a name a caller asks for
(`coding`) and the catalog model it stands for, set out of band and read
when a request is admitted. A child's are its own over its parent's, name by
name. Kept whole, as the list the api writes.

```sql
alter table project add column aliases jsonb not null default '[]';
```

### Migration 20: a model's contract

What a catalog model answers: `generative`, the default, or `decision`, a
model that answers only structured requests (a JSON schema of choices,
yes/no questions and scores), with the probability of each answer. A
request to a decision model is checked against that contract before it is
routed, whatever serves it. Migration 51 widens the check to the two media
contracts, `transcription` and `image`.

```sql
alter table catalog_model add column contract text not null default 'generative' check (contract in ('generative', 'decision'));
```

### Migration 21: which api instance a request is in flight on

A request in flight names the api instance that admitted it, so a live view
draws its path through that instance as it runs. A row from before has none.

```sql
alter table in_flight add column instance text not null default '';
```

### Migration 22: the decision server

The server a decision model runs on is voice's decision server, `decision`
(its program `voice-decide`), named for what it serves rather than the
model family it first served (`jev-style`). An operator's runtime with
that server says so, and a placement on voice's MLX build names that
build's new id: the archive was rebuilt with its launcher renamed, so the
nodes fetch it again.

```sql
update runtime set body = jsonb_set(body, '{server}', '"decision"') where body->>'server' = 'jev-style';
update placement set body = jsonb_set(body, '{runtime}', '"decision-0.3.0-mlx"') where body->>'runtime' = 'jev-style-0.3.0-mlx';
update placement set body = jsonb_set(body, '{fit}', (select jsonb_agg(case when f->>'runtime' = 'jev-style-0.3.0-mlx' then jsonb_set(f, '{runtime}', '"decision-0.3.0-mlx"') else f end order by n) from jsonb_array_elements(body->'fit') with ordinality as e(f, n))) where body->'fit' @> '[{"runtime": "jev-style-0.3.0-mlx"}]';
```

### Migration 23: annotate

(Dropped by migration 46, with the tables and columns below, as the annotators left voice.)

A project or a key may annotate: after each request it sends is answered,
voice asks a decision model the questions of the **annotators** in force for
it, and keeps each answer with its probability. `annotate` follows the
parent as `peek` does: null on a project is its parent's.

An annotator is data, edited on the admin plane: its questions, in the
decision format (a choice of options, a yes or no, a score of levels), asked
at one **stage**: `request`, of the request; or `response`, of its response
read beside the request. A response question may be asked only when a
request answer holds (`when`), and an annotator may read the request's
answers beside the text (`reads_request`), its answers then `conditioned`.
Its scope is the projects and keys it reads, a project's covering its
children; none, every one that annotates. Each edit is a new version, kept
whole in `annotator_version`, and every answer names the version that asked
it. Voice ships two, `request-basics` and `response-basics`, editable and
able to be disabled, never removed.

A **rule** pairs a request answer with the response answer it expects
("asked for code, gave code"), scored met or missed when an annotation is
read. Voice ships four, the same way.

The questions are asked as requests of voice's own project, `voice-system`,
made here: internal, never archived, no caller's, with a key of its own that
no token names. Its usage, limits, budget and accounts are its own, so an
annotation never spends what the caller's project may; its `decide` alias
names the decision model asked. It spends no account until the operator
gives it one. Its own requests are never annotated.

An annotation is kept per request (`annotation`: annotated, or not and why,
and whether a text read was cut to fit), and each answer as a row of its own
(`annotation_answer`), searchable by project, annotator, question and
answer over time and by conversation. A question not asked because its
condition did not hold is a row too, `skipped`. The request's text is never
kept for it.

```sql
alter table project add column annotate boolean;
alter table project add column internal boolean not null default false;
alter table api_key add column annotate boolean not null default false;
insert into project (id, name, owners, data_classes, accounts, internal) values ('voice-system', 'voice-system', '{voice}', '{internal}', '{}', true) on conflict (id) do nothing;
insert into api_key (id, project, name, prefix, secret_digest) values ('voice-system', 'voice-system', 'voice-system', '', '\x'::bytea) on conflict (id) do nothing;
create table annotator (
  id         text primary key,
  version    int not null,
  body       jsonb not null,             -- the annotator as the api checked it
  builtin    boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  removed_at timestamptz
);
create table annotator_version (
  annotator  text not null references annotator,
  version    int not null,
  body       jsonb not null,
  created_at timestamptz not null default now(),
  primary key (annotator, version)
);
create table annotation_rule (
  id         text primary key,
  body       jsonb not null,             -- the rule as the api checked it
  builtin    boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  removed_at timestamptz
);
create table annotation (
  request_id   text primary key,
  project      text not null references project,
  key          text not null,
  conversation text not null default '',
  created_at   timestamptz not null,
  status       text not null check (status in ('annotated', 'not_annotated')),
  reason       text not null default '',
  clipped      boolean not null default false,
  body         jsonb not null default '{}' -- the requests that asked, their model and tokens
);
create index annotation_by_project on annotation (project, created_at desc);
create table annotation_answer (
  request_id    text not null references annotation on delete cascade,
  project       text not null,
  key           text not null,
  conversation  text not null default '',
  created_at    timestamptz not null,
  annotator     text not null,
  version       int not null,
  stage         text not null check (stage in ('request', 'response')),
  question      text not null,
  answer        text not null default '',
  probability   double precision not null default 0,
  score         double precision,
  probabilities jsonb not null default '{}',
  conditioned   boolean not null default false,
  skipped       boolean not null default false,
  primary key (request_id, annotator, question)
);
create index annotation_answer_by_project on annotation_answer (project, question, answer, created_at);
create index annotation_answer_by_annotator on annotation_answer (annotator, question, answer, created_at);
create index annotation_answer_by_conversation on annotation_answer (conversation);
insert into annotator (id, version, body, builtin) values ('request-basics', 1, '{"name": "Request basics", "stage": "request", "questions": [{"name": "task", "type": "choice", "instructions": "What kind of work does the request ask for?", "options": [{"value": "code", "description": "write, change or review code"}, {"value": "debug", "description": "find or fix a fault"}, {"value": "writing", "description": "write or edit prose"}, {"value": "research", "description": "find or gather information"}, {"value": "analysis", "description": "examine, compare or explain something given"}, {"value": "planning", "description": "plan, design or decide a course"}, {"value": "chat", "description": "conversation, or a quick question"}, {"value": "other", "description": "none of these"}]}, {"name": "domain", "type": "choice", "instructions": "What field is the request about?", "options": [{"value": "software", "description": "programs, libraries, tools"}, {"value": "infrastructure", "description": "systems, networks, deployment, operations"}, {"value": "data", "description": "data, analytics, machine learning"}, {"value": "security", "description": "security, access, secrets"}, {"value": "business", "description": "business, finance, law, product"}, {"value": "science", "description": "science, mathematics, engineering"}, {"value": "creative", "description": "stories, art, design"}, {"value": "personal", "description": "everyday life, health, people"}, {"value": "other", "description": "none of these"}]}, {"name": "multi_step", "type": "noul", "instructions": "Does doing it take several steps?"}, {"name": "asks_for_code", "type": "noul", "instructions": "Does it ask for code to be written or changed?"}, {"name": "sensitive", "type": "noul", "instructions": "Does it hold secrets, credentials or personal data?"}, {"name": "depends_on_context", "type": "noul", "instructions": "Does it depend on earlier turns of the conversation?"}, {"name": "difficulty", "type": "score", "instructions": "How hard is it?", "options": [{"value": "1", "description": "trivial"}, {"value": "2", "description": "easy"}, {"value": "3", "description": "moderate"}, {"value": "4", "description": "hard"}, {"value": "5", "description": "expert"}]}, {"name": "size", "type": "score", "instructions": "How large an answer does it need?", "options": [{"value": "1", "description": "a line"}, {"value": "2", "description": "a paragraph"}, {"value": "3", "description": "a page"}, {"value": "4", "description": "several pages"}, {"value": "5", "description": "a whole project"}]}], "scope": {"projects": [], "keys": []}, "reads_request": false, "enabled": true}', true);
insert into annotator_version (annotator, version, body) values ('request-basics', 1, '{"name": "Request basics", "stage": "request", "questions": [{"name": "task", "type": "choice", "instructions": "What kind of work does the request ask for?", "options": [{"value": "code", "description": "write, change or review code"}, {"value": "debug", "description": "find or fix a fault"}, {"value": "writing", "description": "write or edit prose"}, {"value": "research", "description": "find or gather information"}, {"value": "analysis", "description": "examine, compare or explain something given"}, {"value": "planning", "description": "plan, design or decide a course"}, {"value": "chat", "description": "conversation, or a quick question"}, {"value": "other", "description": "none of these"}]}, {"name": "domain", "type": "choice", "instructions": "What field is the request about?", "options": [{"value": "software", "description": "programs, libraries, tools"}, {"value": "infrastructure", "description": "systems, networks, deployment, operations"}, {"value": "data", "description": "data, analytics, machine learning"}, {"value": "security", "description": "security, access, secrets"}, {"value": "business", "description": "business, finance, law, product"}, {"value": "science", "description": "science, mathematics, engineering"}, {"value": "creative", "description": "stories, art, design"}, {"value": "personal", "description": "everyday life, health, people"}, {"value": "other", "description": "none of these"}]}, {"name": "multi_step", "type": "noul", "instructions": "Does doing it take several steps?"}, {"name": "asks_for_code", "type": "noul", "instructions": "Does it ask for code to be written or changed?"}, {"name": "sensitive", "type": "noul", "instructions": "Does it hold secrets, credentials or personal data?"}, {"name": "depends_on_context", "type": "noul", "instructions": "Does it depend on earlier turns of the conversation?"}, {"name": "difficulty", "type": "score", "instructions": "How hard is it?", "options": [{"value": "1", "description": "trivial"}, {"value": "2", "description": "easy"}, {"value": "3", "description": "moderate"}, {"value": "4", "description": "hard"}, {"value": "5", "description": "expert"}]}, {"name": "size", "type": "score", "instructions": "How large an answer does it need?", "options": [{"value": "1", "description": "a line"}, {"value": "2", "description": "a paragraph"}, {"value": "3", "description": "a page"}, {"value": "4", "description": "several pages"}, {"value": "5", "description": "a whole project"}]}], "scope": {"projects": [], "keys": []}, "reads_request": false, "enabled": true}');
insert into annotator (id, version, body, builtin) values ('response-basics', 1, '{"name": "Response basics", "stage": "response", "questions": [{"name": "outcome", "type": "choice", "instructions": "What did the response do with the request?", "options": [{"value": "answered", "description": "did what was asked"}, {"value": "partly_answered", "description": "did some of what was asked"}, {"value": "refused", "description": "declined to do it"}, {"value": "asked_back", "description": "asked a question back instead"}, {"value": "error", "description": "failed, or says it could not"}]}, {"name": "contains_code", "type": "noul", "instructions": "Does the response hold code?"}, {"name": "followed_format", "type": "noul", "instructions": "Did the response keep the form the request asked for (format, length, language)?"}, {"name": "completeness", "type": "score", "instructions": "How complete is the response?", "options": [{"value": "1", "description": "not at all"}, {"value": "2", "description": "partly"}, {"value": "3", "description": "mostly"}, {"value": "4", "description": "wholly"}]}], "scope": {"projects": [], "keys": []}, "reads_request": false, "enabled": true}', true);
insert into annotator_version (annotator, version, body) values ('response-basics', 1, '{"name": "Response basics", "stage": "response", "questions": [{"name": "outcome", "type": "choice", "instructions": "What did the response do with the request?", "options": [{"value": "answered", "description": "did what was asked"}, {"value": "partly_answered", "description": "did some of what was asked"}, {"value": "refused", "description": "declined to do it"}, {"value": "asked_back", "description": "asked a question back instead"}, {"value": "error", "description": "failed, or says it could not"}]}, {"name": "contains_code", "type": "noul", "instructions": "Does the response hold code?"}, {"name": "followed_format", "type": "noul", "instructions": "Did the response keep the form the request asked for (format, length, language)?"}, {"name": "completeness", "type": "score", "instructions": "How complete is the response?", "options": [{"value": "1", "description": "not at all"}, {"value": "2", "description": "partly"}, {"value": "3", "description": "mostly"}, {"value": "4", "description": "wholly"}]}], "scope": {"projects": [], "keys": []}, "reads_request": false, "enabled": true}');
insert into annotation_rule (id, body, builtin) values ('asked-for-code', '{"name": "asked for code, gave code", "enabled": true, "condition": {"annotator": "request-basics", "question": "asks_for_code", "answer": "true", "min_probability": 0.5}, "expect": {"annotator": "response-basics", "question": "contains_code", "answer": "true"}}', true);
insert into annotation_rule (id, body, builtin) values ('answered', '{"name": "a question, answered", "enabled": true, "expect": {"annotator": "response-basics", "question": "outcome", "answer": "answered"}}', true);
insert into annotation_rule (id, body, builtin) values ('several-steps-complete', '{"name": "several steps, complete", "enabled": true, "condition": {"annotator": "request-basics", "question": "multi_step", "answer": "true", "min_probability": 0.5}, "expect": {"annotator": "response-basics", "question": "completeness", "at_least": "3"}}', true);
insert into annotation_rule (id, body, builtin) values ('form-kept', '{"name": "a form asked, kept", "enabled": true, "expect": {"annotator": "response-basics", "question": "followed_format", "answer": "true"}}', true);
```

### Migration 24: a system key per project, and conversations' titles

(Its `conversation_title` table and the title annotator are dropped by migration 46, as the annotators left voice; the system keys stay.)

The requests voice makes for a project (its annotations, its conversations'
titles) are the project's own, under its system key, `<project>-system`:
made with every project, an existing one here, it is internal, so no token
names it, it is never revoked, and its requests are never peeked or
annotated. They resolve the project's own aliases (`decide` for the
annotators' decision model, `general` for titles) and spend its accounts.
Their usage rows carry that key: they are left out of the project's usage
and summaries, the project's limits and the usage told to the organization,
held to the key's own limits alone. The global project that made them
before, `voice-system` (migration 23), is retired: archived, its key
revoked, its rows kept.

An annotation is numbered as it is kept (`seq`), so the admin event stream
tells each one. A conversation's title is written by the title annotator
voice ships, `conversation-title`, on the conversation's first request and
again when a later one is answered as another task; it is kept per project
and conversation.

```sql
alter table api_key add column internal boolean not null default false;
insert into api_key (id, project, name, prefix, secret_digest, created_at, internal) select id || '-system', id, id || '-system', '', '\x'::bytea, created_at, true from project where not internal on conflict (id) do nothing;
update api_key set status = 'revoked', revoked_at = coalesce(revoked_at, now()) where id = 'voice-system';
update project set status = 'archived', archived_at = coalesce(archived_at, now()) where id = 'voice-system';
alter table annotation add column seq bigserial;
create index annotation_by_seq on annotation (seq);
create table conversation_title (
  project      text not null references project,
  conversation text not null,
  title        text not null,
  task         text not null default '', -- the request's task it was written under
  model        text not null default '',
  annotator    text not null,
  version      int not null,
  made_at      timestamptz not null,
  primary key (project, conversation)
);
create index conversation_title_by_made on conversation_title (made_at desc);
insert into annotator (id, version, body, builtin) values ('conversation-title', 1, '{"name": "Conversation title", "stage": "title", "questions": [], "title": {"model": "general", "instruction": "Write a title for this conversation from its first request: 3 to 8 words, plain text, no quotes, no punctuation at the end. Answer with the title alone.", "max_output_tokens": 24}, "scope": {"projects": [], "keys": []}, "reads_request": false, "enabled": true}', true) on conflict (id) do nothing;
insert into annotator_version (annotator, version, body) values ('conversation-title', 1, '{"name": "Conversation title", "stage": "title", "questions": [], "title": {"model": "general", "instruction": "Write a title for this conversation from its first request: 3 to 8 words, plain text, no quotes, no punctuation at the end. Answer with the title alone.", "max_output_tokens": 24}, "scope": {"projects": [], "keys": []}, "reads_request": false, "enabled": true}') on conflict (annotator, version) do nothing;
```

### Migration 25: an annotation queued, read by any instance, its steps told

(Dropped by migration 46, with its tables and columns, as the annotators left voice.)

An annotation is no longer read on the answered request's coroutine: the
request is answered, and if its project or key annotates and an annotator
is in force, its annotation is written `pending`, with the annotators it
is `owed` (`<id>@<version>`) and a `deadline` 15 minutes on, and its text
held in `annotation_input` until it settles. One message a stage goes on
core NATS to a queue group, so one api instance reads each. A worker
writes only its own annotators' results, as keys of `annotations` merged
in one statement (`annotations || $keys`) beside their answer rows, so
two annotators of one request never clobber each other and a duplicate
message rewrites the same keys (and adds a run). When every owed key is
there, the annotation settles: `annotated`, or `not_annotated` and why,
its held text let go. A stage that finds no seat free waits and is asked
again, until its deadline. A request whose project and key do not
annotate writes none of this.

Its steps are kept as they happen, so every instance's admin feed tells
them: `queued`, a stage `started`, `done` (its tokens and time, `reason`
when it failed), `waiting` (no seat free: when it is asked again),
`skipped` (no question to ask), `titled`, and the end, `kept` or
`not_annotated`. `seq` orders every step of every request. A step is kept
a week: the store lets the older go as steps are added.

```sql
alter table annotation drop constraint annotation_status_check;
alter table annotation add constraint annotation_status_check check (status in ('pending', 'annotated', 'not_annotated'));
alter table annotation add column annotations jsonb not null default '{}';
alter table annotation add column owed text[] not null default '{}';
alter table annotation add column deadline timestamptz;
create table annotation_input (
  request_id text primary key references annotation on delete cascade,
  model      text not null default '',
  data_class text not null default 'internal',
  input      text not null,
  output     text not null
);
create table annotation_step (
  seq           bigserial primary key,
  request_id    text not null,
  project       text not null,
  conversation  text not null default '',
  at            timestamptz not null,
  step          text not null check (step in ('queued', 'started', 'done', 'waiting', 'skipped', 'titled', 'kept', 'not_annotated')),
  stage         text not null default '',
  model         text not null default '',
  input_tokens  int not null default 0,
  output_tokens int not null default 0,
  ms            int not null default 0,
  reason        text not null default '',
  title         text not null default ''
);
create index annotation_step_by_request on annotation_step (request_id, seq);
create index annotation_step_by_at on annotation_step (at);
```

### Migration 26: an agent's turn annotated once, and titles that are titles

(Dropped by migration 46, with its table, as the annotators left voice.)

An agent client (a coding CLI) sends one request a step: the same ask,
followed by its tool calls and their output. Its annotation is the
user's turn, not each step: `annotation_turn` keeps, per conversation,
the hash of its latest user message and the request that began that
turn, and a request of the same turn is not asked about again. The turn's
last step, its final answer, is asked about its response, beside the
answers its first gave (`turn`, that request). Titles a reasoning model
cut short (`<think>`) are let go, to be written again, and the built-in
title annotator asks without reasoning and with room for its answer
(version 2), unless the operator has made it their own.

```sql
alter table annotation add column turn text not null default '';
create table annotation_turn (
  project      text not null,
  conversation text not null,
  user_hash    text not null,
  request_id   text not null,
  at           timestamptz not null,
  primary key (project, conversation)
);
delete from conversation_title where title like '<%';
insert into annotator_version (annotator, version, body) select 'conversation-title', 2, '{"name": "Conversation title", "stage": "title", "questions": [], "title": {"model": "general", "instruction": "Write a title for this conversation from what the user asks: 3 to 8 words, plain text, no quotes, no punctuation at the end. Answer with the title alone. /no_think", "max_output_tokens": 128}, "scope": {"projects": [], "keys": []}, "reads_request": false, "enabled": true}' where exists (select 1 from annotator where id = 'conversation-title' and builtin and version = 1) on conflict (annotator, version) do nothing;
update annotator set version = 2, body = '{"name": "Conversation title", "stage": "title", "questions": [], "title": {"model": "general", "instruction": "Write a title for this conversation from what the user asks: 3 to 8 words, plain text, no quotes, no punctuation at the end. Answer with the title alone. /no_think", "max_output_tokens": 128}, "scope": {"projects": [], "keys": []}, "reads_request": false, "enabled": true}' where id = 'conversation-title' and builtin and version = 1;
```

### Migration 27: the decision runtimes, built for any CPU

Voice's native decision runtimes are rebuilt as `decision-0.1.2-*`, their
`voice-decide` built for hale's portable baseline CPU: the `0.1.0` images
and the `0.1.1` Metal archive carried a build tuned to the CPU of the
runner that made it. A placement that names one of those runtimes, as its
choice or in its fit, names its `0.1.2` replacement; and the runtime its
seat runs, which the seat's config holds whole and its node is assigned
from, is that replacement's, its id and its artifact's pin, so the node
fetches the new build. A seat still holding the MLX build's definition
from before the decision server had its name (migration 22 renamed the
placement, not the seat's copy) holds `decision-0.3.0-mlx`'s, its server
`decision`. Each node holding such a seat has its assignment's version
moved on, so the api sends it the new one when the node next reports.

```sql
update placement set body = jsonb_set(body, '{runtime}', to_jsonb(m.new)) from (values ('decision-0.1.0-cpu', 'decision-0.1.2-cpu'), ('decision-0.1.0-vulkan', 'decision-0.1.2-vulkan'), ('decision-0.1.0-rocm', 'decision-0.1.2-rocm'), ('decision-0.1.0-cuda', 'decision-0.1.2-cuda'), ('decision-0.1.1-metal', 'decision-0.1.2-metal')) as m(old, new) where placement.body->>'runtime' = m.old;
update placement set body = jsonb_set(body, '{fit}', (select jsonb_agg(case when f->>'runtime' in ('decision-0.1.0-cpu', 'decision-0.1.0-vulkan', 'decision-0.1.0-rocm', 'decision-0.1.0-cuda', 'decision-0.1.1-metal') then jsonb_set(f, '{runtime}', to_jsonb(replace(replace(f->>'runtime', 'decision-0.1.0-', 'decision-0.1.2-'), 'decision-0.1.1-', 'decision-0.1.2-'))) else f end order by n) from jsonb_array_elements(body->'fit') with ordinality as e(f, n))) where jsonb_typeof(body->'fit') = 'array' and exists (select 1 from jsonb_array_elements(body->'fit') f where f->>'runtime' in ('decision-0.1.0-cpu', 'decision-0.1.0-vulkan', 'decision-0.1.0-rocm', 'decision-0.1.0-cuda', 'decision-0.1.1-metal'));
update node set assignment_version = assignment_version + 1 where id in (select seat.node from seat where seat.config->'runtime'->>'id' in ('decision-0.1.0-cpu', 'decision-0.1.0-vulkan', 'decision-0.1.0-rocm', 'decision-0.1.0-cuda', 'decision-0.1.1-metal', 'jev-style-0.3.0-mlx') or seat.config->'runtime'->>'server' = 'jev-style');
update seat set config = jsonb_set(jsonb_set(config, '{runtime,id}', to_jsonb(m.new)), '{runtime,artifact}', (config->'runtime'->'artifact') || m.artifact) from (values ('decision-0.1.0-cpu', 'decision-0.1.2-cpu', '{"digest": "sha256:6a8ea5138654184e54a8c51bc21e0efd7be809540f8495da8125e3612b11f84a"}'::jsonb), ('decision-0.1.0-vulkan', 'decision-0.1.2-vulkan', '{"digest": "sha256:744b55d8a7e7fdc4c28f5f50e36fcab7698ac23364f963c0e73e6e08f2312fa4"}'::jsonb), ('decision-0.1.0-rocm', 'decision-0.1.2-rocm', '{"digest": "sha256:c113a7f398be44239b41b4c7ae5a87fac99d5faf1b0603621600d56d63b79c56"}'::jsonb), ('decision-0.1.0-cuda', 'decision-0.1.2-cuda', '{"digest": "sha256:15a9f93feceb564792144e246efc92fef41ebfa17e8a0f3e0a506372c5d2ac2f"}'::jsonb), ('decision-0.1.1-metal', 'decision-0.1.2-metal', '{"url": "https://github.com/hale-lang/voice/releases/download/runtime-decision-0.1.2-metal/decision-0.1.2-metal-darwin-arm64.tar.gz", "sha256": "4a2b5f039a97f9a1f84d8c216936a4597a2e00431710d3c1dc76a7bee6bb28bb", "bytes": 5015544}'::jsonb), ('jev-style-0.3.0-mlx', 'decision-0.3.0-mlx', '{"url": "https://github.com/hale-lang/voice/releases/download/runtime-decision-0.3.0-mlx/decision-0.3.0-mlx-darwin-arm64.tar.gz", "sha256": "c1229baef17c0d4a2ec57c15efaa7c5dc7e6c601a003715b89632f16195c817c", "bytes": 102692887}'::jsonb)) as m(old, new, artifact) where seat.config->'runtime'->>'id' = m.old;
update seat set config = jsonb_set(config, '{runtime,server}', '"decision"') where seat.config->'runtime'->>'server' = 'jev-style';
```

### Migration 28: links between nodes, checked

A model may be placed across two nodes cabled to each other, each
declaring its link to the other in its capabilities (`Capabilities.links`,
kept with them in `node_state`). Before the two are placed on, their link
is checked: an NCCL all-reduce between them over it, a rank on each, each
node assigned its rank and reporting what it measured. A check is the
node plane's state, like the rest of the fleet as reported: it records no
change. A pair is placed on only while its latest check passed; a check
is `running` until both report, or thirty minutes have passed.

```sql
create table link_check (
  id          text primary key,
  node_a      text not null references node,   -- rank 0, whose address the ranks meet at
  node_b      text not null references node,   -- rank 1
  created_at  timestamptz not null,
  master_addr text not null,                   -- node_a's address on the link, where the ranks meet
  image       text not null,                   -- the image both run it in, by digest
  result_a    jsonb,                           -- LinkCheckResult, as rank 0 reported it
  result_b    jsonb                            -- and rank 1
);
create index link_check_pair on link_check (node_a, node_b, created_at);
```

### Migration 29: the parsers vLLM reads tool calls with

A safetensors variant may name the parser vLLM reads its model's tool
calls with (`RecipeVariant.tool_call_parser`), and the shipped recipes of
the models that call tools now do. A placed seat's config holds its
variant whole, as it was when the placement was made, and its node is
assigned from it; so a seat whose variant is one of those, at the same
repo and revision, and names no parser, has the parser added, and each
node holding such a seat has its assignment's version moved on. The api
sends the node its new assignment when the node next reports; the node,
seeing its seat assigned another server, replaces it (vLLM restarted with
the parser), and the seat carries `tools` from then on.

```sql

### Migration 29: the parsers vLLM reads tool calls with

A safetensors variant may name the parser vLLM reads its model's tool
calls with (`RecipeVariant.tool_call_parser`), and the shipped recipes of
the models that call tools now do. A placed seat's config holds its
variant whole, as it was when the placement was made, and its node is
assigned from it; so a seat whose variant is one of those, at the same
repo and revision, and names no parser, has the parser added, and each
node holding such a seat has its assignment's version moved on. The api
sends the node its new assignment when the node next reports; the node,
seeing its seat assigned another server, replaces it (vLLM restarted with
the parser), and the seat carries `tools` from then on.

```sql
update node set assignment_version = assignment_version + 1 where id in (select seat.node from seat, (values ('deepseek-ai/DeepSeek-V4-Flash-0731', '7872f01b1d1fe23eabc4c98b48bffcef5a386062', 'deepseek_v4'), ('zai-org/GLM-4.7-Flash', '7dd20894a642a0aa287e9827cb1a1f7f91386b67', 'glm47'), ('openai/gpt-oss-120b', 'b5c939de8f754692c1647ca79fbf85e8c1e70f8a', 'openai'), ('openai/gpt-oss-20b', '6cee5e81ee83917806bbde320786a8fb61efebee', 'openai'), ('ibm-granite/granite-4.0-350m', 'bd8a1497065c0d6ba1ef19af6b0d2b14bacf71c2', 'granite4'), ('Qwen/Qwen3-0.6B', 'c1899de289a04d12100db370d81485cdf75e47ca', 'hermes'), ('Qwen/Qwen3-Coder-30B-A3B-Instruct', 'b2cff646eb4bb1d68355c01b18ae02e7cf42d120', 'qwen3_coder'), ('Qwen/Qwen3-Coder-Next', 'a7fbcb5c0e12d62a448eaa0e260346bf5dcc0feb', 'qwen3_coder')) as m(repo, revision, parser) where seat.config->'variant'->>'format' = 'safetensors' and seat.config->'variant'->'source'->>'repo' = m.repo and seat.config->'variant'->'source'->>'revision' = m.revision and seat.config->'variant'->'tool_call_parser' is null);
update seat set config = jsonb_set(config, '{variant,tool_call_parser}', to_jsonb(m.parser)) from (values ('deepseek-ai/DeepSeek-V4-Flash-0731', '7872f01b1d1fe23eabc4c98b48bffcef5a386062', 'deepseek_v4'), ('zai-org/GLM-4.7-Flash', '7dd20894a642a0aa287e9827cb1a1f7f91386b67', 'glm47'), ('openai/gpt-oss-120b', 'b5c939de8f754692c1647ca79fbf85e8c1e70f8a', 'openai'), ('openai/gpt-oss-20b', '6cee5e81ee83917806bbde320786a8fb61efebee', 'openai'), ('ibm-granite/granite-4.0-350m', 'bd8a1497065c0d6ba1ef19af6b0d2b14bacf71c2', 'granite4'), ('Qwen/Qwen3-0.6B', 'c1899de289a04d12100db370d81485cdf75e47ca', 'hermes'), ('Qwen/Qwen3-Coder-30B-A3B-Instruct', 'b2cff646eb4bb1d68355c01b18ae02e7cf42d120', 'qwen3_coder'), ('Qwen/Qwen3-Coder-Next', 'a7fbcb5c0e12d62a448eaa0e260346bf5dcc0feb', 'qwen3_coder')) as m(repo, revision, parser) where seat.config->'variant'->>'format' = 'safetensors' and seat.config->'variant'->'source'->>'repo' = m.repo and seat.config->'variant'->'source'->>'revision' = m.revision and seat.config->'variant'->'tool_call_parser' is null;
```

### Migration 30: what a node holds

A node reports the files its store holds whole (`Inventory`), once it
registers and whenever that changes: the fleet as reported, so it records
no change. The api reads it against the recipes to tell which models a node
has on disk (`listNodeDownloads`). It is kept as the node last sent it, one
file a line, `<sha256> <bytes>`, in the order of their sha256; at most 4096
lines, about 300 KiB. How many and their size together are kept beside it,
for a node's summary, which is read with every report it makes.

```sql
create table node_inventory (
  node        text primary key references node,
  blobs       text not null,          -- "<sha256> <bytes>" a file, a line, by sha256
  files       integer not null,       -- how many lines
  bytes       bigint not null,        -- their sizes together
  reported_at timestamptz not null
);
```

### Migration 31: which conversation a request in flight is a turn of

A request in flight names the conversation it is a turn of (its
`prompt_cache_key`, the usage record's `conversation`), so a live view tells
a conversation running from one whose turns have ended. A row from before,
or a request that named none, has none.

```sql
alter table in_flight add column conversation text not null default '';
```

### Migration 32: arrangements

What the operator wants the whole fleet for (`ArrangementWants`: pins and
roles), kept under an id (`putArrangement`) to be planned again on demand
(`planSavedArrangement`), never on its own. Each plan records when it was
made and the fleet it was made against, a digest of the nodes that can take
a model, their memory for models, what is placed and the links checked; a
later read compares the fleet now, so the admin UI can say the fleet has
changed since. Saving the wants again clears that record and gives them a
new revision (a random token, never one a deleted arrangement had); a plan
is recorded only on the revision it planned, so a plan of older wants that
finishes after a save, on any api instance, does not mark the newer ones
planned. A removed
arrangement's row goes; its id may be used again.

```sql
create table arrangement (
  id            text primary key,
  name          text not null,
  body          jsonb not null,               -- ArrangementWants, as the api checked it
  created_at    timestamptz not null,
  updated_at    timestamptz not null,
  revision      text not null,                -- the wants' revision: new with every save
  planned_at    timestamptz,                  -- when it was last planned
  planned_basis text not null default ''      -- the fleet it was planned against, a digest
);
```

### Migration 33: a node's capacity is its seats'

A node has no in-flight cap of its own: it serves each seat up to the
seat's concurrency, so the coordinator's cap goes. A placement's seat keeps
its row's `concurrency` as it was, unread: what it serves at once is what
its runtime is started with (lib/concurrency), derived from its config
wherever it is counted, so a seat placed before is served at its runtime's
concurrency without being placed again.

```sql
alter table node drop column max_in_flight;
```

### Migration 34: no retired system project where it holds nothing

Migration 23 made `voice-system`, a global project for the requests voice
makes for itself, and migration 24 retired it for each project's own
system key, so a store made since replays both and ends with an archived
project nobody made. It goes, with its key and what hangs off them alone
(their limits, a budget), unless something was recorded under it: a
request, its usage, peek, annotation, title or annotation step, a budget or
limit spent, a change to it, a child of it, or an annotator or rule naming
it. A store where it holds any keeps it, archived and its key revoked, as
before. Its id stays refused to a caller either way (`createProject`,
`409`). Each project's own `-system` key is untouched.

```sql
with retired as (
  select p.id from project p
  where p.id = 'voice-system' and p.internal
    -- nothing was ever recorded under it, or under a key of it
    and not exists (select 1 from usage u where u.project = p.id or u.key in (select k.id from api_key k where k.project = p.id))
    and not exists (select 1 from request q where q.project = p.id or q.key in (select k.id from api_key k where k.project = p.id))
    and not exists (select 1 from in_flight f where f.project = p.id or f.key in (select k.id from api_key k where k.project = p.id))
    and not exists (select 1 from peek k where k.project = p.id)
    and not exists (select 1 from annotation a where a.project = p.id)
    and not exists (select 1 from annotation_answer a where a.project = p.id)
    and not exists (select 1 from annotation_step a where a.project = p.id)
    and not exists (select 1 from annotation_turn a where a.project = p.id)
    and not exists (select 1 from conversation_title t where t.project = p.id)
    and not exists (select 1 from budget_state b where b.project = p.id)
    and not exists (select 1 from limit_state s join "limit" l on l.id = s.limit_id where l.project = p.id or l.key in (select k.id from api_key k where k.project = p.id))
    -- nor was it changed, made a parent, or named by an annotator or a rule
    and not exists (select 1 from change c where c.target = 'projects/' || p.id or c.target like 'projects/' || p.id || '/%')
    and not exists (select 1 from policy_change c where c.target = 'projects/' || p.id or c.target like 'projects/' || p.id || '/%')
    and not exists (select 1 from project c where c.parent = p.id)
    and not exists (select 1 from annotator a where a.body::text like '%"' || p.id || '"%')
    and not exists (select 1 from annotator_version a where a.body::text like '%"' || p.id || '"%')
    and not exists (select 1 from annotation_rule r where r.body::text like '%"' || p.id || '"%')
),
retired_key as (
  select k.id from api_key k join retired r on k.project = r.id
),
retired_limit as (
  delete from "limit" l where l.project in (select id from retired) or l.key in (select id from retired_key) returning l.id
),
retired_budget as (
  delete from budget b where b.project in (select id from retired) returning b.project
),
retired_keys as (
  delete from api_key k where k.id in (select id from retired_key) returning k.id
)
delete from project p where p.id in (select id from retired);
```

### Migration 35: the name a request in flight asked for its model by

A request in flight keeps the name it asked for its model by, when that is
a name its project gives one (`alias`), beside the catalog model it is
routed as (`model`), so the `request` event tells both as its usage record
will (`requested_model`, `resolved_model`). A row from before, or a request
that named a model itself, has none.

```sql
alter table in_flight add column alias text not null default '';
```

### Migration 36: hosted tools' settings

The operator's settings for the hosted tools voice runs itself for the
admin UI's Chat (api/web_fetch.hl): whether `web_fetch` is on, the most
fetches one request makes, a fetch's timeout and size caps, and the
denylist (`PUT /admin/v1/tools`). One row, its body the `ToolSettings`
last set; no row means none was set, and voice's defaults hold (on, 8
fetches, 15 s, 2 MiB read, 40,000 characters returned, nothing denied).
Each request reads it, so a change takes the next request.

```sql
create table tool_settings (
  id    boolean primary key default true check (id),
  body  jsonb not null
);
```

### Migration 37: coding attempts

(Dropped by migration 45, with the tables below, as coding attempts left voice.)

An **attempt** is one run of an agentic coding harness on a repository
(`openapi.yaml`, `CodingAttempt`): a caller asks for it (`createAttempt`), an api
instance starts it on a harness seat with room (`start_attempt`, under an
advisory lock on the seat, so two instances never start more than its
concurrency), and the seat's node reports it through the node plane until
it ends. A row survives an api restart; a running attempt whose node stops
reporting, or registers again, is ended `failed`. Its transcript is kept
bounded: the last 2000 events, the oldest dropped first (`dropped` counts
them), and `transcript_digest` is the sha256 of what is kept, written once
it ended. Its commits are held as a git bundle, base64, until the caller
fetches it or a day passes.

```sql
create table attempt (
  id                text primary key,
  project           text not null,
  key               text not null,
  state             text not null,                -- queued | running | done | failed | cancelled
  body              jsonb not null,               -- AttemptCreate, as the api checked it
  harness           text not null default '',     -- the harness asked for, '' for any
  model             text not null default '',     -- the catalog model asked for, '' for any
  node              text not null default '',     -- where it runs, once started
  seat              text not null default '',
  account           text not null default '',
  ran               text not null default '',     -- the harness that ran it
  phase             text not null default '',     -- what its node is doing now
  branch            text not null,
  base_sha          text not null default '',
  head_sha          text not null default '',
  summary           text not null default '',
  failure           text not null default '',
  tokens_reported   boolean not null default false,
  input_tokens      bigint not null default 0,
  output_tokens     bigint not null default 0,
  wall_ms           bigint not null default 0,
  transcript_digest text not null default '',     -- sha256 of the stored transcript, once it ended
  events            bigint not null default 0,    -- the transcript's last sequence number
  dropped           bigint not null default 0,    -- its oldest events dropped past the bound
  cancel            boolean not null default false,
  created_at        timestamptz not null,
  started_at        timestamptz,
  ended_at          timestamptz,
  reported_at       timestamptz,
  deadline_at       timestamptz not null
);
create index attempt_queued on attempt (created_at) where state = 'queued';
create index attempt_running on attempt (node, seat) where state = 'running';
create index attempt_project on attempt (project, created_at desc);

create table attempt_event (
  attempt text not null references attempt (id) on delete cascade,
  seq     bigint not null,
  at      timestamptz not null,
  kind    text not null,                          -- text | tool | note | error
  text    text not null,
  primary key (attempt, seq)
);

create table attempt_bundle (
  attempt    text primary key references attempt (id) on delete cascade,
  bundle     text not null,                       -- the git bundle, base64
  bytes      bigint not null,
  created_at timestamptz not null
);
```

### Migration 38: an attempt's failure kind

(Dropped by migration 45, with its table, as coding attempts left voice.)

A failed attempt names why for a program as well as for a person
(`openapi.yaml`, `CodingAttempt.failure_kind`, `AttemptFailureKind`):
`failure_kind` is one of those values once `state` is `failed`, and `''`
otherwise. The node says it in its failed end (`AttemptReport`), `internal`
when it names none; the api says it for what it ends itself (a deadline
passed in the queue, a revoked key, a lost node). Rows that failed before
it are given the kind their `failure` names, where voice wrote that text
itself and it says one kind alone, and `internal` otherwise.

```sql
alter table attempt add column failure_kind text not null default '';  -- one of CodingAttempt.failure_kind once failed, empty otherwise

-- attempts that failed before: the kind named by the text of their failure,
-- where voice wrote that text itself, else internal
update attempt set failure_kind = case
  when failure = 'its deadline passed before a seat took it' or failure = 'it passed its deadline' then 'past_deadline'
  when failure like 'the harness used more than its budget of %' then 'over_budget'
  when failure = 'its project or key is no longer active' then 'key_revoked'
  when failure in ('its node stopped reporting it', 'its node restarted while it ran', 'the node stopped while it ran') then 'node_lost'
  when failure = 'the harness made no change' then 'no_changes'
  when failure like 'the repository could not be fetched at %' or failure = 'the base is not a commit' then 'repo_unavailable'
  when failure like 'login % holds no % on this node: %' or failure like 'login %''s % could not be copied'
    or failure like 'the node''s vault holds no login % for this seat' or failure = 'the login could not be written privately for the harness' then 'login_unavailable'
  when failure like 'the harness exited with code 125%' or failure = 'the harness exited with code 127: docker could not be started'
    or failure = 'this node has no docker: attempts run in a container' or failure like 'the image % could not be built: %'
    or failure like 'the attempt''s network could not be made: %' or failure like 'the attempt''s egress proxy could not %' then 'sandbox_failed'
  when failure like 'the commits'' bundle is over 6 MiB%' then 'bundle_too_large'
  when failure like 'the harness exited with code %' or failure like 'the harness was silent for more than % s'
    or failure like 'the workspace''s commits could not be taken: %' or failure = 'the harness''s commits do not build on the base'
    or failure like 'what the harness left could not be committed: %' then 'harness_failed'
  else 'internal'
end
where state = 'failed';
```

### Migration 39: a model's recordings, paged

`/admin/v1/peeks` lists a model's recordings (`model`, the catalog model each
request was routed as) a page at a time, newest first and by request id within
a second, each page past the last one's final recording.

```sql
create index peek_by_model on peek (model, created_at desc, request_id);
```

### Migration 40: the ledger, summed by the hour

What a project, a key or a model used over a day or a month is read from
`usage_hourly`, not from the ledger: one row per project, key, model (the
model that served, else the one asked for, as a summary's `model` group
names it), currency and hour (`date_trunc('hour', created_at, 'UTC')`), its
requests, the failed among them (ended other than `served` or
`incomplete`), its tokens and its spend. `GET /admin/v1/usage/totals` sums
the hours a range covers, so its totals are to the hour.

A trigger keeps it: each row the ledger takes is added to its hour in the
transaction that inserts it (an upsert that adds), so the rollup is never
behind the ledger, whichever api instance, or version of one, wrote the
row. A row the ledger already holds is not inserted again (`on conflict
(id) do nothing`), so it is never counted twice, and a write retried after
a lost connection adds nothing. The ledger is append-only: no transaction
updates or deletes a row once written (a request's row is written once,
when it ends, `Settle`), so the rollup has no change to follow. Rows are not
pruned; were the ledger ever pruned, the hours stay, so totals outlive the
rows they were summed from. An estimated input is written as 0 in
`input_tokens` (the record says it, `input_tokens_estimated`), and an
output voice counted as 0 in `output_tokens` and `reasoning_tokens`
(`output_tokens_estimated`), so the rollup's sums, as a summary's, count
only what engines reported.

The migration sums the ledger written before it into the rollup in the
same transaction that makes the trigger, whose lock on `usage` holds every
insert off until it commits: a row is in the backfill or added by the
trigger, never both.

```sql
create table usage_hourly (
  project             text not null,
  key                 text not null,
  model               text not null,                 -- the model that served, else the one asked for
  currency            text not null,
  hour                timestamptz not null,          -- date_trunc('hour', created_at, 'UTC')
  requests            bigint not null default 0,
  failed_requests     bigint not null default 0,     -- those that ended other than served or incomplete
  input_tokens        bigint not null default 0,
  cached_input_tokens bigint not null default 0,
  output_tokens       bigint not null default 0,
  reasoning_tokens    bigint not null default 0,
  price_micros        bigint not null default 0,
  primary key (project, key, model, currency, hour)
);
create index usage_hourly_by_project on usage_hourly (project, hour);
create index usage_hourly_by_hour on usage_hourly (hour);

-- each row the ledger takes, added to its hour in the transaction that
-- inserts it; a row it already had (on conflict do nothing) inserts none
create function usage_hourly_add() returns trigger language plpgsql as '
begin
  insert into usage_hourly as h (project, key, model, currency, hour, requests, failed_requests,
                                 input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, price_micros)
  values (new.project, new.key, coalesce(new.served->>''model'', new.requested_model), new.currency,
          date_trunc(''hour'', new.created_at, ''UTC''), 1,
          case when new.status in (''served'', ''incomplete'') then 0 else 1 end,
          new.input_tokens, new.cached_input_tokens, new.output_tokens, new.reasoning_tokens, new.price_micros)
  on conflict (project, key, model, currency, hour) do update set
    requests = h.requests + excluded.requests,
    failed_requests = h.failed_requests + excluded.failed_requests,
    input_tokens = h.input_tokens + excluded.input_tokens,
    cached_input_tokens = h.cached_input_tokens + excluded.cached_input_tokens,
    output_tokens = h.output_tokens + excluded.output_tokens,
    reasoning_tokens = h.reasoning_tokens + excluded.reasoning_tokens,
    price_micros = h.price_micros + excluded.price_micros;
  return null;
end';
create trigger usage_hourly_add after insert on usage for each row execute function usage_hourly_add();

-- the ledger written before it, summed: the trigger's lock on usage holds
-- off every insert until this commits, so each row is counted once
insert into usage_hourly (project, key, model, currency, hour, requests, failed_requests,
                          input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, price_micros)
select project, key, coalesce(served->>'model', requested_model), currency, date_trunc('hour', created_at, 'UTC'),
       count(*), count(*) filter (where status not in ('served', 'incomplete')),
       sum(input_tokens), sum(cached_input_tokens), sum(output_tokens), sum(reasoning_tokens), sum(price_micros)
from usage
group by 1, 2, 3, 4, 5;
```

### Migration 41: since when a seat is in its state

A seat's state keeps when it began, `since`: the time of the node's report
that changed its status or its reason. A report that repeats the status
and the reason the row holds keeps it, so a seat stuck starting for an hour
reads as such. The api stamps it from its own clock, as it writes the
report; a row from before is given the time of its last report, the best
known. A row written without one (an api from before, while instances are
replaced) begins now.

```sql
alter table seat_state add column since timestamptz not null default now();
update seat_state set since = reported_at;
```

### Migration 42: the key of an attempt's run

(Dropped by migration 45, with its table, as coding attempts left voice.)

A harness whose model calls go to voice (its definition's `login.kind` is
`voice`) runs under a key voice mints for the attempt as a node claims it:
the attempt's project's, for the caller plane's inference routes alone. The
key is the attempt's, not a project key: no `api_key` row holds it, so a
project's keys never fill with them. Its secret is handed to the node once,
in the claim's answer; the row keeps only its sha256, `run_digest`, set as
the attempt starts and emptied as it ends (done, failed, cancelled, or its
node lost), so the key names nobody from then on. Its requests are charged
as the key that asked for the attempt, the attempt their conversation.

```sql
alter table attempt add column run_digest text not null default '';  -- sha256 of the key voice minted for its run while it runs, empty otherwise
create unique index attempt_by_run_digest on attempt (run_digest) where run_digest <> '';
```

### Migration 43: CLI recipes

(Dropped by migration 45, with the tables it made and changed, as coding attempts left voice.)

A **CLI recipe** is an agentic coding CLI as data (`openapi.yaml`,
`HarnessDefinition`): where it may run (its backends: a container voice
builds, or the node's own machine), its argv and permission policy, how a
login and a model reach it, and how its output is read. Coding attempts run
them; a harness seat names one by its id (its config's `harness`). One row
per recipe, its body the recipe as lib/harness checked it. Voice's own are
read from its `harnesses` directory at each start of the api and written
here, `origin` `shipped`: added enabled, their bodies replaced as the files
say, never an operator's of the same id; they are read-only, disabled or
duplicated into one of the operator's. The operator's, `operator`, are
made, edited and removed on the admin plane (`/admin/v1/cli-recipes`). A
disabled recipe's seats take no new attempt. A recipe a seat names is never
removed, only disabled. At most 64.

Recipes change while attempts run, so an attempt keeps, as it starts, what it
started with: whether its CLI's model calls go to voice (`routed`, its
recipe's `login.kind` `voice`), which decides how its run is metered (the
ledger counts those calls, and the attempt's own record none of their
tokens), and the sha256 of the recipe it was handed (`recipe_digest`). It is
settled by them whatever becomes of the recipe after: edited, disabled or
removed. An attempt running as the store migrates is routed when it holds a
run's key (migration 42), as only such an attempt does.

```sql
create table cli_recipe (
  id         text primary key,
  body       jsonb not null,                       -- the recipe, as lib/harness checked it
  origin     text not null check (origin in ('shipped', 'operator')),
  enabled    boolean not null default true,        -- a disabled recipe's seats take no new attempt
  created_at timestamptz not null,
  updated_at timestamptz not null
);

alter table attempt add column routed boolean not null default false;  -- its CLI's model calls go to voice, metered by the ledger: fixed as it starts
alter table attempt add column recipe_digest text not null default '';  -- sha256 of the CLI recipe it started with, '' until it starts
update attempt set routed = true where run_digest <> '';
```

### Migration 44: a seat's requests

The Recipes page shows how fast a variant generates where it has been
placed (`TargetFit.speed`): measured from the ledger, the requests the
placement's seat served (`served.seat`) since the placement was made, at
most the last seven days, the newest 500 of them. This index reads one
seat's rows, newest first, without scanning the ledger.

```sql
create index usage_by_served_seat on usage ((served->>'seat'), created_at desc);  -- a seat's requests, newest first: the speed a placement measured
```

### Migration 45: coding attempts leave voice

Voice no longer runs coding harnesses: a harness is a client of voice's
API, run outside it, and its model calls are requests like any other.
Coding attempts, their transcripts and bundles, and the CLI recipes they
ran (migrations 37, 38, 42 and 43) are dropped with their indexes. The
ledger keeps the records attempts settled (`endpoint` `attempt`): it is
append-only, and its hourly rollup counts them. A seat on a `harness`
engine is configuration, kept: no node offers that engine now, which its
problems say, and the operator removes it. A `claude-cli` seat the admin
UI made with `harness: claude` in its config kept serving then: its node
read the token's entry from its `login`. (The claude-cli engine has since
been removed with no migration, as it kept nothing of its own in the
store: such a seat is configuration like a harness seat, and its problems
say no node offers its engine.)

```sql
drop table attempt_bundle;
drop table attempt_event;
drop table attempt;
drop table cli_recipe;
```

### Migration 46: the annotators leave voice

Voice no longer annotates requests: no decision model is asked about a
request once it is answered, and no conversation is titled. The
annotators, their versions and rules, the annotations with their answers,
held inputs, steps and turns, and the conversations' titles (migrations
23 to 26) are dropped with their indexes, and so are the project's and
the key's `annotate` columns. Each project's system key stays: the ledger
keeps the requests voice made under it, apart from its callers', and the
hourly rollup counts them. Recorded requests (`peek`, migration 16) stay:
they are the operator's own reading of what a project sent, not the
annotators'.

```sql
drop table annotation_answer;
drop table annotation_input;
drop table annotation;
drop table annotation_step;
drop table annotation_turn;
drop table conversation_title;
drop table annotator_version;
drop table annotator;
drop table annotation_rule;
alter table project drop column annotate;
alter table api_key drop column annotate;
```

### Migration 47: the board, and where a conversation is

Queue routing's two tables (The board, Where a conversation is): the
brain's versioned board, which replaces the route table once the push path
goes, and each conversation's seat, by the hash of its key. Nothing reads
either on a request's path yet; the route table stays.

```sql
create table board (
  id      boolean primary key default true check (id),
  version bigint not null,
  at      timestamptz not null,
  body    jsonb not null
);

create table seat_conversation (
  conversation text primary key check (length(conversation) = 32 and conversation !~ '[^0-9a-f]'),  -- 32 hex digits of a hash of the affinity key
  seat         text not null,         -- <node>/<seat> its last turn was granted to
  at           timestamptz not null
);
create index seat_conversation_by_seat on seat_conversation (seat, at);
```

### Migration 48: the protocol a node registered with

Queue routing's step (d) (docs/design/queue-routing.md, Migration): the
api queues a request when every seat that could serve it is on a node of
protocol 3, so it keeps the protocol each node last registered with. A
node registered before this migration has none (null, which is not 3)
until it registers again, and its seats' requests are offered as before.

```sql
alter table node_state add column protocol integer;  -- the protocol the node last registered with (2 or 3); null before migration 48
```

### Migration 49: how a seat pulls, and how fast it reads a prompt

Queue routing's step (e) (docs/design/queue-routing.md, Observability, The
window): a node of protocol 3 reports, per seat on its heartbeat, how the
seat pulls (`SeatState.pull`: its state, the plan version it follows, its
queues) and its measured prefill rate (`SeatState.prefill_rate`). The admin
plane shows both with the seat; the api sets a conversation's window from
its home seat's rate. A report that carries neither (the seats' report as
the node applies an assignment, or a node of protocol 2) keeps what the
row holds.

```sql
alter table seat_state add column pull jsonb;            -- how the seat pulls, as its node last reported it (protocol.yaml SeatPull); null for a node of protocol 2
alter table seat_state add column prefill_rate integer;  -- input not cached read a second, as its node last measured it; null until it has
```

### Migration 50: the route table goes

Queue routing's step (f) (docs/design/queue-routing.md, Migration): every
request is queued and seats pull their work, so the brain writes no route
table and the api reads none. Its row goes with the push path (`serve`,
`ServeAck`, the offer loop) and `GET /admin/v1/routes`. A brain of an
older release still running against a store at this migration fails its
tick at the table's write, and its whole transaction rolls back: it
writes neither liveness nor the board, and, holding the lock, keeps the
new brain standing by until it stops. Upgrade the brain with the api.

```sql
drop table route_table;
```

### Migration 51: the media contracts

A catalog model may answer audio or make images: its `contract` is
`transcription` (a model that answers `POST /v1/audio/transcriptions`) or
`image` (one that answers `POST /v1/images/generations`), beside
`generative` and `decision` (migration 20). The api refuses a request to
the wrong surface before it is routed, so the store holds the contract and
nothing else about it. The check migration 20 made inline, which Postgres
named for its table and column, is dropped and made again over the four.

```sql
-- the inline check migration 20 made, named by Postgres for its table and column
alter table catalog_model drop constraint catalog_model_contract_check;
alter table catalog_model add constraint catalog_model_contract_check
  check (contract in ('generative', 'decision', 'transcription', 'image'));
```

### Migration 52: the ledger's media units

A model is priced in the unit of what it answers, and its row counts that
unit: `audio_ms`, the milliseconds of audio a transcription's engine
measured, and `images`, the images an image request made; 0 for any other
request. The hourly rollup (migration 40) sums both beside the tokens, so
totals read a transcription model's minutes and an image model's images as
they read a text model's tokens. As an estimated input is written as 0
(`input_tokens_estimated`), an audio duration voice measured itself is 0
in `audio_ms` (`audio_ms_estimated`), so the sums count only what engines
reported. The trigger is made again, summing the two new columns; the
rows written before are 0 in both, so the hours already summed are right
as they stand, and nothing is backfilled.

```sql
alter table usage add column audio_ms bigint not null default 0;  -- a transcription's audio, in milliseconds, as its engine measured it; 0 for any other request
alter table usage add column images bigint not null default 0;    -- an image request's images made; 0 for any other request
alter table usage_hourly add column audio_ms bigint not null default 0;
alter table usage_hourly add column images bigint not null default 0;

-- the trigger of migration 40, summing the two new columns with the rest;
-- every row written before this migration is 0 in both, so the hours
-- already summed need no backfill
create or replace function usage_hourly_add() returns trigger language plpgsql as '
begin
  insert into usage_hourly as h (project, key, model, currency, hour, requests, failed_requests,
                                 input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, price_micros,
                                 audio_ms, images)
  values (new.project, new.key, coalesce(new.served->>''model'', new.requested_model), new.currency,
          date_trunc(''hour'', new.created_at, ''UTC''), 1,
          case when new.status in (''served'', ''incomplete'') then 0 else 1 end,
          new.input_tokens, new.cached_input_tokens, new.output_tokens, new.reasoning_tokens, new.price_micros,
          new.audio_ms, new.images)
  on conflict (project, key, model, currency, hour) do update set
    requests = h.requests + excluded.requests,
    failed_requests = h.failed_requests + excluded.failed_requests,
    input_tokens = h.input_tokens + excluded.input_tokens,
    cached_input_tokens = h.cached_input_tokens + excluded.cached_input_tokens,
    output_tokens = h.output_tokens + excluded.output_tokens,
    reasoning_tokens = h.reasoning_tokens + excluded.reasoning_tokens,
    price_micros = h.price_micros + excluded.price_micros,
    audio_ms = h.audio_ms + excluded.audio_ms,
    images = h.images + excluded.images;
  return null;
end';
```

### Migration 53: the endpoints a node knows

Two request kinds join `responses` and `decision` on the node protocol:
`transcription` and `image` (protocol.yaml `Serve.endpoint`). A node from
before them reads neither: it acks and drops a ticket whose `endpoint` it
does not know, as one that is not a ticket, so on a shared work queue one
such node would silently lose requests. A node now registers the endpoints
it serves (`Registration.endpoints`), and the api keeps them with the node;
it queues a `transcription` or `image` request only while every seat that
could pull its ticket is on a node that registered the endpoint, and
refuses it otherwise (`503 no_eligible_seat`), naming the seat whose node
needs upgrading. A node registered before this migration, or one that
sends no list, has none on record (null), which is read as `responses` and
`decision`, the two every node of protocol 3 serves and every list names.

```sql
alter table node_state add column endpoints jsonb;  -- the Serve.endpoints the node last registered as known (protocol.yaml Registration.endpoints); null for one registered before migration 53, which knows responses and decision
```

### Migration 54: how long a seat takes to load

Dynamic placement's step 2 (docs/design/dynamic-placement.md, Load times
and the estimate): the api records each load of a placement's seat, so
the scheduler can say when a model it starts will be up, and later which
to keep. The node measures each load itself (protocol.yaml `SeatLoad`):
from the moment its runner starts the seat's server to the moment the
server answers its first checks and the seat goes `up`, on its own
monotonic clock, with the model, variant and runtime it started the
server with. Fetching the seat's files and readying its inputs come
before and are not part of it, and a server that ends before `up`
reports none. The node reports a seat's last load on every report of its
state until a newer one replaces it, and the api records each once, by
its node, seat and `id` (the server's start by the node's clock, in
microseconds): a report sent again, a heartbeat after the seats' report,
one naming an assignment the node has since moved past, one after the
node registered again, or one after the seat was removed and made again
under the same id all record nothing more; and a load first reported
under an assignment the node has since moved past is recorded all the
same, as it is what the node loaded. What is recorded is what
the node said it loaded, never what the seat's config names when the
report arrives, so the order reports arrive in, and which api instance
takes them, cannot credit one variant's load to another.

A seat's load time is the median of the latest five loads of its model's
variant under its runtime on its node, by any seat there (the latest by
`recorded_at`, when the api first took each), and the admin plane shows
it with the seat (`SeatView.load_ms` and `loads`), read by what the
seat's config names now. Rows are kept: a load takes minutes, and their
history is what residency will be decided from.

```sql
create table seat_load (
  node        text not null references node,
  seat        text not null,
  id          bigint not null,          -- the load's id on its node (protocol.yaml SeatLoad.id): when its server was started, in microseconds of the node's clock
  model       text not null,            -- what the node loaded, as it reported it (its config's model)
  variant     text not null,            -- its config's variant.id, distinct within the model's recipe
  runtime     text not null,            -- its config's runtime.id
  load_ms     bigint not null check (load_ms >= 0),  -- from its server's start to its up, by the node's monotonic clock
  recorded_at timestamptz not null default now(),    -- when the api first took it
  primary key (node, seat, id)
);
create index seat_load_recent on seat_load (node, model, variant, runtime, recorded_at desc);
```

### Migration 55: standby seats

A managed seat whose config says `standby` (protocol.yaml
`ManagedConfig.standby`) is fetched, verified and readied on its node and
not started: its node reports it `standby`, a seat that serves nothing and
is never ready for a request. A node from before would start every seat it
is assigned, so a node now registers what it does beyond its endpoints
(`Registration.features`, `standby` among them), and the api keeps the
features it knows with the node: it refuses a seat on standby on a node
that has not registered `standby`, and assigns one it holds already to
such a node disabled. A node registered before this migration, or one that
sends no list, has none on record (null).

A seat records the node's assignment version that carries its config as it
is (`config_version`), set in the same transaction that makes the seat or
changes it and bumps the node's assignment version: a report of an older
version (the seat's previous incarnation's, or its previous config's,
delayed) never makes the seat ready, so a seat removed and made again
under the same id is ready only on its own node's word of the new
assignment. Rows from before take their node's current assignment version.

A seat's state records the assignment version of the report that wrote it
(`report_version`; a report naming none keeps the row's), and a ready
status counts only while that is not below the seat's `config_version`
(store.hl `status_for`): a seat changed in place is not ready, nor are its
tools advertised, on its old config's word, until its node reports it
under the assignment that carries the change. Rows from before name no
report version (null), and a ready status with none counts for nothing:
what a node reported before the upgrade may describe a config it has since
replaced (it may have acknowledged the newer assignment with no seats), so
a seat ready before is unready from the upgrade until its node's next
versioned report, normally its next heartbeat; never falsely ready.

```sql
alter table seat_state drop constraint seat_state_status_check;
alter table seat_state add constraint seat_state_status_check
  check (status in ('starting', 'fetching', 'standby', 'up', 'down', 'disabled', 'paused', 'refused'));
alter table node_state add column features jsonb;  -- what the node last registered it does beyond its endpoints, of what the api knows (protocol.yaml Registration.features); null for none, as a node from before migration 55
alter table seat add column config_version integer;  -- the node's assignment version that carries the seat's config as it is: a report of an older one makes it no readier (store.hl put_seat_report)
update seat s set config_version = n.assignment_version from node n where n.id = s.node;
alter table seat_state add column report_version integer;  -- the assignment version of the report that wrote the row; null for none, as every row from before migration 55: a ready status counts only while it is not null and not below its seat's config_version (store.hl status_for), so a seat ready before the upgrade is ready again on its node's next versioned report, never on its word from before
```

### Migration 56: a node serves a model once

A node serves a model once: no two live placements place one model on one
node, a pinned placement's on its leader and its follower alike, a dynamic
one's each of its models on its node. The api checks it before it places,
and two api instances placing at once both pass that check, so the store
holds it: a placement's row claims each of its node's models in the
transaction that inserts it, the claim's primary key refuses a second, and
its removal gives them back. A training placement (its body's `kind`)
claims none: it serves none of its bases, so it stands beside a placement
that serves one, and that one beside it. Of two transactions claiming one, the second
waits on the first and finds it taken once it commits.

The live placements migrated claim what they place. Two of them that
place one model on one node already (two api instances placed them at
once before this) cannot both hold it, and neither is the store's to drop:
the migration fails, naming each such model, node and the placements that
share it, and changes nothing; the operator removes all but one of each and
migrates again. Claiming one and skipping the other would leave a live
placement that claims nothing, whose model a removal of the other frees
while it still runs.

A seat's state keeps the inputs its node last said it has verified for the
seat (`SeatState.verified`: lib/work `inputs_key` of the config they are
of), apart from its status. What a seat on a node is known to have fetched
and readied, which a placement's disk is judged by, is read from it alone,
and only when it is the key of the seat's config now: a seat `up` on the
server of a config it was re-placed from has verified the old inputs, not
the new; a node that says none verified, as one from before, vouches for
nothing. The inputs a report names are written by the rule a ready status
is: only by a report of the version that carries the seat as it is
(`seat.config_version`, migration 55), or a later one; any other report,
one naming no version or one of a seat removed and made again under its
id, keeps those the seat holds or clears them, and never names new ones.
And they count as a ready status does (`verified_for`, `status_for`'s rule):
only from a row a report of that version, or a later one, wrote.

```sql
create table placement_claim (
  node      text not null,
  model     text not null,
  placement text not null references placement (id),  -- the live placement that places the model there
  primary key (node, model)                             -- a node serves a model once
);
create index placement_claim_placement on placement_claim (placement);
create temporary view placement_live_claim as
  select n.node, p.model, p.id
    from placement p, jsonb_array_elements_text(p.body->'nodes') as n(node)
   where p.removed_at is null and p.model <> ''
  union all
  select n.node, m->>'model', p.id
    from placement p, jsonb_array_elements_text(p.body->'nodes') as n(node), jsonb_array_elements(p.body->'models') as m
   where p.removed_at is null and p.body->>'kind' = 'dynamic';
do '
declare
  shared text;
begin
  select string_agg(model || '' on node '' || node || '': '' || ids, ''; '' order by node, model)
    into shared
    from (select node, model, string_agg(id, '' and '' order by id) as ids
            from placement_live_claim
           group by node, model
          having count(*) > 1) d;
  if shared is not null then
    raise exception ''live placements place one model on one node, which serves a model once: %. Remove all but one of each, then migrate again'', shared;
  end if;
end';
insert into placement_claim (node, model, placement)
  select node, model, id from placement_live_claim;
drop view placement_live_claim;
alter table seat_state add column verified text;  -- the inputs its node last said it has verified for the seat (protocol.yaml SeatState.verified, lib/work inputs_key of their config), whatever its status; null for none
```

### Migration 57: interest

Dynamic placement's step 5 (docs/design/dynamic-placement.md, Interest): a
caller's want of a model that a dynamic placement lists and does not run
now. The api records one where it would refuse a request for want of a
seat (`503 model_not_loaded`), and `POST /v1/open-interest` records one
ahead of need; the scheduler (the brain, step 6) weighs them to choose
what each dynamic placement runs next, and deletes those its choice
answers.

A row is one key's interest in one model, and keeps `placements`: the
ids of the dynamic placements whose seat for that model would admit the
request (its account, its data class, its endpoint), sorted, so a request
that named account A is never counted, or consumed, by a placement that
spends B. The key, the model and that set are unique (`interest_once`),
the set by `placements_key`, the sha256 of the list as the api writes it
(its ids sorted, `["a", "b"]`): an index entry of fixed size, since a list
of as many ids as voice holds placements would pass the 2,704 bytes a
B-tree entry may take, and its insert would fail with the interest in it:
the same key asking again under the same constraints renews its row in
one statement (`INSERT ... ON CONFLICT DO UPDATE`), keeping its id and when
it was first asked, taking the newest `metadata` (the caller's own object,
untouched) and the later lease; asking under other constraints (account B
where it asked A) holds a second row. A request's renewal keeps the weight
an explicit interest set; an explicit one sets it.

`lease_until` is when it was last asked plus twice its `Retry-After`, so a
caller retrying on schedule keeps it live. A lapsed row is never counted:
every read takes only rows whose lease is not past, and a renewal that
finds its row lapsed replaces it whole (a new id, asked anew). The brain,
voice's one singleton, deletes the lapsed once a minute in its tick; no
read depends on it. Interests are never in the change log: they are the
callers', not configuration. The scheduler reads a model's live interests
by `interest_by_model`; what each live dynamic placement's models are
asked for is summed over every live interest in one aggregate (each
interest once per placement it names, `jsonb_array_elements_text`), never
from a page of rows.

```sql
create table interest (
  id             text primary key,
  model          text not null,        -- the catalog model asked for (one asked by an alias, as what it names)
  project        text not null,        -- the asking key's project
  key            text not null,        -- the asking key
  placements     jsonb not null check (jsonb_typeof(placements) = 'array'),  -- the ids of the dynamic placements whose seat would admit it, in order
  placements_key text not null check (length(placements_key) = 64 and placements_key !~ '[^0-9a-f]'),  -- the sha256, in hex, of that list as the api writes it: the set's identity, of a fixed size however many ids it holds
  weight         integer not null default 1 check (weight between 1 and 10),
  metadata       jsonb not null default '{}',  -- the caller's metadata, untouched
  first_at       timestamptz not null, -- when it was first asked
  last_at        timestamptz not null, -- when it was last asked or renewed
  lease_until    timestamptz not null  -- live until then (asked, plus twice its Retry-After); lapsed after, never counted, and swept
);
create unique index interest_once on interest (key, model, placements_key);
create index interest_by_model on interest (model, lease_until);
```

### Migration 58: the scheduler token, and the order interests are recorded in

Dynamic placement's step 6 (docs/design/dynamic-placement.md, Its
credential): the token the brain presents on a dynamic placement's
schedule, and on nothing else. One row, as the operator token's (migration
7), but its digest, never the token, as a node's enrollment token and a
key are kept: the api answers the token once as it issues it (`POST
/admin/v1/scheduler/token`, or `voice-api scheduler-token`, which writes it
into the brain's vault), and issuing another replaces the row, so the one
before admits nothing from then, on every api instance (each reads the
digest as it checks a `vs-` bearer). A replacement is written only while
the digest it read is still the one kept (`replace_scheduler_token`:
`update ... where digest = $held`, or an insert with none kept), so of
two rotations at once one is refused, and a rotation put back where its
token never reached the brain is put back only over its own. Grafted, the habitat draws the token
and the row is never written.

Standalone, the brain writes the row too, with no migration of its own:
while its vault holds no token, the working brain issues itself one at
the first pass of each term, and again once the api refused its own
(lib/scheduler_client `ISSUE`; internals.md, "The scheduler's
credential"). One statement upserts the digest (`insert ... on conflict
(id) do update`, so whatever was in force admits nothing from then) and
writes its `change` row (principal `scheduler`, `create` or `rotate`,
`{"issued_at": …}`), and does either only while the session running it
holds the brain's advisory lock (`pg_locks`, `pid = pg_backend_pid()`), so
a standby, or a brain whose session ended, writes nothing. It runs in a
transaction that first takes the scheduler token's advisory lock
(`pg_try_advisory_xact_lock(hashtext('voice.scheduler_token'))`), which
`voice-api scheduler-token` holds (`pg_advisory_lock`, the same key) from
reading the token in force to publishing its new one in the vault; the
brain reads its vault again under the lock and writes nothing when it
holds a token. The token itself is held in the brain's memory alone.

The same migration gives each interest its place in the order interests
are recorded (`seq`): a scheduler's decision names the last it read
(`asked_through`) and claims those through it, so a decision whose
demand went never takes an interest recorded since in its place, however
close in time. A `seq` is given in commit order, not in the order writes
begin: the database gives it (`interest_seq_given`, a trigger before
every insert and every update of `interest`), from the one counter row
(`interest_seq`, `update ... set n = n + 1 returning n`), whose lock the
write's transaction holds to its commit, so no interest commits with a
`seq` below one already visible, and a scheduler that read `through`
never claims one it could not see (a Postgres sequence gives its number
at the write, and an earlier write that commits later would land below
it). The trigger gives one to every insert and to an update that
replaces a row lapsed at the asking (its lease not past the new
`last_at`), whatever the writer supplied: an api from before this
migration, which names no `seq`, takes one in commit order too during a
rolling upgrade. An update of a live row, a renewal, keeps its `seq` and
takes no lock. The lock serialises only the writes that record a new
interest; interests are written at the rate callers are refused a model,
low. A renewal keeps the row's `seq` (it is the same
want, which a decision that read it must still answer: a caller retrying
on its `Retry-After` renews it while the scheduler decides); a row lapsed
and asked again takes the next, as it takes a new id.

```sql
create table scheduler_token (
  id        boolean primary key default true check (id),
  digest    text not null,           -- the scheduler token's sha256, hex; never the token
  issued_at timestamptz not null     -- when it was issued; the one before admits nothing from then
);
alter table interest add column seq bigint not null default 0;  -- when it was recorded, in commit order: a scheduler's decision answers those through the one it read last; a renewal keeps it, a lapsed one asked anew takes another
create table interest_seq (
  id boolean primary key default true check (id),
  n  bigint not null                -- the last `interest.seq` given: taken with its row lock held to the commit, so seqs are given in commit order
);
insert into interest_seq (n) values (0);
-- every write that records an interest takes its seq here, whatever it
-- supplies, whichever release of voice made it: an insert, and an update
-- that replaces a row lapsed at the asking (its lease past the new
-- `last_at`); an update of a live row (a renewal) keeps its seq and takes
-- no lock
create function interest_seq_given() returns trigger language plpgsql as '
begin
  if tg_op = ''INSERT'' or old.lease_until <= new.last_at then
    update interest_seq set n = n + 1 returning n into new.seq;
  else
    new.seq := old.seq;
  end if;
  return new;
end';
create trigger interest_seq_given before insert or update on interest
  for each row execute function interest_seq_given();
```

### Migration 59: the files a node's inboxes hold

A node's inbox source (a directory its operator copies datasets into,
`node.yaml`, "The capabilities file") hashes each file that held still and
reports it with its store (`Inventory.inbox`): its sha256 and size. It
leaves the file where it is: a plain scp that paused holds still too, so
holding still never makes a file a dataset. The node copies a file into its
store only once the coordinator names its digest (`Assignment.adopt`),
keeping the copy only when it hashes to that digest; from then on it is one
of the node's `blobs`. The report is kept as the node last sent
it, beside its store, in the same form: one file a line, `<sha256> <bytes>`,
in the order of their sha256, each digest once, at most 512 lines. A node
from before, or one whose inboxes hold nothing, reports none (`''`).

```sql
alter table node_inventory add column inbox text not null default '';  -- "<sha256> <bytes>" a file, a line, by sha256: the files the node's inboxes hold, hashed and not taken into its store yet (protocol.yaml Inventory.inbox)
```

### Migration 60: datasets

Fine-tuning's datasets (docs/design/fine-tuning.md, "Datasets"): one JSONL
file a project's key declares on the caller plane (`POST /v1/datasets`) by
its sha256 and size, never its bytes. The api never holds or reads a
dataset's content; how its bytes reach a node is the node's business, by
the source it declares (`Capabilities.sources`), and the row keeps only
the source's kind (`{"kind": "inbox"}`: an inbox has no locator, and the
file's name on the node is never part of it).

A project holds one dataset of a format and sha256 (`dataset_once`): made
again, the one already there is answered, in one statement (`INSERT ...
ON CONFLICT DO NOTHING`, then the row there). Which nodes hold a dataset
is never stored: it is read from their inventories when the dataset is
read (`node_inventory`, its `blobs` at its size; its `inbox` for a file
hashed and not yet taken). What each node is to take from its inbox into
its store (`Assignment.adopt`) is the same join, read with its assignment:
the files its inboxes last reported that a dataset declares at their size
(`dataset_by_sha`) and its store does not hold, at most 64, by sha256. What
its assignment names is kept apart, as last sent (`node_state.adopt_sent`):
after every write that may change the list (a dataset made or made again,
one removed, a node's report, its registration) the api reconciles it, and
where the list it should name differs from the one sent, records the new one
and moves the node's `assignment_version` on in one transaction, the node's
state row locked first, and the node is sent its assignment again. So the
assignment changes only with its version, two api instances move a node on
once, and a crash between a write and its reconcile is healed by the next
reconcile, a retry of the same request included. Datasets are the callers', never in the change log; one
is removed by its project's key, and a node keeps what it adopted, as it
keeps weights a placement no longer uses. Listed a page at a time, a keyset
over (`created_at`, `id`) (`dataset_listed`), ids compared byte for byte.

```sql
create table dataset (
  id         text primary key,             -- ds_ and 24 hex digits
  project    text not null,                -- the project whose key made it; only its keys see it
  format     text not null check (format in ('chat', 'preference')),
  sha256     text not null check (length(sha256) = 64 and sha256 !~ '[^0-9a-f]'),  -- what the file is: a node uses a file only if its digest is this
  bytes      bigint not null check (bytes between 1 and 4294967296),
  source     jsonb not null check (jsonb_typeof(source) = 'object'),  -- where its bytes come from (DatasetSource): {"kind": "inbox"}
  name       text not null default '',     -- the caller's, '' for none
  metadata   jsonb not null default '{}',  -- the caller's metadata, untouched
  created_at timestamptz not null
);
create unique index dataset_once on dataset (project, format, sha256);
create index dataset_by_sha on dataset (sha256);
create index dataset_listed on dataset (project, created_at, id);
alter table node_state add column adopt_sent text not null default '';  -- the digests its assignment last named to adopt (Assignment.adopt), one a line: moved on with its assignment_version, in one transaction, whenever the list it should name differs
```

### Migration 61: fine-tuning jobs

Fine-tuning's jobs (docs/design/fine-tuning.md, "Caller API", "Training
placement"): a project's key asks for one (`POST /v1/fine_tuning/jobs`), a
base catalog model trained on its datasets, each named by id and kept by
its sha256 and size as the job was made, so the job names a digest and
never a node. Numbered after migration 60 (datasets). A job is a durable
row, never a ticket on the work queues: no api instance holds a caller
across a multi-hour run, and the job's state is the row's.

Jobs are numbered in the order they were made (`seq`), which is the
queue's order, first in first out, and a list's, the newest first: two
jobs made in one second keep the order they were made in.

A job is `queued` until a training placement takes it. Taking it is one
transaction (`claim_job`): the placement's lock
(`pg_advisory_xact_lock(7204, hashtext('placements/<id>'))`), then no seat
of the placement carrying a run
(`ManagedConfig.run`, one run at a time), then the job claimed by a
conditional transition, `UPDATE ... SET status = 'validating_files', ...
WHERE id = $1 AND status = 'queued' RETURNING id`, then the run written into
its base's seat and the seat's node's `assignment_version` moved on, then
the event that says so. Two api instances holding two placements' locks may
pick the same oldest job: the second's `UPDATE` waits on the first's row
lock and, once it commits, finds the job no longer `queued` and gets no row
back, so it writes no run and takes the next. Every later change of a job
(`write_job`: its validation and reservation, its end, a cancel) is written
only while its status is the one its writer read, with its seat's config
only while the seat still carries its run, in one transaction. Each such
write of a seat, the claim's too, sets the members its jobs own (`model`,
`context_length`, `reserved_bytes`, `variant`, `run` and `standby`) in the
`UPDATE` itself and leaves the rest as the row has it, so what the operator
changed since the seat was read is kept; a claim is made only while the
seat's `runtime` is the trainer the job was judged for. Its end
(`finish_job`) writes its usage row in that transaction too, so a job never
ends without it, and a success its trained recipe (its base's `recipe` row
held `FOR UPDATE`, as `insert_recipe_over` holds it) and its catalog model,
each with its change, so none of them is there without the others. Its
end's usage bills the trained tokens the row holds as its `UPDATE ...
RETURNING` reads them, after any progress that committed first, never a
count its writer read before; a full recipe store or catalog (the `room`
bound, of live rows) refuses the outputs as a taken id does, and writes
nothing. Its
trained tokens are written only with the progress lines that say them
(`add_job_progress`: the latest step's among the job's events, in the
transaction that adds them), never by a writer's copy. Its reservation
(`reserve_job`) holds the project's budget, the advisory lock
`pg_advisory_xact_lock(7205, hashtext('budget/<project>'))`, while it reads what the budget leaves (the ledger's `usage_hourly` in the
window, in its currency, and the `reserved_micros` of every other job of
the project with a run) and writes the reservation.

A job's insert holds the datasets it names (`SELECT ... FOR SHARE`) and
checks each is still its project's at the sha256 and size the job names; a
dataset's removal holds its row (`FOR UPDATE`) and reads the jobs that have
not ended and name it before it deletes, so of the two, whichever commits
second sees the first.

A job's events are voice's own (`line` null) and its trainer's progress
lines (`line` from 0, the line of the run's `progress.jsonl`), each line
once (`fine_tuning_event_line`), numbered on from the job's last
(`n`) with its row held, so a node's report sent again adds nothing and
the next line the job expects is one past the last added. Its checkpoints
are the steps the trainer saved, kept by step with what it measured there.
`waiting` is what a queued job waits for (`voice.waiting`), written only
when it changes, each change an event too.

The ledger counts the trained tokens (`trained_tokens`), the unit a job is
priced in (`ModelPrice.training_per_mtok_micros`), as it counts audio and
images (migration 52): a job's row is written once, when it ends, and the
hourly rollup sums the column with the rest; the rows written before are 0
in it, so nothing is backfilled.

```sql
create table fine_tuning_job (
  id                text primary key,             -- ftjob- and 24 hex digits
  seq               bigserial unique,             -- the order jobs were made in: the queue's, first in first out
  project           text not null,                -- the project whose key made it; only its keys see it
  key               text not null,                -- the key that made it
  model             text not null,                -- the base: a catalog model a training placement lists
  account           text not null default '',     -- voice.account, '' for any its project may spend
  training_file     text not null,                -- the dataset's id, as the job named it
  training_sha256   text not null check (length(training_sha256) = 64),
  training_bytes    bigint not null check (training_bytes > 0),
  validation_file   text not null default '',     -- '' for none
  validation_sha256 text not null default '',
  validation_bytes  bigint not null default 0,
  method            jsonb not null check (jsonb_typeof(method) = 'object'),  -- {"type": "supervised", "supervised": {"hyperparameters": {...}}}
  suffix            text not null default '',
  seed              bigint not null check (seed between 0 and 2147483647),
  metadata          jsonb,                        -- the caller's, untouched; null for none
  status            text not null check (status in ('queued', 'validating_files', 'running', 'succeeded', 'failed', 'cancelled')),
  placement         text not null default '',     -- the training placement that took it, '' while queued
  node              text not null default '',
  seat              text not null default '',     -- its base's seat there, whose ManagedConfig.run it is
  waiting           jsonb,                        -- voice.waiting while queued: what it waits for; null otherwise
  examples          bigint not null default 0,    -- the training file's lines, as its node validated them
  tokens            bigint not null default 0,    -- and their tokens, an epoch's
  epochs            int not null default 0,       -- n_epochs, "auto" resolved by the count
  reserved_micros   bigint not null default 0,    -- the budget reserved for tokens times epochs
  trained_tokens    bigint,                       -- the last report's, null until one says
  fine_tuned_model  text not null default '',     -- the catalog model made for its trained recipe
  result            jsonb,                        -- its adapter's files once trained; null otherwise
  error             jsonb,                        -- {"code", "message", "param"} once failed; null otherwise
  created_at        timestamptz not null,
  started_at        timestamptz,                  -- when a placement took it
  finished_at       timestamptz
);
create index fine_tuning_job_listed on fine_tuning_job (project, seq);
create index fine_tuning_job_queued on fine_tuning_job (seq) where status = 'queued';
create index fine_tuning_job_active on fine_tuning_job (placement) where status in ('validating_files', 'running');

create table fine_tuning_event (
  job        text not null references fine_tuning_job (id),
  n          bigint not null,                   -- its place among the job's events, from 1
  line       bigint,                            -- the trainer's progress line it is, from 0; null for voice's own
  created_at timestamptz not null,
  level      text not null check (level in ('info', 'warn', 'error')),
  type       text not null check (type in ('message', 'metrics')),
  message    text not null,
  data       jsonb,                             -- what it measured; null for none
  primary key (job, n)
);
create unique index fine_tuning_event_line on fine_tuning_event (job, line);

create table fine_tuning_checkpoint (
  job        text not null references fine_tuning_job (id),
  step       bigint not null,
  created_at timestamptz not null,
  metrics    jsonb not null check (jsonb_typeof(metrics) = 'object'),
  primary key (job, step)
);

alter table usage add column trained_tokens bigint not null default 0;  -- a fine-tuning job's tokens trained; 0 for any other row
alter table usage_hourly add column trained_tokens bigint not null default 0;

-- the trigger of migration 52, summing the new column with the rest; every
-- row written before this migration is 0 in it, so the hours already summed
-- need no backfill
create or replace function usage_hourly_add() returns trigger language plpgsql as '
begin
  insert into usage_hourly as h (project, key, model, currency, hour, requests, failed_requests,
                                 input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, price_micros,
                                 audio_ms, images, trained_tokens)
  values (new.project, new.key, coalesce(new.served->>''model'', new.requested_model), new.currency,
          date_trunc(''hour'', new.created_at, ''UTC''), 1,
          case when new.status in (''served'', ''incomplete'') then 0 else 1 end,
          new.input_tokens, new.cached_input_tokens, new.output_tokens, new.reasoning_tokens, new.price_micros,
          new.audio_ms, new.images, new.trained_tokens)
  on conflict (project, key, model, currency, hour) do update set
    requests = h.requests + excluded.requests,
    failed_requests = h.failed_requests + excluded.failed_requests,
    input_tokens = h.input_tokens + excluded.input_tokens,
    cached_input_tokens = h.cached_input_tokens + excluded.cached_input_tokens,
    output_tokens = h.output_tokens + excluded.output_tokens,
    reasoning_tokens = h.reasoning_tokens + excluded.reasoning_tokens,
    price_micros = h.price_micros + excluded.price_micros,
    audio_ms = h.audio_ms + excluded.audio_ms,
    images = h.images + excluded.images,
    trained_tokens = h.trained_tokens + excluded.trained_tokens;
  return null;
end';
```

### Migration 62: a training placement's one seat

A training placement (docs/design/fine-tuning.md, "Training placement")
has one seat, `<id>-1`, which takes a job's base with the job's run when
the job is assigned it (`claim_job`, the same transaction as migration 61
describes): the node fetches that base then, never as the placement is
made. Its body names the seat (`seat`, `<node>/<seat>`) and its trainer
(`runtime`, one for every base it allows), and each base it lists names
both. A placement's `models` may be empty: it then allows any catalog
model voice trains whose training figure its node holds the memory for.
Its seat keeps the base of its last run when the run ends (its config less
the run, on standby) if its node had it fetched and verified, so a job of
the same base after it has its node fetch nothing again; else it is idle
again. A job of another base replaces it, and the store's copy of the
last one stays on the node, as a placement's weights do.

A training placement made before had a seat per base, each fetching its
base as the placement was made. This migration keeps one of them: the
seat that carries a run, so a job running there runs on; else its first
base's. Its body and each base it lists name that seat and its trainer
(the seat's runtime), the other seats go with their states, and the
node's assignment moves on, so the node is told. The seat kept is as it
was: its base, now its last run's, and the run it carries. A placement in
the new shape names its seat already, and is left as it is, so the
migration changes nothing run again.

A claim (`claim_job`) takes the node's row in `resource_version` (migration
66) before the placement's lock, and holds the node's disk to its runs:
each run's
config says what it holds of the node's disk (`disk_bytes`), and the claim
takes the job only when every run's on the node with this one's fits the
room its claimer judged; two claims on one node's placements take turns.
It stamps the seat with the node's new assignment version
(`config_version`), so a report of an assignment from before the claim is
no word of the run it is given.

A run present at this migration was claimed before runs said what they
hold of their node's disk: each is given it here (`run.disk_bytes`), its
output as voice counts a run's (a sixteenth of its base's files, at least
1 GiB; its base was fetched with its placement, so none of it is), so the
claim's check (`claim_job`) and the api's (`disk_fit`) count it as they
count a run claimed since. A run keeps what it says through its stages.

`waiting` (migration 61) is also what a job a placement took waits for
while its node fetches its base (`voice.waiting` `fetching`, with how far),
written only at the status its writer read (`put_job_waiting`), so a
queued job's word is never written over a job claimed since.

```sql
create temporary table training_kept as
  select p.id as placement, p.body->>'leader' as node,
         coalesce(
           (select s.id from seat s
             where s.node = p.body->>'leader' and s.config->>'placement' = p.id and jsonb_typeof(s.config->'run') = 'object'
             order by s.id limit 1),
           (select s.id from seat s
             where s.node = p.body->>'leader' and s.config->>'placement' = p.id
               and p.body->>'leader' || '/' || s.id = p.body->'models'->0->>'seat'),
           (select s.id from seat s
             where s.node = p.body->>'leader' and s.config->>'placement' = p.id
             order by s.id limit 1)
         ) as seat
    from placement p
   where p.removed_at is null and p.body->>'kind' = 'training' and p.body->'seat' is null;
update placement p
   set body = p.body || jsonb_build_object(
         'seat', k.node || '/' || k.seat,
         'runtime', coalesce(s.config->'runtime'->>'id', p.body->'models'->0->>'runtime'),
         'models', coalesce(
           (select jsonb_agg(m.model || jsonb_build_object(
                     'seat', k.node || '/' || k.seat,
                     'runtime', coalesce(s.config->'runtime'->>'id', m.model->>'runtime'))
                   order by m.n)
              from jsonb_array_elements(p.body->'models') with ordinality as m(model, n)),
           '[]'::jsonb))
  from training_kept k
  left join seat s on s.node = k.node and s.id = k.seat
 where p.id = k.placement and k.seat is not null;
delete from seat_state st
 using training_kept k, seat s
 where k.seat is not null and s.node = k.node and s.config->>'placement' = k.placement and s.id <> k.seat
   and st.node = s.node and st.seat = s.id;
delete from seat s
 using training_kept k
 where k.seat is not null and s.node = k.node and s.config->>'placement' = k.placement and s.id <> k.seat;
update node set assignment_version = assignment_version + 1
 where id in (select node from training_kept where seat is not null);
update seat
   set config = jsonb_set(config, '{run,disk_bytes}', to_jsonb(greatest(1073741824::bigint,
         coalesce((select sum((f->>'bytes')::bigint)::bigint from jsonb_array_elements(config->'variant'->'files') as f), 0) / 16)))
 where config->>'contract' = 'training' and jsonb_typeof(config->'run') = 'object'
   and config->'run'->'disk_bytes' is null;
drop table training_kept;
```

### Migration 63: the tokens a variant suppresses

A gguf or safetensors variant of a generative recipe may name the tokens
its model must never sample (`RecipeVariant.suppressed_tokens`), which
its node pushes down in every request its seat's server is sent; the
shipped Qwen 4 recipe now names its end of a document (`<|endoftext|>`,
248044 in the GGUF it pins). A placed seat's config holds its variant
whole, as it was when the placement was made, so a seat whose variant is
that GGUF, at the same repo and revision, and names none, has it added,
and each node holding such a seat has its assignment's version moved on.
Each seat changed is stamped with that new version (`config_version`), as
any seat change is, in the same transaction: a ready status its node
reported under the old config no longer counts (`status_for`), so the seat
is not ready on the word of a server that neither checked the token nor
pushes it down, until its node reports it under the new assignment. The
api sends the node its new assignment when the node next reports; the
node, seeing its seat assigned another variant, replaces its server, whose
first answers are checked again, the token's piece among them, and every
request it is sent from then on suppresses the token. A seat that names
its tokens already is left as it is, so the migration changes nothing run
again.

```sql
update node set assignment_version = assignment_version + 1 where id in (select seat.node from seat where seat.config->'variant'->>'format' = 'gguf' and seat.config->'variant'->'source'->>'repo' = 'ggml-org/Qwen4-35B-A3B-GGUF' and seat.config->'variant'->'source'->>'revision' = 'd41263c4956a3c8eaec6b6f3b7139b0f82fb7f2e' and seat.config->'variant'->'suppressed_tokens' is null);
update seat set config = jsonb_set(seat.config, '{variant,suppressed_tokens}', '[{"id": 248044, "piece": "<|endoftext|>"}]'::jsonb), config_version = node.assignment_version from node where node.id = seat.node and seat.config->'variant'->>'format' = 'gguf' and seat.config->'variant'->'source'->>'repo' = 'ggml-org/Qwen4-35B-A3B-GGUF' and seat.config->'variant'->'source'->>'revision' = 'd41263c4956a3c8eaec6b6f3b7139b0f82fb7f2e' and seat.config->'variant'->'suppressed_tokens' is null;
```

### Migration 64: the rank root

The key placements' rank secrets are derived under (protocol.yaml
`ClusterPart.rank_secret`): 32 random bytes, in hex, minted by the first
api to start over the store without one and kept in one row, never
rotated, so every api instance, whenever it started, derives the same
secret for a placement and both ranks of an upstream TensorFold pair prove
the same key. It is voice's own, apart from the operator token, which a
habitat may rotate. An api keeps it as the first writer wins, and reads
back the row kept; one that cannot does not start. A standalone api keeps
its own in its state directory, as its operator token.

```sql
create table rank_root (
  id   boolean primary key default true check (id),
  root text not null
);
```

```sql
insert into rank_root (root) values ($fresh)
on conflict (id) do nothing;
```

### Migration 65: node_disk

What the node's disk holds as a whole, beside its store's files (the
Nodes screen's Disk view, `NodeDownloads.disk`): the size of its data
directory's disk and what is free of it, and each folder of inputs a
prepare step made and kept under `prepared/`, with its size and the seat
it was made for, as the node last reported them (protocol.yaml
`Inventory.disk`, `Inventory.prepared`). A node from before reports
neither: its disk is `0` and its prepared folders `''`.

```sql
alter table node_inventory add column disk_total bigint not null default 0;  -- the size of the node's data directory's disk, in bytes; 0 when the node has not said (protocol.yaml Inventory.disk)
alter table node_inventory add column disk_free bigint not null default 0;  -- what is free of it, as the node last reported
alter table node_inventory add column prepared text not null default '';  -- the folders of inputs its prepare steps made and kept, as JSON (protocol.yaml Inventory.prepared); '' for none
```

### Migration 66: resource_version

An admin write reads a resource, decides and writes it whole, and several
api instances share the store. Each resource such a write covers has a
version, raised by one by every write of it: an account, a catalog model,
a node with its seats, a project with its keys, and the hierarchy of
projects (which is whose child). A writer reads the version before the
rows (`Store.version`) and hands it to the write (`Expect`), and no
transaction is open between the two.

```sql
create table resource_version (
  target  text primary key,  -- the resource's path, as `change.target` names it: accounts/<id>, models/<id>, nodes/<id> (its seats with it), projects/<id> (its keys with it), and projects/hierarchy, which project is whose child
  version bigint not null    -- how often it was written; no row is 0
);
```

The write is one transaction, and the version is its first statement, for
each resource it names in the order of their names:

```sql
insert into resource_version as v (target, version) values ($target, 1)
on conflict (target) do update set version = v.version + 1
returning v.version;
```

That takes the row's lock to the commit, so of two writers of one resource
the second waits for the first. When the version returned is not the one
expected plus one, the resource was written since it was read: the
transaction is rolled back, nothing written, and the store answers
`changed`. The api then reads again and decides again, up to 32 times
(api/tries.hl), before it answers as for a store that is down.

Every writer of such a row moves its version on, expecting it or not,
since a writer that expected it would else write over what it wrote: the
claim of a fine-tuning job, a job's writes to its seat, a schedule that
turns a node's seats, and the brain's sweep of lost runs each move
`nodes/<node>`, and they too before they touch another row, so no two wait
on each other. What no admin write writes back moves nothing: a heartbeat
and a seat's state, a node's `status` as the brain judges it, its
`assignment_version` (raised in SQL), an account's windows, and a key's
`last_used_at`, which a change of the key leaves as it is. A row's creation
moves only what it joins (a key its project, a seat its node, a child the
hierarchy, a placement the set of them, a model its recipe): an id that is
taken refuses it, so there is nothing to write over.

What a write checked of other resources it names too, and so moves them:

- `placements`, the set of live placements: which there are and what each
  takes of its nodes. A placement's creation, removal and revision move it,
  and a creation expects it with its nodes, since a node's memory for models
  and the one placement of a model on it are judged by reading them all. A
  runtime's removal and a catalog model's expect it, having read that no
  placement uses them, so neither is gone under a placement made meanwhile,
  nor the placement made on what is gone. A schedule does not move it: none
  of these reads which of its models a dynamic placement runs (its memory is
  its largest model's), so moving it would only refuse them for nothing. A
  schedule expects its seats' node, as it read them.
- `recipes/<id>`: a model made from the recipe and the recipe's removal. A
  placement needs no more, since its models stay in the catalog as long as
  it does, and their recipes as long as they do.
- `projects/hierarchy`: a project's archiving, so none is made its child
  meanwhile. `projects/<parent>`: a child that inherits, and a key of one,
  each held to its parent's accounts.
- `nodes/<a>` and `nodes/<b>`: a check of their link, which both nodes'
  assignments carry, so one runs at a time.
- `arrangements/<id>`: saved wants, so a change says what it replaced.

A placement and its seats are one transaction (`insert_placement`,
`remove_placement`): the versions, then the seats with their states, the
row, its claims (migration 56), each node's `assignment_version` raised
once with its seats stamped, the seats' changes and the row's. The brain's
sweep of lost runs is one transaction of three statements: the nodes'
versions, then the lost jobs' rows held (`FOR UPDATE`, as a trainer's
progress holds its job's), then the jobs failed, so the event it adds is
numbered past every one committed before it.
