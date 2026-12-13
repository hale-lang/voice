import test from 'node:test';
import assert from 'node:assert/strict';
import { EMPTY_FORM, kindOf, notReady, pick, placementBody, placementRow, trainableModels, trainerRuntimes } from './place-form.ts';

const pinned = { ...EMPTY_FORM, id: 'qwen-on-node-a', account: 'local', model: 'qwen', nodes: ['node-a'] };
const dynamic = { ...EMPTY_FORM, kind: 'dynamic', id: 'flex', account: 'local', models: ['small', 'medium'], node: 'node-a' };
const training = { ...EMPTY_FORM, kind: 'training', id: 'tune', account: 'local', models: ['small', 'medium'], node: 'node-a' };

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
  assert.deepEqual(placementRow({ model: 'qwen', variant: 'q4', runtime: 'llama' }), { kind: 'pinned', dynamic: false, training: false, models: ['qwen'], anyBase: false, active: null, form: 'q4 · llama' });
  const flex = { kind: 'dynamic', models: [{ model: 'small' }, { model: 'medium' }], active: null };
  assert.deepEqual(placementRow(flex), { kind: 'dynamic', dynamic: true, training: false, models: ['small', 'medium'], anyBase: false, active: null, form: 'each its own' });
  assert.equal(placementRow({ ...flex, active: { model: 'medium' } }).active, 'medium');
});

test('a training placement: its kind, its bases in the order picked (or none), its one node, its trainer when picked, and no tenure', () => {
  assert.deepEqual(placementBody(training), { id: 'tune', kind: 'training', account: 'local', nodes: ['node-a'], models: [{ model: 'small' }, { model: 'medium' }] });
  assert.equal(placementBody({ ...training, tenureMinutes: 90 }).tenure, undefined, "a tenure is a dynamic placement's");
  assert.deepEqual(placementBody({ ...training, models: [] }).models, [], 'none picked: any base voice trains');
  assert.equal(placementBody({ ...training, trainer: 'unsloth-0.2.0-cuda' }).runtime, 'unsloth-0.2.0-cuda', 'its trainer, when picked');
  assert.equal(placementBody(training).runtime, undefined, 'else voice picks it');
  assert.equal(placementBody({ ...dynamic, trainer: 'unsloth-0.2.0-cuda' }).runtime, undefined, "a trainer is a training placement's");
  assert.equal(notReady(training), '');
  assert.equal(notReady({ ...training, models: [] }), '', 'a training placement may pick no base');
  assert.equal(notReady({ ...training, node: '' }), 'pick its node');
  assert.equal(notReady({ ...training, tenureMinutes: 1 }), '', 'whatever the tenure field holds');
  assert.equal(kindOf('training'), 'training');
  assert.equal(kindOf('anything'), 'pinned');
});

test('the table lists a training placement by its bases, or as taking any, with its trainer and no active model', () => {
  const tune = { kind: 'training', runtime: 'unsloth-0.1.0-cuda', models: [{ model: 'small' }, { model: 'medium' }] };
  assert.deepEqual(placementRow(tune), { kind: 'training', dynamic: false, training: true, models: ['small', 'medium'], anyBase: false, active: null, form: 'each its own · unsloth-0.1.0-cuda' });
  const any = placementRow({ ...tune, models: [] });
  assert.equal(any.anyBase, true);
  assert.deepEqual(any.models, []);
});

test("a training placement's trainer is one of voice's trainers", () => {
  const runtimes = [{ id: 'llama', server: 'llama-server' }, { id: 'unsloth-0.1.0-cuda', server: 'unsloth' }, { id: 'vllm', server: 'vllm' }];
  assert.deepEqual(trainerRuntimes(runtimes).map((r) => r.id), ['unsloth-0.1.0-cuda']);
});

test('a training placement offers only the models whose recipe carries a training figure', () => {
  const models = [{ id: 'small', recipe: 'small' }, { id: 'served', recipe: 'gguf-only' }, { id: 'hosted', recipe: null }, { id: 'unknown', recipe: 'not-listed' }];
  const recipes = [
    { id: 'small', variants: [{ id: 'q4' }, { id: 'bf16', training: { memory_bytes: 6e9, max_seq_len: 2048 } }] },
    { id: 'gguf-only', variants: [{ id: 'q4' }] },
  ];
  assert.deepEqual(trainableModels(models, recipes).map((m) => m.id), ['small']);
});
