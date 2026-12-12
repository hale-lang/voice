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
