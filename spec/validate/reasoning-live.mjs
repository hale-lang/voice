// The live acceptance of reasoning effort (docs/design/reasoning-effort.md,
// "Running the acceptance"): asks a managed seat's own server, on its
// node, the request voice sends it at a budgeted level (the budget member
// node/compat.hl `reasoning_sent` writes), with every generated token's
// piece back, and checks each thinking block against the pinned engine's
// forcing rule, replayed over the pieces the seat emitted: llama.cpp
// b12977's reasoning-budget sampler (common/reasoning-budget.cpp, with its
// UTF-8 check, common/unicode.cpp `common_utf8_is_complete`), or vLLM
// 0.29.0's thinking-budget tracker (v1/sample/thinking_budget_state.py).
// It never compares the reported `reasoning_tokens` to the budget: b12977
// reports only total completion tokens, and voice's figure is an estimate.
// node/tests/reasoning_effort_test.hl replays the same rules over fixtures.
//
// A check passes only on evidence: the generated tokens' pieces, and a
// thinking block that ended. A reply with no token trace, or a required
// case the model never produced (two blocks), is INCONCLUSIVE, never a
// pass. Exit 0: every check held; 1: one failed; 2: none failed, but one
// was inconclusive. A budget running out inside a character is not
// observable through llama-server's API (it merges the character's
// tokens into one entry: `trace`); the node's replay of the pinned rule
// covers it.
// reasoning-live.test.mjs runs it over canned replies.
//
//   usage: node reasoning-live.mjs <llama-server|vllm> <base-url> <key-file> <model> [--open] [--start <s>] [--end <s>]
//
// <base-url> is the seat's server as the node runs it
// (`http://127.0.0.1:<port>/v1`), <key-file> its key (`<data>/run/<seat>.key`).
// --open: the chat template opens the thinking block in the prompt, so the
// first block starts at the first generated token. --start and --end are
// the model's thinking tags (default `<think>` and `</think>`).
import fs from 'fs';
import { pathToFileURL } from 'url';

// The budget members voice sends `engine` (node/compat.hl). On
// llama-server the validator also pins `reasoning_budget_message` empty:
// b12977 forces the message before the end tag, and a request that omits
// it inherits the server's (`--reasoning-budget-message`), whose tokens
// the replay would count as thinking. Pinned, the forced closing sequence
// is the end tag alone.
export function budgeted(engine, level, budget) {
  return engine === 'llama-server'
    ? { reasoning_budget_tokens: budget, reasoning_budget_message: '' }
    : { reasoning_effort: level, thinking_token_budget: budget };
}

// The request body for one call: non-streamed, each generated token's
// piece asked back. `top_logprobs` is positive: llama-server b12977 takes
// it as `n_probs` (server-common.cpp), and 0 there leaves no token trace.
export function request(model, messages, extra) {
  return { model, messages, stream: false, logprobs: true, top_logprobs: 1, ...extra };
}

// A reply's generated pieces, each its bytes; [] when it carries no trace.
// On llama-server an entry is not always one token: b12977 holds back a
// token that leaves a UTF-8 character unfinished and sends the tokens since
// its last send as ONE entry (server-context.cpp, the `incomplete` check;
// server-task.cpp `probs_vector_to_json`), its bytes all of theirs, its
// `id` the last token's alone. An entry is known to be one whole token
// (`single`) when it is all ASCII, or when its own `top_logprobs` show the
// sampled token's piece (the entry's `id`) as its very bytes: a piece the
// server sent as it came is a whole character. Its own `top_logprobs`
// showing the sampled piece shorter than its bytes prove it two tokens at
// least (`atLeast`). Any other entry with other bytes may be one token or
// several, whole or not, which the API does not say. vLLM sends a token an
// entry.
export function trace(reply) {
  const content = reply?.choices?.[0]?.logprobs?.content;
  if (!Array.isArray(content)) return [];
  return content.map(t => {
    const b = Buffer.from(Array.isArray(t.bytes) ? t.bytes : Buffer.from(String(t.token ?? ''), 'utf8'));
    const own = Array.isArray(t.top_logprobs) ? t.top_logprobs.find(c => c && c.id !== undefined && c.id === t.id && Array.isArray(c.bytes)) : undefined;
    b.atLeast = own !== undefined && own.bytes.length < b.length ? 2 : 1;
    b.single = b.every(c => c < 0x80) || (own !== undefined && Buffer.compare(Buffer.from(own.bytes), b) === 0);
    return b;
  });
}

