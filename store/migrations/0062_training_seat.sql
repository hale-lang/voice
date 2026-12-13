create temporary table training_kept as
  select p.id as placement, p.body->>'leader' as node,
         coalesce(
           (select s.id from seat s
             where s.node = p.body->>'leader' and s.config->>'placement' = p.id and jsonb_typeof(s.config->'run') = 'object'
             order by s.id limit 1),
           (select s.id from seat s
             where s.node = p.body->>'leader' and s.config->>'placement' = p.id
               and p.body->>'leader' || '/' || s.id = p.body->'models'->0->>'seat'),
           (select s.id from seat s
             where s.node = p.body->>'leader' and s.config->>'placement' = p.id
             order by s.id limit 1)
         ) as seat
    from placement p
   where p.removed_at is null and p.body->>'kind' = 'training' and p.body->'seat' is null;
update placement p
   set body = p.body || jsonb_build_object(
         'seat', k.node || '/' || k.seat,
         'runtime', coalesce(s.config->'runtime'->>'id', p.body->'models'->0->>'runtime'),
         'models', coalesce(
           (select jsonb_agg(m.model || jsonb_build_object(
                     'seat', k.node || '/' || k.seat,
                     'runtime', coalesce(s.config->'runtime'->>'id', m.model->>'runtime'))
                   order by m.n)
              from jsonb_array_elements(p.body->'models') with ordinality as m(model, n)),
           '[]'::jsonb))
  from training_kept k
  left join seat s on s.node = k.node and s.id = k.seat
 where p.id = k.placement and k.seat is not null;
delete from seat_state st
 using training_kept k, seat s
 where k.seat is not null and s.node = k.node and s.config->>'placement' = k.placement and s.id <> k.seat
   and st.node = s.node and st.seat = s.id;
delete from seat s
 using training_kept k
 where k.seat is not null and s.node = k.node and s.config->>'placement' = k.placement and s.id <> k.seat;
update node set assignment_version = assignment_version + 1
 where id in (select node from training_kept where seat is not null);
update seat
   set config = jsonb_set(config, '{run,disk_bytes}', to_jsonb(greatest(1073741824::bigint,
         coalesce((select sum((f->>'bytes')::bigint)::bigint from jsonb_array_elements(config->'variant'->'files') as f), 0) / 16)))
 where config->>'contract' = 'training' and jsonb_typeof(config->'run') = 'object'
   and config->'run'->'disk_bytes' is null;
drop table training_kept;
