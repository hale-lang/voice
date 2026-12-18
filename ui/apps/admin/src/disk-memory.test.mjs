import test from 'node:test';
import assert from 'node:assert/strict';
import { diskModel, diskKeys, diskSaid, OTHER_KEY } from './disk-memory.ts';

const placements = [{ id: 'big-pair', model: 'big', nodes: ['node-a', 'node-b'] }];
const downloads = {
  node: 'node-a',
  files: 9,
  bytes: 0,
  other_files: 1,
  other_bytes: 50,
  disk_total_bytes: 10_000,
  disk_free_bytes: 4_000,
  data: [
    { recipe: 'r1214', variant: 'exl3', bytes: 2_000, complete: true, files_held: 3, files_total: 3, bytes_held: 2_000, bytes_counted: 2_000, placed: 'big-pair' },
    { recipe: 'r1214-op', variant: 'exl3', bytes: 2_000, complete: true, files_held: 3, files_total: 3, bytes_held: 2_000, bytes_counted: 0 },
    { recipe: 'qwen', variant: 'gguf', bytes: 500, complete: true, files_held: 1, files_total: 1, bytes_held: 500, bytes_counted: 500 },
  ],
  prepared: [
    { key: 'a'.repeat(32), bytes: 1_000, model: 'big', variant: 'exl3', placement: 'big-pair', rank: 0 },
    { key: 'b'.repeat(32), bytes: 700, model: 'big', variant: 'old', placement: 'gone', rank: 0 },
    { key: 'c'.repeat(32), bytes: 300 },
  ],
};

test("a node's disk: each model once, its prepared inputs as its overhead, the rest of the disk held back", () => {
  const m = diskModel(downloads, placements);
  assert.equal(m.totalBytes, 10_000);
  const byKey = Object.fromEntries(m.blocks.map((b) => [b.key, b]));
  assert.deepEqual(byKey['big-pair'], { key: 'big-pair', label: 'big', bytes: 3_000, coreBytes: 2_000 }, 'the placed model keyed by its placement, its prepared folder with it');
  assert.equal(byKey['qwen/gguf'].bytes, 500, 'a model on disk and not placed, by recipe and variant');
  assert.equal(byKey['r1214-op/exl3'], undefined, 'a variant whose files another counted takes no room twice');
  assert.equal(byKey['prepared: big · old'].coreBytes, 0, "a removed placement's prepared folder stands apart");
  assert.equal(byKey[`prepared: ${'c'.repeat(32)}`].bytes, 300, 'and one kept before nodes said whose');
  assert.equal(byKey[OTHER_KEY].bytes, 50, 'what no variant lists');
  const voice = 3_000 + 500 + 700 + 300 + 50;
  assert.equal(m.budgetBytes, 4_000 + voice, "the disk's other files held back: neither free nor voice's");
  assert.deepEqual(diskKeys([downloads, undefined], placements).sort(), m.blocks.map((b) => b.key).sort());
});

test('a node from before says no disk', () => {
  assert.equal(diskModel({ ...downloads, disk_total_bytes: undefined }, placements), null);
  assert.equal(diskModel(undefined, placements), null);
});

test('every disk block says what it is and what it takes on each node that has it', () => {
  const a = diskModel(downloads, placements);
  const b = diskModel({ ...downloads, node: 'node-b', prepared: [] }, placements);
  const models = { 'node-a': a, 'node-b': b, 'node-c': null };
  assert.deepEqual(diskSaid('big-pair', models), {
    label: 'big',
    on: [
      { node: 'node-a', bytes: 3_000, files: 2_000, prepared: 1_000 },
      { node: 'node-b', bytes: 2_000, files: 2_000, prepared: 0 },
    ],
  });
  assert.deepEqual(diskSaid('prepared: big · old', models), { label: 'big · old (prepared)', on: [{ node: 'node-a', bytes: 700, files: 0, prepared: 700 }] }, "a removed placement's folder, which no placement describes");
  assert.equal(diskSaid(OTHER_KEY, models)?.label, 'other voice files');
  assert.equal(diskSaid('qwen/gguf', models)?.on.length, 2, 'a model on disk and not placed');
  assert.equal(diskSaid('nothing', models), null);
});
