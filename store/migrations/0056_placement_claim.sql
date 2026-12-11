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
