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
 * wall clock then (`offset`, `clockOffset`), null when the read gives no
 * way to know it. A countdown runs on the monotonic clock from the seconds
 * the read said were left, so neither the browser's clock nor its changes
 * move it; an api time is never compared with the browser's clock without
 * the offset.
 */
export type Snapshot = { wall: number; mono: number; offset: number | null };

/**
 * The api's clock less the browser's at a read made at `wall`, from a
 * tenure the read says is running: its end (`active_since` + `tenure`) less
 * the seconds left was the api's time then. Null when none runs: the api
 * says no time of its own (its responses carry no `Date`), so its time is
 * not known.
 */
export function clockOffset(data: Pick<InterestSchedule, 'active' | 'active_since' | 'tenure' | 'tenure_left'>[], wall: number): number | null {
  for (const s of data) {
    if (!s.active || !s.active_since || s.tenure_left <= 0) continue;
    const since = Date.parse(s.active_since);
    if (Number.isNaN(since)) continue;
    return since + (s.tenure - s.tenure_left) * 1000 - wall;
  }
  return null;
}

/** The api's time now, in ms, by a read and the monotonic ms since it (`elapsed`); null when the read does not tell it. */
export function apiNow(snap: Snapshot, elapsed: number): number | null {
  return snap.offset === null ? null : snap.wall + snap.offset + Math.max(0, elapsed);
}

/**
 * The active model's tenure, now, from the one read of the schedule:
 * `idle` with none active; `running`, the seconds the read said were left
 * less the monotonic seconds since it; `over`, ended, when (on the api's
 * clock) and for how long: ended since the read, by the monotonic clock;
 * ended before it, from `active_since` and `tenure` against the api's time
 * now, null when that is not known.
 */
export type Tenure =
  | { state: 'idle' }
  | { state: 'running'; left: number }
  | { state: 'over'; overFor: number | null; endedAt: number | null };

export function tenureNow(s: Pick<InterestSchedule, 'active' | 'active_since' | 'tenure' | 'tenure_left'>, snap: Snapshot, elapsed: number): Tenure {
  if (!s.active) return { state: 'idle' };
  const leftMs = s.tenure_left * 1000 - Math.max(0, elapsed);
  if (leftMs > 0) return { state: 'running', left: Math.min(s.tenure, Math.ceil(leftMs / 1000)) };
  const since = s.active_since ? Date.parse(s.active_since) : NaN;
  const endedAt = Number.isNaN(since) ? null : since + s.tenure * 1000;
  if (s.tenure_left > 0) return { state: 'over', overFor: Math.floor(-leftMs / 1000), endedAt };
  const now = apiNow(snap, elapsed);
  return { state: 'over', overFor: now === null || endedAt === null ? null : Math.max(0, Math.floor((now - endedAt) / 1000)), endedAt };
}

