import test from 'node:test';
import assert from 'node:assert/strict';
import { placementState, modelState, NO_SEAT, placedModels, placementSeatRefs } from './placement-state.ts';

const GiB = 1024 ** 3;
const seat = (ref, status, over = {}) => ({ ref, node: ref.split('/')[0], status, ...over });
const at = (...seats) => (ref) => seats.find((s) => s.ref === ref);
const two = { seat: 'node-a/llm', follower_seat: 'node-e/llm' };

test('a two-node start in progress is starting, and says how far', () => {
  const st = placementState(two, at(seat('node-a/llm', 'starting'), seat('node-e/llm', 'up')));
  assert.deepEqual(st, { state: 'starting', label: 'starting', detail: '1 of 2 seats up · node-a loading the model' });
});

test('a fetch says how much of it is in', () => {
  const st = placementState({ seat: 'node-a/llm' }, at(seat('node-a/llm', 'fetching', { progress: { done_bytes: 42 * GiB, total_bytes: 167 * GiB } })));
  assert.deepEqual(st, { state: 'starting', label: 'starting', detail: 'node-a fetching 42 of 167 GiB' });
  const early = placementState({ seat: 'node-a/llm' }, at(seat('node-a/llm', 'fetching', { progress: { done_bytes: 512 * 1024 ** 2, total_bytes: 167 * GiB } })));
  assert.equal(early.detail, 'node-a fetching 512 MiB of 167 GiB');
  assert.equal(placementState({ seat: 'node-a/llm' }, at(seat('node-a/llm', 'fetching'))).detail, 'node-a fetching');
  assert.equal(placementState({ seat: 'node-a/llm' }, at(seat('node-a/llm', 'pending'))).state, 'starting');
});

test('no time is invented: a seat with no since says how far, not for how long', () => {
  const st = placementState(two, at(seat('node-a/llm', 'starting'), seat('node-e/llm', 'starting')));
  assert.doesNotMatch(st.detail, /\d+ ?[smhd]\b|ago/);
});

test('a seat whose reports stamp since says for how long it has held its state', () => {
  const now = Date.parse('2026-11-15T12:00:00Z');
  const since = (min) => new Date(now - min * 60000).toISOString();
  const stuck = placementState({ seat: 'node-a/llm' }, at(seat('node-a/llm', 'starting', { since: since(72) })), now);
  assert.equal(stuck.detail, 'node-a loading the model · 1 h 12 m');
  const down = placementState({ seat: 'node-a/llm' }, at(seat('node-a/llm', 'down', { reason: 'exited 137', since: since(3) })), now);
  assert.equal(down.detail, 'node-a/llm down: exited 137 · 3 m');
  const m = modelState({ id: 'm', available: false, seats: ['node-a/llm'] }, [], at(seat('node-a/llm', 'starting', { since: since(5) })), now);
  assert.equal(m.detail, 'node-a loading the model · 5 m');
});

test('nothing coming up: no seat serves this, always with why', () => {
  const offline = placementState(two, at(seat('node-a/llm', 'starting'), seat('node-e/llm', 'offline')));
  assert.deepEqual(offline, { state: 'stopped', label: NO_SEAT, detail: 'node-e is offline' });
  const down = placementState({ seat: 'node-a/llm' }, at(seat('node-a/llm', 'down', { reason: 'exited 137' })));
  assert.deepEqual(down, { state: 'stopped', label: NO_SEAT, detail: 'node-a/llm down: exited 137' });
  const missing = placementState({ seat: 'node-a/llm' }, at());
  assert.equal(missing.detail, 'node-a/llm is not on its node');
});

test('up is up; a leader up with its follower not says so beside it', () => {
  assert.deepEqual(placementState({ seat: 'node-a/llm' }, at(seat('node-a/llm', 'up'))), { state: 'up', label: 'up', detail: '' });
  assert.equal(placementState(two, at(seat('node-a/llm', 'up'), seat('node-e/llm', 'up'))).detail, '2 of 2 seats up');
  assert.equal(placementState(two, at(seat('node-a/llm', 'up'), seat('node-e/llm', 'down'))).detail, 'follower node-e/llm down');
});