// One thinking block's entries (between its start and its end tag) judged
// by the engine's rule at `budget`: `wrong`, the first place the trace
// breaks the rule whatever tokens its entries stood for; `ambiguous`, why
// it cannot be judged when it might break the rule but need not; neither
// when it keeps the rule. `n`, its tokens at their fewest.
//
// vLLM: an entry is a token, and the block holds at most `budget`.
// llama-server b12977: once the block's tokens reach the budget, the end is
// forced after the next whole token. A `single` entry is one whole token,
// so one at or past the entry where the fewest tokens reach the budget,
// followed by anything but the end, is an overrun on any reading. A block
// of `single` entries alone is judged exactly so. A block with other entries,
// which may have merged tokens of a split character whose boundaries the
// API hides, is ambiguous unless it is an overrun on any reading, or could
// not reach the budget on any (each of its bytes a token).
function judge(engine, entries, budget) {
  const n = entries.reduce((a, p) => a + (engine === 'vllm' ? 1 : p.atLeast), 0);
  if (engine === 'vllm') {
    return { n, wrong: n > budget ? `the block holds ${n} tokens, over its budget of ${budget}` : '', ambiguous: '' };
  }
  let fewest = 0, reached = budget <= 0;
  for (let i = 0; i < entries.length; i++) {
    fewest += entries[i].atLeast;
    if (fewest >= budget) reached = true;
    if (reached && entries[i].single && i + 1 < entries.length) {
      return { n, wrong: `entry ${i + 2} of the block should begin the forced end: the budget of ${budget} was spent by entry ${i + 1} on any reading, and is ${JSON.stringify(entries[i + 1].toString('utf8'))}`, ambiguous: '' };
    }
  }
  if (entries.every(p => p.single)) return { n, wrong: '', ambiguous: '' };
  const most = entries.reduce((a, p) => a + (p.single ? 1 : p.length), 0);
  if (most < budget) return { n, wrong: '', ambiguous: '' };
  return { n, wrong: '', ambiguous: `the block's entries hold a character llama-server may have merged from several tokens, whose boundaries decide where the end was due (${n} to ${most} tokens at a budget of ${budget})` };
}

// The blocks `pieces` hold, each its tokens at their fewest (`n`) and
// whether it ended (`ended`: by its end tag, the model's or forced), and
// the first block that breaks the rule (`wrong`) or cannot be judged
// (`ambiguous`), as `judge` says.
export function replay(engine, pieces, budget, { open = false, start = '<think>', end = '</think>' } = {}) {
  const isTag = (b, tag) => b.toString('utf8').trim() === tag;
  const blocks = [];
  let wrong = '', ambiguous = '';
  let inside = open, entries = [];
  const close = ended => {
    const j = judge(engine, entries, budget);
    blocks.push({ n: j.n, ended });
    if (!wrong) wrong = j.wrong;
    if (!ambiguous) ambiguous = j.ambiguous;
    inside = false;
    entries = [];
  };
  for (const p of pieces) {
    if (!inside) {
      if (isTag(p, start)) inside = true;
      continue;
    }
    if (isTag(p, end)) close(true);
    else entries.push(p);
  }
  if (inside) close(false);
  return { blocks, wrong, ambiguous: wrong ? '' : ambiguous };
}

const LONG = [{ role: 'user', content: 'Work out, step by step and at length, how many times the letter r appears in the words of this sentence, checking each word twice. Then answer with the number alone.' }];
const TOOLS = [{ type: 'function', function: { name: 'lookup', description: 'Look a word up.', parameters: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] } } }];
const TWICE = [{ role: 'user', content: 'Think about which word to look up, look up "voice", then think again about what you found and answer.' }];

// What a block's count is worth on llama-server: its tokens at their
// fewest, a lower bound where it merged a split character's.
function bound(engine, blocks) {
  return engine === 'llama-server' ? ' (counts are tokens at their fewest)' : '';
}

