import { useEffect } from 'react';
import { Panel, Table, Status, Loading, Unavailable, Missing, Kv, Mono, when, ago } from '@hale/components';
import { useGet, type FineTuningJob, type FineTuningJobEvent } from '../api/client';
import type { ScreenProps } from '../App';
import { go, href } from '../route';
import { readout } from '../readout';
import { jobLine, jobTone, lossCurves, polyline } from './fine-tuning';

const at = (unix: number) => new Date(unix * 1000).toISOString();

/**
 * Every project's fine-tuning jobs, the newest first: each a base trained
 * on a dataset on a training placement, queued until one takes it (saying
 * what it waits for), then validating its files, running, and ending with
 * a trained model, a failure or a cancel. A job's inspector has its events
 * and its loss.
 */
export function FineTuning({ route, setInspector }: ScreenProps) {
  const selected = route.parts[1];
  const q = useGet('/admin/v1/fine-tuning/jobs', { params: { query: { limit: 100 } } });
  const job = q.data?.data.find((j) => j.id === selected);

  useEffect(() => {
    setInspector(job ? <JobInspector job={job} /> : null);
  }, [job, setInspector]);

  if (q.isPending) return <Loading what="fine-tuning jobs" />;
  if (q.isError) return <Unavailable what="Fine-tuning" detail={q.error.message} />;
  if (selected && !job) return <Missing what={`fine-tuning job ${selected}`} />;
  const rows = q.data.data;
  return (
    <>
      <h1>Fine-tuning</h1>
      <Panel title="Jobs" readout={readout(q, `${rows.length}${q.data.has_more ? '+' : ''} jobs`)}>
        <Table<FineTuningJob>
          rows={rows}
          rowKey={(j) => j.id}
          selectedKey={selected}
          onSelect={(j) => go('fine-tuning', j.id)}
          columns={[
            { key: 'id', header: 'Job', render: (j) => <Mono>{j.id}</Mono> },
            { key: 'project', header: 'Project', render: (j) => <a href={href('projects', j.organization_id)}>{j.organization_id}</a> },
            { key: 'model', header: 'Base', render: (j) => <a href={href('models', j.model)}><Mono>{j.model}</Mono></a> },
            { key: 'status', header: 'Status', render: (j) => <Status tone={jobTone(j.status)} label={j.status} /> },
            { key: 'where', header: 'Placement', render: (j) => (j.voice.placement ? <a href={href('placements', j.voice.placement)}><Mono>{j.voice.placement}</Mono></a> : <span className="faint">–</span>) },
            { key: 'line', header: 'Now', render: (j) => <span className="muted">{jobLine(j)}</span> },
            { key: 'made', header: 'Made', render: (j) => <span className="muted" title={when(at(j.created_at))}>{ago(at(j.created_at))} ago</span> },
          ]}
          empty="No project has asked for a fine-tuning job yet."
        />
      </Panel>
    </>
  );
}

function JobInspector({ job: j }: { job: FineTuningJob }) {
  const events = useGet('/admin/v1/fine-tuning/jobs/{job}/events', { params: { path: { job: j.id }, query: { limit: 100 } } });
  const list = events.data?.data ?? [];
  const hp = j.hyperparameters;
  return (
    <>
      <h2 style={{ marginBottom: 'var(--space-3)' }}>
        <Mono>{j.id}</Mono>
      </h2>
      <Kv
        rows={[
          { k: 'status', v: <Status tone={jobTone(j.status)} label={j.status} /> },
          { k: 'now', v: jobLine(j) },
          { k: 'base', v: <a href={href('models', j.model)}><Mono>{j.model}</Mono></a> },
          { k: 'project', v: <a href={href('projects', j.organization_id)}>{j.organization_id}</a> },
          { k: 'training file', v: <a href={href('datasets')}><Mono>{j.training_file}</Mono></a> },
          ...(j.validation_file ? [{ k: 'validation file', v: <Mono>{j.validation_file}</Mono> }] : []),
          { k: 'hyperparameters', v: <Mono>{`epochs ${String(hp.n_epochs ?? 'auto')} · batch ${String(hp.batch_size ?? 'auto')} · lr ×${String(hp.learning_rate_multiplier ?? 'auto')}`}</Mono> },
          ...(j.voice.placement ? [{ k: 'placement', v: <><a href={href('placements', j.voice.placement)}><Mono>{j.voice.placement}</Mono></a> <span className="muted">· seat {j.voice.seat}</span></> }] : []),
          ...(j.voice.tokens ? [{ k: 'tokens', v: `${j.voice.tokens.toLocaleString()} an epoch · ${String(j.voice.epochs ?? '')} epochs · ${(j.trained_tokens ?? 0).toLocaleString()} trained` }] : []),
          ...(j.voice.reserved_micros ? [{ k: 'reserved', v: `${j.voice.reserved_micros.toLocaleString()} micros` }] : []),
          ...(j.fine_tuned_model ? [{ k: 'trained model', v: <a href={href('models', j.fine_tuned_model)}><Mono>{j.fine_tuned_model}</Mono></a> }] : []),
          ...(j.error ? [{ k: 'error', v: <span className="c-fail">{j.error.code}: {j.error.message}</span> }] : []),
          { k: 'made', v: when(at(j.created_at)) },
          ...(j.finished_at ? [{ k: 'ended', v: when(at(j.finished_at)) }] : []),
        ]}
      />
      <Loss events={list} />
      <h3 style={{ margin: 'var(--space-4) 0 var(--space-2)' }}>Events</h3>
      {events.isPending ? (
        <Loading what="events" />
      ) : (
        <Table<FineTuningJobEvent>
          rows={list.filter((e) => e.type === 'message')}
          rowKey={(e) => e.id}
          columns={[
            { key: 'at', header: 'At', render: (e) => <span className="muted" title={when(at(e.created_at))}>{ago(at(e.created_at))} ago</span> },
            { key: 'message', header: 'Message', render: (e) => <span className={e.level === 'error' ? 'c-fail' : e.level === 'warn' ? 'c-wait' : undefined}>{e.message}</span> },
          ]}
          empty="No events yet."
        />
      )}
    </>
  );
}

/** The job's training loss by step, and its loss on the validation file, as lines. */
function Loss({ events }: { events: FineTuningJobEvent[] }) {
  const { train, valid } = lossCurves(events);
  if (train.length < 2) return null;
  const all = [...train, ...valid];
  const steps: [number, number] = [Math.min(...all.map((p) => p.step)), Math.max(...all.map((p) => p.step))];
  const values: [number, number] = [Math.min(...all.map((p) => p.value)), Math.max(...all.map((p) => p.value))];
  const last = train[train.length - 1];
  const lastValid = valid[valid.length - 1];
  if (!last) return null;
  return (
    <>
      <h3 style={{ margin: 'var(--space-4) 0 var(--space-2)' }}>Loss</h3>
      <svg viewBox="0 0 300 80" width="100%" height="80" role="img" aria-label={`training loss ${last.value} at step ${last.step}`}>
        <polyline points={polyline(train, 300, 80, steps, values)} fill="none" stroke="currentColor" strokeWidth="1.5" />
        {valid.length > 1 && <polyline points={polyline(valid, 300, 80, steps, values)} fill="none" stroke="currentColor" strokeDasharray="4 3" strokeWidth="1" />}
      </svg>
      <p className="muted" style={{ marginTop: 'var(--space-1)' }}>
        step {last.step}: {last.value} training{lastValid ? `, ${lastValid.value} on its validation file (dashed)` : ''}
      </p>
    </>
  );
}
