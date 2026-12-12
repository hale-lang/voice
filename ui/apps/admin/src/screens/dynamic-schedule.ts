import { lasted } from '../seat-since.ts';
import type { Schemas } from '../api/client';

/**
 * A dynamic placement's schedule as the Placements screen reads it, all
 * from one read (`listInterestSchedules`): the model its scheduler runs
 * and how much of its tenure is left, counted down from the read's
 * `tenure_left` on the monotonic clock; each of its models' queue of
 * interest, most weighed first; what the scheduler would choose now
 * (`InterestSchedule.next`) in words; and the decisions it made, read off
 * the changes written under the principal `scheduler`.
 *
 * Pure (no React), so the tests read it as the app does.
 */
export type InterestSchedule = Schemas['InterestSchedule'];
export type OpenInterest = Schemas['OpenInterest'];

/** The principal every scheduler's decision is written under (`ChangeSummary.principal`). */
export const SCHEDULER = 'scheduler';

/**
 * How often the schedule is read while it is shown, in ms. Interest is not
 * told on the admin events (a caller's `Retry-After` is the contract, not an
 * event), and each interest's weight grows with the minutes it waits, so it
 * is read on a timer, as well as whenever a placement changes.
 */
export const SCHEDULE_MS = 10_000;

/**
 * An idle placement with interest is started within half a minute (the
 * brain checks at most every 30 s), and an ended tenure is decided at the
 * brain's next tick: past this, the wait says the brain is not scheduling.
 */
export const LATE_S = 90;

