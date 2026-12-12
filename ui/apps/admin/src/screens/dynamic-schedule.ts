import { lasted } from '../seat-since.ts';
import type { Schemas } from '../api/client';

/**
 * A dynamic placement's schedule as the Placements screen reads it: the
 * model its scheduler runs and how much of its tenure is left, counted
 * down from `active.since` and `tenure`; each of its models' queue of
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
 * The active model's tenure, now: `idle` with none active; `running`, with
 * the seconds left and when it ends; `over`, ended, and for how long. The
 * end is `active.since` plus `tenure`; a `since` ahead of this clock counts
 * as the whole tenure left, never more.
 */
export type Tenure =
  | { state: 'idle' }
  | { state: 'running'; left: number; endsAt: number }
  | { state: 'over'; overFor: number; endedAt: number };

export function tenureNow(active: { since: string } | null | undefined, tenure: number, now = Date.now()): Tenure {
  if (!active) return { state: 'idle' };
  const since = Date.parse(active.since);
  if (Number.isNaN(since)) return { state: 'idle' };
  const end = since + tenure * 1000;
  const left = Math.min(tenure, Math.ceil((end - now) / 1000));
  if (left > 0) return { state: 'running', left, endsAt: end };
  return { state: 'over', overFor: Math.floor((now - end) / 1000), endedAt: end };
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
 * `none`, idle and nothing asked for. `late` says when the decision is
 * overdue: interest waiting, or a tenure over, past `LATE_S`.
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
  now = Date.now(),
): NextChoice {
  const depth = queueDepth(s);
  const lateNote = (lead: string) => `${lead}: the scheduler decides within half a minute, so the brain may not be scheduling (it needs --api, and the scheduler token in its vault)`;
  if (!s.active || t.state === 'idle') {
    if (!s.next || depth === 0) {
      return { kind: 'none', model: null, label: 'nothing to start', detail: 'no caller is waiting for any of its models', late: null };
    }
    const firsts = s.interests.filter((i) => i.model === s.next && i.placements.includes(s.placement)).map((i) => Date.parse(i.first_at)).filter((x) => !Number.isNaN(x));
    const waited = firsts.length ? Math.floor((now - Math.min(...firsts)) / 1000) : 0;
    return { kind: 'start', model: s.next, label: `start ${s.next}`, detail: 'most asked for; an idle node is started within half a minute', late: waited > LATE_S ? lateNote(`asked for ${countdown(waited)} ago`) : null };
  }
  const when = t.state === 'running' ? `at its tenure's end, in ${countdown(t.left)}` : "at the scheduler's next tick: its tenure is over";
  const late = t.state === 'over' && t.overFor > LATE_S ? lateNote(`its tenure ended ${countdown(t.overFor)} ago`) : null;
  if (depth === 0 || !s.next) {
    return { kind: 'hold', model: s.active, label: `leave ${s.active} running`, detail: 'nothing asked for: no decision is made, and nothing wants its memory', late: null };
  }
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
};

type ActiveBody = { model?: unknown; why?: unknown } | null | undefined;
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
  return { id: c.id, at: c.at, kind, model: after.model, from: kind === 'switch' ? from : null, why: typeof after.why === 'string' ? after.why : '' };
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
 * A dynamic placement's line in the placements table: the model it runs or
 * `idle`, and how many callers wait for its models (null when the schedule
 * could not be read, so no count is invented).
 */
export function placementGlance(active: { model: string } | null | undefined, s: Pick<InterestSchedule, 'queue'> | undefined, read: boolean): { active: string | null; label: string; waiting: number | null } {
  const model = active?.model ?? null;
  return { active: model, label: model ? `active ${model}` : 'idle', waiting: read ? queueDepth(s) : null };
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
