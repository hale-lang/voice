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
