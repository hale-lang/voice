import test from 'node:test';
import assert from 'node:assert/strict';
import { nodeModels, heldSaid } from './node-models.ts';

const seat = (id, serves, status = 'up', engine = 'managed') => ({ id, engine, account: 'local', serves: serves.map((model) => ({ model, as: null })), ref: `node-a/${id}`, node: 'node-a', status, in_flight: 0, problems: [] });
const placement = (id, model, nodes, recipe, variant) => ({ id, model, nodes, leader: nodes[0], recipe, variant, runtime: 'rt', seat: `${nodes[0]}/${id}`, fit: [], account: 'local', chosen_by: 'coordinator', created_at: '2026-11-07T00:00:00Z' });
const download = (recipe, variant, complete, placed = null) => ({ recipe, variant, bytes: 100, complete, files_held: complete ? 2 : 1, files_total: 2, bytes_held: complete ? 100 : 40, placed });

test('a node leads with what its seats serve, a placement named, then what its disk holds alone', () => {
  const rows = nodeModels(
    'node-a',
    [seat('ds', ['deepseek']), seat('api', ['sonnet'], 'up', 'openai-compatible')],
    [placement('ds', 'deepseek', ['node-b', 'node-a'], 'deepseek-v4.1-flash-1017', 'exl3'), placement('elsewhere', 'tiny', ['node-f'], 'qwen3-0.6b', 'gguf')],
    [download('deepseek-v4.1-flash-1017', 'exl3', true, 'ds'), download('qwen3-coder-next', 'gguf-q8_0', false)],
  );
  assert.deepEqual(rows.map((r) => r.key), ['seat ds', 'seat api', 'held qwen3-coder-next gguf-q8_0']);
  assert.equal(rows[0].placement?.id, 'ds');
  assert.equal(rows[0].part, 'follower', 'node-b leads the pair; node-a runs the other half');
  assert.equal(heldSaid(rows[0].download), 'whole');
  assert.equal(rows[1].placement, undefined, 'a seat of another engine is no placement');
  assert.equal(rows[2].seat, undefined);
  assert.equal(heldSaid(rows[2].download), '40%');
});

test('a placement whose seat serves no model by name shows its model', () => {
  const rows = nodeModels('node-a', [seat('p', [])], [placement('p', 'qwen', ['node-a'], 'r', 'v')], []);
  assert.equal(rows[0].model, 'qwen');
  assert.equal(rows[0].part, undefined);
  assert.deepEqual(rows[0].form, { variant: 'v', runtime: 'rt' });
});

test("a dynamic placement's seats are each its model's, in that model's form", () => {
  const flex = {
    id: 'flex', kind: 'dynamic', nodes: ['node-a'], leader: 'node-a', account: 'local', created_at: '2026-12-11T00:00:00Z', tenure: 3600, active: null,
    models: [
      { model: 'small', recipe: 'small-r', variant: 'q4', runtime: 'rt-a', seat: 'node-a/flex-1' },
      { model: 'medium', recipe: 'medium-r', variant: 'q8', runtime: 'rt-b', seat: 'node-a/flex-2' },
    ],
  };
  const rows = nodeModels('node-a', [seat('flex-1', ['small'], 'standby'), seat('flex-2', ['medium'], 'standby')], [flex], [download('medium-r', 'q8', true, 'flex')]);
  assert.equal(rows[0].placement?.id, 'flex');
  assert.deepEqual(rows[0].form, { variant: 'q4', runtime: 'rt-a' });
  assert.equal(rows[0].download, undefined, 'its variant not on the disk yet');
  assert.deepEqual(rows[1].form, { variant: 'q8', runtime: 'rt-b' });
  assert.equal(heldSaid(rows[1].download), 'whole');
  assert.equal(rows.length, 2, 'nothing held that no seat here serves');
});

test("a training placement's one seat is the base it holds now, serving none, in that base's form; idle, none", () => {
  const tune = {
    id: 'tune', kind: 'training', nodes: ['node-a'], leader: 'node-a', account: 'local', created_at: '2026-12-11T00:00:00Z',
    seat: 'node-a/tune-1', runtime: 'unsloth-rt',
    models: [{ model: 'small', recipe: 'small-r', variant: 'bf16', runtime: 'unsloth-rt', seat: 'node-a/tune-1' }],
  };
  const holding = { ...seat('tune-1', [], 'standby'), base: 'small', variant: 'bf16', runtime: 'unsloth-rt' };
  const rows = nodeModels('node-a', [holding], [tune], [download('small-r', 'bf16', true, 'tune')]);
  assert.equal(rows[0].model, 'small (training base)');
  assert.equal(rows[0].placement?.id, 'tune');
  assert.deepEqual(rows[0].form, { variant: 'bf16', runtime: 'unsloth-rt' });
  assert.equal(heldSaid(rows[0].download), 'whole');
  assert.equal(rows.length, 1);
  const idle = nodeModels('node-a', [seat('tune-1', [], 'standby')], [tune], []);
  assert.equal(idle[0].model, 'no base: an idle training seat');
  assert.equal(idle[0].placement?.id, 'tune');
  assert.equal(idle[0].form, undefined);
});
