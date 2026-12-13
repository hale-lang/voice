import { bytes } from '@hale/components/src/format.ts';
import { lasted } from '../seat-since.ts';

/** A seat as its node reports it, as far as a placement's state reads it. */
export type SeatReport = {
  ref: string;
  node: string;
  status: string;
  reason?: string | null;
  progress?: { done_bytes: number; total_bytes: number } | null;
  // when its state (status and reason) began
  since?: string | null;
  // its node has verified every input of its config now (`SeatSummary.verified`)
  verified?: boolean;
  // a training seat's base now (`SeatSummary.base`), none while it is idle
  base?: string | null;
};

/** A dynamic placement's model, as far as its state reads it. */
export type DynamicModel = { model: string; seat: string };

/**
 * What a placement's state is read from: a pinned one's leader's seat, and
 * across two nodes its follower's; a dynamic one's models' seats, and the
 * model its scheduler runs; a training one's one seat.
 */
export type PlacementSeats = {
  kind?: string;
  seat?: string;
  follower_seat?: string | null;
  models?: DynamicModel[];
  active?: { model: string } | null;
};

/** True for a dynamic placement: one a placement from before kinds never is. */
export function isDynamic(p: { kind?: string }): boolean {
  return p.kind === 'dynamic';
}

/** True for a training placement: its models are bases its jobs train, which it serves none of. */
export function isTraining(p: { kind?: string }): boolean {
  return p.kind === 'training';
}

/** The models a placement places: a pinned one's model, each of a dynamic one's. */
export function placedModels(p: { model?: string; models?: { model: string }[] }): string[] {
  return p.models ? p.models.map((m) => m.model) : p.model ? [p.model] : [];
}

/** The seats a placement made: a pinned one's leader's and follower's, each of a dynamic one's models', a training one's one. */
export function placementSeatRefs(p: PlacementSeats): string[] {
  if (isTraining(p)) return p.seat ? [p.seat] : [];
  return p.models ? p.models.map((m) => m.seat) : [p.seat, p.follower_seat].filter((r): r is string => !!r);
}

/**
 * A placement's state, as one line: `up`, its leader serving; `starting`,
 * every seat up or on its way (pending, fetching, loading the model), and
 * how far; `stopped`, nothing coming up (a seat missing, down, refused,
 * paused, disabled, or its node offline), with why; `standby`, a dynamic
 * placement whose scheduler runs none of its models, its seats ready, or a
 * training placement whose seat is free for a job.
 */
export type PlacementState = { state: 'up' | 'starting' | 'stopped' | 'standby'; label: string; detail: string };

/** What a model no seat serves is called: always said with why. */
export const NO_SEAT = 'no seat serves this';

/** Statuses on the way to `up`. */
const COMING = new Set(['pending', 'fetching', 'starting']);

/**
 * The state of a placement's seats, from its nodes' reports: a seat on its
 * way up or stopped says how far it is and how long it has been so
 * ("node-a loading the model · 1 h 12 m"), from the `since` its reports
 * stamp. A dynamic placement's is its active model's seat's, or with none
 * active, its seats' as they ready on standby.
 */
export function placementState(p: PlacementSeats, seatAt: (ref: string) => SeatReport | undefined, now = Date.now()): PlacementState {
  if (isDynamic(p)) return dynamicState(p, seatAt, now);
  if (isTraining(p)) return trainingState(p, seatAt, now);
  const refs = [p.seat ?? '', ...(p.follower_seat ? [p.follower_seat] : [])];
  const seats = refs.map((ref) => ({ ref, s: seatAt(ref) }));
  const up = seats.filter((x) => x.s?.status === 'up').length;
  if (up === seats.length) {
    return { state: 'up', label: 'up', detail: seats.length > 1 ? `${up} of ${seats.length} seats up` : '' };
  }
  // the leader is the seat that serves: up, it serves, whatever its follower reports
  if (seats[0]!.s?.status === 'up') {
    const f = seats[1]!;
    return { state: 'up', label: 'up', detail: `follower ${f.s && COMING.has(f.s.status) ? comingUp(f.s, now) : whyStopped(f.ref, f.s, now)}` };
  }
  const stopped = seats.filter((x) => !x.s || (!COMING.has(x.s.status) && x.s.status !== 'up'));
  if (stopped.length > 0) {
    return { state: 'stopped', label: NO_SEAT, detail: stopped.map((x) => whyStopped(x.ref, x.s, now)).join('; ') };
  }
  const coming = seats.filter((x) => x.s!.status !== 'up').map((x) => comingUp(x.s!, now));
  const ups = seats.length > 1 ? `${up} of ${seats.length} seats up · ` : '';
  return { state: 'starting', label: 'starting', detail: `${ups}${coming.join(', ')}` };
}

/**
 * A dynamic placement's state: its active model's seat's, the model named;
 * with none active, `standby` once every seat is ready on its node,
 * `starting` while one is fetched, `stopped` when one is not coming.
 */
