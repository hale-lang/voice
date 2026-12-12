create table fine_tuning_job (
  id                text primary key,             -- ftjob- and 24 hex digits
  seq               bigserial unique,             -- the order jobs were made in: the queue's, first in first out
  project           text not null,                -- the project whose key made it; only its keys see it
  key               text not null,                -- the key that made it
  model             text not null,                -- the base: a catalog model a training placement lists
  account           text not null default '',     -- voice.account, '' for any its project may spend
  training_file     text not null,                -- the dataset's id, as the job named it
  training_sha256   text not null check (length(training_sha256) = 64),
  training_bytes    bigint not null check (training_bytes > 0),
  validation_file   text not null default '',     -- '' for none
  validation_sha256 text not null default '',
  validation_bytes  bigint not null default 0,
  method            jsonb not null check (jsonb_typeof(method) = 'object'),  -- {"type": "supervised", "supervised": {"hyperparameters": {...}}}
  suffix            text not null default '',
  seed              bigint not null check (seed between 0 and 2147483647),
  metadata          jsonb,                        -- the caller's, untouched; null for none
  status            text not null check (status in ('queued', 'validating_files', 'running', 'succeeded', 'failed', 'cancelled')),
  placement         text not null default '',     -- the training placement that took it, '' while queued
  node              text not null default '',
  seat              text not null default '',     -- its base's seat there, whose ManagedConfig.run it is
  waiting           jsonb,                        -- voice.waiting while queued: what it waits for; null otherwise
  examples          bigint not null default 0,    -- the training file's lines, as its node validated them
  tokens            bigint not null default 0,    -- and their tokens, an epoch's
  epochs            int not null default 0,       -- n_epochs, "auto" resolved by the count
  reserved_micros   bigint not null default 0,    -- the budget reserved for tokens times epochs
  trained_tokens    bigint,                       -- the last report's, null until one says
  fine_tuned_model  text not null default '',     -- the catalog model made for its trained recipe
  result            jsonb,                        -- its adapter's files once trained; null otherwise
  error             jsonb,                        -- {"code", "message", "param"} once failed; null otherwise
  created_at        timestamptz not null,
  started_at        timestamptz,                  -- when a placement took it
  finished_at       timestamptz
);
create index fine_tuning_job_listed on fine_tuning_job (project, seq);
create index fine_tuning_job_queued on fine_tuning_job (seq) where status = 'queued';
create index fine_tuning_job_active on fine_tuning_job (placement) where status in ('validating_files', 'running');

create table fine_tuning_event (
  job        text not null references fine_tuning_job (id),
  n          bigint not null,                   -- its place among the job's events, from 1
  line       bigint,                            -- the trainer's progress line it is, from 0; null for voice's own
  created_at timestamptz not null,
  level      text not null check (level in ('info', 'warn', 'error')),
  type       text not null check (type in ('message', 'metrics')),
  message    text not null,
  data       jsonb,                             -- what it measured; null for none
  primary key (job, n)
);
create unique index fine_tuning_event_line on fine_tuning_event (job, line);

create table fine_tuning_checkpoint (
  job        text not null references fine_tuning_job (id),
  step       bigint not null,
  created_at timestamptz not null,
  metrics    jsonb not null check (jsonb_typeof(metrics) = 'object'),
  primary key (job, step)
);

alter table usage add column trained_tokens bigint not null default 0;  -- a fine-tuning job's tokens trained; 0 for any other row
alter table usage_hourly add column trained_tokens bigint not null default 0;

-- the trigger of migration 52, summing the new column with the rest; every
-- row written before this migration is 0 in it, so the hours already summed
-- need no backfill
create or replace function usage_hourly_add() returns trigger language plpgsql as '
begin
  insert into usage_hourly as h (project, key, model, currency, hour, requests, failed_requests,
                                 input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, price_micros,
                                 audio_ms, images, trained_tokens)
  values (new.project, new.key, coalesce(new.served->>''model'', new.requested_model), new.currency,
          date_trunc(''hour'', new.created_at, ''UTC''), 1,
          case when new.status in (''served'', ''incomplete'') then 0 else 1 end,
          new.input_tokens, new.cached_input_tokens, new.output_tokens, new.reasoning_tokens, new.price_micros,
          new.audio_ms, new.images, new.trained_tokens)
  on conflict (project, key, model, currency, hour) do update set
    requests = h.requests + excluded.requests,
    failed_requests = h.failed_requests + excluded.failed_requests,
    input_tokens = h.input_tokens + excluded.input_tokens,
    cached_input_tokens = h.cached_input_tokens + excluded.cached_input_tokens,
    output_tokens = h.output_tokens + excluded.output_tokens,
    reasoning_tokens = h.reasoning_tokens + excluded.reasoning_tokens,
    price_micros = h.price_micros + excluded.price_micros,
    audio_ms = h.audio_ms + excluded.audio_ms,
    images = h.images + excluded.images,
    trained_tokens = h.trained_tokens + excluded.trained_tokens;
  return null;
end';