/** A tenure, as a line: "41 m 12 s left of 1 h", "over 3 m ago", "over", "no model active". */
export function tenureLine(t: Tenure, tenure: number): string {
  if (t.state === 'idle') return 'no model active';
  if (t.state === 'running') return `${countdown(t.left)} left of ${tenureWords(tenure)}`;
  if (t.overFor === null) return 'over';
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
 * Whether the scheduler has a decision to make now: interest waiting for
 * the placement, and no tenure running (idle, or its tenure over).
 */
export function actionable(s: Pick<InterestSchedule, 'active' | 'next' | 'queue'>, t: Tenure): boolean {
  return !!s.next && queueDepth(s) > 0 && (!s.active || t.state !== 'running');
}

/**
 * What the page has seen of a placement's decision across its reads of the
 * schedule: `from`, the monotonic time of the first successful read in an
 * unbroken run of them that each showed a decision due (null when the
 * latest did not); `seen`, the monotonic time of the latest successful
 * read taken in; `failed`, the latest read failed, so the state now is not
 * known.
 */
export type Watch = { from: number | null; seen: number | null; failed: boolean };

export const UNWATCHED: Watch = { from: null, seen: null, failed: false };

/**
 * The watch after a read: a failed one breaks the run (no warning while
 * the state is unknown, and the run starts again at the next success); a
 * successful one not taken in yet (`mono` new, or the first after a
 * failure) starts the run when it shows a decision due, keeps it while each
 * next one does, and ends it when one does not. The same read seen again
 * (a render between reads) changes nothing, so time passes only by reads.
 */
export function watchRead(prev: Watch, read: { ok: boolean; mono: number; due: boolean }): Watch {
  if (!read.ok) return { from: null, seen: prev.seen, failed: true };
  if (read.mono === prev.seen && !prev.failed) return prev;
  return { from: read.due ? (prev.failed ? read.mono : (prev.from ?? read.mono)) : null, seen: read.mono, failed: false };
}

/**
 * How long a decision had been due at the latest successful read, or null
 * when none was, or when the latest read failed (the state now unknown):
 * `dueFor` at that read, the page's watch its `observed` time.
 */
export function lateDue(
  s: Pick<InterestSchedule, 'active' | 'active_since' | 'tenure' | 'tenure_left' | 'next' | 'queue' | 'interests' | 'placement'>,
  snap: Snapshot,
  w: Watch,
): { seconds: number; observed: boolean } | null {
  if (w.failed || w.seen === null) return null;
  return dueFor(s, tenureNow(s, snap, 0), snap, 0, w.from, w.seen);
}

/**
 * How long a decision has been due, in seconds, or null when none is.
 * From the api's times when the read tells the api's time (`Snapshot.offset`)
 * and a listed interest times the demand: since both held, its oldest
 * listed interest first asked and the tenure's end. Else `observed`: for as
 * long as this page's successful reads have shown it due (`observedFrom`,
 * `Watch.from`, to `mono`, the latest of them), so a page opened on demand
 * already old waits its own 90 s before it says so: a known limit, the
 * price of never reading an api time off the browser's clock.
 */
export function dueFor(
  s: Pick<InterestSchedule, 'active' | 'next' | 'queue' | 'interests' | 'placement'>,
  t: Tenure,
  snap: Snapshot,
  elapsed: number,
  observedFrom: number | null,
  mono: number,
): { seconds: number; observed: boolean } | null {
  if (!actionable(s, t)) return null;
  const firsts = s.interests.filter((i) => i.placements.includes(s.placement)).map((i) => Date.parse(i.first_at)).filter((x) => !Number.isNaN(x));
  const asked = firsts.length ? Math.min(...firsts) : null;
  const ended = t.state === 'over' ? t.endedAt : -Infinity;
  const now = apiNow(snap, elapsed);
  if (now !== null && asked !== null && ended !== null) {
    return { seconds: Math.max(0, Math.floor((now - Math.max(asked, ended)) / 1000)), observed: false };
  }
  return { seconds: observedFrom === null ? 0 : Math.max(0, Math.floor((mono - observedFrom) / 1000)), observed: true };
}

/**
 * What the scheduler would do now, in words: `start` an idle node's most
 * asked-for model; at the tenure's end `switch` to one asked for more, or
 * `keep` the one it runs for another tenure; `hold`, nothing asked for, the
 * model it runs left as it is (no decision: nothing wants the memory);
 * `none`, idle and nothing asked for. `late` says a decision has been due
 * (`due`, `dueFor`) past `LATE_S`.
 */
export type NextChoice = {
  kind: 'none' | 'start' | 'switch' | 'keep' | 'hold';
  model: string | null;
  label: string;
  detail: string;
  late: string | null;
};

export function nextChoice(
  s: Pick<InterestSchedule, 'active' | 'next' | 'queue'>,
  t: Tenure,
  due: { seconds: number; observed: boolean } | null,
): NextChoice {
  const depth = queueDepth(s);
  const late = due && due.seconds > LATE_S
    ? `a decision has been due for ${due.observed ? 'at least ' : ''}${countdown(due.seconds)}${due.observed ? " (as long as this page's reads have shown it)" : ''}: the scheduler decides within half a minute, so the brain may not be scheduling (it needs --api, and the scheduler token in its vault)`
    : null;
  if (!s.active || t.state === 'idle') {
    if (!s.next || depth === 0) {
      return { kind: 'none', model: null, label: 'nothing to start', detail: 'no caller is waiting for any of its models', late: null };
    }
    return { kind: 'start', model: s.next, label: `start ${s.next}`, detail: 'most asked for; an idle node is started within half a minute', late };
  }
  if (depth === 0 || !s.next) {
    return { kind: 'hold', model: s.active, label: `leave ${s.active} running`, detail: 'nothing asked for: no decision is made, and nothing wants its memory', late: null };
  }
  const when = t.state === 'running' ? `at its tenure's end, in ${countdown(t.left)}` : "at the scheduler's next tick: its tenure is over";
  const lateNow = t.state === 'over' ? late : null;
  if (s.next !== s.active) {
    return { kind: 'switch', model: s.next, label: `switch to ${s.next}`, detail: `${when}; asked for more than ${s.active}`, late: lateNow };
  }
  return { kind: 'keep', model: s.active, label: `keep ${s.active}`, detail: `for another tenure, ${when}; no other model asked for more`, late: lateNow };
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
