create table interest (
  id          text primary key,
  model       text not null,           -- the catalog model asked for (one asked by an alias, as what it names)
  project     text not null,           -- the asking key's project
  key         text not null,           -- the asking key
  placements  jsonb not null check (jsonb_typeof(placements) = 'array'),  -- the ids of the dynamic placements whose seat would admit it, in order
  weight      integer not null default 1 check (weight between 1 and 10),
  metadata    jsonb not null default '{}',  -- the caller's metadata, untouched
  first_at    timestamptz not null,    -- when it was first asked
  last_at     timestamptz not null,    -- when it was last asked or renewed
  lease_until timestamptz not null     -- live until then (asked, plus twice its Retry-After); lapsed after, never counted, and swept
);
create unique index interest_once on interest (key, model, placements);
create index interest_by_model on interest (model, lease_until);
