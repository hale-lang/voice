create table resource_version (
  target  text primary key,  -- the resource's path, as `change.target` names it: accounts/<id>, models/<id>, nodes/<id> (its seats with it), projects/<id> (its keys with it), and projects/hierarchy, which project is whose child
  version bigint not null    -- how often it was written; no row is 0
);