// Every check against a seat: `ask(body)` answers a chat request with the
// server's reply (JSON). What each check found, a line each to `log`, and
// the verdict: `pass`, `fail` or `inconclusive`.
export async function run({ engine, model, ask, open = false, start = '<think>', end = '</think>', log = console.log }) {
  const tags = { open, start, end };
  let fails = 0, unsure = 0;
  const fail = (what, why) => { fails++; log(`FAIL ${what}: ${why}`); };
  const inconclusive = (what, why) => { unsure++; log(`INCONCLUSIVE ${what}: ${why}`); };
  const ok = (what, why) => log(`ok   ${what}: ${why}`);
  const call = async (messages, extra) => {
    const reply = await ask(request(model, messages, extra));
    return { choice: reply?.choices?.[0] || {}, pieces: trace(reply) };
  };

  // Bounded levels: each block ended where the rule says, and the turn
  // answered; only on a trace with a block that ended. What the trace shows
  // outright (a block left open; no answer though the cap left room for
  // one) is judged before the budget, so no ambiguity hides it.
  for (const [level, budget] of [['low', 1024], ['medium', 4096]]) {
    const what = `${engine} ${level}`;
    try {
      const { choice, pieces } = await call(LONG, { max_tokens: 3 * budget, ...budgeted(engine, level, budget) });
      if (pieces.length === 0) { inconclusive(what, 'the reply carries no token trace (logprobs.content)'); continue; }
      const r = replay(engine, pieces, budget, tags);
      const answered = (choice.message?.content || '').trim().length > 0;
      if (r.blocks.length === 0) inconclusive(what, `no thinking block in ${pieces.length} pieces (does the model think, and are its tags ${start} ${end}?)`);
      else if (r.blocks.some(b => !b.ended)) fail(what, `a block never ended: ${r.blocks.map(b => b.n).join(',')} token(s)`);
      else if (!answered && choice.finish_reason !== 'length') fail(what, `no visible answer, though the cap of ${3 * budget} left room for one: finished ${choice.finish_reason}`);
      else if (r.wrong) fail(what, r.wrong);
      else if (r.ambiguous) inconclusive(what, r.ambiguous);
      else if (!answered) inconclusive(what, `no visible answer: the cap of ${3 * budget} ran out (length) after blocks of ${r.blocks.map(b => b.n).join(',')} token(s); ask again`);
      else ok(what, `blocks ${r.blocks.map(b => b.n).join(',')} within the rule at ${budget}, and an answer${bound(engine, r.blocks)}`);
    } catch (e) { fail(what, e.message); }
  }

  // A cap the closing sequence fills: length, with an empty answer, not a failure.
  try {
    const { choice } = await call(LONG, { max_tokens: 2, ...budgeted(engine, 'low', 1) });
    if (choice.finish_reason !== 'length') fail('cap-filled', 'finished ' + choice.finish_reason);
    else if ((choice.message?.content || '').trim()) fail('cap-filled', 'answered: ' + choice.message.content);
    else ok('cap-filled', 'max_tokens 2 at a budget of 1 ends length, empty');
  } catch (e) { fail('cap-filled', e.message); }

  // Two blocks: a tool-call turn, each block within the rule on its own and
  // more than the budget in all. Blocks that hold no more than one budget
  // between them keep the rule whether it is per block or shared, so they
  // say nothing either way: inconclusive, not a failure. Only a trace that
  // breaks the rule fails.
  try {
    const budget = 64;
    const { pieces } = await call(TWICE, { max_tokens: 2048, tools: TOOLS, ...budgeted(engine, 'low', budget) });
    const r = replay(engine, pieces, budget, tags);
    const total = r.blocks.reduce((a, b) => a + b.n, 0);
    if (pieces.length === 0) inconclusive('two blocks', 'the reply carries no token trace');
    else if (r.blocks.some(b => !b.ended)) fail('two blocks', `a block never ended: ${r.blocks.map(b => b.n).join(',')}`);
    else if (r.wrong) fail('two blocks', r.wrong);
    else if (r.ambiguous) inconclusive('two blocks', r.ambiguous);
    else if (r.blocks.length < 2) inconclusive('two blocks', `the model thought in ${r.blocks.length} block(s); ask again, or use a model that thinks around its calls`);
    else if (total <= budget) inconclusive('two blocks', `blocks ${r.blocks.map(b => b.n).join(',')} hold ${total}, no more than one budget of ${budget}: they cannot tell a budget per block from a shared one; ask again`);
    else ok('two blocks', `blocks ${r.blocks.map(b => b.n).join(',')}, ${total} in all over a budget of ${budget}${bound(engine, r.blocks)}`);
  } catch (e) { fail('two blocks', e.message); }

  // llama-server, a split character: not observable here. b12977 sends a
  // character split across tokens as one entry, the tokens merged, so the
  // piece where the budget runs out inside a character never shows. The
  // node's replay of the pinned rule over fixtures verifies it
  // (node/tests/reasoning_effort_test.hl).
  if (engine === 'llama-server') {
    log("note split character: not observable through llama-server's API; covered by the node replay of the pinned rule");
  }

  const verdict = fails ? 'fail' : unsure ? 'inconclusive' : 'pass';
  log(fails ? `${fails} failed` : unsure ? `${unsure} inconclusive: not a pass` : 'every check held');
  return verdict;
}

async function main() {
  const args = process.argv.slice(2);
  const [engine, base, keyFile, model] = args;
  const flag = (name, otherwise) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : otherwise; };
  if (!['llama-server', 'vllm'].includes(engine) || !base || !keyFile || !model) {
    console.log('usage: node reasoning-live.mjs <llama-server|vllm> <base-url> <key-file> <model> [--open] [--start <s>] [--end <s>]');
    process.exit(2);
  }
  const key = fs.readFileSync(keyFile, 'utf8').trim();
  const ask = async body => {
    const r = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (r.status !== 200) throw new Error(`${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
    return j;
  };
  const verdict = await run({
    engine, model, ask,
    open: args.includes('--open'), start: flag('--start', '<think>'), end: flag('--end', '</think>'),
  });
  process.exit(verdict === 'pass' ? 0 : verdict === 'fail' ? 1 : 2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