function dynamicState(p: PlacementSeats, seatAt: (ref: string) => SeatReport | undefined, now: number): PlacementState {
  const models = p.models ?? [];
  const active = p.active ? models.find((m) => m.model === p.active!.model) : undefined;
  if (active) {
    const st = placementState({ seat: active.seat }, seatAt, now);
    return { ...st, detail: st.detail ? `${active.model}: ${st.detail}` : active.model };
  }
  const seats = models.map((m) => ({ ref: m.seat, s: seatAt(m.seat) }));
  const stopped = seats.filter((x) => !x.s || (!COMING.has(x.s.status) && x.s.status !== 'standby'));
  if (stopped.length > 0) {
    return { state: 'stopped', label: NO_SEAT, detail: stopped.map((x) => whyStopped(x.ref, x.s, now)).join('; ') };
  }
  const coming = seats.filter((x) => x.s!.status !== 'standby');
  if (coming.length > 0) {
    return { state: 'starting', label: 'starting', detail: `${seats.length - coming.length} of ${seats.length} ready · ${coming.map((x) => comingUp(x.s!, now)).join(', ')}` };
  }
  return { state: 'standby', label: 'standby', detail: `no model active; ${seats.length} ready` };
}

/**
 * A training placement's state, its one seat's (it serves none): `ready`
 * while the seat stands by, idle (no base: only its trainer fetched) or
 * keeping its last run's base, or is down on a base it could not fetch (a
 * job's base, given it, is fetched again); `starting` while its node
 * fetches its trainer or a job's base, and how far; `stopped` when it is
 * not coming.
 */
function trainingState(p: PlacementSeats, seatAt: (ref: string) => SeatReport | undefined, now: number): PlacementState {
  const ref = p.seat ?? '';
  const s = seatAt(ref);
  if (s && s.status === 'standby') {
    return { state: 'standby', label: 'ready', detail: s.base ? `keeps base ${s.base}, fetched` : 'idle: no base fetched until a job is given it' };
  }
  if (s && s.status === 'down') {
    return { state: 'standby', label: 'ready', detail: held(`base ${s.base ?? ''} not fetched${s.reason ? `: ${s.reason}` : ''}; a job's base is fetched again`, s, now) };
  }
  if (s && COMING.has(s.status)) {
    const p = s.progress;
    const of = p && p.total_bytes > 0 ? `: ${fetched(p.done_bytes, p.total_bytes)}` : '';
    const what = s.status === 'fetching' ? `${s.node} fetching ${s.base ? `base ${s.base}` : 'its trainer'}${of}` : comingWords(s);
    return { state: 'starting', label: 'starting', detail: held(what, s, now) };
  }
  return { state: 'stopped', label: 'not ready', detail: whyStopped(ref, s, now) };
}

/** A seat on its way up, in words, and for how long: "node-a fetching 42 of 167 GiB · 3 m", "node-a loading the model · 1 h 12 m". */
function comingUp(s: SeatReport, now: number): string {
  return held(comingWords(s), s, now);
}

function comingWords(s: SeatReport): string {
  if (s.status === 'fetching') {
    const p = s.progress;
    return p && p.total_bytes > 0 ? `${s.node} fetching ${fetched(p.done_bytes, p.total_bytes)}` : `${s.node} fetching`;
  }
  if (s.status === 'starting') return `${s.node} loading the model`;
  return `${s.node} yet to take it up`;
}

/** Words for a seat's state, and how long it has held it when its reports say. */
function held(words: string, s: SeatReport, now: number): string {
  const l = lasted(s.since, now);
  return l ? `${words} · ${l}` : words;
}

/** "42 of 167 GiB", or "512 MiB of 167 GiB" when their units differ. */
function fetched(done: number, total: number): string {
  const d = bytes(done);
  const t = bytes(total);
  const [dn, du] = d.split(' ');
  return du === t.split(' ')[1] ? `${dn} of ${t}` : `${d} of ${t}`;
}

/** Why a seat serves nothing and is not coming up. */
function whyStopped(ref: string, s: SeatReport | undefined, now: number): string {
  if (!s) return `${ref} is not on its node`;
  if (s.status === 'offline') return `${s.node} is offline`;
  if (s.status === 'up') return `${ref} up, but takes no requests: its node draining or its account archived`;
  return held(`${s.ref} ${s.status}${s.reason ? `: ${s.reason}` : ''}`, s, now);
}

/**
 * Why a catalog model is not available, or that it is on its way: a
 * placement of it, or a seat assigned it, starting says how far; else no
 * seat serves it, and why (none assigned, or what its seats report). Null
 * when it is available.
 */
export function modelState(
  m: { id: string; available: boolean; seats: string[] },
  placements: (PlacementSeats & { model?: string })[],
  seatAt: (ref: string) => SeatReport | undefined,
  now = Date.now(),
): PlacementState | null {
  if (m.available) return null;
  const mine = placements.filter((p) => p.model === m.id);
  const states = mine.map((p) => placementState(p, seatAt, now));
  const starting = states.find((s) => s.state === 'starting');
  if (starting) return starting;
  // a seat assigned it by hand, not by a placement
  const placedRefs = new Set(mine.flatMap((p) => placementSeatRefs(p)));
  const others = m.seats.filter((ref) => !placedRefs.has(ref)).map((ref) => ({ ref, s: seatAt(ref) }));
  const coming = others.filter((x) => x.s && COMING.has(x.s.status));
  if (coming.length > 0) return { state: 'starting', label: 'starting', detail: coming.map((x) => comingUp(x.s!, now)).join(', ') };
  if (mine.length === 0 && others.length === 0) return { state: 'stopped', label: NO_SEAT, detail: 'none is assigned: place it on a node' };
  const why = [
    ...states.map((s) => (s.state === 'stopped' ? s.detail : 'its placement is up, but takes no requests: its node draining or its account archived')),
    ...others.map((x) => whyStopped(x.ref, x.s, now)),
  ];
  return { state: 'stopped', label: NO_SEAT, detail: why.join('; ') };
}
