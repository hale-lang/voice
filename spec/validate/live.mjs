// Call every operation on a running api and validate status, content type,
// headers and body against the bundled spec.  usage: node live.mjs <bundled.json> <base-url> <token-file> [mcp-url]
//
// Then the same surface over MCP (api/front.hl, `mcp::Rpc`) at `mcp-url`,
// the api's MCP endpoint (`http://host:8084/mcp` by default). It is never
// inferred from the base: the operator token goes only where it is told, so
// with no `mcp-url` the MCP probes are skipped, and the run says so.
//
// The api starts empty, so the sample world is made first, through the
// admin plane under the operator token (read from `token-file`, which
// `voice-api admin-token` writes, never from a command line), and every
// caller call presents the key it yields. Operations that
// create get fresh ids, and the ones that delete run last, so each call
// finds what it names.
import fs from 'fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
const [bundlePath, base, tokenFile, mcpArg] = process.argv.slice(2);
const mcpUrl = mcpArg || '';
const operator = { authorization: `Bearer ${fs.readFileSync(tokenFile, 'utf8').trim()}` };
const spec = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true }); addFormats(ajv); ajv.addKeyword('discriminator');
const sample = { project: 'work', key: 'k_ci', model: 'echo-1', account: 'claude-work', node: 'laptop', peer: 'laptop', seat: 'static', request_id: 'resp_01j8z3q4v7m2k9x0', recipe: 'live-sample', placement: 'live-sample', runtime: 'live-sample', arrangement: 'live-sample', dataset: 'ds_none', job: 'ftjob-none', run: 'ftjob-none' };
let fails = 0, n = 0;
const fail = (l, m) => { fails++; console.log('FAIL', l, m); };
const strip = s => { const c = structuredClone(s); delete c.$schema; return c; };

