// The live acceptance of reasoning effort (docs/design/reasoning-effort.md,
// "Running the acceptance"): asks a managed seat's own server, on its
// node, the request voice sends it at a budgeted level (the budget member
// node/compat.hl `reasoning_sent` writes), with the generated tokens'
// pieces back, and checks each thinking block against the pinned engine's
// forcing rule, replayed over the pieces the seat emitted: llama.cpp
// b12977's reasoning-budget sampler (common/reasoning-budget.cpp, with its
// UTF-8 check, common/unicode.cpp `common_utf8_is_complete`), or vLLM
// 0.29.0's thinking-budget tracker (v1/sample/thinking_budget_state.py).
// It never compares the reported `reasoning_tokens` to the budget: b12977
// reports only total completion tokens, and voice's figure is an estimate.
// node/tests/reasoning_effort_test.hl replays the same rules over fixtures.
//
//   usage: node reasoning-live.mjs <llama-server|vllm> <base-url> <key-file> <model> [--open] [--start <s>] [--end <s>]
//
// <base-url> is the seat's server as the node runs it
// (`http://127.0.0.1:<port>/v1`), <key-file> its key (`<data>/run/<seat>.key`).
// --open: the chat template opens the thinking block in the prompt, so the
// first block starts at the first generated token. --start and --end are
// the model's thinking tags (default `<think>` and `</think>`).
import fs from 'fs';

const args = process.argv.slice(2);
const [engine, base, keyFile, model] = args;
const flag = (name, otherwise) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : otherwise; };
const open = args.includes('--open');
const START = flag('--start', '<think>');
const END = flag('--end', '</think>');
if (!['llama-server', 'vllm'].includes(engine) || !base || !keyFile || !model) {
  console.log('usage: node reasoning-live.mjs <llama-server|vllm> <base-url> <key-file> <model> [--open] [--start <s>] [--end <s>]');
  process.exit(2);
}
const key = fs.readFileSync(keyFile, 'utf8').trim();
let fails = 0;
const fail = (what, why) => { fails++; console.log('FAIL', what, why); };
const ok = (what, why) => console.log('ok  ', what, why);

// The budget members voice sends this engine (node/compat.hl).
function budgeted(level, budget) {
  return engine === 'llama-server'
    ? { reasoning_budget_tokens: budget }
    : { reasoning_effort: level, thinking_token_budget: budget };
}

