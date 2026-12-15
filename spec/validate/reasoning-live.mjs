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
// case the model never produced (two blocks, a split character), is
// INCONCLUSIVE, never a pass. Exit 0: every check held; 1: one failed;
// 2: none failed, but one was inconclusive.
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
export function trace(reply) {
  const content = reply?.choices?.[0]?.logprobs?.content;
  if (!Array.isArray(content)) return [];
  return content.map(t => Buffer.from(Array.isArray(t.bytes) ? t.bytes : Buffer.from(String(t.token ?? ''), 'utf8')));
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

// The blocks `pieces` hold, each its thinking pieces' count and whether it
// ended (`ended`: by its end tag, the model's or forced), and the first
// place the pieces break the engine's rule at `budget`.
export function replay(engine, pieces, budget, { open = false, start = '<think>', end = '</think>' } = {}) {
  const isTag = (b, tag) => b.toString('utf8').trim() === tag;
  const blocks = [];
  let wrong = '';
  let state = 'idle';
  let n = 0, remaining = budget;
  const startBlock = () => { state = 'counting'; n = 0; remaining = budget; if (remaining <= 0) state = 'forcing'; };
  if (open) startBlock();
  pieces.forEach((p, at) => {
    if (state === 'idle' || state === 'done') {
      if (isTag(p, start)) startBlock();
      return;
    }
    if (state === 'forcing') {
      if (!isTag(p, end) && !wrong) wrong = `piece ${at} should begin the forced end, and is ${JSON.stringify(p.toString('utf8'))}`;
      blocks.push({ n, ended: isTag(p, end) }); state = 'done';
      return;
    }
    if (isTag(p, end)) { blocks.push({ n, ended: true }); state = 'done'; return; }
    n++;
    if (engine === 'vllm') {
      // the tracker forces the end once the block holds `budget` pieces
      if (n >= budget) state = 'forcing';
      return;
    }
    const whole = utf8Complete(p);
    if (state === 'waiting') { if (whole) state = 'forcing'; return; }
    remaining--;
    if (remaining <= 0) state = whole ? 'forcing' : 'waiting';
  });
  if (state !== 'idle' && state !== 'done') blocks.push({ n, ended: false });
  return { blocks, wrong };
}

const LONG = [{ role: 'user', content: 'Work out, step by step and at length, how many times the letter r appears in the words of this sentence, checking each word twice. Then answer with the number alone.' }];
const TOOLS = [{ type: 'function', function: { name: 'lookup', description: 'Look a word up.', parameters: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] } } }];
const TWICE = [{ role: 'user', content: 'Think about which word to look up, look up "voice", then think again about what you found and answer.' }];
const SPLIT = [{ role: 'user', content: '请用中文一步一步地仔细思考：一年有多少天？然后只用数字回答。' }];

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
      else if (r.blocks.length === 0) inconclusive(what, `no thinking block in ${pieces.length} pieces (does the model think, and are its tags ${start} ${end}?)`);
      else if (r.blocks.some(b => !b.ended)) fail(what, `a block never ended: ${r.blocks.map(b => b.n).join(',')} piece(s)`);
      else if (!(choice.message?.content || '').trim()) fail(what, 'no visible answer: ' + choice.finish_reason);
      else ok(what, `blocks ${r.blocks.map(b => b.n).join(',')} within the rule at ${budget}, and an answer`);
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
    else if (r.blocks.some(b => !b.ended)) fail('two blocks', `a block never ended: ${r.blocks.map(b => b.n).join(',')}`);
    else if (r.blocks.length < 2) inconclusive('two blocks', `the model thought in ${r.blocks.length} block(s); ask again, or use a model that thinks around its calls`);
    else if (total <= budget) inconclusive('two blocks', `blocks ${r.blocks.map(b => b.n).join(',')} hold ${total}, no more than one budget of ${budget}: they cannot tell a budget per block from a shared one; ask again`);
    else ok('two blocks', `blocks ${r.blocks.map(b => b.n).join(',')}, ${total} in all over a budget of ${budget}`);
  } catch (e) { fail('two blocks', e.message); }

  // llama-server, a split character: think in a multi-byte script, budgets
  // tried until the threshold falls inside a character; forcing starts
  // where the replayed rule says, which may be pieces past the threshold.
  if (engine === 'llama-server') {
    let found = false, traced = false;
    for (let budget = 6; budget <= 60 && !found; budget++) {
      try {
        const { pieces } = await call(SPLIT, { max_tokens: 512, ...budgeted(engine, 'low', budget) });
        if (pieces.length > 0) traced = true;
        // the piece of the first thinking block that reaches the budget,
        // counted as the sampler counts; none when the block ends first (a
        // split after it, in the answer, is no case of the rule: the sweep
        // goes on)
        let at = -1, n = 0, inside = open;
        for (let i = 0; i < pieces.length; i++) {
          const text = pieces[i].toString('utf8').trim();
          if (!inside) { if (text === start) inside = true; continue; }
          if (text === end) break;
          n++;
          if (n === budget) { at = i; break; }
        }
        if (at < 0 || utf8Complete(pieces[at])) continue;
        found = true;
        // the threshold and the forced end in the same block: the block
        // ended, at or past its budget, where the replayed rule says
        const r = replay(engine, pieces, budget, tags);
        const block = r.blocks[0];
        if (r.wrong) fail('split character', `budget ${budget}: ${r.wrong}`);
        else if (!block || !block.ended) fail('split character', `budget ${budget}: the block never ended`);
        else if (block.n < budget) fail('split character', `budget ${budget}: the block that split a character at its threshold ended at ${block.n}`);
        else ok('split character', `budget ${budget}: the threshold split a character, the end forced ${block.n - budget} piece(s) past it, as b12977's rule says`);
      } catch (e) { fail('split character', e.message); break; }
    }
    if (!found) inconclusive('split character', traced ? 'no budget from 6 to 60 put the threshold inside a character' : 'the replies carry no token trace');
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