// the sample world: a model, an account, a project with its budget and a
// key under it, and a node with a seat
const setup = async (path, body) => {
  const r = await fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...operator } });
  const text = await r.text();
  if (r.status !== 201) { console.log('FAIL setup', path, r.status, text.slice(0, 200)); process.exit(1); }
  return JSON.parse(text);
};
await setup('/admin/v1/models', { id: 'echo-1', context_length: 8192, max_output_tokens: 1024, price: { input_per_mtok_micros: 3000000, output_per_mtok_micros: 15000000, currency: 'USD' } });
// an image model, priced per image, which no seat here serves
await setup('/admin/v1/models', { id: 'live-image', contract: 'image', price: { input_per_mtok_micros: 0, output_per_mtok_micros: 0, per_image_micros: 40000, currency: 'USD' } });
// a transcription model, priced per minute of audio, which no seat here serves
await setup('/admin/v1/models', { id: 'live-whisper', contract: 'transcription', price: { input_per_mtok_micros: 0, output_per_mtok_micros: 0, audio_per_minute_micros: 6000, currency: 'USD' } });
// a recipe the operator allows, pinned (the one the delete withdraws)
const recipe = id => ({ id, license: { name: 'apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0' }, variants: [{ id: 'gguf-q4_k_m', format: 'gguf', quantization: 'q4_k_m', source: { hub: 'huggingface', repo: 'example/live-GGUF', revision: '0123456789abcdef0123456789abcdef01234567' }, files: [{ path: 'live-Q4_K_M.gguf', bytes: 4920000000, sha256: 'a'.repeat(64) }], memory_bytes: 5600000000 }] });
await setup('/admin/v1/recipes', recipe('live-sample'));
// a runtime the operator allows, pinned (the one the delete withdraws; the
// placement below is served by one voice ships)
const runtime = id => ({ id, license: { name: 'mit', url: 'https://opensource.org/license/mit' }, server: 'llama-server', formats: ['gguf'], accelerator: 'cuda', platforms: [{ os: 'linux', arch: 'arm64' }], artifact: { kind: 'container', image: 'ghcr.io/ggml-org/llama.cpp', digest: 'sha256:' + 'c'.repeat(64) } });
await setup('/admin/v1/runtimes', runtime('live-sample'));
await setup('/admin/v1/accounts', { id: 'claude-work', name: 'Claude (work)', provider: 'anthropic', billing: 'subscription' });
await setup('/admin/v1/projects', { id: 'work', name: 'Work', owners: ['operator@example.com'], data_classes: ['public', 'internal'], budget: { allowance_micros: 50000000, period: 'month' } });
const key = await setup('/admin/v1/projects/work/keys', { name: 'ci' });
const nodeToken = (await setup('/admin/v1/nodes', { id: 'laptop', name: 'Laptop' })).enrollment_token;
await setup('/admin/v1/nodes/laptop/seats', { id: 'static', engine: 'static', account: 'claude-work', serves: [{ model: 'echo-1' }], config: { text: 'hello from voice' } });
sample.key = key.id;
// the node registers with the hardware it measured and an inbox datasets
// reach it through, and a local model
// whose recipe fits it is placed there (the one the delete withdraws);
// a second model is left for the create; and a third is run on demand by
// a dynamic placement there (it keeps seats on standby), so a request for
// it leaves interest
const hardware = { os: 'linux', arch: 'arm64', memory_bytes: 137438953472, model_memory_bytes: 120000000000, accelerators: [{ kind: 'cuda', name: 'NVIDIA GB10', memory_bytes: 137438953472, unified: true }], disk_free_bytes: 3500000000000 };
{
  const r = await fetch(base + '/node/v1/register', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${nodeToken}` }, body: JSON.stringify({ protocol: 3, version: 'live', capabilities: { engines: [{ id: 'static', kind: 'static', models: null, config_schema: { type: 'object' } }, { id: 'managed', kind: 'managed', models: null, config_schema: { type: 'object' } }], hardware, sources: [{ name: 'inbox', kind: 'inbox' }] }, features: ['standby', 'training', 'training-on-demand'], local: { paused: false, paused_seats: [], reason: null } }) });
  if (r.status !== 200) { console.log('FAIL setup register', r.status, (await r.text()).slice(0, 200)); process.exit(1); }
}
await setup('/admin/v1/recipes', recipe('live-placed'));
await setup('/admin/v1/models', { id: 'live-local', recipe: 'live-placed' });
await setup('/admin/v1/models', { id: 'live-local-2', recipe: 'live-placed' });
await setup('/admin/v1/models', { id: 'live-dynamic', recipe: 'live-placed' });
await setup('/admin/v1/models', { id: 'live-dynamic-2', recipe: 'live-placed' });
// a base a training placement lists, its recipe's safetensors variant
// carrying a training figure, priced to train; voice's trainer, allowed as
// an operator's runtime (no runtime file pins it yet)
await setup('/admin/v1/recipes', { id: 'live-trainable', license: { name: 'apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0' }, variants: [{ id: 'safetensors-bf16', format: 'safetensors', quantization: 'bf16', source: { hub: 'huggingface', repo: 'example/live-trainable', revision: '0123456789abcdef0123456789abcdef01234567' }, files: [{ path: 'model.safetensors', bytes: 1500000000, sha256: 'c'.repeat(64) }], memory_bytes: 2000000000, training: { memory_bytes: 6000000000, max_seq_len: 2048 } }] });
await setup('/admin/v1/models', { id: 'live-base', recipe: 'live-trainable', price: { input_per_mtok_micros: 100000, output_per_mtok_micros: 300000, training_per_mtok_micros: 2000000, currency: 'USD' } });
await setup('/admin/v1/runtimes', { id: 'live-unsloth', license: { name: 'apache-2.0', url: 'https://github.com/unslothai/unsloth/blob/main/LICENSE' }, server: 'unsloth', formats: ['safetensors'], accelerator: 'cuda', platforms: [{ os: 'linux', arch: 'arm64' }], artifact: { kind: 'container', image: 'ghcr.io/hale-lang/voice-trainer', digest: 'sha256:' + '7'.repeat(64) }, methods: ['supervised'] });
await setup('/admin/v1/placements', { id: 'live-tune', kind: 'training', models: [{ model: 'live-base' }], nodes: ['laptop'], account: 'claude-work' });
// and one that lists no base, taking any voice trains, its trainer named
await setup('/admin/v1/placements', { id: 'live-any', kind: 'training', nodes: ['laptop'], account: 'claude-work', runtime: 'live-unsloth' });
await setup('/admin/v1/placements', { id: 'live-sample', model: 'live-local', nodes: ['laptop'], account: 'claude-work', runtime: 'llama-server-b12977-cuda' });
await setup('/admin/v1/placements', { id: 'live-dynamic', kind: 'dynamic', models: [{ model: 'live-dynamic', runtime: 'llama-server-b12977-cuda' }, { model: 'live-dynamic-2', runtime: 'llama-server-b12977-cuda' }], nodes: ['laptop'], account: 'claude-work' });
// and a second, which the scheduler's decision starts (a decision answers
// all its model's interest there, so the first's is left to the caller
// plane's interest calls)
await setup('/admin/v1/models', { id: 'live-scheduled', recipe: 'live-placed' });
await setup('/admin/v1/placements', { id: 'live-scheduled', kind: 'dynamic', models: [{ model: 'live-scheduled', runtime: 'llama-server-b12977-cuda' }], nodes: ['laptop'], account: 'claude-work' });
// an arrangement kept (a PUT, so not `setup`'s POST), which the reads and the re-plan name
{
  const r = await fetch(base + '/admin/v1/arrangements/live-sample', { method: 'PUT', body: JSON.stringify({ wants: { roles: [{ role: 'small' }] } }), headers: { 'content-type': 'application/json', ...operator } });
  if (r.status !== 200) { console.log('FAIL setup arrangement', r.status, (await r.text()).slice(0, 200)); process.exit(1); }
}
// a change the setup made, which `getChange` reads whole
{
  const r = await fetch(base + '/admin/v1/changes?limit=1', { headers: operator });
  const page = await r.json();
  if (r.status !== 200 || !page.data?.[0]?.id) { console.log('FAIL setup changes', r.status, JSON.stringify(page).slice(0, 200)); process.exit(1); }
  sample.change = page.data[0].id;
}
const auth = { authorization: `Bearer ${key.secret}` };
// a dataset of the key's project, which the reads and the delete name (the
// create makes it again)
{
  const r = await fetch(base + '/v1/datasets', { method: 'POST', body: JSON.stringify({ format: 'chat', sha256: 'd'.repeat(64), bytes: 1024, source: { kind: 'inbox' }, name: 'live' }), headers: { 'content-type': 'application/json', ...auth } });
  const text = await r.text();
  if (r.status !== 201) { console.log('FAIL setup dataset', r.status, text.slice(0, 200)); process.exit(1); }
  sample.dataset = JSON.parse(text).id;
}
// a second dataset, which the create's job trains on
const other = await (await fetch(base + '/v1/datasets', { method: 'POST', body: JSON.stringify({ format: 'chat', sha256: 'e'.repeat(64), bytes: 2048, source: { kind: 'inbox' } }), headers: { 'content-type': 'application/json', ...auth } })).json();
// a preference dataset, which a dpo job trains on and a supervised one refuses
const pairs = await (await fetch(base + '/v1/datasets', { method: 'POST', body: JSON.stringify({ format: 'preference', sha256: 'f'.repeat(64), bytes: 4096, source: { kind: 'inbox' } }), headers: { 'content-type': 'application/json', ...auth } })).json();
if (!pairs.id) { console.log('FAIL setup preference dataset', JSON.stringify(pairs).slice(0, 200)); process.exit(1); }
// a fine-tuning job, which the reads, the run's report and the cancel name:
// queued, as no node holds its file
{
  const r = await fetch(base + '/v1/fine_tuning/jobs', { method: 'POST', body: JSON.stringify({ model: 'live-base', training_file: sample.dataset, suffix: 'live' }), headers: { 'content-type': 'application/json', ...auth } });
  const text = await r.text();
  if (r.status !== 200) { console.log('FAIL setup fine-tuning job', r.status, text.slice(0, 300)); process.exit(1); }
  const job = JSON.parse(text);
  if (job.status !== 'queued' || job.voice?.waiting?.reason !== 'dataset') { console.log('FAIL setup fine-tuning job: not waiting for its file', text.slice(0, 300)); process.exit(1); }
  sample.job = job.id;
  sample.run = job.id;
}

// the scheduler's credential, which only the schedule takes: issued by the
// operator, and replaced when the run issues another
let scheduler = {};
{
  const r = await fetch(base + '/admin/v1/scheduler/token', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', ...operator } });
  const text = await r.text();
  if (r.status !== 200) { console.log('FAIL setup scheduler token', r.status, text.slice(0, 200)); process.exit(1); }
  scheduler = { authorization: `Bearer ${JSON.parse(text).token}` };
}

// ---- the surface over MCP: the same rows as tools, under the same tokens,
// before the operations below remove what the reads name and revoke the key
const mcp = async (headers, message) => {
  n++;
  const r = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', ...message }), headers: { 'content-type': 'application/json', ...headers } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const tools = r => (r.body?.result?.tools || []).map(t => t.name);
if (!mcpUrl) console.log('SKIP the MCP probes: no mcp-url given (the 4th argument)');
else {
  const init = await mcp(operator, { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'live', version: '1' } } });
  if (init.status !== 200 || init.body?.result?.serverInfo?.name !== 'Voice' || !init.body?.result?.capabilities?.tools) fail('mcp initialize', `${init.status} ${JSON.stringify(init.body).slice(0, 200)}`);
  // no anonymous caller: every method needs a bearer the api's tokens name
  for (const [label, headers] of [['no token', {}], ['a project key', auth]]) {
    for (const method of ['initialize', 'tools/list']) {
      const r = await mcp(headers, { id: 2, method, params: {} });
      if (r.status !== 401 || r.body?.error?.code !== -32004) fail(`mcp ${method} with ${label}`, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    }
  }
  // the operator's tools are the admin plane's rows; the scheduler's its one
  const all = await mcp(operator, { id: 3, method: 'tools/list' });
  const names = tools(all);
  if (all.status !== 200 || !names.includes('Catalog__list') || !names.includes('Projects__create') || names.includes('Placements__schedule')) fail('mcp tools/list, operator', `${all.status} ${names.length} tools`);
  const its = await mcp(scheduler, { id: 4, method: 'tools/list' });
  if (its.status !== 200 || JSON.stringify(tools(its)) !== '["Placements__schedule"]') fail('mcp tools/list, scheduler', `${its.status} ${JSON.stringify(tools(its))}`);
  // a read answers the row's response, the contract's shape
  const listed = await mcp(operator, { id: 5, method: 'tools/call', params: { name: 'Catalog__list', arguments: {} } });
  const answer = listed.body?.result?.structuredContent;
  const shape = ajv.compile(strip(spec.paths['/admin/v1/models'].get.responses['200'].content['application/json'].schema));
  if (listed.status !== 200 || listed.body?.result?.isError !== false || !answer) fail('mcp tools/call Catalog__list', `${listed.status} ${JSON.stringify(listed.body).slice(0, 200)}`);
  else if (!shape(answer)) fail('mcp tools/call Catalog__list', JSON.stringify(shape.errors.slice(0, 3)));
  else if (!answer.data.some(m => m.id === 'echo-1')) fail('mcp tools/call Catalog__list', 'echo-1 not listed');
  // an admin tool is refused to the scheduler, in the error object
  const refused = await mcp(scheduler, { id: 6, method: 'tools/call', params: { name: 'Catalog__list', arguments: {} } });
  if (refused.status !== 200 || refused.body?.error?.code !== -32005 || refused.body?.error?.data?.kind !== 'unauthorized') fail('mcp admin tool with the scheduler token', `${refused.status} ${JSON.stringify(refused.body).slice(0, 200)}`);
  // no event stream: a GET is refused
  const get = await fetch(mcpUrl, { headers: operator }); n++;
  if (get.status !== 405) fail('mcp GET', `${get.status}`);
}

// the bodies the real handlers take; anything else gets the generic one
const bodies = {
  createCatalogModel: { id: 'live-1', kind: 'hosted', owned_by: 'anthropic', price: null },
  updateCatalogModel: { max_output_tokens: 2048 },
  createRecipe: recipe('live-2'),
  createRuntime: runtime('live-2'),
  createPlacement: { id: 'live-2', model: 'live-local-2', nodes: ['laptop'], account: 'claude-work' },
  planArrangement: { pins: [{ model: 'live-local', nodes: ['laptop'] }], roles: [{ role: 'small', priority: 1 }] },
  // a plan of nothing, which the fleet has moved on from: refused, drifted, nothing done
  putArrangement: { name: 'Live', wants: { roles: [{ role: 'small' }] } },
  applyArrangement: { wants: {}, plan: { keep: [], remove: [], add: [], aliases: [], downloads: [], down: [], unmet: [] }, account: 'claude-work' },
  createProject: { id: 'live', name: 'Live' },
  updateProject: { name: 'Work' },
  createKey: { name: 'live', expires_at: '2099-01-01T00:00:00Z' },
  updateKey: { name: 'ci' },
  setBudget: { allowance_micros: 75000000, period: 'month' },
  setLimits: { limits: [{ scope: 'project', window_seconds: 60, requests: 600 }, { scope: 'model', model: 'echo-1', window_seconds: 3600, requests: 200 }] },
  createAccount: { id: 'static', name: 'Static' },
  updateAccount: { name: 'Claude (work)', billing: 'subscription' },
  createNode: { id: 'desktop' },
  updateNode: { name: 'Desktop' },
  createSeat: { id: 'live', engine: 'static', account: 'claude-work', serves: [{ model: 'echo-1', as: null }], data_classes: ['public', 'internal'], concurrency: 2, config: { text: 'hi', chunk_chars: 4 } },
  updateSeat: { concurrency: 4 },
  createChatCompletion: { model: 'echo-1', messages: [{ role: 'user', content: 'hi' }] },
  createImage: { model: 'live-image', prompt: 'a lighthouse at dusk' },
  // the setup's dataset again: answered as the one there (200; the setup
  // made it, 201)
  createDataset: { format: 'chat', sha256: 'd'.repeat(64), bytes: 1024, source: { kind: 'inbox' }, metadata: { team: 'live' } },
  // interest ahead of need in the model the dynamic placement runs on demand
  createOpenInterest: { model: 'live-dynamic', weight: 3, metadata: { run: 'live' } },
  createFineTuningJob: { model: 'live-base', training_file: other.id, method: { type: 'supervised', supervised: { hyperparameters: { n_epochs: 2 } } }, seed: 7 },
  setToolSettings: { web_fetch: { enabled: true, max_calls: 4, denylist: ['192.0.2.0/24', 'admin.example.com'] } },
};

// the node plane: the node's enrollment token, and the bodies it sends
// (it registers first, as the spec lists it)
let nodeAuth = { authorization: `Bearer ${nodeToken}` };
const capabilities = { engines: [{ id: 'static', kind: 'static', models: null, config_schema: { type: 'object', required: ['text'] } }] };
const local = { paused: false, paused_seats: [], reason: null };
const nodeBodies = {
  registerNode: { protocol: 3, version: 'live', capabilities, local, features: ['standby'] },
  nodeHeartbeat: { in_flight: 0, seats: [{ id: 'static', status: 'up', in_flight: 0 }] },
  reportSeatStates: { assignment_version: 1, seats: [{ id: 'static', status: 'up', in_flight: 0 }] },
  reportCapabilities: capabilities,
  reportLocalControls: local,
  reportQuota: { seat: 'static', windows: [] },
  // what its store holds: a file the live recipe pins, and one no variant
  // lists; and in its inbox, the live dataset's file, which it is named to adopt
  reportInventory: { blobs: [{ sha256: 'a'.repeat(64), bytes: 4920000000 }, { sha256: 'b'.repeat(64), bytes: 1000 }], inbox: [{ sha256: 'd'.repeat(64), bytes: 1024 }] },
  // no check holds a rank of this node's: what it reports is dropped
  reportLinkCheck: { id: 'lc-live', ok: true, bus_bytes_per_second: 0 },
  nodeDraining: { reason: 'live check' },
  // the job is queued, so no seat holds its run: the report is not held
  reportRun: { seat: 'live-tune-1', stage: 'validate', state: 'running', lines: [] },
};

// what an endpoint answers instead of its success, while it cannot succeed:
// inference needs a node to serve it, streamed or not (a stream opens only
// once a seat answers, so a refusal is answered whole)
const refusals = {
  createResponse: { json: [503, 'no_eligible_seat'], stream: [503, 'no_eligible_seat'] },
  createChatCompletion: { json: [503, 'no_eligible_seat'], stream: [503, 'no_eligible_seat'] },
  // the image model is in the catalog, and no seat serves it
  createImage: { json: [503, 'no_eligible_seat'] },
  // nor the transcription model
  createTranscription: { json: [503, 'no_eligible_seat'] },
  // no brain works here, so no board reaches the api
  getQueues: { json: [503, 'board_unavailable'] },
  // nothing here can serve a request, so the ledger holds no record to read
  getUsage: { json: [404, 'not_found', 'NotFound'] },
  // nor, so, any request recorded whole
  getPeek: { json: [404, 'not_found', 'NotFound'] },
  // no two nodes here are cabled to each other: a node's link to itself is refused
  checkNodeLink: { json: [422, 'invalid_request', 'Invalid'] },
};

// a transcription's form (createTranscription is multipart/form-data, not
// JSON): the model, and audio holding a NUL and 0xFF, read whole
const transcriptionForm = () => {
  const form = new FormData();
  form.append('model', 'live-whisper');
  form.append('file', new Blob([new Uint8Array([0x49, 0x44, 0x33, 0x00, 0xff, 0x0d, 0x0a, 0x00, 0x2d, 0x2d])], { type: 'audio/mpeg' }), 'talk.mp3');
  return form;
};

// a fine-tuning job refused for what voice judges without the bytes, each
// as the contract says, while the key is live
for (const [body, status, says] of [
  [{ model: 'live-base', training_file: sample.dataset, method: { type: 'dpo' } }, 400, 'a dpo job trains on preference'],
  [{ model: 'live-base', training_file: pairs.id }, 400, 'a supervised job trains on chat'],
  [{ model: 'live-base', training_file: pairs.id, method: { type: 'dpo', dpo: { hyperparameters: { beta: 2.5 } } } }, 400, 'beta` is'],
  [{ model: 'live-local', training_file: sample.dataset }, 400, 'carries no training figure'],
  [{ model: 'live-base', training_file: 'ds_none' }, 400, 'no dataset ds_none in this project'],
  [{ model: 'live-base', training_file: sample.dataset, hyperparameters: { batch_size: 257 } }, 400, 'batch_size'],
  [{ model: 'live-base', training_file: sample.dataset, voice: { account: 'nobody' } }, 403, 'may not spend account nobody'],
]) {
  const r = await fetch(base + '/v1/fine_tuning/jobs', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...auth } }); n++;
  const b = await r.json().catch(() => null);
  if (r.status !== status || !b?.error?.message?.includes(says)) fail('a fine-tuning job refused: ' + says, `${r.status} ${JSON.stringify(b)}`);
}