/** Seconds as a countdown reads: "42 s", "41 m 12 s", "1 h 12 m". */
export function countdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} m ${s % 60} s` : `${m} m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} m` : `${h} h`;
}

/** A tenure in words: "1 h", "15 m", "1 h 30 m". */
export function tenureWords(seconds: number): string {
  return countdown(Math.round(seconds / 60) * 60);
}

/**
 * When a schedule was read: the browser's wall clock and its monotonic
 * clock at the fetch (`performance.now()`), and the api's clock less the
 * wall clock then (`offset`, `clockOffset`). A countdown runs on the
 * monotonic clock from the seconds the read said were left, so neither the
 * browser's clock nor its changes move it.
 */
export type Snapshot = { wall: number; mono: number; offset: number };

/**
 * The api's clock less the browser's at a read made at `wall`, from a
 * tenure the read says is running: its end (`active_since` + `tenure`) less
 * the seconds left was the api's time then. 0 when none runs, the browser's
 * clock then taken as the api's.
 */
export function clockOffset(data: Pick<InterestSchedule, 'active' | 'active_since' | 'tenure' | 'tenure_left'>[], wall: number): number {
  for (const s of data) {
    if (!s.active || !s.active_since || s.tenure_left <= 0) continue;
    const since = Date.parse(s.active_since);
    if (Number.isNaN(since)) continue;
    return since + (s.tenure - s.tenure_left) * 1000 - wall;
  }
  return 0;
}

/** The api's time now, in ms, by a read and the monotonic ms since it (`elapsed`). */
export function apiNow(snap: Snapshot, elapsed: number): number {
  return snap.wall + snap.offset + Math.max(0, elapsed);
}

/**
 * The active model's tenure, now, from the one read of the schedule:
 * `idle` with none active; `running`, the seconds the read said were left
 * less the monotonic seconds since it; `over`, ended (when, on the api's
 * clock), and for how long.
 */
export type Tenure =
  | { state: 'idle' }
  | { state: 'running'; left: number }
  | { state: 'over'; overFor: number; endedAt: number };

export function tenureNow(s: Pick<InterestSchedule, 'active' | 'active_since' | 'tenure' | 'tenure_left'>, snap: Snapshot, elapsed: number): Tenure {
  if (!s.active) return { state: 'idle' };
  const leftMs = s.tenure_left * 1000 - Math.max(0, elapsed);
  if (leftMs > 0) return { state: 'running', left: Math.min(s.tenure, Math.ceil(leftMs / 1000)) };
  // ended since the read: its end is the read's time plus what was left;
  // ended before it: `active_since` plus `tenure`, on the api's clock
  const since = s.active_since ? Date.parse(s.active_since) : NaN;
  const endedAt = s.tenure_left > 0 || Number.isNaN(since) ? snap.wall + snap.offset + s.tenure_left * 1000 : since + s.tenure * 1000;
  return { state: 'over', overFor: Math.max(0, Math.floor((apiNow(snap, elapsed) - endedAt) / 1000)), endedAt };
}

/** A tenure, as a line: "41 m 12 s left of 1 h", "over 3 m ago", "no model active". */
export function tenureLine(t: Tenure, tenure: number): string {
  if (t.state === 'idle') return 'no model active';
  if (t.state === 'running') return `${countdown(t.left)} left of ${tenureWords(tenure)}`;
  return `over ${t.overFor < 1 ? 'just now' : `${countdown(t.overFor)} ago`}`;
}

/** A model's queue, as the inspector lists it. */
export type QueueRow = {
  model: string;
  interests: number;
  /** In sixtieths of a minute's weight (`InterestSchedule.queue[].score`). */
  score: number;
  active: boolean;
  next: boolean;
};

/**
 * Each of the placement's models with the interest that names this
 * placement, most weighed first; on equal weight the model it runs first
 * (a tie never unloads it), then the placement's own order, as the
 * scheduler breaks a tie. A model nobody asks for is listed with none.
 */
export function queueRows(s: Pick<InterestSchedule, 'models' | 'queue' | 'active' | 'next'>): QueueRow[] {
  const order = [...s.models, ...s.queue.map((q) => q.model).filter((m) => !s.models.includes(m))];
  const rows = order.map((model) => {
    const q = s.queue.find((x) => x.model === model);
    return { model, interests: q?.interests ?? 0, score: q?.score ?? 0, active: model === s.active, next: model === s.next };
  });
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => b.r.score - a.r.score || Number(b.r.active) - Number(a.r.active) || a.i - b.i)
    .map((x) => x.r);
}

/** How many live interests name the placement, every model's together: its queue's depth. */
export function queueDepth(s: Pick<InterestSchedule, 'queue'> | undefined): number {
  return (s?.queue ?? []).reduce((n, q) => n + q.interests, 0);
}

/**
 * A score as weight: each interest's weight times one plus the minutes it
 * has waited, summed ("1", "3.5", "142").
 */
export function weighed(score: number): string {
  const w = score / 60;
  if (w === 0) return '0';
  if (w < 10) return (Math.round(w * 10) / 10).toString();
  return Math.round(w).toString();
}

/**
 * What the scheduler would do now, in words: `start` an idle node's most
 * asked-for model; at the tenure's end `switch` to one asked for more, or
 * `keep` the one it runs for another tenure; `hold`, nothing asked for, the
 * model it runs left as it is (no decision: nothing wants the memory);
 * `none`, idle and nothing asked for. `late` says when a decision is
 * overdue: due since both hold, interest it can act on waiting (the oldest
 * listed interest naming the placement, first asked) and, for a model
 * running, its tenure over; past `LATE_S` of that, on the api's clock
 * (`now`). With no listed interest to time it by, it is never said late.
 */
export type NextChoice = {
  kind: 'none' | 'start' | 'switch' | 'keep' | 'hold';
  model: string | null;
  label: string;
  detail: string;
  late: string | null;
};

export function nextChoice(
  s: Pick<InterestSchedule, 'active' | 'next' | 'queue' | 'interests' | 'placement'>,
  t: Tenure,
  now: number,
): NextChoice {
  const depth = queueDepth(s);
  const firsts = s.interests.filter((i) => i.placements.includes(s.placement)).map((i) => Date.parse(i.first_at)).filter((x) => !Number.isNaN(x));
  const asked = firsts.length ? Math.min(...firsts) : null;
  // due from when both hold: demand waiting, and no tenure running
  const lateFrom = (from: number | null) => {
    if (from === null) return null;
    const due = Math.floor((now - from) / 1000);
    return due > LATE_S ? `a decision has been due for ${countdown(due)}: the scheduler decides within half a minute, so the brain may not be scheduling (it needs --api, and the scheduler token in its vault)` : null;
  };
  if (!s.active || t.state === 'idle') {
    if (!s.next || depth === 0) {
      return { kind: 'none', model: null, label: 'nothing to start', detail: 'no caller is waiting for any of its models', late: null };
    }
    return { kind: 'start', model: s.next, label: `start ${s.next}`, detail: 'most asked for; an idle node is started within half a minute', late: lateFrom(asked) };
  }
  if (depth === 0 || !s.next) {
    return { kind: 'hold', model: s.active, label: `leave ${s.active} running`, detail: 'nothing asked for: no decision is made, and nothing wants its memory', late: null };
  }
  const when = t.state === 'running' ? `at its tenure's end, in ${countdown(t.left)}` : "at the scheduler's next tick: its tenure is over";
  const late = t.state === 'over' && asked !== null ? lateFrom(Math.max(t.endedAt, asked)) : null;
  if (s.next !== s.active) {
    return { kind: 'switch', model: s.next, label: `switch to ${s.next}`, detail: `${when}; asked for more than ${s.active}`, late };
  }
  return { kind: 'keep', model: s.active, label: `keep ${s.active}`, detail: `for another tenure, ${when}; no other model asked for more`, late };
}

