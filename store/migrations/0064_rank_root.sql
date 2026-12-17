create table rank_root (
  id   boolean primary key default true check (id),
  root text not null                 -- 32 random bytes, hex: the key placements' rank secrets are derived under
);
