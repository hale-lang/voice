// reasoning-live.mjs over canned replies, so the live acceptance cannot
// pass without evidence: a reply with no token trace is inconclusive, a
// thinking block that never ends fails, a trace that keeps the pinned
// rule passes, and every request asks for a token trace llama-server
// gives (a positive `top_logprobs`). llama-server's entries as b12977
// sends a character split across tokens, merged into one, are judged
// exactly only where their boundaries cannot change the verdict: else
// inconclusive, and a failure only for an overrun on any reading.
//   usage: node reasoning-live.test.mjs
import { run, request, trace, budgeted } from './reasoning-live.mjs';

const piece = text => ({ token: Buffer.from(text, 'hex').toString('latin1'), bytes: [...Buffer.from(text, 'hex')] });
const t = text => piece(Buffer.from(text, 'utf8').toString('hex'));
const words = n => Array.from({ length: n }, (_, i) => t(`w${i}`));
const reply = (pieces, content, finish = 'stop') => ({
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finish, ...(pieces ? { logprobs: { content: pieces } } : {}) }],
});
const S = t('<think>'), E = t('</think>');

// A seat that keeps the rule: each block ends at its budget, then answers.
function good(body) {
  const budget = body.reasoning_budget_tokens ?? body.thinking_token_budget;
  if (body.max_tokens === 2) return reply([S, t('Hm')], '', 'length');
  if (body.tools) return reply([S, ...words(budget), E, t('call'), S, ...words(budget), E, t('done')], 'done');
  return reply([S, ...words(budget), E, t('3')], '3');
}

// A seat that answers but sends no trace (top_logprobs 0 on b12977).
const untraced = body => body.max_tokens === 2 ? reply(null, '', 'length') : reply(null, '3');

// A seat whose thinking never ends within its reply.
const open = body => body.max_tokens === 2 ? reply([S, t('Hm')], '', 'length') : reply([S, ...words(10)], '', 'length');

let fails = 0;
async function expect(what, engine, ask, verdict, said = '') {
  const lines = [];
  const bodies = [];
  const got = await run({ engine, model: 'm', ask: async b => { bodies.push(b); return ask(b); }, log: l => lines.push(l) });
  const asked = bodies.every(b => b.logprobs === true && b.top_logprobs > 0);
  // every llama-server request pins the budget message empty, so the forced
  // closing sequence is the end tag alone, whatever the server's default
  const pinned = engine !== 'llama-server' || bodies.every(b => b.reasoning_budget_message === '');
  const told = !said || lines.some(l => l.includes(said));
  if (got !== verdict || !asked || !pinned || !told) {
    fails++;
    console.log(`FAIL ${what}: ${got}, wanted ${verdict}${asked ? '' : ' (a request asked no token trace)'}${pinned ? '' : ' (a llama-server request left reasoning_budget_message to the server)'}${told ? '' : ` (nothing said "${said}")`}\n  ${lines.join('\n  ')}`);
  } else {
    console.log(`ok   ${what}: ${got}`);
  }
}

if (request('m', [], {}).top_logprobs <= 0) { fails++; console.log('FAIL the request asks no token trace'); }
await expect('llama-server, no token trace', 'llama-server', untraced, 'inconclusive');
await expect('vLLM, no token trace', 'vllm', untraced, 'inconclusive');
await expect('llama-server, a block that never ends', 'llama-server', open, 'fail');
await expect('vLLM, a block that never ends', 'vllm', open, 'fail');
await expect('llama-server, a trace that keeps the rule', 'llama-server', good, 'pass');
await expect('vLLM, a trace that keeps the rule', 'vllm', good, 'pass');
// one block where two are required: inconclusive, not a pass
await expect('one block for the two-block case', 'vllm', b => b.tools ? reply([S, ...words(5), E, t('x')], 'x') : good(b), 'inconclusive');
// a block one piece past its budget fails
await expect('a block past its budget', 'vllm', b => b.max_tokens === 2 || b.tools ? good(b) : reply([S, ...words(b.thinking_token_budget + 1), E, t('3')], '3'), 'fail');
// llama-server b12977's entry for a character split across tokens: the
// tokens since its last send as one entry (思, e6 80 9d), its `id` and its
// own `top_logprobs` the last token's alone (9d)
const mergedEntry = { id: 7, token: '思', bytes: [0xe6, 0x80, 0x9d], logprob: -0.1, top_logprobs: [{ id: 7, token: '', bytes: [0x9d], logprob: -0.1 }] };
const [m] = trace(reply([mergedEntry], ''));
const [plain] = trace(reply([{ ...mergedEntry, top_logprobs: [{ id: 9, token: 'x', bytes: [0x78] }] }], ''));
if (!m || m.atLeast !== 2 || m.length !== 3 || plain.atLeast !== 1) { fails++; console.log('FAIL a merged entry is known for two tokens by its own top_logprobs, and only so'); }
else console.log('ok   a merged entry is known for two tokens by its own top_logprobs, and only so');
// a block of 1,024 tokens, two of them one entry: 1,023 entries, the rule
// kept, but where the end was due hangs on its boundaries: inconclusive
const mergedKept = b => b.max_tokens === 2 || b.tools ? good(b)
  : reply([S, ...words(b.reasoning_budget_tokens - 2), mergedEntry, E, t('3')], '3');
