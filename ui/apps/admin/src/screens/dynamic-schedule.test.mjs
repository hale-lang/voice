import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countdown, tenureWords, tenureNow, tenureLine, queueRows, queueDepth, weighed, nextChoice, decisionOf, decisionLine,
  schedulerChanges, placementGlance, waitingInterests, metadataLine, clockOffset, apiNow, whyActive, actionable, dueFor, watchRead, lateDue, UNWATCHED, LATE_S,
} from './dynamic-schedule.ts';

const now = Date.parse('2026-12-12T10:00:00Z');
const ago = (s) => new Date(now - s * 1000).toISOString();
const interest = (id, model, firstAgo, over = {}) => ({
  id, model, project: 'work', key: 'k1', placements: ['models-on-node-a'], weight: 1, metadata: {},
  first_at: ago(firstAgo), last_at: ago(0), lease_until: ago(-1800), retry_after: 900, estimate: null, check_after: ago(-900), ...over,
});
const schedule = (over = {}) => ({
  placement: 'models-on-node-a', node: 'node-a', account: 'local', models: ['qwen', 'glm', 'gemma'],
  active: null, active_since: null, tenure: 3600, tenure_left: 0, next: null, queue: [], interests: [], ...over,
});

test('a countdown reads as a seat state lasts, to the second under an hour', () => {
  assert.equal(countdown(42), '42 s');
  assert.equal(countdown(41 * 60 + 12), '41 m 12 s');
  assert.equal(countdown(15 * 60), '15 m');
  assert.equal(countdown(72 * 60 + 30), '1 h 12 m');
  assert.equal(countdown(3600), '1 h');
  assert.equal(countdown(-5), '0 s');
  assert.equal(tenureWords(3600), '1 h');
  assert.equal(tenureWords(900), '15 m');
});

// a read made at `now` on the api's clock, its time known (a tenure running in it) or not
const snap = (offset = 0) => ({ wall: now - offset, mono: 5_000, offset });
const blind = (wallAhead = 0) => ({ wall: now + wallAhead, mono: 0, offset: null });

test("the tenure counts down from the read's seconds left on the monotonic clock, and says when it is over", () => {
  const s = schedule({ active: 'qwen', active_since: ago(18 * 60 + 48), tenure_left: 41 * 60 + 12 });
  assert.deepEqual(tenureNow(schedule(), snap(), 0), { state: 'idle' });
  const running = tenureNow(s, snap(), 0);
  assert.deepEqual(running, { state: 'running', left: 41 * 60 + 12 });
  assert.equal(tenureLine(running, 3600), '41 m 12 s left of 1 h');
  // a second since the read, a second less
  assert.equal(tenureNow(s, snap(), 1000).left, 41 * 60 + 11);
  // ended since the read: over for as long as it has been, by the monotonic clock alone
  const ranOut = tenureNow(s, blind(), (41 * 60 + 12 + 180) * 1000);
  assert.equal(ranOut.state, 'over');
  assert.equal(ranOut.overFor, 180);
  assert.equal(tenureLine(ranOut, 3600), 'over 3 m ago');
  // ended before the read: from active_since and tenure, on the api's clock
  const over = tenureNow(schedule({ active: 'qwen', active_since: ago(3600 + 180), tenure_left: 0 }), snap(), 0);
  assert.deepEqual(over, { state: 'over', overFor: 180, endedAt: now - 180 * 1000 });
  assert.equal(tenureLine(tenureNow(schedule({ active: 'qwen', active_since: ago(3600), tenure_left: 0 }), snap(), 0), 3600), 'over just now');
  assert.equal(tenureLine({ state: 'idle' }, 3600), 'no model active');
});

