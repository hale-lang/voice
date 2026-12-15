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

// The budget members voice sends `engine` (node/compat.hl).
export function budgeted(engine, level, budget) {
  return engine === 'llama-server'
    ? { reasoning_budget_tokens: budget }
    : { reasoning_effort: level, thinking_token_budget: budget };
}

// The request body for one call: non-streamed, each generated token's
// piece asked back. `top_logprobs` is positive: llama-server b12977 takes
// it as `n_probs` (server-common.cpp), and 0 there leaves no token trace.
export function request(model, messages, extra) {
  return { model, messages, stream: false, logprobs: true, top_logprobs: 1, ...extra };
}

// A reply's generated pieces, each its bytes; [] when it carries no trace.
// An entry is not always one token: llama-server b12977 holds back a token
// that leaves a UTF-8 character unfinished and sends the tokens since its
// last send as ONE entry (server-context.cpp, the `incomplete` check;
// server-task.cpp `probs_vector_to_json`), its bytes all of theirs, its
// `id` the last token's alone. Such an entry is marked `merged` when its
// own `top_logprobs` show the sampled token's piece (the entry's `id`)
// shorter than the entry's bytes. It stands for at least two tokens and
// at most one a byte before that last piece and the last piece itself
// (`kMax`); every one but the last left a character unfinished, so by the
// sampler's UTF-8 check none of them was whole, and the last was whole as
// its own piece says (`lastWhole`). vLLM sends a token an entry.
export function trace(reply) {
  const content = reply?.choices?.[0]?.logprobs?.content;
  if (!Array.isArray(content)) return [];
  return content.map(t => {
    const b = Buffer.from(Array.isArray(t.bytes) ? t.bytes : Buffer.from(String(t.token ?? ''), 'utf8'));
    const own = Array.isArray(t.top_logprobs) ? t.top_logprobs.find(c => c && c.id !== undefined && c.id === t.id && Array.isArray(c.bytes)) : undefined;
    b.merged = own !== undefined && own.bytes.length < b.length;
    if (b.merged) {
      b.kMax = b.length - own.bytes.length + 1;
      b.lastWhole = utf8Complete(Buffer.from(own.bytes));
    }
    return b;
  });
}

// llama.cpp's `common_utf8_is_complete` of one piece.
export function utf8Complete(b) {
  if (b.length === 0) return true;
  for (let i = 1; i <= Math.min(4, b.length); i++) {
    const c = b[b.length - i];
    if ((c & 0xc0) !== 0x80) {
      const expected = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
      return i >= expected;
    }
  }
  return false;
}

// The blocks `pieces` hold, each its thinking tokens' count and whether
// it ended (`ended`: by its end tag, the model's or forced), and the first
// place the pieces break the engine's rule at `budget`: `wrong` when they
// break it however many tokens each merged entry stood for (a provable
// overrun), `ambiguous` when they break it only if a merged entry stood
// for more than the two tokens it proves. A block's count takes each
// merged entry at its fewest, two, so it is a lower bound on its tokens;
// an entry llama-server merged that `trace` could not recognise counts
// one.
export function replay(engine, pieces, budget, tags = {}) {
  const fewest = replayAt(engine, pieces, budget, tags, false);
  const most = replayAt(engine, pieces, budget, tags, true);
  return { blocks: fewest.blocks, wrong: fewest.wrong, ambiguous: fewest.wrong ? '' : most.wrong };
}