await expect('llama-server, a merged entry in a block that kept the rule', 'llama-server', mergedKept, 'inconclusive', 'boundaries decide');
// entries alone past the budget: a failure, however the tokens merged
const mergedOver = b => b.max_tokens === 2 || b.tools ? good(b)
  : reply([S, ...words(b.reasoning_budget_tokens), mergedEntry, E, t('3')], '3');
await expect('llama-server, entries past the budget with a merged one', 'llama-server', mergedOver, 'fail');
// a merged entry first, then 1,023 ASCII entries at 1,024: at least 1,025
// tokens, a provable overrun, however many tokens the entry stood for
const mergedFirst = b => b.max_tokens === 2 || b.tools ? good(b)
  : reply([S, mergedEntry, ...words(b.reasoning_budget_tokens - 1), E, t('3')], '3');
await expect('llama-server, a merged entry then 1,023 entries at 1,024', 'llama-server', mergedFirst, 'fail', 'should begin the forced end');
// the rule breaks only if the merged entry stood for three tokens, not the
// two it proves (1,020 + 2 + 2 keeps it; 1,020 + 3 + 2 does not):
// inconclusive, never a failure
const mergedAmbiguous = b => b.max_tokens === 2 || b.tools ? good(b)
  : reply([S, ...words(b.reasoning_budget_tokens - 4), mergedEntry, ...words(2), E, t('3')], '3');
await expect('llama-server, an overrun only at a merged entry\'s most tokens', 'llama-server', mergedAmbiguous, 'inconclusive', 'boundaries decide');
// the reviewer's: 1,023 ASCII, 思 split e6 80|9d in one entry whose sampled
// token is not among its top_logprobs, one ASCII, the end, at 1,024: a
// conforming server (the split leaves the sampler waiting for a whole
// token), whose boundaries the trace hides: inconclusive, never a failure
const hidden = { ...mergedEntry, top_logprobs: [{ id: 9, token: 'x', bytes: [0x78], logprob: -0.5 }] };
const reviewers = b => b.max_tokens === 2 || b.tools ? good(b)
  : reply([S, ...words(b.reasoning_budget_tokens - 1), hidden, t('a'), E, t('3')], '3');
await expect('llama-server, a split character merged unrecognised at the budget', 'llama-server', reviewers, 'inconclusive', 'boundaries decide');
// a block of other bytes that could not reach the budget on any reading
const short = b => b.max_tokens === 2 || b.tools ? good(b)
  : reply([S, hidden, ...words(10), E, t('3')], '3');
await expect('llama-server, a non-ASCII block short of its budget on any reading', 'llama-server', short, 'pass');
// 思 whose own top_logprobs show the sampled piece as its very bytes: one
// whole token, so at 1,024 (1,023 ASCII, 思) the next had to be the end
const whole = { ...mergedEntry, top_logprobs: [{ id: 7, token: '思', bytes: [0xe6, 0x80, 0x9d], logprob: -0.1 }] };
const [w] = trace(reply([whole], ''));
if (!w || !w.single || w.atLeast !== 1) { fails++; console.log('FAIL an entry its own sampled piece spells whole is one whole token'); }
else console.log('ok   an entry its own sampled piece spells whole is one whole token');
const wholeOver = b => b.max_tokens === 2 || b.tools ? good(b)
  : reply([S, ...words(b.reasoning_budget_tokens - 1), whole, t('a'), E, t('3')], '3');
