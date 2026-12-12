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
