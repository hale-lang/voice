// reasoning-live.mjs over canned replies, so the live acceptance cannot
// pass without evidence: a reply with no token trace is inconclusive, a
// thinking block that never ends fails, a trace that keeps the pinned
// rule passes, and every request asks for a token trace llama-server
// gives (a positive `top_logprobs`).
//   usage: node reasoning-live.test.mjs
import { run, request } from './reasoning-live.mjs';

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
  if (body.messages[0].content.startsWith('请')) {
    // the threshold inside 思 (e6 80 9d): forced after the next whole piece
    return reply([S, ...words(budget - 1), piece('e680'), piece('9d'), t('c'), E, t('365')], '365');
  }
  return reply([S, ...words(budget), E, t('3')], '3');
}

// A seat that answers but sends no trace (top_logprobs 0 on b12977).
const untraced = body => body.max_tokens === 2 ? reply(null, '', 'length') : reply(null, '3');

// A seat whose thinking never ends within its reply.
const open = body => body.max_tokens === 2 ? reply([S, t('Hm')], '', 'length') : reply([S, ...words(10)], '', 'length');

let fails = 0;
async function expect(what, engine, ask, verdict) {
  const lines = [];
  const bodies = [];
  const got = await run({ engine, model: 'm', ask: async b => { bodies.push(b); return ask(b); }, log: l => lines.push(l) });
  const asked = bodies.every(b => b.logprobs === true && b.top_logprobs > 0);
  if (got !== verdict || !asked) {
    fails++;
    console.log(`FAIL ${what}: ${got}, wanted ${verdict}${asked ? '' : ' (a request asked no token trace)'}\n  ${lines.join('\n  ')}`);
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
// a character split in the answer, after a short block's natural end, is
// no case of the rule: the sweep finds none, inconclusive, never a pass
const answerSplit = b => b.messages[0].content.startsWith('请')
  ? reply([S, t('x'), E, t('aaa'), piece('e680'), piece('9d')], 'aaa思')
  : good(b);
await expect('a split character in the answer, not the thinking', 'llama-server', answerSplit, 'inconclusive');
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