// The replay with each merged entry standing for its fewest tokens (two),
// or its most (`kMax`): b12977's sampler over the tokens, each counted
// against the budget and judged whole or not by its own piece.
function replayAt(engine, pieces, budget, { open = false, start = '<think>', end = '</think>' } = {}, most) {
  const isTag = (b, tag) => b.toString('utf8').trim() === tag;
  const blocks = [];
  let wrong = '';
  let state = 'idle';
  // `n` counts tokens; `merged` the entries that stand for more than one
  let n = 0, merged = 0, remaining = budget;
  const startBlock = () => { state = 'counting'; n = 0; merged = 0; remaining = budget; if (remaining <= 0) state = 'forcing'; };
  if (open) startBlock();
  pieces.forEach((p, at) => {
    if (state === 'idle' || state === 'done') {
      if (isTag(p, start)) startBlock();
      return;
    }
    if (state === 'forcing') {
      if (!isTag(p, end) && !wrong) wrong = `piece ${at} should begin the forced end, and is ${JSON.stringify(p.toString('utf8'))}`;
      blocks.push({ n, merged, ended: isTag(p, end) }); state = 'done';
      return;
    }
    if (isTag(p, end)) { blocks.push({ n, merged, ended: true }); state = 'done'; return; }
    const k = p.merged ? (most ? p.kMax : 2) : 1;
    if (p.merged) merged++;
    for (let j = 1; j <= k; j++) {
      n++;
      if (engine === 'vllm') {
        // the tracker forces the end once the block holds `budget` tokens
        if (n >= budget) state = 'forcing';
        continue;
      }
      // a merged entry's tokens but its last left a character unfinished
      const whole = p.merged ? (j === k && p.lastWhole) : utf8Complete(p);
      if (state === 'waiting') { if (whole) state = 'forcing'; continue; }
      remaining--;
      if (remaining <= 0) state = whole ? 'forcing' : 'waiting';
    }
  });
  if (state !== 'idle' && state !== 'done') blocks.push({ n, merged, ended: false });
  return { blocks, wrong };
}

const LONG = [{ role: 'user', content: 'Work out, step by step and at length, how many times the letter r appears in the words of this sentence, checking each word twice. Then answer with the number alone.' }];
const TOOLS = [{ type: 'function', function: { name: 'lookup', description: 'Look a word up.', parameters: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] } } }];
const TWICE = [{ role: 'user', content: 'Think about which word to look up, look up "voice", then think again about what you found and answer.' }];

// What a block's count is worth on llama-server: each merged entry is
// counted at the two tokens it proves, so a count is a lower bound on the
// block's tokens. A replay that fails on it is a provable overrun; one
// that fails only at a merged entry's most tokens is ambiguous. A merged
// entry is recognised only when its own `top_logprobs` hold the sampled
// token; one not recognised counts one, and an overrun may hide behind
// the tokens it merged.
function bound(engine, blocks) {
  if (engine !== 'llama-server') return '';
  const merged = blocks.reduce((a, b) => a + (b.merged || 0), 0);
  return ` (counts are tokens at their fewest, a lower bound where llama-server merged a split character's; ${merged} merged entr${merged === 1 ? 'y' : 'ies'} recognised, each at its two tokens)`;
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
  // answered; only on a trace with a block that ended.
  for (const [level, budget] of [['low', 1024], ['medium', 4096]]) {
    const what = `${engine} ${level}`;
    try {
      const { choice, pieces } = await call(LONG, { max_tokens: 3 * budget, ...budgeted(engine, level, budget) });
      if (pieces.length === 0) { inconclusive(what, 'the reply carries no token trace (logprobs.content)'); continue; }
      const r = replay(engine, pieces, budget, tags);
      if (r.wrong) fail(what, r.wrong);
      else if (r.ambiguous) inconclusive(what, `the rule breaks only if a merged entry stood for more than its two tokens: ${r.ambiguous}`);
      else if (r.blocks.length === 0) inconclusive(what, `no thinking block in ${pieces.length} pieces (does the model think, and are its tags ${start} ${end}?)`);
      else if (r.blocks.some(b => !b.ended)) fail(what, `a block never ended: ${r.blocks.map(b => b.n).join(',')} piece(s)`);
      else if (!(choice.message?.content || '').trim()) fail(what, 'no visible answer: ' + choice.finish_reason);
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
    else if (r.wrong) fail('two blocks', r.wrong);
    else if (r.ambiguous) inconclusive('two blocks', `the rule breaks only if a merged entry stood for more than its two tokens: ${r.ambiguous}`);
    else if (r.blocks.some(b => !b.ended)) fail('two blocks', `a block never ended: ${r.blocks.map(b => b.n).join(',')}`);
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
