import test from 'node:test';
import assert from 'node:assert/strict';
import {
  viewOf,
  queryOf,
  viewHref,
  filtered,
  fromOf,
  metadataPairs,
  requestsQuery,
  conversationsQuery,
  mergeFresh,
  appended,
  conversationKey,
  modelSaid,
  statusSaid,
  inputSaid,
  throughput,
  conversationState,
  NO_VIEW,
} from './usage-view.ts';

const q = (s) => new URLSearchParams(s);

test('a view round-trips through its screen and the URL query, only what differs from the default written', () => {
  assert.equal(queryOf(NO_VIEW), '');
  assert.deepEqual(viewOf(q('')), NO_VIEW);
  const v = { ...NO_VIEW, tab: 'conversations', project: 'work', key: 'k_ci', model: 'echo-1', account: 'paid', status: 'no_capacity', conversation: 'conv 7', metadata: 'team=search, run=7', since: '3600', failures: true, internal: true };
  assert.deepEqual(viewOf(q(queryOf(v)), 'conversations'), v);
  assert.equal(viewHref({ ...NO_VIEW, tab: 'conversations', status: 'failed' }, 'a/b'), '#/conversations/history/a%2Fb?status=failed');
  assert.equal(viewHref({ ...NO_VIEW, tab: 'conversations' }), '#/conversations/history');
  assert.equal(viewHref(NO_VIEW), '#/models/requests');
  assert.equal(viewHref({ ...NO_VIEW, project: 'work' }, 'resp_1'), '#/models/requests/resp_1?project=work');
});

test('the view is the screen\'s, never the query\'s; a query value no filter takes is dropped', () => {
  const v = viewOf(q('view=conversations&status=lost&since=12&failures=yes'));
  assert.deepEqual(v, NO_VIEW);
  assert.equal(viewOf(q('view=requests'), 'conversations').tab, 'conversations');
  assert.equal(queryOf({ ...NO_VIEW, tab: 'conversations' }), '');
});

test('the requests\' analytics are the query\'s `by`, only on the requests screen, and never a filter', () => {
  const v = { ...NO_VIEW, project: 'work', by: 'node' };
  assert.equal(queryOf(v), 'project=work&by=node');
  assert.deepEqual(viewOf(q(queryOf(v))), v);
  assert.equal(viewHref({ ...NO_VIEW, by: 'seat' }), '#/models/requests?by=seat');
  assert.equal(viewOf(q('by=host')).by, '');
  assert.equal(viewOf(q('by=model'), 'conversations').by, '');
  assert.equal(filtered({ ...NO_VIEW, by: 'account' }), false);
  assert.equal(filtered({ ...NO_VIEW, by: 'account', since: '3600' }), true);
  assert.deepEqual(requestsQuery({ ...NO_VIEW, by: 'model' }, ''), {});
});

test('filtered says whether any filter is set, the view aside', () => {
  assert.equal(filtered({ ...NO_VIEW, tab: 'conversations' }), false);
  assert.equal(filtered({ ...NO_VIEW, status: 'failed' }), true);
  assert.equal(filtered({ ...NO_VIEW, failures: true }), true);
});

test('a range is a cutoff fixed from now', () => {
  assert.equal(fromOf('', 0), '');
  assert.equal(fromOf('3600', Date.parse('2026-11-14T12:00:00Z')), '2026-11-14T11:00:00.000Z');
});

test('the filters as each list takes them', () => {
  const v = { ...NO_VIEW, project: 'work', key: ' k_ci ', status: 'failed', conversation: 'c1', metadata: 'team=search', failures: true, internal: true, account: 'paid' };
  assert.deepEqual(requestsQuery(v, 'T'), { project: 'work', key: 'k_ci', account: 'paid', status: 'failed', conversation: 'c1', metadata: 'team=search', from: 'T', include_internal: true });
  // the conversations take no status, account, conversation or metadata, and their own failures
  assert.deepEqual(conversationsQuery(v, 'T'), { project: 'work', key: 'k_ci', from: 'T', has_failures: true, include_internal: true });
  assert.deepEqual(requestsQuery(NO_VIEW, ''), {});
  assert.deepEqual(conversationsQuery(NO_VIEW, ''), {});
});

test('metadata pairs: one as written, several as an object, a malformed one none', () => {
  assert.equal(metadataPairs('team=search'), 'team=search');
  assert.equal(metadataPairs('team=search, run=7'), '{"team":"search","run":"7"}');
  assert.equal(metadataPairs('team'), null);
  assert.equal(metadataPairs(''), null);
  assert.deepEqual(requestsQuery({ ...NO_VIEW, metadata: 'oops' }, ''), {});
});


const id = (r) => r.id;

