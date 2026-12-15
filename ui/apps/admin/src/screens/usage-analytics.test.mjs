import test from 'node:test';
import assert from 'node:assert/strict';
import { byOf, bucketOf, analyticsRows, oneCurrency, mediaShown, minutesSaid, seriesOf, rowTarget, valueSaid, SUMMARY_GROUPS, SERIES_MAX } from './usage-analytics.ts';

/** A summary group as `summarizeUsage` answers it. */
const g = (group, over = {}) => ({
  group,
  requests: 1,
  input_tokens: 0,
  output_tokens: 0,
  price_micros: 0,
  currency: 'USD',
  first_at: '2026-12-01T00:00:00Z',
  last_at: '2026-12-01T00:00:00Z',
  last_request: 'resp_1',
  ...over,
});

test('the groupings offered; anything else is the request list', () => {
  for (const b of ['project', 'node', 'seat', 'model', 'account']) assert.equal(byOf(b), b);
  assert.equal(byOf('host'), '');
  assert.equal(byOf(null), '');
  assert.equal(byOf('day'), '');
});

test('a range of two days or less is drawn by the hour; longer, or any time, by the day', () => {
  assert.equal(bucketOf('3600'), 'hour');
  assert.equal(bucketOf('86400'), 'hour');
  assert.equal(bucketOf('172800'), 'hour');
  assert.equal(bucketOf('604800'), 'day');
  assert.equal(bucketOf(''), 'day');
});

test('a group in several currencies is one row, its spend per currency, most first', () => {
  const rows = analyticsRows(
    [
      g({ project: 'search' }, { requests: 3, input_tokens: 100, output_tokens: 20, price_micros: 500, currency: 'USD', last_at: '2026-12-02T00:00:00Z' }),
      g({ project: 'search' }, { requests: 2, input_tokens: 50, output_tokens: 5, price_micros: 900, currency: 'EUR', last_at: '2026-12-03T00:00:00Z' }),
      g({ project: 'search' }, { requests: 1, price_micros: 0, currency: 'GBP' }),
    ],
    'project',
  );
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    value: 'search',
    requests: 6,
    input: 150,
    output: 25,
    audioMs: 0,
    images: 0,
    trained: 0,
    spend: [{ currency: 'EUR', micros: 900 }, { currency: 'USD', micros: 500 }],
    lastAt: '2026-12-03T00:00:00Z',
  });
});

test('rows: the most spent first, then the most tokens, then the most requests, then by name', () => {
  const rows = analyticsRows(
    [
      g({ node: 'node-a' }, { input_tokens: 10 }),
      g({ node: 'node-b' }, { price_micros: 1 }),
      g({ node: 'node-c' }, { input_tokens: 10, output_tokens: 5 }),
      g({ node: '' }, { requests: 4 }),
      g({ node: 'node-d' }, { requests: 4 }),
    ],
    'node',
  );
  assert.deepEqual(rows.map((r) => r.value), ['node-b', 'node-c', 'node-a', '', 'node-d']);
});

test('spend in several currencies does not add up: the rows rank by tokens, then requests', () => {
  const groups = [
    g({ account: 'paid-eur' }, { price_micros: 9_000, currency: 'EUR', input_tokens: 10 }),
    g({ account: 'paid-usd' }, { price_micros: 1_000, currency: 'USD', input_tokens: 500 }),
    g({ account: 'local' }, { input_tokens: 500, requests: 3 }),
  ];
  const rows = analyticsRows(groups, 'account');
  assert.equal(oneCurrency(rows), false);
  assert.deepEqual(rows.map((r) => r.value), ['local', 'paid-usd', 'paid-eur']);
  // in one currency, spend ranks them
  const one = analyticsRows([groups[1], groups[2], g({ account: 'paid-b' }, { price_micros: 2_000, currency: 'USD' })], 'account');
  assert.equal(oneCurrency(one), true);
  assert.deepEqual(one.map((r) => r.value), ['paid-b', 'paid-usd', 'local']);
  assert.equal(oneCurrency([]), true);
});

test('audio, images and trained tokens are columns only when a row has any', () => {
  const plain = analyticsRows([g({ model: 'chat-1' }, { input_tokens: 5 })], 'model');
  assert.deepEqual(mediaShown(plain), { audio: false, images: false, trained: false });
  const media = analyticsRows([g({ model: 'listen-1' }, { audio_ms: 90_000 }), g({ model: 'draw-1' }, { images: 4 })], 'model');
  assert.deepEqual(mediaShown(media), { audio: true, images: true, trained: false });
  assert.equal(minutesSaid(90_000), '1.5 min');
  assert.equal(minutesSaid(60_000 * 125), '125 min');
});

