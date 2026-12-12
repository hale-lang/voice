import { useEffect, useState } from 'react';
import { Panel, Table, Status, Loading, Unavailable, Kv, Mono, Empty, when, ago, until, type Tone } from '@hale/components';
import { useGet, useChangesWhole, useInterestSchedules, type Placement } from '../api/client';
import { readout } from '../readout';
import { href } from '../route';
import {
  SCHEDULE_MS, decisionOf, decisionLine, metadataLine, nextChoice, placementGlance, queueDepth, queueRows, schedulerChanges,
  tenureLine, tenureNow, tenureWords, waited, waitingInterests, weighed, type Decision, type InterestSchedule, type NextChoice, type QueueRow,
} from './dynamic-schedule';

/** Decisions shown, newest first. */
const DECISIONS = 8;
/** Interests listed, longest waiting first. */
const INTERESTS = 20;

/** The clock a countdown reads, a tick each `ms`. */
function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Every dynamic placement's schedule, read while one is shown (`SCHEDULE_MS`). */
export function useSchedules(enabled = true) {
  return useInterestSchedules(SCHEDULE_MS, enabled);
}

// a start or a switch is a change yet to come: waiting; keeping, or nothing to do, is quiet
const CHOICE_TONE: Record<NextChoice['kind'], Tone> = { none: 'quiet', hold: 'quiet', keep: 'quiet', start: 'wait', switch: 'wait' };

/**
 * A dynamic placement in the placements table: the model it runs or idle,
 * and how many callers wait for its models, amber while any does.
 */
export function ScheduleGlance({ p, schedules }: { p: Placement; schedules: { data?: { data: InterestSchedule[] }; isSuccess: boolean } }) {
  const s = schedules.data?.data.find((x) => x.placement === p.id);
  const g = placementGlance(p.active, s, schedules.isSuccess);
  return (
    <>
      <span className="muted"> · </span>
      {g.active ? <span className="muted">active <Mono>{g.active}</Mono></span> : <span className="faint">idle</span>}
      {g.waiting !== null && g.waiting > 0 && (
        <>
          <span className="muted"> · </span>
          <Status tone="wait" label={`${g.waiting} waiting`} title="callers whose interest names this placement, every model's together" />
        </>
      )}
    </>
  );
}

/**
 * A dynamic placement's schedule in its inspector: the model it runs, since
 * when and why, its tenure counting down, and what the scheduler would do
 * next, as `listInterestSchedules` says it would choose now.
 */
export function ScheduleSummary({ p }: { p: Placement }) {
  const now = useNow(1000);
  const q = useSchedules();
  const tenure = p.tenure ?? 3600;
  const t = tenureNow(p.active, tenure, now);
  const s = q.data?.data.find((x) => x.placement === p.id);
  const choice = s ? nextChoice(s, t, now) : null;
  return (
    <>
      <h3 style={{ margin: 'var(--space-4) 0 var(--space-2)' }}>Schedule</h3>
      <Kv
        rows={[
          {
            k: 'active',
            v: p.active ? (
              <>
                <Status tone="active" label={p.active.model} /> <span className="muted" title={when(p.active.since)}>· since {ago(p.active.since, now)} ago: {p.active.why}</span>
              </>
            ) : (
              <Status tone="quiet" label="idle" title="every seat on standby" />
            ),
          },
          {
            k: 'tenure',
            v: t.state === 'running' ? (
              <span title={`ends ${when(new Date(t.endsAt).toISOString())}`}>{tenureLine(t, tenure)}</span>
            ) : t.state === 'over' ? (
              <span className="muted" title={`ended ${when(new Date(t.endedAt).toISOString())}`}>{tenureLine(t, tenure)} · {tenureWords(tenure)} a model</span>
            ) : (
              <span className="faint">{tenureLine(t, tenure)} · {tenureWords(tenure)} a model once one starts</span>
            ),
          },
          {
            k: 'next',
            v: q.isPending ? (
              <span className="faint">reading the schedule…</span>
            ) : q.isError && !s ? (
              <span className="c-fail">the schedule is unavailable: {q.error.message}</span>
            ) : !choice ? (
              <span className="faint">not in the schedule yet: read again within {SCHEDULE_MS / 1000} s</span>
            ) : (
              <>
                <Status tone={CHOICE_TONE[choice.kind]} label={choice.label} /> <span className="muted">· {choice.detail}</span>
                {choice.late && <div className="c-wait">◐ {choice.late}</div>}
              </>
            ),
          },
          { k: 'waiting', v: s ? `${queueDepth(s)} ${queueDepth(s) === 1 ? 'interest' : 'interests'}` : <span className="faint">–</span> },
        ]}
      />
    </>
  );
}

/**
 * A dynamic placement's schedule on the canvas, below the placements: each
 * model's queue, most weighed first; the interests waiting, longest first;
 * and the scheduler's recent decisions, from the changes it wrote.
 */
