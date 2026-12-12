import { useEffect, useRef, useState } from 'react';
import { Panel, Table, Status, Loading, Unavailable, Kv, Mono, Empty, when, ago, until, type Tone } from '@hale/components';
import { useGet, useChangesWhole, useInterestSchedules, type Placement } from '../api/client';
import { readout } from '../readout';
import { href } from '../route';
import {
  SCHEDULE_MS, UNWATCHED, actionable, apiNow, decisionOf, lateDue, watchRead, decisionLine, metadataLine, nextChoice, placementGlance, queueDepth, queueRows, schedulerChanges,
  tenureLine, tenureNow, tenureWords, waited, waitingInterests, weighed, whyActive,
  type Decision, type InterestSchedule, type NextChoice, type QueueRow, type Snapshot,
} from './dynamic-schedule';

/** Decisions shown, newest first. */
const DECISIONS = 8;
/** Interests listed, longest waiting first. */
const INTERESTS = 20;

/** A render each `ms`, for what counts down. */
function useTick(ms: number) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/**
 * The time now by a read of the schedule: the monotonic ms since it, and
 * the api's time when the read tells it (`api`, else null: an api time is
 * then said as the time it is, never as an age off the browser's clock).
 */
function nowBy(clock: Snapshot | undefined): { api: number | null; elapsed: number; mono: number } {
  const mono = performance.now();
  if (!clock) return { api: null, elapsed: 0, mono };
  const elapsed = mono - clock.mono;
  return { api: apiNow(clock, elapsed), elapsed, mono };
}

/** An api time as an age, "3m ago", against the api's time now; that unknown, the time itself. */
function sinceSaid(iso: string, api: number | null): string {
  return api === null ? `at ${when(iso)}` : `${ago(iso, api)} ago`;
}

/** Every dynamic placement's schedule, one read, read while one is shown (`SCHEDULE_MS`). */
export function useSchedules(enabled = true) {
  return useInterestSchedules(SCHEDULE_MS, enabled);
}

/**
 * The scheduler's recent decisions on a placement, newest first, from the
 * changes it wrote there, each read whole once.
 */
function useDecisions(id: string) {
  const changes = useGet('/admin/v1/changes', { params: { query: { target: `placements/${id}`, limit: 100 } } });
  const ids = changes.data ? schedulerChanges(changes.data.data, id, DECISIONS) : [];
  const whole = useChangesWhole(ids);
  const decisions = whole.flatMap((r) => (r.data ? [decisionOf(r.data, id)] : [])).filter((d): d is Decision => d !== null);
  return { changes, decisions, failed: whole.find((r) => r.isError)?.error ?? null };
}

// a start or a switch is a change yet to come: waiting; keeping, or nothing to do, is quiet
const CHOICE_TONE: Record<NextChoice['kind'], Tone> = { none: 'quiet', hold: 'quiet', keep: 'quiet', start: 'wait', switch: 'wait' };

/**
 * A dynamic placement in the placements table: the model it runs or idle,
 * and how many callers wait for its models, amber while any does, from its
 * schedule as read; unread, the placement's own active model and no count.
 */