// One non-streamed call, every generated token's piece back: its bytes.
async function ask(messages, extra) {
  const body = { model, messages, stream: false, logprobs: true, top_logprobs: 0, ...extra };
  if (engine === 'vllm') body.return_tokens_as_token_ids = false;
  const r = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (r.status !== 200) throw new Error(`${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  const choice = j.choices[0];
  const pieces = (choice.logprobs?.content || []).map(t => Buffer.from(t.bytes ?? Buffer.from(t.token, 'utf8')));
  return { choice, pieces };
}

// llama.cpp's `common_utf8_is_complete` of one piece.
function utf8Complete(b) {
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

const isTag = (b, tag) => b.toString('utf8').trim() === tag;

// The blocks the pieces hold, each its thinking pieces' count and where
// its forced end had to begin by the engine's rule (-1: it ended on its
// own first), and the first place the pieces break the rule.
function replay(pieces, budget) {
  const blocks = [];
  let wrong = '';
  let state = open ? 'counting' : 'idle';
  let n = 0, remaining = budget, forceAt = -1;
  const startBlock = () => { state = 'counting'; n = 0; remaining = budget; forceAt = -1; if (remaining <= 0) state = 'forcing'; };
  if (open) startBlock();
  pieces.forEach((p, at) => {
    if (state === 'idle' || state === 'done') {
      if (isTag(p, START)) startBlock();
      return;
    }
    if (state === 'forcing') {
      if (!isTag(p, END) && !wrong) wrong = `piece ${at} should begin the forced end, and is ${JSON.stringify(p.toString('utf8'))}`;
      blocks.push({ n, forceAt: at }); state = 'done';
      return;
    }
    if (isTag(p, END)) { blocks.push({ n, forceAt: -1 }); state = 'done'; return; }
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
  if (state === 'counting' || state === 'waiting' || state === 'forcing') blocks.push({ n, forceAt: -2 });
  return { blocks, wrong };
}

const LONG = [{ role: 'user', content: 'Work out, step by step and at length, how many times the letter r appears in the words of this sentence, checking each word twice. Then answer with the number alone.' }];

// Bounded levels: each block ends where the rule says, and the turn answers.
for (const [level, budget] of [['low', 1024], ['medium', 4096]]) {
  const what = `${engine} ${level}`;
  try {
    const { choice, pieces } = await ask(LONG, { max_tokens: 3 * budget, ...budgeted(level, budget) });
    const r = replay(pieces, budget);
    if (r.wrong) fail(what, r.wrong);
    else if (r.blocks.length === 0) fail(what, 'no thinking block in the pieces (is the model thinking, and are its tags ' + START + ' ' + END + '?)');
    else ok(what, `blocks ${r.blocks.map(b => b.n).join(',')} within the rule at ${budget}`);
    if (!(choice.message.content || '').trim()) fail(what, 'no visible answer: ' + choice.finish_reason);
  } catch (e) { fail(what, e.message); }
}

// A cap the closing sequence fills: length, with an empty answer, not a failure.
try {
  const { choice } = await ask(LONG, { max_tokens: 2, ...budgeted('low', 1) });
  if (choice.finish_reason !== 'length') fail('cap-filled', 'finished ' + choice.finish_reason);
  else if ((choice.message.content || '').trim()) fail('cap-filled', 'answered: ' + choice.message.content);
  else ok('cap-filled', 'max_tokens 2 at a budget of 1 ends length, empty');
} catch (e) { fail('cap-filled', e.message); }

// Two blocks: a tool-call turn, each block within the rule on its own and
// more than the budget in all. A model that thinks once is told, not failed.
try {
  const budget = 64;
  const tools = [{ type: 'function', function: { name: 'lookup', description: 'Look a word up.', parameters: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] } } }];
  const msgs = [{ role: 'user', content: 'Think about which word to look up, look up "voice", then think again about what you found and answer.' }];
  const { pieces } = await ask(msgs, { max_tokens: 2048, tools, ...budgeted('low', budget) });
  const r = replay(pieces, budget);
  const total = r.blocks.reduce((a, b) => a + b.n, 0);
  if (r.wrong) fail('two blocks', r.wrong);
  else if (r.blocks.length < 2) console.log('skip two blocks: the model thought in', r.blocks.length, 'block(s); ask again or use a model that thinks around its calls');
  else if (total <= budget) fail('two blocks', `the blocks hold ${total}, no more than one budget`);
  else ok('two blocks', `blocks ${r.blocks.map(b => b.n).join(',')}, ${total} in all over a budget of ${budget}`);
} catch (e) { fail('two blocks', e.message); }

// llama-server, a split character: think in a multi-byte script, budgets
// tried until the threshold falls inside a character; forcing starts
// where the replayed rule says, which may be pieces past the threshold.
if (engine === 'llama-server') {
  const msgs = [{ role: 'user', content: '请用中文一步一步地仔细思考：一年有多少天？然后只用数字回答。' }];
  let found = false;
  for (let budget = 6; budget <= 60 && !found; budget++) {
    try {
      const { pieces } = await ask(msgs, { max_tokens: 512, ...budgeted('low', budget) });
      // the piece that reaches the budget, counted as the sampler counts
      let at = -1, n = 0, inside = open;
      for (let i = 0; i < pieces.length; i++) {
        if (!inside) { if (isTag(pieces[i], START)) inside = true; continue; }
        n++;
        if (n === budget) { at = i; break; }
      }
      if (at < 0 || utf8Complete(pieces[at])) continue;
      found = true;
      const r = replay(pieces, budget);
      if (r.wrong) fail('split character', `budget ${budget}: ${r.wrong}`);
      else ok('split character', `budget ${budget}: the threshold split a character, the end forced ${r.blocks[0].n - budget} piece(s) past it, as b12977's rule says`);
    } catch (e) { fail('split character', e.message); break; }
  }
  if (!found) console.log('skip split character: no budget from 6 to 60 put the threshold inside a character');
}

console.log(fails ? `${fails} failed` : 'every check held');
process.exit(fails ? 1 : 0);
