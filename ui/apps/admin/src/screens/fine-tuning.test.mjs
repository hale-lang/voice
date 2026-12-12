import test from 'node:test';
import assert from 'node:assert/strict';
import { jobLine, jobTone, lossCurves, placementQueue, polyline } from './fine-tuning.ts';

const job = (over) => ({
  id: 'ftjob-1',
  model: 'small',
  status: 'queued',
  created_at: 100,
  organization_id: 'work',
  fine_tuned_model: null,
  trained_tokens: null,
  error: null,
  voice: { placement: null, node: null, seat: null, waiting: null, epochs: null, tokens: null },
  ...over,
});

test('a job says what it is doing in a line', () => {
  assert.equal(
    jobLine(job({ voice: { ...job({}).voice, waiting: { reason: 'dataset', message: 'scp it into the inbox of node node-a' } } })),
    'scp it into the inbox of node node-a',
  );
  assert.equal(jobLine(job({ status: 'failed', error: { code: 'invalid_training_file', message: 'line 3' } })), 'invalid_training_file: line 3');
  assert.equal(jobLine(job({ status: 'succeeded', fine_tuned_model: 'ft:small:a1b2c3d4' })), 'trained ft:small:a1b2c3d4');
  assert.equal(
    jobLine(job({ status: 'running', trained_tokens: 5000, voice: { ...job({}).voice, node: 'node-a', tokens: 1000, epochs: 10 } })),
    'training on node-a: 5,000 of 10,000 tokens',
  );
  // taken, its base fetched for it, and then its files validated
  const fetching = { reason: 'fetching', message: 'node node-a fetches its base small: 0.8 of 1.5 GB', progress: { done_bytes: 8e8, total_bytes: 1.5e9 } };
  assert.equal(jobLine(job({ status: 'validating_files', voice: { ...job({}).voice, node: 'node-a', waiting: fetching } })), fetching.message);
  assert.equal(jobLine(job({ status: 'validating_files', voice: { ...job({}).voice, node: 'node-a' } })), 'validating its files on node-a');
  assert.equal(jobTone('running'), 'wait');
  assert.equal(jobTone('failed'), 'fail');
  assert.equal(jobTone('succeeded'), 'quiet');
});

test('the loss curves, by step, each step once, the latest after a resume', () => {
  const events = [
    { type: 'metrics', created_at: 5, message: '', data: { step: 2, train_loss: 1.2 } },
    { type: 'message', created_at: 4, message: 'Resumed from its checkpoint at step 1' },
    { type: 'metrics', created_at: 3, message: '', data: { step: 2, train_loss: 1.5 } },
    { type: 'metrics', created_at: 2, message: '', data: { step: 2, valid_loss: 1.9 } },
    { type: 'metrics', created_at: 1, message: '', data: { step: 1, train_loss: 2.5 } },
  ];
  const c = lossCurves(events);
  assert.deepEqual(c.train, [{ step: 1, value: 2.5 }, { step: 2, value: 1.2 }]);
  assert.deepEqual(c.valid, [{ step: 2, value: 1.9 }]);
  assert.equal(polyline(c.train, 100, 50, [1, 2], [1.2, 2.5]), '0.0,0.0 100.0,50.0');
});

test("a training placement's run and the jobs waiting for it, the oldest first", () => {
  const jobs = [
    job({ id: 'b', created_at: 300 }),
    job({ id: 'run', status: 'running', voice: { ...job({}).voice, placement: 'tune' } }),
    job({ id: 'a', created_at: 200 }),
    job({ id: 'other', model: 'large', created_at: 100 }),
    job({ id: 'done', status: 'succeeded', voice: { ...job({}).voice, placement: 'tune' } }),
  ];
  const q = placementQueue(jobs, 'tune', ['small']);
  assert.equal(q.running?.id, 'run');
  assert.deepEqual(q.waiting.map((j) => j.id), ['a', 'b']);
  // one that lists no base takes any: every queued job may be its
  assert.deepEqual(placementQueue(jobs, 'tune', []).waiting.map((j) => j.id), ['other', 'a', 'b']);
});
