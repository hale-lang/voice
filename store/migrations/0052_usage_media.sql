alter table usage add column audio_ms bigint not null default 0;  -- a transcription's audio, in milliseconds, as its engine measured it; 0 for any other request
alter table usage add column images bigint not null default 0;    -- an image request's images made; 0 for any other request
alter table usage_hourly add column audio_ms bigint not null default 0;
alter table usage_hourly add column images bigint not null default 0;

-- the trigger of migration 40, summing the two new columns with the rest;
-- every row written before this migration is 0 in both, so the hours
-- already summed need no backfill
create or replace function usage_hourly_add() returns trigger language plpgsql as '
begin
  insert into usage_hourly as h (project, key, model, currency, hour, requests, failed_requests,
                                 input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, price_micros,
                                 audio_ms, images)
  values (new.project, new.key, coalesce(new.served->>''model'', new.requested_model), new.currency,
          date_trunc(''hour'', new.created_at, ''UTC''), 1,
          case when new.status in (''served'', ''incomplete'') then 0 else 1 end,
          new.input_tokens, new.cached_input_tokens, new.output_tokens, new.reasoning_tokens, new.price_micros,
          new.audio_ms, new.images)
  on conflict (project, key, model, currency, hour) do update set
    requests = h.requests + excluded.requests,
    failed_requests = h.failed_requests + excluded.failed_requests,
    input_tokens = h.input_tokens + excluded.input_tokens,
    cached_input_tokens = h.cached_input_tokens + excluded.cached_input_tokens,
    output_tokens = h.output_tokens + excluded.output_tokens,
    reasoning_tokens = h.reasoning_tokens + excluded.reasoning_tokens,
    price_micros = h.price_micros + excluded.price_micros,
    audio_ms = h.audio_ms + excluded.audio_ms,
    images = h.images + excluded.images;
  return null;
end';
