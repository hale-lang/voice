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

test("a training placement's state is its one seat's: ready idle or keeping a base, fetching a job's base, and serving no model", () => {
  const tune = { kind: 'training', seat: 'node-a/tune-1', models: [{ model: 'small', seat: 'node-a/tune-1' }, { model: 'medium', seat: 'node-a/tune-1' }] };
  assert.deepEqual(placementSeatRefs(tune), ['node-a/tune-1']);
  assert.deepEqual(placementSeatRefs({ kind: 'training', seat: 'node-a/any-1', models: [] }), ['node-a/any-1'], 'whatever bases it lists');
  // its node pulls the trainer
  assert.deepEqual(placementState(tune, at(seat('node-a/tune-1', 'fetching'))), { state: 'starting', label: 'starting', detail: 'node-a fetching its trainer' });
  // idle, standing by
  assert.deepEqual(placementState(tune, at(seat('node-a/tune-1', 'standby'))), { state: 'standby', label: 'ready', detail: 'idle: no base fetched until a job is given it' });
  // a job's base, fetched, and how far
  const fetching = placementState(tune, at(seat('node-a/tune-1', 'fetching', { base: 'medium', progress: { done_bytes: 4 * GiB, total_bytes: 16 * GiB } })));
  assert.deepEqual(fetching, { state: 'starting', label: 'starting', detail: 'node-a fetching base medium: 4 of 16 GiB' });
  // its run's base kept
  assert.deepEqual(placementState(tune, at(seat('node-a/tune-1', 'standby', { base: 'medium', verified: true }))), { state: 'standby', label: 'ready', detail: 'keeps base medium, fetched' });
  // a base it could not fetch: still free for the next job
  const down = placementState(tune, at(seat('node-a/tune-1', 'down', { base: 'medium', reason: 'needs 16 GiB more' })));
  assert.equal(down.state, 'standby');
  assert.equal(down.detail, "base medium not fetched: needs 16 GiB more; a job's base is fetched again");
  const disabled = placementState(tune, at(seat('node-a/tune-1', 'disabled')));
  assert.equal(disabled.state, 'stopped');
  assert.equal(disabled.detail, 'node-a/tune-1 disabled');
  assert.equal(placementState(tune, at()).detail, 'node-a/tune-1 is not on its node');
  // its base is not served by it: the model's state never reads it
  const m = modelState({ id: 'small', available: false, seats: [] }, [tune], at(seat('node-a/tune-1', 'standby')));
  assert.deepEqual(m, { state: 'stopped', label: NO_SEAT, detail: 'none is assigned: place it on a node' });
});
