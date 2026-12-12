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
