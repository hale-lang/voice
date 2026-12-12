create table scheduler_token (
  id        boolean primary key default true check (id),
  digest    text not null,           -- the scheduler token's sha256, hex; never the token
  issued_at timestamptz not null     -- when it was issued; the one before admits nothing from then
);
alter table interest add column seq bigserial;  -- when it was recorded, in order: a scheduler's decision answers those through the one it read last; a renewal keeps it, a lapsed one asked anew takes another
