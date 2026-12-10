-- the inline check migration 20 made, named by Postgres for its table and column
alter table catalog_model drop constraint catalog_model_contract_check;
alter table catalog_model add constraint catalog_model_contract_check
  check (contract in ('generative', 'decision', 'transcription', 'image'));
