alter table node_inventory add column disk_total bigint not null default 0;  -- the size of the node's data directory's disk, in bytes; 0 when the node has not said (protocol.yaml Inventory.disk)
alter table node_inventory add column disk_free bigint not null default 0;  -- what is free of it, as the node last reported
alter table node_inventory add column prepared text not null default '';  -- the folders of inputs its prepare steps made and kept, as JSON (protocol.yaml Inventory.prepared); '' for none
