import test from 'node:test';
import assert from 'node:assert/strict';
import { EMPTY_FORM, notReady, pick, placementBody, placementRow } from './place-form.ts';

const pinned = { ...EMPTY_FORM, id: 'qwen-on-node-a', account: 'local', model: 'qwen', nodes: ['node-a'] };
const dynamic = { ...EMPTY_FORM, kind: 'dynamic', id: 'flex', account: 'local', models: ['small', 'medium'], node: 'node-a' };

test('a pinned placement is asked for as it always was: no kind, its variant and runtime only when chosen', () => {
  assert.deepEqual(placementBody(pinned), { id: 'qwen-on-node-a', model: 'qwen', nodes: ['node-a'], account: 'local', variant: undefined, runtime: undefined });
  assert.deepEqual(placementBody({ ...pinned, variant: 'q4', runtime: 'llama' }), { id: 'qwen-on-node-a', model: 'qwen', nodes: ['node-a'], account: 'local', variant: 'q4', runtime: 'llama' });
});

test('a dynamic placement: its kind, its models in the order picked, its one node, its tenure in seconds', () => {
  assert.deepEqual(placementBody(dynamic), { id: 'flex', kind: 'dynamic', account: 'local', nodes: ['node-a'], models: [{ model: 'small' }, { model: 'medium' }], tenure: 3600 });
  assert.equal(placementBody({ ...dynamic, tenureMinutes: 90 }).tenure, 5400, 'minutes on the form, seconds on the wire');
  assert.equal(placementBody({ ...dynamic, tenureMinutes: null }).tenure, 3600, 'an hour when left empty');
  // what the pinned fields hold is not sent
  const body = placementBody({ ...dynamic, model: 'qwen', nodes: ['node-b'], variant: 'q4' });
  assert.equal(body.model, undefined);
  assert.deepEqual(body.nodes, ['node-a']);
  assert.equal(body.variant, undefined);
});

test('the form says what it waits on', () => {
  assert.equal(notReady(pinned), '');
  assert.equal(notReady({ ...pinned, model: '' }), 'pick a model');
  assert.equal(notReady(dynamic), '');
  assert.equal(notReady({ ...dynamic, models: [] }), 'pick its models');
  assert.equal(notReady({ ...dynamic, node: '' }), 'pick its node');
  assert.equal(notReady({ ...dynamic, tenureMinutes: 10 }), 'a tenure of 15 minutes to 24 hours');
  assert.equal(notReady({ ...dynamic, tenureMinutes: 1441 }), 'a tenure of 15 minutes to 24 hours');
  assert.equal(notReady({ ...dynamic, models: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }), 'at most 8 models');
  assert.equal(notReady({ ...dynamic, account: '' }), 'name an account');
});

test('models are picked in order, each once', () => {
  assert.deepEqual(pick(['a'], 'b', true), ['a', 'b']);
  assert.deepEqual(pick(['a', 'b'], 'a', false), ['b']);
  assert.deepEqual(pick(['a', 'b'], 'a', true), ['b', 'a']);
});

test('the table lists a dynamic placement by its models and active model, none yet', () => {
  assert.deepEqual(placementRow({ model: 'qwen', variant: 'q4', runtime: 'llama' }), { dynamic: false, models: ['qwen'], active: null, form: 'q4 · llama' });
  const flex = { kind: 'dynamic', models: [{ model: 'small' }, { model: 'medium' }], active: null };
  assert.deepEqual(placementRow(flex), { dynamic: true, models: ['small', 'medium'], active: null, form: 'each its own' });
  assert.equal(placementRow({ ...flex, active: { model: 'medium' } }).active, 'medium');
});