test("a browser clock an hour off moves neither the countdown nor how long a tenure has been over", () => {
  const wall = now + 3_600_000;
  const data = [schedule({ placement: 'p2', active: 'glm', active_since: ago(600), tenure_left: 3000 }), schedule({ active: 'qwen', active_since: ago(3600 + 180), tenure_left: 0 })];
  const offset = clockOffset(data, wall);
  assert.equal(offset, -3_600_000, "the api's clock, from a running tenure in the read");
  const skewed = { wall, mono: 0, offset };
  assert.equal(apiNow(skewed, 2000), now + 2000);
  assert.equal(tenureNow(data[0], skewed, 0).left, 3000);
  assert.equal(tenureNow(data[1], skewed, 0).overFor, 180);
});

test("with no tenure running the api's time is not known, and an ended tenure says no age off the browser's clock", () => {
  assert.equal(clockOffset([schedule(), schedule({ active: 'qwen', active_since: ago(4000), tenure_left: 0 })], now + 180_000), null);
  assert.equal(apiNow(blind(180_000), 1000), null);
  const over = tenureNow(schedule({ active: 'qwen', active_since: ago(4000), tenure_left: 0 }), blind(180_000), 0);
  assert.deepEqual(over, { state: 'over', overFor: null, endedAt: now - 400_000 });
  assert.equal(tenureLine(over, 3600), 'over');
});

test('the queue lists every model, most weighed first; a tie keeps the active model first, then the placement order', () => {
  const s = schedule({
    active: 'glm', next: 'gemma',
    queue: [{ model: 'qwen', interests: 1, score: 120 }, { model: 'gemma', interests: 2, score: 300 }],
  });
  assert.deepEqual(queueRows(s).map((r) => [r.model, r.interests, r.score, r.active, r.next]), [
    ['gemma', 2, 300, false, true],
    ['qwen', 1, 120, false, false],
    ['glm', 0, 0, true, false],
  ]);
  const tie = schedule({ active: 'gemma', next: 'gemma', queue: [{ model: 'qwen', interests: 1, score: 60 }, { model: 'gemma', interests: 1, score: 60 }, { model: 'glm', interests: 1, score: 60 }] });
  assert.deepEqual(queueRows(tie).map((r) => r.model), ['gemma', 'qwen', 'glm']);
  assert.deepEqual(queueRows(schedule()).map((r) => r.model), ['qwen', 'glm', 'gemma'], 'none asked: the placement order');
  assert.equal(queueDepth(s), 3);
  assert.equal(queueDepth(undefined), 0);
});

test('a score reads as weight: each interest its weight times one plus the minutes waited', () => {
  assert.equal(weighed(0), '0');
  assert.equal(weighed(60), '1');
  assert.equal(weighed(210), '3.5');
  assert.equal(weighed(8520), '142');
});

// what the inspector says late, a read and the page's own watch given
const lateOf = (s, t, clock, elapsed, seenFrom, mono) => nextChoice(s, t, dueFor(s, t, clock, elapsed, seenFrom, mono)).late;
const known = { wall: now, mono: 0, offset: 0 };

test('idle: nothing to start, or start the most asked for, late only once its demand has waited past the limit', () => {
  const idle = schedule();
  assert.deepEqual(nextChoice(idle, { state: 'idle' }, null), { kind: 'none', model: null, label: 'nothing to start', detail: 'no caller is waiting for any of its models', late: null });
  assert.equal(dueFor(idle, { state: 'idle' }, known, 0, null, 0), null, 'nothing asked: no decision due');
  const asked = (a) => schedule({ next: 'glm', queue: [{ model: 'glm', interests: 1, score: 75 }], interests: [interest('oi_1', 'glm', a)] });
  const start = nextChoice(asked(1), { state: 'idle' }, dueFor(asked(1), { state: 'idle' }, known, 0, 0, 0));
  assert.equal(start.kind, 'start');
  assert.equal(start.model, 'glm');
  assert.equal(start.label, 'start glm');
  assert.equal(start.late, null, 'quiet a second after the first demand');
  assert.equal(lateOf(asked(LATE_S), { state: 'idle' }, known, 0, 0, 0), null);
  assert.match(lateOf(asked(LATE_S + 210), { state: 'idle' }, known, 0, 0, 0), /^a decision has been due for 5 m: .*brain may not be scheduling/);
  // an interest naming only another placement does not time this one's demand
  const elsewhere = schedule({ next: 'glm', queue: [{ model: 'glm', interests: 1, score: 400 }], interests: [interest('oi_1', 'glm', 600, { placements: ['other'] })] });
  assert.equal(lateOf(elsewhere, { state: 'idle' }, known, 0, 0, 0), null);
});