await expect('llama-server, a whole 思 at the budget, then another token', 'llama-server', wholeOver, 'fail', 'should begin the forced end');
// what the trace shows outright comes before any ambiguity: a block left
// open, though its entries hide boundaries
const openHidden = b => b.max_tokens === 2 || b.tools ? good(b)
  : reply([S, ...words(b.reasoning_budget_tokens - 1), hidden, ...words(5)], '', 'length');
await expect('llama-server, an ambiguous block left open', 'llama-server', openHidden, 'fail', 'never ended');
// no visible answer though the cap left room, after an ambiguous block
const silent = b => b.max_tokens === 2 || b.tools ? good(b)
  : reply([S, ...words(b.reasoning_budget_tokens - 1), hidden, t('a'), E], '', 'stop');
await expect('llama-server, no answer after an ambiguous block, the cap not reached', 'llama-server', silent, 'fail', 'left room for one');
// no visible answer because the cap ran out: not proven either way
const capped = b => b.max_tokens === 2 || b.tools ? good(b)
  : reply([S, ...words(10), E, ...words(5)], '', 'length');
await expect('llama-server, the cap ran out before an answer', 'llama-server', capped, 'inconclusive', 'ran out');
// two blocks, the second left open among hidden boundaries: a failure
const twoOpen = b => b.tools ? reply([S, ...words(40), E, t('call'), S, ...words(60), hidden, ...words(5)], '', 'length') : good(b);
await expect('llama-server, two blocks, the second left open', 'llama-server', twoOpen, 'fail', 'never ended');
// a server whose own budget message is forced before the end tag when a
// request leaves it unpinned: the validator pins it empty, so the server
// forces the end tag alone and the trace keeps the rule
const withMessage = b => {
  const message = b.reasoning_budget_message === undefined ? [t(' Budget spent.')] : [];
  if (b.max_tokens === 2 || b.tools) return good(b);
  return reply([S, ...words(b.reasoning_budget_tokens), ...message, E, t('3')], '3');
};
await expect('llama-server, a server budget message, pinned empty by the request', 'llama-server', withMessage, 'pass');
if (budgeted('llama-server', 'low', 1024).reasoning_budget_message !== '' || 'reasoning_budget_message' in budgeted('vllm', 'low', 1024)) {
  fails++; console.log('FAIL the budget message is pinned empty on llama-server alone');
} else console.log('ok   the budget message is pinned empty on llama-server alone');
// a split character is not checked live on llama-server, and it says so
await expect('llama-server says the split character is not observable', 'llama-server', good, 'pass', "split character: not observable through llama-server's API; covered by the node replay of the pinned rule");
// two blocks that hold no more than one budget between them cannot tell a
// budget per block from a shared one: inconclusive, not a failure
const twoShort = b => b.tools ? reply([S, ...words(2), E, t('call'), S, ...words(3), E, t('done')], 'done') : good(b);
for (const engine of ['llama-server', 'vllm']) {
  await expect(`${engine}, two short blocks`, engine, twoShort, 'inconclusive');
}
// two blocks that do tell: over one shared budget in all, each under its
// own, a pass; one over its own budget, a failure
const perBlock = b => b.tools ? reply([S, ...words(40), E, t('call'), S, ...words(40), E, t('done')], 'done') : good(b);
const overOwn = b => b.tools ? reply([S, ...words(65), E, t('call'), S, ...words(10), E, t('done')], 'done') : good(b);
for (const engine of ['llama-server', 'vllm']) {
  await expect(`${engine}, two blocks over one shared budget, each under its own`, engine, perBlock, 'pass');
  await expect(`${engine}, a block over its own budget`, engine, overOwn, 'fail');
}
console.log(fails ? `${fails} failed` : 'reasoning-live.mjs holds on canned replies');
process.exit(fails ? 1 : 0);