test('a series: every group on the same buckets, from the one holding `from` to now, an empty one zero', () => {
  const now = Date.parse('2026-12-15T10:30:00Z');
  const s = seriesOf(
    [
      g({ project: 'search', hour: '2026-12-15T08:00:00Z' }, { requests: 2 }),
      g({ project: 'search', hour: '2026-12-15T10:00:00Z' }, { requests: 1 }),
      g({ project: 'search', hour: '2026-12-15T10:00:00Z' }, { requests: 3, currency: 'EUR' }),
      g({ project: 'ci', hour: '2026-12-15T09:00:00Z' }, { requests: 5 }),
    ],
    'project',
    'hour',
    '2026-12-15T07:30:00.000Z',
    now,
  );
  assert.equal(s.start, '2026-12-15T07:00:00.000Z');
  assert.equal(s.count, 4);
  assert.equal(s.cut, false);
  assert.deepEqual(s.values.get('search'), [0, 2, 0, 4]);
  assert.deepEqual(s.values.get('ci'), [0, 0, 5, 0]);
});

test('any time: the series starts at the earliest day the answer has', () => {
  const s = seriesOf(
    [g({ account: 'paid', day: '2026-12-13T00:00:00Z' }), g({ account: 'paid', day: '2026-12-15T00:00:00Z' }, { requests: 7 })],
    'account',
    'day',
    '',
    Date.parse('2026-12-15T23:59:00Z'),
  );
  assert.equal(s.start, '2026-12-13T00:00:00.000Z');
  assert.deepEqual(s.values.get('paid'), [1, 0, 7]);
  // nothing yet: one bucket, now's
  const none = seriesOf([], 'account', 'day', '', Date.parse('2026-12-15T12:00:00Z'));
  assert.equal(none.count, 1);
  assert.equal(none.values.size, 0);
});

test('an answer as long as one can be may be short at its earliest bucket: the series starts after it, cut', () => {
  const groups = Array.from({ length: SUMMARY_GROUPS }, (_, i) => g({ seat: `node-a/s-${i % 500}`, day: i < 500 ? '2026-12-14T00:00:00Z' : '2026-12-15T00:00:00Z' }));
  const s = seriesOf(groups, 'seat', 'day', '2026-12-08T12:00:00Z', Date.parse('2026-12-15T06:00:00Z'));
  assert.equal(s.cut, true);
  assert.equal(s.start, '2026-12-15T00:00:00.000Z');
  assert.deepEqual(s.values.get('node-a/s-0'), [1]);
});

test('at the limit with every pair in the current bucket, no whole bucket is left: no series, cut', () => {
  const groups = Array.from({ length: SUMMARY_GROUPS }, (_, i) => g({ project: `p-${i}`, hour: '2026-12-15T10:00:00Z' }));
  const s = seriesOf(groups, 'project', 'hour', '2026-12-15T09:30:00Z', Date.parse('2026-12-15T10:40:00Z'));
  assert.equal(s.cut, true);
  assert.equal(s.count, 0);
  assert.equal(s.values.size, 0);
});

test('a range longer than the most buckets a series draws shows its latest', () => {
  const s = seriesOf([g({ model: 'chat-1', day: '2020-01-01T00:00:00Z' })], 'model', 'day', '', Date.parse('2026-12-15T06:00:00Z'));
  assert.equal(s.count, SERIES_MAX);
  assert.equal(s.cut, true);
  assert.deepEqual(s.values.get('chat-1'), new Array(SERIES_MAX).fill(0));
});

test('a row leads to the request list filtered by it, or for a node or seat to Nodes; "none" nowhere', () => {
  assert.deepEqual(rowTarget('project', 'search'), { filter: { project: 'search' } });
  assert.deepEqual(rowTarget('model', 'chat-1'), { filter: { model: 'chat-1' } });
  assert.deepEqual(rowTarget('account', 'paid'), { filter: { account: 'paid' } });
  assert.deepEqual(rowTarget('node', 'node-a'), { href: '#/models/nodes/node-a' });
  assert.deepEqual(rowTarget('seat', 'node-a/managed'), { href: '#/models/nodes/node-a/managed' });
  assert.equal(rowTarget('seat', 'managed'), null);
  assert.equal(rowTarget('node', ''), null);
  assert.equal(valueSaid(''), 'none');
  assert.equal(valueSaid('node-a'), 'node-a');
});