test("a model's availability: starting while a placement of it comes up, else why no seat serves it", () => {
  const m = { id: 'big', available: false, seats: ['node-a/llm'] };
  const placements = [{ model: 'big', ...two }];
  assert.equal(modelState(m, placements, at(seat('node-a/llm', 'starting'), seat('node-e/llm', 'up'))).state, 'starting');
  assert.deepEqual(modelState({ id: 'big', available: false, seats: [] }, [], at()), { state: 'stopped', label: NO_SEAT, detail: 'none is assigned: place it on a node' });
  assert.equal(modelState(m, placements, at(seat('node-a/llm', 'down'), seat('node-e/llm', 'up'))).detail, 'node-a/llm down');
  assert.equal(modelState({ ...m, available: true }, placements, at()), null);
  // a seat assigned by hand, still fetching
  const hand = modelState({ id: 'small', available: false, seats: ['node-e/small'] }, [], at(seat('node-e/small', 'fetching')));
  assert.deepEqual(hand, { state: 'starting', label: 'starting', detail: 'node-e fetching' });
});

const flex = { kind: 'dynamic', models: [{ model: 'small', seat: 'node-a/flex-1' }, { model: 'medium', seat: 'node-a/flex-2' }], active: null };

test("a dynamic placement's models and seats are each its models'", () => {
  assert.deepEqual(placedModels(flex), ['small', 'medium']);
  assert.deepEqual(placementSeatRefs(flex), ['node-a/flex-1', 'node-a/flex-2']);
  assert.deepEqual(placedModels({ model: 'big', ...two }), ['big']);
  assert.deepEqual(placementSeatRefs(two), ['node-a/llm', 'node-e/llm']);
});

test('a dynamic placement with no model active: standby once its seats are ready, starting while one is fetched', () => {
  assert.deepEqual(placementState(flex, at(seat('node-a/flex-1', 'standby'), seat('node-a/flex-2', 'standby'))), { state: 'standby', label: 'standby', detail: 'no model active; 2 ready' });
  assert.deepEqual(placementState(flex, at(seat('node-a/flex-1', 'standby'), seat('node-a/flex-2', 'fetching'))), { state: 'starting', label: 'starting', detail: '1 of 2 ready · node-a fetching' });
  assert.equal(placementState(flex, at(seat('node-a/flex-1', 'standby'), seat('node-a/flex-2', 'refused', { reason: 'no room' }))).detail, 'node-a/flex-2 refused: no room');
  // its active model's seat is its state, the model named
  assert.deepEqual(placementState({ ...flex, active: { model: 'medium' } }, at(seat('node-a/flex-1', 'standby'), seat('node-a/flex-2', 'up'))), { state: 'up', label: 'up', detail: 'medium' });
});

test('a training placement is ready once each base stands by on inputs its node verified, and serves no model', () => {
  const tune = { kind: 'training', models: [{ model: 'small', seat: 'node-a/tune-1' }, { model: 'medium', seat: 'node-a/tune-2' }] };
  const ok = { verified: true };
  assert.deepEqual(placementSeatRefs(tune), ['node-a/tune-1', 'node-a/tune-2']);
  assert.deepEqual(placementState(tune, at(seat('node-a/tune-1', 'standby', ok), seat('node-a/tune-2', 'standby', ok))), { state: 'standby', label: 'ready', detail: '2 bases ready to train' });
  // standby is not ready while its node has not verified the inputs of its
  // config now: it names none (a report with no key, the seat says nothing
  // of it) or another config's (the api says false)
  for (const unverified of [{}, { verified: false }]) {
    const st = placementState(tune, at(seat('node-a/tune-1', 'standby', ok), seat('node-a/tune-2', 'standby', unverified)));
    assert.deepEqual(st, { state: 'starting', label: 'starting', detail: '1 of 2 bases ready · node-a verifying its inputs' }, JSON.stringify(unverified));
  }
  const fetching = placementState(tune, at(seat('node-a/tune-1', 'standby', ok), seat('node-a/tune-2', 'fetching')));
  assert.deepEqual(fetching, { state: 'starting', label: 'starting', detail: '1 of 2 bases ready · node-a fetching' });
  const disabled = placementState(tune, at(seat('node-a/tune-1', 'standby', ok), seat('node-a/tune-2', 'disabled')));
  assert.equal(disabled.state, 'stopped');
  assert.equal(disabled.detail, 'node-a/tune-2 disabled');
  // its base is not served by it: the model's state never reads it
  const m = modelState({ id: 'small', available: false, seats: [] }, [tune], at(seat('node-a/tune-1', 'standby')));
  assert.deepEqual(m, { state: 'stopped', label: NO_SEAT, detail: 'none is assigned: place it on a node' });
});
