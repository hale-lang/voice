import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countdown, tenureWords, tenureNow, tenureLine, queueRows, queueDepth, weighed, nextChoice, decisionOf, decisionLine,
  schedulerChanges, placementGlance, waitingInterests, metadataLine, LATE_S,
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

test('the tenure counts down from active.since and tenure, and says when it is over', () => {
  assert.deepEqual(tenureNow(null, 3600, now), { state: 'idle' });
  const running = tenureNow({ since: ago(18 * 60 + 48) }, 3600, now);
  assert.equal(running.state, 'running');
  assert.equal(running.left, 41 * 60 + 12);
  assert.equal(tenureLine(running, 3600), '41 m 12 s left of 1 h');
  // a second later, a second less
  assert.equal(tenureNow({ since: ago(18 * 60 + 48) }, 3600, now + 1000).left, 41 * 60 + 11);
  const over = tenureNow({ since: ago(3600 + 180) }, 3600, now);
  assert.deepEqual(over, { state: 'over', overFor: 180, endedAt: now - 180 * 1000 });
  assert.equal(tenureLine(over, 3600), 'over 3 m ago');
  assert.equal(tenureLine(tenureNow({ since: ago(3600) }, 3600, now), 3600), 'over just now');
  // a since ahead of this clock never shows more than the whole tenure
  assert.equal(tenureNow({ since: ago(-120) }, 3600, now).left, 3600);
  assert.equal(tenureLine({ state: 'idle' }, 3600), 'no model active');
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

test('idle: nothing to start, or start the most asked for, late once the brain has not for a while', () => {
  const idle = schedule();
  assert.deepEqual(nextChoice(idle, { state: 'idle' }, now), { kind: 'none', model: null, label: 'nothing to start', detail: 'no caller is waiting for any of its models', late: null });
  const asked = schedule({ next: 'glm', queue: [{ model: 'glm', interests: 1, score: 75 }], interests: [interest('oi_1', 'glm', 15)] });
  const start = nextChoice(asked, { state: 'idle' }, now);
  assert.equal(start.kind, 'start');
  assert.equal(start.model, 'glm');
  assert.equal(start.label, 'start glm');
  assert.equal(start.late, null);
  const stuck = schedule({ next: 'glm', queue: [{ model: 'glm', interests: 1, score: 400 }], interests: [interest('oi_1', 'glm', LATE_S + 210)] });
  assert.match(nextChoice(stuck, { state: 'idle' }, now).late, /^asked for 5 m ago: .*brain may not be scheduling/);
  // an interest naming only another placement does not make this one late
  const elsewhere = schedule({ next: 'glm', queue: [{ model: 'glm', interests: 1, score: 400 }], interests: [interest('oi_1', 'glm', 600, { placements: ['other'] })] });
  assert.equal(nextChoice(elsewhere, { state: 'idle' }, now).late, null);
});

test('active: switch at the tenure end to a model asked for more, keep it when it is asked for most, leave it when none is', () => {
  const running = { state: 'running', left: 12 * 60, endsAt: now + 12 * 60_000 };
  const sw = nextChoice(schedule({ active: 'qwen', next: 'glm', queue: [{ model: 'glm', interests: 2, score: 200 }] }), running, now);
  assert.deepEqual(sw, { kind: 'switch', model: 'glm', label: 'switch to glm', detail: "at its tenure's end, in 12 m; asked for more than qwen", late: null });
  const keep = nextChoice(schedule({ active: 'qwen', next: 'qwen', queue: [{ model: 'qwen', interests: 1, score: 90 }, { model: 'glm', interests: 1, score: 60 }] }), running, now);
  assert.equal(keep.kind, 'keep');
  assert.equal(keep.label, 'keep qwen');
  assert.match(keep.detail, /^for another tenure, at its tenure's end, in 12 m; no other model asked for more$/);
  const hold = nextChoice(schedule({ active: 'qwen', next: 'qwen' }), running, now);
  assert.equal(hold.kind, 'hold');
  assert.equal(hold.label, 'leave qwen running');
  // a tenure over: decided at the next tick, late once it has not been for a while
  const overSoon = nextChoice(schedule({ active: 'qwen', next: 'glm', queue: [{ model: 'glm', interests: 1, score: 60 }] }), { state: 'over', overFor: 10, endedAt: now - 10_000 }, now);
  assert.match(overSoon.detail, /next tick: its tenure is over/);
  assert.equal(overSoon.late, null);
  const overLong = nextChoice(schedule({ active: 'qwen', next: 'glm', queue: [{ model: 'glm', interests: 1, score: 60 }] }), { state: 'over', overFor: 600, endedAt: now - 600_000 }, now);
  assert.match(overLong.late, /^its tenure ended 10 m ago/);
  // nothing asked, its tenure long over: no decision is due, so never late
  assert.equal(nextChoice(schedule({ active: 'qwen', next: 'qwen' }), { state: 'over', overFor: 6000, endedAt: 0 }, now).late, null);
});

const change = (id, before, after, over = {}) => ({ id, at: ago(60), principal: 'scheduler', target: 'placements/models-on-node-a', before: { active: before }, after: { active: after }, ...over });

test("a scheduler's change reads as a start, a switch or a keep, with its why", () => {
  const start = decisionOf(change('c1', null, { model: 'glm', since: ago(60), why: 'started: most asked for' }), 'models-on-node-a');
  assert.deepEqual(start, { id: 'c1', at: ago(60), kind: 'start', model: 'glm', from: null, why: 'started: most asked for' });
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

test("the placements table's glance: the active model or idle, and how many wait, never invented", () => {
  const s = schedule({ queue: [{ model: 'glm', interests: 2, score: 130 }, { model: 'qwen', interests: 1, score: 60 }] });
  assert.deepEqual(placementGlance(null, s, true), { active: null, label: 'idle', waiting: 3 });
  assert.deepEqual(placementGlance({ model: 'qwen' }, s, true), { active: 'qwen', label: 'active qwen', waiting: 3 });
  assert.deepEqual(placementGlance({ model: 'qwen' }, undefined, true), { active: 'qwen', label: 'active qwen', waiting: 0 }, 'not in the schedule: none waiting');
  assert.deepEqual(placementGlance(null, undefined, false), { active: null, label: 'idle', waiting: null }, 'the schedule unread: no count');
});

test('the interests waiting, longest first, bounded, with the caller metadata said', () => {
  const s = schedule({ interests: [interest('oi_b', 'glm', 30), interest('oi_a', 'qwen', 300), interest('oi_c', 'glm', 600, { placements: ['other'] }), interest('oi_d', 'glm', 10)] });
  const w = waitingInterests(s, 2);
  assert.deepEqual(w.shown.map((i) => i.id), ['oi_a', 'oi_b']);
  assert.equal(w.more, 1);
  assert.equal(metadataLine({ run: 'r1', step: 3 }), 'run=r1 step=3');
  assert.equal(metadataLine(null), '');
});