// a dpo job on its preference dataset is made, and waits for a trainer that
// runs dpo: the one training placement here runs a supervised trainer
{
  const r = await fetch(base + '/v1/fine_tuning/jobs', { method: 'POST', body: JSON.stringify({ model: 'live-base', training_file: pairs.id, method: { type: 'dpo' } }), headers: { 'content-type': 'application/json', ...auth } }); n++;
  const b = await r.json().catch(() => null);
  if (r.status !== 200 || b?.status !== 'queued' || b?.voice?.waiting?.reason !== 'method' || !b?.voice?.waiting?.message?.includes('runs dpo')) fail('a dpo job waits for a trainer that runs dpo', `${r.status} ${JSON.stringify(b)}`);
}

// a transcription that is not a form is refused, saying what to send (asked
// here, while the key is live: the deletes below revoke it and archive its project)
{
  const r = await fetch(base + '/v1/audio/transcriptions', { method: 'POST', body: JSON.stringify({ model: 'live-whisper' }), headers: { 'content-type': 'application/json', ...auth } }); n++;
  const b = await r.json().catch(() => null);
  if (r.status !== 400 || b?.error?.code !== 'invalid_request' || !b?.error?.message?.includes('multipart/form-data')) fail('a transcription as JSON', `${r.status} ${JSON.stringify(b)}`);
}