export function ScheduleGlance({ p, schedules }: { p: Placement; schedules: { data?: { data: InterestSchedule[] } } }) {
  const s = schedules.data?.data.find((x) => x.placement === p.id);
  const g = placementGlance(p.active, s);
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

/** A schedule shown as last read, the read since failed: no overdue warning while the state now is unknown. */
function LastKnown({ at, error }: { at: number; error?: string }) {
  return (
    <p className="c-wait" style={{ margin: '0 0 var(--space-2)' }}>
      ◐ last known at {when(new Date(at).toISOString())}, the schedule can't be read now{error ? `: ${error}` : ''}
    </p>
  );
}

/**
 * A dynamic placement's schedule in its inspector, all of it from one read
 * (`listInterestSchedules`): the model it runs and since when, its tenure
 * counting down from the seconds the read said were left, and what the
 * scheduler would do next as the read says it would choose now; why it
 * runs that model, from the scheduler's decision that made it active then.
 */
export function ScheduleSummary({ id }: { id: string }) {
  useTick(1000);
  const q = useSchedules();
  const { decisions } = useDecisions(id);
  const s = q.data?.data.find((x) => x.placement === id);
  const clock = q.data?.clock;
  // what this page has seen due here across its reads (`watchRead`)
  const watch = useRef(UNWATCHED);
  // the latest read failed: what is shown is the last known
  const failed = !!s && q.isError && q.errorUpdatedAt >= q.dataUpdatedAt;
  if (clock && s) watch.current = watchRead(watch.current, { ok: !failed, mono: clock.mono, due: actionable(s, tenureNow(s, clock, 0)) });
  const unread = q.isPending ? <span className="faint">reading the schedule…</span>
    : q.isError && !s ? <span className="c-fail">the schedule is unavailable: {q.error.message}</span>
    : <span className="faint">not in the schedule yet: read again within {SCHEDULE_MS / 1000} s</span>;
  if (!s || !clock) {
    return (
      <>
        <h3 style={{ margin: 'var(--space-4) 0 var(--space-2)' }}>Schedule</h3>
        <Kv rows={[{ k: 'schedule', v: unread }]} />
      </>
    );
  }
  const { api, elapsed } = nowBy(clock);
  const t = tenureNow(s, clock, elapsed);
  const choice = nextChoice(s, t, lateDue(s, clock, watch.current));
  const why = whyActive(s, decisions);
  return (
    <>
      <h3 style={{ margin: 'var(--space-4) 0 var(--space-2)' }}>Schedule</h3>
      {failed && <LastKnown at={q.dataUpdatedAt} error={q.error?.message} />}
      <Kv
        rows={[
          {
            k: 'active',
            v: s.active ? (
              <>
                <Status tone="active" label={s.active} />
                {s.active_since && <span className="muted" title={when(s.active_since)}> · since {sinceSaid(s.active_since, api)}{why ? `: ${why}` : ''}</span>}
              </>
            ) : (
              <Status tone="quiet" label="idle" title="every seat on standby" />
            ),
          },
          {
            k: 'tenure',
            v: t.state === 'running' ? (
              <span>{tenureLine(t, s.tenure)}</span>
            ) : t.state === 'over' ? (
              <span className="muted" title={t.endedAt !== null ? `ended ${when(new Date(t.endedAt).toISOString())}` : undefined}>{tenureLine(t, s.tenure)} · {tenureWords(s.tenure)} a model</span>
            ) : (
              <span className="faint">{tenureLine(t, s.tenure)} · {tenureWords(s.tenure)} a model once one starts</span>
            ),
          },
          {
            k: 'next',
            v: (
              <>
                <Status tone={CHOICE_TONE[choice.kind]} label={choice.label} /> <span className="muted">· {choice.detail}</span>
                {choice.late && <div className="c-wait">◐ {choice.late}</div>}
              </>
            ),
          },
          { k: 'waiting', v: `${queueDepth(s)} ${queueDepth(s) === 1 ? 'interest' : 'interests'}` },
        ]}
      />
    </>
  );
}

/**
 * A dynamic placement's schedule on the canvas, below the placements, from
 * the same read: each model's queue, most weighed first; the interests
 * waiting, longest first; and the scheduler's recent decisions, from the
 * changes it wrote.
 */
export function SchedulePanels({ id }: { id: string }) {
  useTick(5000);
  const q = useSchedules();
  const s = q.data?.data.find((x) => x.placement === id);
  const { api: now } = nowBy(q.data?.clock);
  return (
    <>
      {q.isPending ? (
        <Loading what={`the schedule of ${id}`} />
      ) : q.isError && !s ? (
        <Unavailable what={`The schedule of ${id}`} detail={q.error.message} />
      ) : !s ? (
        <Empty>{id} is not in the schedule yet: it is read again every {SCHEDULE_MS / 1000} s.</Empty>
      ) : (
        <>
          {q.isError && q.errorUpdatedAt >= q.dataUpdatedAt && <LastKnown at={q.dataUpdatedAt} error={q.error?.message} />}
          <QueuePanel s={s} fresh={readout(q)} />
          <WaitingPanel s={s} more={q.data?.more ?? false} now={now} fresh={readout(q)} />
        </>
      )}
      <DecisionsPanel id={id} now={now} />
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

function WaitingPanel({ s, more, now, fresh }: { s: InterestSchedule; more: boolean; now: number | null; fresh: string }) {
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
          { key: 'waited', header: now === null ? 'First asked' : 'Waited', num: true, render: (i) => <span title={`first asked ${when(i.first_at)}`}>{now === null ? when(i.first_at) : waited(i, now)}</span> },
          { key: 'lease', header: now === null ? 'Live until' : 'Lease', num: true, render: (i) => <span className="muted" title={`live until ${when(i.lease_until)}; asked again or renewed, it stays`}>{now === null ? when(i.lease_until) : until(i.lease_until, now)}</span> },
        ]}
      />
      {w.more > 0 && <p className="faint" style={{ marginBottom: 0 }}>{w.more} more, waiting less long.</p>}
    </Panel>
  );
}

function DecisionsPanel({ id, now }: { id: string; now: number | null }) {
  const { changes, decisions, failed } = useDecisions(id);
  if (changes.isPending) return <Loading what={`the scheduler's decisions on ${id}`} />;
  if (changes.isError) return <Unavailable what={`The scheduler's decisions on ${id}`} detail={changes.error.message} />;
  return (
    <Panel title="Decisions" readout={readout(changes, `${decisions.length} by the scheduler`)}>
      <Table<Decision>
        rows={decisions}
        rowKey={(d) => d.id}
        columns={[
          { key: 'when', header: 'When', render: (d) => <a href={href('changes', d.id)} title={when(d.at)}>{now === null ? when(d.at) : `${ago(d.at, now)} ago`}</a> },
          { key: 'decision', header: 'Decision', render: (d) => <Mono>{decisionLine(d)}</Mono> },
          { key: 'why', header: 'Why', wrap: true, render: (d) => <span className="muted">{d.why}</span> },
        ]}
        empty="The scheduler has made no decision here yet: it starts a model once a caller asks for one."
      />
      {failed && <p className="c-fail" style={{ marginBottom: 0 }}>A decision could not be read: {failed.message}</p>}
    </Panel>
  );
}
