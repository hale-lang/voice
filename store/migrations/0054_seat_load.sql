alter table seat_state add column loading_since timestamptz;  -- when the seat's load began: the report that took it starting from any other status; kept while it starts, null in any other status and once its node registers again
alter table seat_state add column load_model text, add column load_variant text, add column load_runtime text;  -- what that load loads, as the seat's config named it then (model, variant.id, runtime.id); null with loading_since
create table seat_load (
  id         bigint generated always as identity primary key,
  node       text not null references node,
  seat       text not null,
  model      text not null,          -- its config's model (ManagedConfig.model)
  variant    text not null,          -- its config's variant.id, distinct within the model's recipe
  runtime    text not null,          -- its config's runtime.id
  started_at timestamptz not null,   -- the seat's loading_since
  up_at      timestamptz not null,   -- the report that took it up, in the transaction that wrote this row
  load_ms    bigint not null check (load_ms >= 0)
);
create index seat_load_recent on seat_load (node, model, variant, runtime, up_at desc);
