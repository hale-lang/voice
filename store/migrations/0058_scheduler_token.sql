create table scheduler_token (
  id        boolean primary key default true check (id),
  digest    text not null,           -- the scheduler token's sha256, hex; never the token
  issued_at timestamptz not null     -- when it was issued; the one before admits nothing from then
);
