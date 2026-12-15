// Hold the bundled contract to voice's local amendment of the vendored
// Open Responses schema (spec/openapi.yaml, info; docs/design/
// reasoning-effort.md): its `ReasoningEffortEnum` takes the seven levels,
// so a request's `reasoning` (`ReasoningParam`) and the response's echo of
// it (`Reasoning`) validate at `minimal` and `max` as at every other
// level, and a level outside the seven validates at neither.
//   usage: node amended.mjs <bundled.json>
import fs from 'fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const [bundlePath] = process.argv.slice(2);
const spec = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true }); addFormats(ajv); ajv.addKeyword('discriminator');
const strip = s => { const c = structuredClone(s); delete c.$schema; return c; };
const schemas = spec.components.schemas;
const at = {
  'CreateResponseRequest.reasoning (ReasoningParam)': schemas.CreateResponseRequest.allOf[0].properties.reasoning,
  'Response.reasoning (Reasoning)': schemas.Response.allOf[0].properties.reasoning,
};
const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
let fails = 0;
for (const [where, schema] of Object.entries(at)) {
  if (!schema) { fails++; console.log('FAIL', where, 'not in the contract'); continue; }
  const valid = ajv.compile(strip(schema));
  for (const effort of LEVELS) {
    if (!valid({ effort, summary: null })) { fails++; console.log('FAIL', where, effort, JSON.stringify(valid.errors.slice(0, 2))); }
  }
  for (const effort of ['extreme', 'LOW', 3]) {
    if (valid({ effort, summary: null })) { fails++; console.log('FAIL', where, 'took', JSON.stringify(effort)); }
  }
  if (!valid(null)) { fails++; console.log('FAIL', where, 'null'); }
}
console.log(fails ? `${fails} failed` : 'the amended ReasoningEffortEnum holds on the request and the response');
process.exit(fails ? 1 : 0);
