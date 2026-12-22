// Hold every curated file in a directory to the contract: each a recipe
// (`RecipeCreate`) or a runtime (`RuntimeCreate`), spec/openapi.yaml,
// bundled. Its schema, no field the schema does not name, its id the file's
// name, a recipe's variants' ids distinct, each variant's suppressed
// tokens' ids distinct and their pieces at most 64 bytes as UTF-8 (which
// the schema's `uniqueItems` and `maxLength` cannot say, and the api
// refuses), each such id whole as its text in the file says it (JSON.parse
// rounds 248044.00000000001 to 248044 and 1e-400 to 0 before the schema
// sees them; the api reads the text, `whole_number` in api/recipes.hl), a
// variant's shape's numbers whole as their text says, every count a recipe
// holds (its lengths, sizes and parameter counts, files' bytes, ranks) whole
// as its text says (api/recipes.hl `number_of`), its `parallel` at
// most its `streams` (a limit across two fields the schema cannot say), a
// variant that names dsv41-assets saying its shape (at most 16 in
// parallel, a pool of 256 to its parallel times the context it serves),
// listing its config.json and tokenizer.json and naming an engram set
// (limits on other fields' values), and no trained recipe (voice ships
// none). With --refused, every file must be refused instead: the fixtures
// in recipes/refused and runtimes/refused say what curation keeps out.
//
//   usage: node curated.mjs <bundled-contract.json> <RecipeCreate|RuntimeCreate> <dir> [--refused]
import fs from 'fs';
import path from 'path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const [contractPath, schemaName, dir, mode] = process.argv.slice(2);
const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
const schema = contract.components.schemas[schemaName];
if (!schema) { console.log(`no schema ${schemaName} in the contract`); process.exit(2); }
const ajv = new Ajv2020({ strict: false, allErrors: true }); addFormats(ajv);
const valid = ajv.compile(schema);
// its fields, its parts' among them (`RecipeCreate` is `RecipeFields` and
// a trained recipe's)
const fieldsOf = (s) => [...Object.keys(s.properties || {}), ...(s.allOf || []).flatMap(fieldsOf)];
const fields = fieldsOf(schema);
// what voice never ships: a trained recipe (its adapter is held by the
// node that trained it alone), nor a variant's adapter, which voice derives
const TRAINED = ['origin', 'base', 'adapter', 'trained'];

// A token id's text (`RecipeVariant.suppressed_tokens[].id`), as the api
// reads it (api/recipes.hl `whole_number`): its value when that is a whole
// number 0 to 2147483647, however the number is spelled (248044, 248044.0,
// 2.48044e5); -1 when it is not (a fraction, however small, a negative,
// out of range).
const TOKEN_ID_MAX = 2147483647;
function wholeNumber(text, max = TOKEN_ID_MAX) {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m) return -1;
  const digits = m[2] + (m[3] || '');
  const point = m[2].length;
  const first = digits.search(/[1-9]/);
  if (first < 0) return 0;
  if (m[1]) return -1;
  let last = digits.length - 1;
  while (digits[last] === '0') last--;
  const exp = m[4] ? Number(m[4]) : 0;
  // the power of ten of the last nonzero digit: below 0, a fraction
  const scale = point - 1 - last + exp;
  const significant = last - first + 1;
  if (scale < 0 || significant + scale > 18) return -1;
  const n = Number(digits.slice(first, last + 1) + '0'.repeat(scale));
  return n > max ? -1 : n;
}

// The counts a recipe holds, wherever they are (the recipe's, a variant's,
// its training's, a file's, a manifest's, a prepared input's), as the api
// reads them (api/recipes.hl `number_of`): whole, however spelled, to
// eighteen digits
const COUNTS = ['context_length', 'kv_bytes_per_token', 'parameters', 'active_parameters', 'memory_bytes', 'max_seq_len', 'bytes', 'rank'];
const COUNT_MAX = 999999999999999999;
function countProblems(node, sources, at, out) {
  if (Array.isArray(node)) { node.forEach((x, i) => countProblems(x, sources, `${at}[${i}]`, out)); return; }
  if (!node || typeof node !== 'object') return;
  const texts = sources.get(node) || {};
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'number' && COUNTS.includes(k) && (texts[k] === undefined || wholeNumber(texts[k], COUNT_MAX) < 0)) {
      out.push(`${at}.${k} ${texts[k]} is no whole number of at most eighteen digits`);
    }
    countProblems(v, sources, `${at}.${k}`, out);
  }
}

// A file's JSON, and the text each number in it was written as, by the
// object that holds it and its key (the reviver's `context.source`, Node 22)
function parsed(text) {
  const sources = new WeakMap();
  const value = JSON.parse(text, function (key, v, context) {
    if (typeof v === 'number' && context && typeof context.source === 'string') {
      const held = sources.get(this) || {};
      held[key] = context.source;
      sources.set(this, held);
    }
    return v;
  });
  return { value, sources };
}