/** A scheduler's decision, read off its change to the placement. */
export type Decision = {
  id: string;
  at: string;
  kind: 'start' | 'switch' | 'keep';
  model: string;
  /** The model it replaced, for a switch. */
  from: string | null;
  why: string;
  /** When the model it made active took the node (its `active.since`). */
  since: string | null;
};

type ActiveBody = { model?: unknown; why?: unknown; since?: unknown } | null | undefined;
const activeOf = (body: unknown): ActiveBody => (body && typeof body === 'object' ? ((body as { active?: ActiveBody }).active ?? null) : null);

/**
 * The decision a change of placement `placement` records, or null when it
 * is not one: made by another principal, to another resource, or leaving no
 * model active. A start had none active before; a keep, the same; a switch,
 * another, named.
 */
export function decisionOf(c: Pick<Schemas['Change'], 'id' | 'at' | 'principal' | 'target' | 'before' | 'after'>, placement: string): Decision | null {
  if (c.principal !== SCHEDULER || c.target !== `placements/${placement}`) return null;
  const after = activeOf(c.after);
  if (!after || typeof after.model !== 'string') return null;
  const before = activeOf(c.before);
  const from = before && typeof before.model === 'string' ? before.model : null;
  const kind = from === null ? 'start' : from === after.model ? 'keep' : 'switch';
  return { id: c.id, at: c.at, kind, model: after.model, from: kind === 'switch' ? from : null, why: typeof after.why === 'string' ? after.why : '', since: typeof after.since === 'string' ? after.since : null };
}

/** A decision, as a short line: "started glm", "switched qwen → glm", "kept glm". */
export function decisionLine(d: Decision): string {
  if (d.kind === 'start') return `started ${d.model}`;
  if (d.kind === 'switch') return `switched ${d.from} → ${d.model}`;
  return `kept ${d.model}`;
}

/** The changes of `placement` the scheduler made, newest first, at most `max`, from a page of changes. */
export function schedulerChanges(changes: Pick<Schemas['ChangeSummary'], 'id' | 'principal' | 'target'>[], placement: string, max: number): string[] {
  return changes.filter((c) => c.principal === SCHEDULER && c.target === `placements/${placement}`).slice(0, max).map((c) => c.id);
}

/**
 * A dynamic placement's line in the placements table, from its schedule as
 * read: the model it runs or `idle`, and how many callers wait for its
 * models. Unread (`s` undefined), the placement's own `active` alone and
 * no count, so none is invented and no two reads are mixed.
 */
export function placementGlance(active: { model: string } | null | undefined, s: Pick<InterestSchedule, 'queue' | 'active'> | undefined): { active: string | null; label: string; waiting: number | null } {
  const model = s ? s.active : (active?.model ?? null);
  return { active: model, label: model ? `active ${model}` : 'idle', waiting: s ? queueDepth(s) : null };
}

/**
 * Why the model a schedule says runs was chosen: the scheduler's newest
 * decision, when it made that model active at that time (`active_since`);
 * else none (a decision not read yet, or one made since).
 */
export function whyActive(s: Pick<InterestSchedule, 'active' | 'active_since'>, decisions: Decision[]): string | null {
  const d = decisions[0];
  if (!d || !s.active || !s.active_since || d.model !== s.active || !d.since) return null;
  return Date.parse(d.since) === Date.parse(s.active_since) ? d.why : null;
}

/** How long an interest has waited, from its first asking: "3 m". */
export function waited(i: Pick<OpenInterest, 'first_at'>, now = Date.now()): string {
  return lasted(i.first_at, now) ?? '–';
}

/**
 * The interests naming the placement, longest waiting first, at most `max`;
 * the caller's metadata as `k=v`, for a hover.
 */
export function waitingInterests(s: Pick<InterestSchedule, 'interests' | 'placement'>, max: number): { shown: OpenInterest[]; more: number } {
  const mine = s.interests.filter((i) => i.placements.includes(s.placement)).sort((a, b) => Date.parse(a.first_at) - Date.parse(b.first_at) || a.id.localeCompare(b.id));
  return { shown: mine.slice(0, max), more: Math.max(0, mine.length - max) };
}

export function metadataLine(m: unknown): string {
  if (!m || typeof m !== 'object') return '';
  return Object.entries(m as Record<string, unknown>).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ');
}