// the admin plane refuses a project key 401 unauthenticated (asked here,
// while the key is live, so a key the caller plane takes is what it refuses)
{
  const r = await fetch(base + '/admin/v1/projects', { headers: auth }); n++;
  const b = await r.json().catch(() => null);
  if (r.status !== 401 || b?.refusal?.kind !== 'unauthenticated') fail('admin with a project key', `${r.status} ${JSON.stringify(b)}`);
}

// the query an operation needs to be answered at all
const queries = { summarizeUsage: '?group_by=project,account', getUsageTotals: '?group_by=project,key&from=2026-11-01T00:00:00Z' };

// a request for the model the dynamic placement runs on demand, and does
// not run now: 503 model_not_loaded, Retry-After its hour's tenure over
// four, and the interest kept for it in the error's voice
{
  for (const [path, body] of [['/v1/responses', { model: 'live-dynamic', input: 'hi' }], ['/v1/chat/completions', { model: 'live-dynamic', messages: [{ role: 'user', content: 'hi' }] }]]) {
    n++;
    const label = `model_not_loaded POST ${path}`;
    const r = await fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...auth } });
    const text = await r.text();
    if (r.status !== 503) { fail(label, `status ${r.status} != 503: ${text.slice(0, 160)}`); continue; }
    const j = JSON.parse(text);
    const f = ajv.compile(strip(spec.paths[path].post.responses['503'].content['application/json'].schema));
    if (!f(j)) fail(label, JSON.stringify(f.errors.slice(0, 3)));
    if (j?.error?.code !== 'model_not_loaded') fail(label, `code ${j?.error?.code}`);
    if (r.headers.get('retry-after') !== '900') fail(label, `Retry-After ${r.headers.get('retry-after')} != 900`);
    const v = j?.error?.voice ?? {};
    if (!String(v.interest).startsWith('oi_') || v.retry_after !== 900 || Number.isNaN(Date.parse(v.estimate))) fail(label, `voice ${JSON.stringify(v)}`);
  }
  // interest in the second placement's model, which the scheduler's
  // decision answers: it starts the model, at the revision it was made at,
  // answering what was asked by now
  // (another key's, so the first key's interests stay the paging check's)
  const other = await setup('/admin/v1/projects/work/keys', { name: 'scheduled' });
  const r = await fetch(base + '/v1/responses', { method: 'POST', body: JSON.stringify({ model: 'live-scheduled', input: 'hi' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${other.secret}` } });
  const asked = (await r.json())?.error?.voice?.interest;
  if (!String(asked).startsWith('oi_')) { console.log('FAIL setup the scheduled interest', r.status); process.exit(1); }
  // (through every interest recorded: the caller plane does not show seq)
  bodies.schedulePlacement = { model: 'live-scheduled', revision: 1, asked_through: Number.MAX_SAFE_INTEGER };
}
// the key's interests, a page of one at a time: a second interest (in the
// placement's other model), then every page by its `next_cursor`, each
// interest once
{
  n++;
  const label = 'listOpenInterest paged';
  const made = await fetch(base + '/v1/open-interest', { method: 'POST', body: JSON.stringify({ model: 'live-dynamic-2' }), headers: { 'content-type': 'application/json', ...auth } });
  if (made.status !== 200) fail(label, `a second interest: ${made.status}`);
  const f = ajv.compile(strip(spec.paths['/v1/open-interest'].get.responses['200'].content['application/json'].schema));
  const ids = [];
  let cursor = null, pages = 0;
  do {
    const r = await fetch(base + '/v1/open-interest?limit=1' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), { headers: auth });
    const j = await r.json();
    if (r.status !== 200 || !f(j)) { fail(label, `${r.status} ${JSON.stringify(f.errors?.slice(0, 3))}`); break; }
    ids.push(...j.data.map(d => d.id));
    cursor = j.next_cursor;
    pages++;
  } while (cursor && pages < 10);
  if (pages !== 2 || ids.length !== 2 || new Set(ids).size !== 2) fail(label, `${pages} pages of ${JSON.stringify(ids)}`);
}
const calls = [], last = [];
for (const [p, item] of Object.entries(spec.paths)) for (const [m, op] of Object.entries(item)) {
  if (m === 'parameters') continue;
  (m === 'delete' ? last : calls).push([p, m, op]);
}
for (const [p, m, op] of [...calls, ...last]) {
  const code = Object.keys(op.responses).find(c => c.startsWith('2'));
  // the schedule is the dynamic placement's
  const url = base + p.replace(/\{(\w+)\}/g, (_, k) => (op.operationId === 'schedulePlacement' && k === 'placement') ? 'live-scheduled' : sample[k]) + (queries[op.operationId] ?? '');
  const content = op.responses[code].content;
  // each plane's credential; an operation that takes none (the probes) is sent none
  const who = Array.isArray(op.security) && op.security.length === 0 ? {} : op.operationId === 'schedulePlacement' ? scheduler : p.startsWith('/node/') ? nodeAuth : p.startsWith('/admin/') ? operator : auth;
  if (op.operationId === 'streamAdminEvents') {
    // the stream is held open: read its events as they come, until the
    // condition holds or a few seconds pass, then let it go
    const follow = async (headers, done) => {
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 5000);
      const blocks = [];
      let status = 0, type = '';
      try {
        const r = await fetch(url, { headers, signal: stop.signal });
        status = r.status; type = r.headers.get('content-type') || '';
        const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        while (!done(blocks)) {
          const { value, done: end } = await reader.read();
          if (end) break;
          buffer += value;
          let at;
          while ((at = buffer.indexOf('\n\n')) >= 0) { blocks.push(buffer.slice(0, at)); buffer = buffer.slice(at + 2); }
        }
      } catch { /* aborted: what was read stands */ }
      clearTimeout(timer); stop.abort();
      return { status, type, blocks };
    };
    // connect for a place, make a change, and ask again from that place
    n++;
    const head = await follow(who, (b) => b.some((x) => x.split('\n').some((l) => l.startsWith('id: '))));
    if (String(head.status) !== code) fail('streamAdminEvents', `status ${head.status} != ${code}`);
    if (!head.type.startsWith('text/event-stream')) fail('streamAdminEvents', 'content-type');
    const place = head.blocks.flatMap((b) => b.split('\n')).filter(l => l.startsWith('id: ')).pop()?.slice(4);
    if (!place) { fail('streamAdminEvents', 'no place to resume from'); continue; }
    await setup('/admin/v1/projects', { id: 'followed', name: 'Followed' });
    const datasOf = (blocks) => blocks.map(b => b.split('\n').find(l => l.startsWith('data: '))).filter(d => d && d.length > 6).map(l => JSON.parse(l.slice(6)));
    const again = await follow({ ...who, 'last-event-id': place }, (b) => datasOf(b).some((d) => d.type === 'change' && d.data.target === 'projects/followed'));
    const f = ajv.compile(strip(content['text/event-stream'].schema));
    const datas = datasOf(again.blocks);
    const told = datas.find(d => d.type === 'change' && d.data.target === 'projects/followed');
    if (!told) fail('streamAdminEvents', 'the change of a project was not told');
    for (const d of datas) if (!f(d)) fail('streamAdminEvents', JSON.stringify(f.errors.slice(0, 3)));
    continue;
  }
  if (!content) {
    n++;
    const body = ['post', 'put'].includes(m) ? JSON.stringify(nodeBodies[op.operationId] ?? {}) : undefined;
    const r = await fetch(url, { method: m.toUpperCase(), body, headers: body ? { 'content-type': 'application/json', ...who } : who });
    if (String(r.status) !== code) fail(`${op.operationId} ${m.toUpperCase()} ${p}`, `status ${r.status} != ${code}`);
    continue;
  }
  const variants = content['application/json'] ? (content['text/event-stream'] ? [false, true] : [false]) : [true];
  const inference = !!content['application/json'];
  for (const stream of variants) {
    n++;
    const label = `${op.operationId}${stream ? ' (stream)' : ''} ${m.toUpperCase()} ${url.slice(base.length)}`;
    const generic = stream ? { model: 'echo-1', input: 'hi', stream: true } : { model: 'echo-1', input: 'hi' };
    const own = bodies[op.operationId] ?? nodeBodies[op.operationId];
    const payload = own ? (stream ? { ...own, stream: true } : own) : generic;
    // a form sets its own Content-Type, with its boundary
    const form = op.operationId === 'createTranscription' ? transcriptionForm() : undefined;
    const body = form ?? (['post', 'put', 'patch'].includes(m) ? JSON.stringify(payload) : undefined);
    const r = await fetch(url, { method: m.toUpperCase(), body, headers: body && !form ? { 'content-type': 'application/json', ...who } : who });
    const text = await r.text();
    const refusal = refusals[op.operationId]?.[stream ? 'stream' : 'json'];
    if (refusal) {
      const [status, errCode, variant] = refusal;
      if (r.status !== status) { fail(label, `status ${r.status} != ${status}: ${text.slice(0, 120)}`); continue; }
      const f = ajv.compile(strip(op.responses[String(status)].content['application/json'].schema));
      const j = JSON.parse(text);
      if (!f(j)) fail(label, JSON.stringify(f.errors.slice(0, 3)));
      // the control plane's failures are a class's variant, `{"NotFound": {...}}`; the data plane's the envelope
      const got = variant ? j?.[variant]?.code : j?.error?.code;
      if (got !== errCode) fail(label, `code ${got} != ${errCode}`);
      continue;
    }
    if (String(r.status) !== code) { fail(label, `status ${r.status} != ${code}: ${text.slice(0, 120)}`); continue; }
    const ct = r.headers.get('content-type') || '';
    const want = stream ? 'text/event-stream' : 'application/json';
    if (!ct.startsWith(want)) fail(label, `content-type ${ct} != ${want}`);
    if (p.startsWith('/v1/') && !r.headers.get('x-request-id')) fail(label, 'no X-Request-Id');
    if (!stream) {
      const f = ajv.compile(strip(content[want].schema));
      const j = JSON.parse(text);
      if (!f(j)) fail(label, JSON.stringify(f.errors.slice(0, 3)));
      // a rotation retires the token the node plane presents
      if (op.operationId === 'rotateNodeToken') nodeAuth = { authorization: `Bearer ${j.enrollment_token}` };
      // and the scheduler's
      if (op.operationId === 'rotateSchedulerToken') scheduler = { authorization: `Bearer ${j.token}` };
      // the interest asked for is the one renewed and withdrawn
      if (op.operationId === 'createOpenInterest') sample.interest = j.id;
    } else {
      const f = ajv.compile(strip(content[want].schema));
      const datas = text.split('\n\n').map(b => b.split('\n').find(l => l.startsWith('data: '))).filter(Boolean).map(l => l.slice(6));
      if (inference && datas.at(-1) !== '[DONE]') fail(label, 'no [DONE]');
      for (const d of (inference ? datas.slice(0, -1) : datas)) if (!f(JSON.parse(d))) fail(label, JSON.stringify(f.errors.slice(0, 3)));
    }
  }
}
const nf = await fetch(base + '/nope'); n++;
const nfb = await nf.json().catch(() => null);
if (nf.status !== 404 || nfb?.error?.code !== 'not_found') fail('unknown route', `${nf.status} ${JSON.stringify(nfb)}`);
// a caller-plane read without a key is refused in the contract's envelope
const anon = await fetch(base + '/v1/models'); n++;
const anonb = await anon.json().catch(() => null);
if (anon.status !== 401 || anonb?.error?.code !== 'invalid_key') fail('no key', `${anon.status} ${JSON.stringify(anonb)}`);
// the admin plane without the operator token, or with the scheduler token,
// is refused
for (const [label, headers] of [['no token', {}], ['the scheduler token', scheduler]]) {
  const r = await fetch(base + '/admin/v1/projects', { headers }); n++;
  if (r.status !== 401 && r.status !== 403) fail(`admin with ${label}`, `${r.status}`);
}
// and the schedule takes the scheduler token alone, not the operator's
{
  const r = await fetch(base + '/admin/v1/placements/live-dynamic/schedule', { method: 'POST', body: JSON.stringify({ model: 'live-dynamic', revision: 1, asked_through: 1 }), headers: { 'content-type': 'application/json', ...operator } }); n++;
  if (r.status !== 403) fail('schedule with the operator token', `${r.status}`);
}
console.log(`${n} live calls, ${fails} failures`);
process.exit(fails ? 1 : 0);
