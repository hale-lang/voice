create table placement_claim (
  node      text not null,
  model     text not null,
  placement text not null references placement (id),  -- the live placement that places the model there
  primary key (node, model)                             -- a node serves a model once
);
create index placement_claim_placement on placement_claim (placement);
insert into placement_claim (node, model, placement)
  select n.node, p.model, p.id
    from placement p, jsonb_array_elements_text(p.body->'nodes') as n(node)
   where p.removed_at is null and p.model <> ''
  union all
  select n.node, m->>'model', p.id
    from placement p, jsonb_array_elements_text(p.body->'nodes') as n(node), jsonb_array_elements(p.body->'models') as m
   where p.removed_at is null and p.body->>'kind' = 'dynamic'
  on conflict do nothing;
