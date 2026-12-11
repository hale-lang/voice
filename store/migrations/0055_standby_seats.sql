alter table seat_state drop constraint seat_state_status_check;
alter table seat_state add constraint seat_state_status_check
  check (status in ('starting', 'fetching', 'standby', 'up', 'down', 'disabled', 'paused', 'refused'));
alter table node_state add column features jsonb;  -- what the node last registered it does beyond its endpoints, of what the api knows (protocol.yaml Registration.features); null for none, as a node from before migration 55