export function SchedulePanels({ p }: { p: Placement }) {
  const now = useNow(5000);
  const q = useSchedules();
  const s = q.data?.data.find((x) => x.placement === p.id);
  return (
    <>
      {q.isPending ? (
        <Loading what={`the schedule of ${p.id}`} />
      ) : q.isError && !s ? (
        <Unavailable what={`The schedule of ${p.id}`} detail={q.error.message} />
      ) : !s ? (
        <Empty>{p.id} is not in the schedule yet: it is read again every {SCHEDULE_MS / 1000} s.</Empty>
      ) : (
        <>
          <QueuePanel s={s} fresh={readout(q)} />
          <WaitingPanel s={s} more={q.data?.more ?? false} now={now} fresh={readout(q)} />
        </>
      )}
      <DecisionsPanel id={p.id} now={now} />
    </>
  );
}

function QueuePanel({ s, fresh }: { s: InterestSchedule; fresh: string }) {
  const rows = queueRows(s);
  const depth = queueDepth(s);
  return (
    <Panel title={`Queue on ${s.node}`} readout={`${depth} waiting · next ${s.next ?? 'none'} · ${fresh}`}>
      <Table<QueueRow>
        rows={rows}
        rowKey={(r) => r.model}
        columns={[
          {
            key: 'model',
            header: 'Model',
            render: (r) => (
              <>
                <a href={href('models', r.model)}><Mono>{r.model}</Mono></a>
                {r.active && <span className="muted"> · runs now</span>}
                {r.next && !r.active && <span className="muted"> · next</span>}
                {r.next && r.active && r.interests > 0 && <span className="muted"> · keeps it</span>}
              </>
            ),
          },
          { key: 'waiting', header: 'Waiting', num: true, render: (r) => (r.interests > 0 ? <Status tone="wait" label={String(r.interests)} /> : <span className="faint">0</span>) },
          { key: 'weight', header: <span title="each interest its weight × (1 + minutes waited), summed: what the scheduler chooses by">Weight</span>, num: true, render: (r) => (r.score > 0 ? weighed(r.score) : <span className="faint">0</span>) },
        ]}
      />
      {depth === 0 && <p className="faint" style={{ marginBottom: 0 }}>No caller is waiting for any of its models. A request for one that does not run is answered 503 with Retry-After, and its interest is listed here.</p>}
    </Panel>
  );
}

function WaitingPanel({ s, more, now, fresh }: { s: InterestSchedule; more: boolean; now: number; fresh: string }) {
  const w = waitingInterests(s, INTERESTS);
  if (w.shown.length === 0) return null;
  return (
    <Panel title="Interests" readout={`${w.shown.length + w.more} listed${more ? ' · more live than one read takes' : ''} · ${fresh}`}>
      <Table
        rows={w.shown}
        rowKey={(i) => i.id}
        columns={[
          { key: 'model', header: 'Model', render: (i) => <Mono>{i.model}</Mono> },
          { key: 'caller', header: 'Caller', render: (i) => <span title={metadataLine(i.metadata) || undefined}><a href={href('projects', i.project)}><Mono>{i.project}</Mono></a> <span className="muted">· <Mono>{i.key}</Mono></span></span> },
          { key: 'weight', header: 'Weight', num: true, render: (i) => i.weight },
          { key: 'waited', header: 'Waited', num: true, render: (i) => <span title={`first asked ${when(i.first_at)}`}>{waited(i, now)}</span> },
          { key: 'lease', header: 'Lease', num: true, render: (i) => <span className="muted" title={`live until ${when(i.lease_until)}; asked again or renewed, it stays`}>{until(i.lease_until, now)}</span> },
        ]}
      />
      {w.more > 0 && <p className="faint" style={{ marginBottom: 0 }}>{w.more} more, waiting less long.</p>}
    </Panel>
  );
}

function DecisionsPanel({ id, now }: { id: string; now: number }) {
  const changes = useGet('/admin/v1/changes', { params: { query: { target: `placements/${id}`, limit: 100 } } });
  const ids = changes.data ? schedulerChanges(changes.data.data, id, DECISIONS) : [];
  const whole = useChangesWhole(ids);
  const decisions = whole.flatMap((r) => (r.data ? [decisionOf(r.data, id)] : [])).filter((d): d is Decision => d !== null);
  const failed = whole.find((r) => r.isError);
  if (changes.isPending) return <Loading what={`the scheduler's decisions on ${id}`} />;
  if (changes.isError) return <Unavailable what={`The scheduler's decisions on ${id}`} detail={changes.error.message} />;
  return (
    <Panel title="Decisions" readout={readout(changes, `${decisions.length} by the scheduler`)}>
      <Table<Decision>
        rows={decisions}
        rowKey={(d) => d.id}
        columns={[
          { key: 'when', header: 'When', render: (d) => <a href={href('changes', d.id)} title={when(d.at)}>{ago(d.at, now)} ago</a> },
          { key: 'decision', header: 'Decision', render: (d) => <Mono>{decisionLine(d)}</Mono> },
          { key: 'why', header: 'Why', wrap: true, render: (d) => <span className="muted">{d.why}</span> },
        ]}
        empty="The scheduler has made no decision here yet: it starts a model once a caller asks for one."
      />
      {failed?.error && <p className="c-fail" style={{ marginBottom: 0 }}>A decision could not be read: {failed.error.message}</p>}
    </Panel>
  );
}