test('active: switch at the tenure end to a model asked for more, keep it when it is asked for most, leave it when none is', () => {
  const running = { state: 'running', left: 12 * 60 };
  const swS = schedule({ active: 'qwen', next: 'glm', queue: [{ model: 'glm', interests: 2, score: 200 }], interests: [interest('oi_1', 'glm', 3000)] });
  assert.equal(dueFor(swS, running, known, 0, null, 0), null, 'a tenure running: nothing due');
  assert.deepEqual(nextChoice(swS, running, null), { kind: 'switch', model: 'glm', label: 'switch to glm', detail: "at its tenure's end, in 12 m; asked for more than qwen", late: null });
  const keep = nextChoice(schedule({ active: 'qwen', next: 'qwen', queue: [{ model: 'qwen', interests: 1, score: 90 }, { model: 'glm', interests: 1, score: 60 }] }), running, null);
  assert.equal(keep.kind, 'keep');
  assert.equal(keep.label, 'keep qwen');
  assert.match(keep.detail, /^for another tenure, at its tenure's end, in 12 m; no other model asked for more$/);
  const hold = nextChoice(schedule({ active: 'qwen', next: 'qwen' }), running, null);
  assert.equal(hold.kind, 'hold');
  assert.equal(hold.label, 'leave qwen running');
  assert.match(nextChoice(schedule({ active: 'qwen', next: 'glm', queue: [{ model: 'glm', interests: 1, score: 60 }] }), { state: 'over', overFor: 10, endedAt: now - 10_000 }, null).detail, /next tick: its tenure is over/);
});

test('the active model, its countdown and the next choice come from one read: a model just started with another asked for is kept to its tenure', () => {
  // the placements list may still say idle; the schedule says qwen started a second ago and glm is waiting
  const s = schedule({ active: 'qwen', active_since: ago(1), tenure_left: 3599, next: 'glm', queue: [{ model: 'glm', interests: 3, score: 200 }], interests: [interest('oi_1', 'glm', 5)] });
  const t = tenureNow(s, snap(), 0);
  assert.deepEqual(t, { state: 'running', left: 3599 });
  const c = nextChoice(s, t, dueFor(s, t, snap(), 0, null, 0));
  assert.equal(c.kind, 'switch', 'never "start glm" on a node running qwen');
  assert.equal(c.detail, "at its tenure's end, in 59 m 59 s; asked for more than qwen");
  assert.equal(c.late, null);
});

test("on the api's clock, a tenure over is late only from when demand is waiting too, past the limit", () => {
  // over for an hour, nothing asked throughout, the first request for glm a second old: quiet
  const longOver = { state: 'over', overFor: 3600, endedAt: now - 3_600_000 };
  const firstAsked = (a) => schedule({ active: 'qwen', next: 'glm', queue: [{ model: 'glm', interests: 1, score: 60 }], interests: [interest('oi_1', 'glm', a)] });
  assert.equal(lateOf(firstAsked(1), longOver, known, 0, 0, 0), null);
  assert.equal(lateOf(firstAsked(LATE_S), longOver, known, 0, 0, 0), null);
  assert.match(lateOf(firstAsked(LATE_S + 30), longOver, known, 0, 0, 0), /^a decision has been due for 2 m: /);
  // demand waiting long, the tenure just over: timed from the tenure's end
  assert.equal(lateOf(firstAsked(3000), { state: 'over', overFor: 10, endedAt: now - 10_000 }, known, 0, 0, 0), null);
  assert.match(lateOf(firstAsked(3000), { state: 'over', overFor: 600, endedAt: now - 600_000 }, known, 0, 0, 0), /^a decision has been due for 10 m: /);
  // a keep is late the same way
  const keepDue = schedule({ active: 'qwen', next: 'qwen', queue: [{ model: 'qwen', interests: 1, score: 60 }], interests: [interest('oi_1', 'qwen', 400)] });
  assert.match(lateOf(keepDue, { state: 'over', overFor: 300, endedAt: now - 300_000 }, known, 0, 0, 0), /due for 5 m/);
  // nothing asked, its tenure long over: no decision is due, so never late
  assert.equal(lateOf(schedule({ active: 'qwen', next: 'qwen' }), longOver, known, 0, 0, 0), null);
});

// the page's reads of the schedule, each at its monotonic time: a snapshot read
// (the browser three minutes ahead, no api time), or a failure; the watch and
// what the inspector would say late after each
const READ_S = (mono, wallAhead = 180_000) => ({ wall: now + wallAhead + mono, mono, offset: null });
function play(reads) {
  let w = UNWATCHED;
  let last = null;
  const out = [];
  for (const r of reads) {
    if (r.s) last = { s: r.s, clock: r.clock ?? READ_S(r.mono) };
    w = watchRead(w, r.s ? { ok: true, mono: last.clock.mono, due: actionable(last.s, tenureNow(last.s, last.clock, 0)) } : { ok: false, mono: last?.clock.mono ?? 0, due: false });
    const due = last ? lateDue(last.s, last.clock, w) : null;
    out.push({ w, due, late: last ? nextChoice(last.s, tenureNow(last.s, last.clock, 0), due).late : null, choice: last ? nextChoice(last.s, tenureNow(last.s, last.clock, 0), due) : null });
  }
  return out;
}
const waitingB = schedule({ next: 'glm', queue: [{ model: 'glm', interests: 1, score: 61 }], interests: [interest('oi_1', 'glm', 1)] });

test("the page's watch moves only by its reads: started by a successful read showing a decision due, kept by the next, ended by one not, broken by a failure", () => {
  const due = watchRead(UNWATCHED, { ok: true, mono: 1000, due: true });
  assert.deepEqual(due, { from: 1000, seen: 1000, failed: false });
  assert.equal(watchRead(due, { ok: true, mono: 1000, due: true }), due, 'the same read rendered again changes nothing');
  const kept = watchRead(due, { ok: true, mono: 11_000, due: true });
  assert.deepEqual(kept, { from: 1000, seen: 11_000, failed: false });
  assert.deepEqual(watchRead(kept, { ok: true, mono: 21_000, due: false }), { from: null, seen: 21_000, failed: false }, 'ended by a read not due');
  const broken = watchRead(kept, { ok: false, mono: 11_000, due: false });
  assert.deepEqual(broken, { from: null, seen: 11_000, failed: true }, 'a failure breaks the run');
  assert.deepEqual(watchRead(broken, { ok: false, mono: 11_000, due: false }), broken);
  assert.deepEqual(watchRead(broken, { ok: true, mono: 31_000, due: true }), { from: 31_000, seen: 31_000, failed: false }, 'recovery starts the run at that read');
  // the data kept across a failure, read again and succeeding with the same snapshot, is still a read after a failure
  assert.deepEqual(watchRead(broken, { ok: true, mono: 11_000, due: true }), { from: 11_000, seen: 11_000, failed: false });
  // and the warning is held while the latest read failed
  assert.equal(lateDue(waitingB, READ_S(11_000), broken), null);
  assert.equal(lateDue(waitingB, READ_S(11_000), UNWATCHED), null, 'nothing read yet');
});

test("the reviewer's case: a successful read, failed reads spanning 90 s, then recovery: never late on the last known, and the run starts again at recovery", () => {
  // idle, one caller waiting for glm; the reads after the first fail for 100 s
  const reads = [{ mono: 0, s: waitingB }, ...Array.from({ length: 10 }, (_, i) => ({ mono: (i + 1) * 10_000 }))];
  const failing = play(reads);
  assert.equal(failing[0].late, null);
  for (const step of failing.slice(1)) {
    assert.equal(step.w.failed, true);
    assert.equal(step.late, null, 'the state now unknown: no warning');
    assert.equal(step.choice.label, 'start glm', 'the last known, shown as such');
  }
  // recovery: glm started meanwhile, a tenure running: nothing due
  const started = schedule({ active: 'glm', active_since: ago(95), tenure_left: 3505, next: 'glm' });
  const recovered = play([...reads, { mono: 110_000, s: started }]);
  assert.deepEqual(recovered.at(-1).w, { from: null, seen: 110_000, failed: false });
  assert.equal(recovered.at(-1).late, null);
  // recovery with glm still waiting: watched again from that read, late only once reads span past 90 s
  const still = play([...reads, ...[110, 120, 200, 210].map((sec) => ({ mono: sec * 1000, s: waitingB }))]);
  assert.equal(still.at(-4).w.from, 110_000);
  assert.equal(still.at(-4).late, null);
  assert.equal(still.at(-2).late, null, '90 s of reads: not past the limit');
  assert.match(still.at(-1).late, /^a decision has been due for at least 1 m 40 s \(as long as this page's reads have shown it\): /);
});

test('no tenure running, the browser three minutes ahead: quiet at the first reads, late only once successful reads have shown it due past 90 s', () => {
  const steps = play([10, 11, 20, 100, 101].map((sec) => ({ mono: sec * 1000, s: waitingB })));
  assert.equal(steps[0].late, null, 'a request a second old, whatever the browser clock says');
  assert.equal(steps[1].late, null);
  assert.equal(steps[3].late, null, '90 s of reads');
  assert.match(steps[4].late, /due for at least 1 m 31 s/);
  // a model whose tenure ended before the read, likewise
  const ended = schedule({ active: 'qwen', active_since: ago(4000), tenure_left: 0, next: 'glm', queue: [{ model: 'glm', interests: 1, score: 61 }], interests: [interest('oi_1', 'glm', 1)] });
  const steps2 = play([0, 1, 91].map((sec) => ({ mono: sec * 1000, s: ended })));
  assert.equal(steps2[1].late, null);
  assert.match(steps2[2].late, /due for at least 1 m 31 s/);
});

test("known limit: with no api time, a page opened on demand already old says it late only after its reads have shown it 90 s; with the api's time, at once", () => {
  const old = schedule({ next: 'glm', queue: [{ model: 'glm', interests: 1, score: 3660 }], interests: [interest('oi_1', 'glm', 3600)] });
  const steps = play([0, 120].map((sec) => ({ mono: sec * 1000, s: old })));
  assert.equal(steps[0].late, null, 'an hour old, but only just read');
  assert.match(steps[1].late, /due for at least 2 m/);
  const timed = play([{ mono: 0, s: old, clock: known }]);
  assert.match(timed[0].late, /^a decision has been due for 1 h: /);
});

const change = (id, before, after, over = {}) => ({ id, at: ago(60), principal: 'scheduler', target: 'placements/models-on-node-a', before: { active: before }, after: { active: after }, ...over });

test("a scheduler's change reads as a start, a switch or a keep, with its why", () => {
  const start = decisionOf(change('c1', null, { model: 'glm', since: ago(60), why: 'started: most asked for' }), 'models-on-node-a');
  assert.deepEqual(start, { id: 'c1', at: ago(60), kind: 'start', model: 'glm', from: null, why: 'started: most asked for', since: ago(60) });
  assert.equal(decisionLine(start), 'started glm');
  const sw = decisionOf(change('c2', { model: 'glm' }, { model: 'qwen', why: "switched from glm at its tenure's end: most asked for" }), 'models-on-node-a');
  assert.equal(sw.kind, 'switch');
  assert.equal(sw.from, 'glm');
  assert.equal(decisionLine(sw), 'switched glm → qwen');
  const keep = decisionOf(change('c3', { model: 'qwen' }, { model: 'qwen', why: 'kept for another tenure: no other model was asked for more' }), 'models-on-node-a');
  assert.equal(keep.kind, 'keep');
  assert.equal(keep.from, null);
  assert.equal(decisionLine(keep), 'kept qwen');
});

test("the operator's changes, another placement's, and one leaving no model active are not decisions", () => {
  assert.equal(decisionOf(change('c1', null, { model: 'glm' }, { principal: null }), 'models-on-node-a'), null);
  assert.equal(decisionOf(change('c1', null, { model: 'glm' }, { target: 'placements/models-on-node-a-2' }), 'models-on-node-a'), null);
  assert.equal(decisionOf(change('c1', null, null), 'models-on-node-a'), null);
  assert.equal(decisionOf({ id: 'c1', at: ago(1), principal: 'scheduler', target: 'placements/models-on-node-a', before: null, after: null }, 'models-on-node-a'), null);
  const page = [
    { id: 'c5', principal: 'scheduler', target: 'placements/models-on-node-a' },
    { id: 'c4', principal: null, target: 'placements/models-on-node-a' },
    { id: 'c3', principal: 'scheduler', target: 'placements/models-on-node-a-2' },
    { id: 'c2', principal: 'scheduler', target: 'placements/models-on-node-a' },
    { id: 'c1', principal: 'scheduler', target: 'placements/models-on-node-a' },
  ];
  assert.deepEqual(schedulerChanges(page, 'models-on-node-a', 2), ['c5', 'c2']);
});

test("the placements table's glance: from the schedule read, the active model or idle and how many wait; unread, the placement's own and no count", () => {
  const s = schedule({ active: 'glm', queue: [{ model: 'glm', interests: 2, score: 130 }, { model: 'qwen', interests: 1, score: 60 }] });
  assert.deepEqual(placementGlance(null, s), { active: 'glm', label: 'active glm', waiting: 3 }, "the read's active model, not the placement's");
  assert.deepEqual(placementGlance({ model: 'qwen' }, schedule()), { active: null, label: 'idle', waiting: 0 });
  assert.deepEqual(placementGlance({ model: 'qwen' }, undefined), { active: 'qwen', label: 'active qwen', waiting: null });
  assert.deepEqual(placementGlance(null, undefined), { active: null, label: 'idle', waiting: null });
});

test('why the active model runs: the newest decision, when it made that model active then', () => {
  const s = schedule({ active: 'glm', active_since: ago(60) });
  const d = (model, since, why = 'started: most asked for') => ({ id: 'c', at: since, kind: 'start', model, from: null, why, since });
  assert.equal(whyActive(s, [d('glm', ago(60))]), 'started: most asked for');
  assert.equal(whyActive(s, [d('glm', ago(3660))]), null, 'an older decision for the same model');
  assert.equal(whyActive(s, [d('qwen', ago(60))]), null);
  assert.equal(whyActive(s, []), null);
  assert.equal(whyActive(schedule(), [d('glm', ago(60))]), null);
});

test('the interests waiting, longest first, bounded, with the caller metadata said', () => {
  const s = schedule({ interests: [interest('oi_b', 'glm', 30), interest('oi_a', 'qwen', 300), interest('oi_c', 'glm', 600, { placements: ['other'] }), interest('oi_d', 'glm', 10)] });
  const w = waitingInterests(s, 2);
  assert.deepEqual(w.shown.map((i) => i.id), ['oi_a', 'oi_b']);
  assert.equal(w.more, 1);
  assert.equal(metadataLine({ run: 'r1', step: 3 }), 'run=r1 step=3');
  assert.equal(metadataLine(null), '');
});
