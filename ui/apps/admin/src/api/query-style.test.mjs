import test from 'node:test';
import assert from 'node:assert/strict';
import createClient from 'openapi-fetch';
import { QUERY_STYLE } from './query-style.ts';

/** The URL a client so configured sends for `path` and `query`. */
async function sent(path, query) {
  let url = '';
  const client = createClient({
    baseUrl: 'http://voice.test',
    querySerializer: QUERY_STYLE,
    fetch: async (req) => {
      url = req.url;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  await client.GET(path, { params: { query } });
  return new URL(url);
}

test('a summary grouped by several fields sends them as one comma-separated value', async () => {
  const u = await sent('/admin/v1/usage/summary', { group_by: ['project', 'hour'], project: 'search', from: '2026-12-15T07:00:00Z' });
  assert.deepEqual(u.searchParams.getAll('group_by'), ['project,hour']);
  assert.ok(u.search.startsWith('?group_by=project,hour&project=search&from='), u.search);
});

test('one field is the field alone; the totals take the same style', async () => {
  assert.equal((await sent('/admin/v1/usage/summary', { group_by: ['internal'] })).search, '?group_by=internal');
  assert.equal((await sent('/admin/v1/usage/totals', { group_by: ['key', 'model'] })).search, '?group_by=key,model');
});