test('a fresh first page goes on top of the rows held, the pages below kept', () => {
  const held = [{ id: 'r3' }, { id: 'r2' }, { id: 'r1' }];
  assert.deepEqual(mergeFresh(held, [{ id: 'r5' }, { id: 'r4' }, { id: 'r3' }], id), { rows: [{ id: 'r5' }, { id: 'r4' }, { id: 'r3' }, { id: 'r2' }, { id: 'r1' }], reset: false });
  // nothing new: the same rows
  assert.deepEqual(mergeFresh(held, [{ id: 'r3' }, { id: 'r2' }], id).rows, held);
});

test('a conversation active again rises to the top with its new totals', () => {
  const held = [{ id: 'a', n: 1 }, { id: 'b', n: 1 }, { id: 'c', n: 1 }];
  assert.deepEqual(mergeFresh(held, [{ id: 'c', n: 2 }, { id: 'a', n: 1 }], id).rows, [{ id: 'c', n: 2 }, { id: 'a', n: 1 }, { id: 'b', n: 1 }]);
});

test('a fresh page that shares nothing with those held is the rows anew', () => {
  assert.deepEqual(mergeFresh([], [{ id: 'r1' }], id), { rows: [{ id: 'r1' }], reset: true });
  assert.deepEqual(mergeFresh([{ id: 'r1' }], [{ id: 'r9' }], id), { rows: [{ id: 'r9' }], reset: true });
  assert.deepEqual(mergeFresh([{ id: 'r1' }], [], id), { rows: [], reset: true });
});

test('a page loaded below adds only what is not held', () => {
  assert.deepEqual(appended([{ id: 'a' }, { id: 'b' }], [{ id: 'b' }, { id: 'c' }], id), [{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
});

test("a conversation's row is its project, its id and its currency", () => {
  assert.notEqual(conversationKey({ project: 'p', conversation: 'c', currency: 'USD' }), conversationKey({ project: 'p', conversation: 'c', currency: 'EUR' }));
  assert.notEqual(conversationKey({ project: 'p', conversation: 'c', currency: 'USD' }), conversationKey({ project: 'q', conversation: 'c', currency: 'USD' }));
});

test('a model as asked, and what served it when that was another', () => {
  assert.equal(modelSaid({ requested_model: 'fast', served: { model: 'qwen3-8b' } }), 'fast → qwen3-8b');
  assert.equal(modelSaid({ requested_model: 'qwen3-8b', served: { model: 'qwen3-8b' } }), 'qwen3-8b');
  assert.equal(modelSaid({ requested_model: 'qwen3-8b', served: null }), 'qwen3-8b');
});

test('a status said on hover: what it means, and a failure points at its seats', () => {
  assert.equal(statusSaid('served'), 'served whole');
  assert.match(statusSaid('no_capacity'), /^no_capacity: waited for a slot.*seat's error$/);
  assert.match(statusSaid('deadline_exceeded'), /deadline/);
});

test('input with what the cache held, an estimate marked', () => {
  assert.equal(inputSaid({ input_tokens: 1200, cached_input_tokens: 1000 }), `${(1200).toLocaleString()} (${(1000).toLocaleString()} cached)`);
  assert.equal(inputSaid({ input_tokens: 12, cached_input_tokens: 0 }), '12');
  assert.equal(inputSaid({ input_tokens: 56000, cached_input_tokens: 0, input_tokens_estimated: true }), `≈${(56000).toLocaleString()}`);
});

test('throughput is output over the time from first output to the end', () => {
  assert.equal(throughput({ output_tokens: 100, timing: { first_output_ms: 1000, engine_ms: 3000 } }), '50.0');
  assert.equal(throughput({ output_tokens: 0, timing: { first_output_ms: 1000, engine_ms: 3000 } }), '–');
  assert.equal(throughput({ output_tokens: 10, timing: {} }), '–');
});

const conv = (over = {}) => ({ conversation: 'c1', last_request: 'r9', requests: 5, failed_requests: 0, last_status: 'served', ...over });

test("a conversation's status: in flight, served, or how many failed and how its latest ended", () => {
  assert.equal(conversationState(conv(), [{ id: 'rx', conversation: 'c1' }]).label, 'in flight');
  assert.equal(conversationState(conv(), [{ id: 'r9' }]).tone, 'active');
  assert.deepEqual(conversationState(conv(), [{ id: 'rx', conversation: 'c2' }]), { label: 'served', tone: 'quiet', title: 'every request served' });
  assert.equal(conversationState(conv({ last_status: 'incomplete' }), []).tone, 'wait');
  const failedLast = conversationState(conv({ failed_requests: 2, last_status: 'no_capacity' }), []);
  assert.equal(failedLast.label, '2 of 5 failed, last no_capacity');
  assert.equal(failedLast.tone, 'fail');
  const recovered = conversationState(conv({ failed_requests: 1 }), []);
  assert.equal(recovered.label, '1 of 5 failed');
  assert.equal(recovered.tone, 'wait');
});
