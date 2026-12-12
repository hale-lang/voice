alter table seat_state drop constraint seat_state_status_check;
alter table seat_state add constraint seat_state_status_check
  check (status in ('starting', 'fetching', 'standby', 'up', 'down', 'disabled', 'paused', 'refused'));
alter table node_state add column features jsonb;  -- what the node last registered it does beyond its endpoints, of what the api knows (protocol.yaml Registration.features); null for none, as a node from before migration 55
alter table seat add column config_version integer;  -- the node's assignment version that carries the seat's config as it is: a report of an older one makes it no readier (store.hl put_seat_report)
update seat s set config_version = n.assignment_version from node n where n.id = s.node;