function problems(file) {
  let r, sources;
  try { ({ value: r, sources } = parsed(fs.readFileSync(path.join(dir, file), 'utf8'))); } catch (e) { return [e.message]; }
  if (!valid(r)) return valid.errors.map(e => `${e.instancePath || '/'} ${e.message}`);
  const out = [];
  for (const k of Object.keys(r)) if (!fields.includes(k)) out.push(`it has no field ${k}`);
  if (r.id + '.json' !== file) out.push(`its id is ${r.id}, its file ${file}`);
  if (schemaName === 'RecipeCreate') countProblems(r, sources, '', out);
  if (r.variants) {
    const ids = r.variants.map(v => v.id);
    if (new Set(ids).size !== ids.length) out.push('two variants share an id');
    if (r.variants.some(v => v && v.adapter)) out.push("a variant's adapter is a trained recipe's, which voice derives");
    for (const v of r.variants) {
      const tokens = (v && v.suppressed_tokens) || [];
      const tids = tokens.map(t => t.id);
      if (new Set(tids).size !== tids.length) out.push(`variant ${v.id} suppresses a token id twice`);
      for (const t of tokens) {
        const text = (sources.get(t) || {}).id;
        if (text === undefined) out.push(`variant ${v.id} suppresses a token whose id's text cannot be read`);
        else if (wholeNumber(text) < 0) out.push(`variant ${v.id} suppresses token ${text}, which is no whole number 0 to ${TOKEN_ID_MAX}`);
        if (Buffer.byteLength(t.piece, 'utf8') > 64) out.push(`variant ${v.id} suppresses token ${t.id}, its piece over 64 bytes as UTF-8`);
      }
      // its shape as the api reads it (api/recipes.hl `shape_body`)
      const shape = v && v.shape;
      if (shape) {
        const texts = sources.get(shape) || {};
        const read = {};
        for (const [k, max] of [['window', 134217728], ['streams', 32], ['parallel', 32]]) {
          read[k] = texts[k] === undefined ? -1 : wholeNumber(texts[k], max);
          if (read[k] < 1) out.push(`variant ${v.id}'s shape.${k} ${texts[k]} is no whole number 1 to ${max}`);
        }
        if (read.parallel > read.streams) out.push(`variant ${v.id}'s shape.parallel ${read.parallel} is more than its streams ${read.streams}`);
      }
      // upstream TensorFold's inputs (`dsv41-assets`, api/recipes.hl): its
      // variant says its shape, at most 16 slots (its `parallel`)
      if (v && v.prepare === 'dsv41-assets') {
        if (!shape) out.push(`variant ${v.id} names dsv41-assets and says no shape`);
        else {
          if (shape.parallel > 16) out.push(`variant ${v.id}'s shape.parallel ${shape.parallel} is more than upstream TensorFold's 16 slots`);
          // its pool (TF_DSV41_POOL_TOKENS): 256 to its slots times the
          // context each is served (lib/work served_context)
          const served = r.context_length > 0 && r.context_length < shape.window ? r.context_length : shape.window;
          if (shape.window < 256) out.push(`variant ${v.id}'s shape.window ${shape.window} is under upstream TensorFold's 256`);
          if (shape.window > shape.parallel * served) out.push(`variant ${v.id}'s shape.window ${shape.window} is more than its parallel times the context it serves (${shape.parallel * served})`);
        }
        // what its step reads: the model's config and tokenizer, the release's Engram shards
        const paths = (v.files || []).map(f => f.path);
        for (const need of ['config.json', 'tokenizer.json']) if (!paths.includes(need)) out.push(`variant ${v.id} names dsv41-assets and lists no ${need}`);
        if (!(v.file_sets || []).some(s => s.name === 'engram')) out.push(`variant ${v.id} names dsv41-assets and names no engram set`);
      }
    }
  }
  if (schemaName === 'RecipeCreate' && TRAINED.some(k => k in r)) out.push('voice ships no trained recipe');
  return out;
}

const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort() : [];
let failed = 0;
for (const f of files) {
  const p = problems(f);
  if (mode === '--refused') {
    if (p.length === 0) { failed++; console.log(`FAIL ${f}: a file curation keeps out was taken`); }
    else console.log(`ok   ${f} refused: ${p[0]}`);
  } else if (p.length > 0) { failed++; console.log(`FAIL ${f}: ${p.join('; ')}`); }
  else console.log(`ok   ${f}`);
}
console.log(`${files.length} file(s), ${failed} failure(s)`);
process.exit(failed ? 1 : 0);
