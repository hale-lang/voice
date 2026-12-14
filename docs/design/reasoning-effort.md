# Reasoning effort

Status: proposed, 2026-12-14. Design only; nothing is built. The
llama-server section is unconfirmed: llama.cpp's b12977 sources were not
read for this draft (see [llama-server](#llama-server-b12977)), and the
mapping for it is written for either answer.

Voice honours the **standard** reasoning-effort field and nothing else:
Chat Completions `reasoning_effort` and Responses `reasoning.effort`. Voice
maps the level to each engine's own control (a thinking-token budget where
the engine has one, thinking on or off where it has only that) and says
what it applied. There is no voice-specific knob: no budget field, no
per-key or per-project setting. Voice picks the budgets.

Why: an agent client on a thinking model (Qwen 4 under llama-server) can
spend 15K tokens and more drafting whole files inside its thinking before it
answers. Today only `max_tokens` caps a turn. That cap counts the thinking
too, so a capped turn often ends `length` with nothing said, which is worse
than no cap.

## What the operator decided

- **Only the standard field.** `reasoning_effort` on `/v1/chat/completions`,
  `reasoning.effort` on `/v1/responses`. Voice adds no request member of its
  own for this.
- **Voice maps it.** The level becomes a thinking budget that voice chooses,
  per engine, as it chooses sandboxing and engines. The caller never names
  a token count for thinking.

## What voice does today

Evidence at main `3cd0ca5f`.

- **Chat Completions drops it.** `chat_body` converts a Chat request into the
  standard request by copying the members it knows: messages, the output
  cap, `temperature`, `top_p`, `metadata`, `prompt_cache_key`, tools,
  `response_format`. `reasoning_effort` is not one of them, so it is lost
  without a word
  ([api/inference.hl#L2880-L2936](https://github.com/hale-lang/voice/blob/3cd0ca5f/api/inference.hl#L2880-L2936)).
  That contradicts `ChatCompletionRequest`'s own description, "Fields voice
  does not recognise are passed through to engines that accept them"
  ([spec/openapi.yaml#L5698-L5704](https://github.com/hale-lang/voice/blob/3cd0ca5f/spec/openapi.yaml#L5698-L5704)).
  `stop` and `seed` are dropped the same way. They are out of scope here,
  but the description should be corrected when this lands.
- **Responses keeps it as far as the node.** A Responses body reaches the
  node as it came, without the coordinator's members
  ([api/inference.hl#L2685](https://github.com/hale-lang/voice/blob/3cd0ca5f/api/inference.hl#L2685)).
  The node's `compat_request` turns it into the chat request that every
  managed engine and every hosted relay is sent. It honours exactly one
  value: `reasoning.effort: "none"` becomes
  `chat_template_kwargs: {"enable_thinking": false}`. `low`, `medium` and
  `high` are dropped
  ([node/compat.hl#L331-L338](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/compat.hl#L331-L338),
  tested at
  [node/tests/compat_test.hl#L870-L881](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/tests/compat_test.hl#L870-L881)).
- **Hosted relays get the `none` mapping too.** It is not gated on
  `CompatConfig.managed`, so an `openai-compatible` seat is sent
  `chat_template_kwargs`, which is a vLLM and llama.cpp member, not an OpenAI
  one. An upstream that refuses members it does not know fails that seat. No
  hosted seat is ever sent `reasoning_effort` itself.
- **The response says nothing about it.** `Response.reasoning` is always
  `null`
  ([node/engine.hl#L247](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/engine.hl#L247),
  [api/stream.hl#L598](https://github.com/hale-lang/voice/blob/3cd0ca5f/api/stream.hl#L598)).
- **Thinking tokens are counted on Responses only.** The node reads the
  engine's `completion_tokens_details.reasoning_tokens`
  ([node/compat.hl#L805-L811](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/compat.hl#L805-L811)),
  and Responses usage carries it as `output_tokens_details.reasoning_tokens`.
  Chat usage has only prompt, completion and total
  ([api/stream.hl#L533-L536](https://github.com/hale-lang/voice/blob/3cd0ca5f/api/stream.hl#L533-L536),
  [api/inference.hl#L3332](https://github.com/hale-lang/voice/blob/3cd0ca5f/api/inference.hl#L3332)).

## The standard's levels

The Open Responses schema voice vendors has `none`, `low`, `medium`, `high`
and `xhigh`. Its descriptions also mention `minimal`, which its enum omits
([spec/vendor/open-responses/openapi.json#L993-L1004](https://github.com/hale-lang/voice/blob/3cd0ca5f/spec/vendor/open-responses/openapi.json#L993-L1004)).
OpenAI's current reference lists `none`, `minimal`, `low`, `medium`, `high`,
`xhigh` and `max`, adding that "not all reasoning models support every
value"
([API reference, shared `ReasoningEffort`](https://developers.openai.com/api/reference/cli/resources/$shared)).
vLLM 0.29.0 takes the same seven; its own field description says `max` is
DeepSeek V4's
([chat_completion/protocol.py#L244-L256](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/entrypoints/openai/chat_completion/protocol.py#L244-L256)).

Voice accepts all seven, `null` and an absent field. Any other value is
`400 invalid_request_error`, with `param` set to `reasoning_effort` or
`reasoning.effort`. Voice never refuses a valid level because a model or
engine cannot honour it: the standard expects that case, and the
[reporting](#reporting) says what was applied.

## Engines

### vLLM 0.29.0 (`vllm-26.09`)

NGC 26.09 ships vLLM 0.29.0 ([runtimes/README.md](../../runtimes/README.md)).
On a chat request it does three things:

- **Effort into the template.** `reasoning_effort` is passed to the chat
  template as a kwarg. When the caller has not set `enable_thinking`, vLLM
  also injects `enable_thinking = (effort != "none")`. A template that does
  not declare these kwargs has them filtered out
  ([protocol.py#L570-L588](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/entrypoints/openai/chat_completion/protocol.py#L570-L588);
  [reasoning_outputs.md, "Automatic `enable_thinking` Activation"](https://github.com/vllm-project/vllm/blob/v0.29.0/docs/features/reasoning_outputs.md#automatic-enable_thinking-activation)).
  Templates with native levels, such as gpt-oss's harmony renderer, read the
  effort itself
  ([online_renderer.py#L248-L255](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/renderers/online_renderer.py#L248-L255)).
- **A hard per-request thinking cap.** `thinking_token_budget` is a
  per-request sampling parameter: a non-negative integer, or `-1` for
  unlimited
  ([sampling_params.py#L51-L77](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/sampling_params.py#L51-L77)).
  When the thinking reaches the budget, vLLM forces the reasoning end string
  and the model goes on to answer. The start and end strings come from the
  `--reasoning-parser` when no `--reasoning-config` is given
  ([config/reasoning.py](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/config/reasoning.py);
  [reasoning_outputs.md, "Thinking Budget Control"](https://github.com/vllm-project/vllm/blob/v0.29.0/docs/features/reasoning_outputs.md#thinking-budget-control)).
  Voice already starts vLLM with `--reasoning-parser` whenever a variant
  names one (`deepseek_v4`, `deepseek_r1`, `glm47`;
  [node/run.hl#L1696-L1700](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/run.hl#L1696-L1700)),
  so no new server flag is needed.
- **The same on Responses.** vLLM's own Responses endpoint maps
  `reasoning.effort` the same way
  ([responses/protocol.py#L325-L341](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/entrypoints/openai/responses/protocol.py#L325-L341)).
  Voice talks chat to vLLM, so this does not matter here.

### llama-server b12977

**Unconfirmed: llama.cpp's b12977 sources were not read for this draft.**
The b12977 tree does have `common/reasoning-budget.{h,cpp}`
([tree](https://github.com/ggml-org/llama.cpp/tree/b12977/common)), which
suggests a sampler-level thinking budget exists at this build. Before this
design is approved, these must be confirmed in `common/arg.cpp`,
`tools/server/server-common.cpp`, `tools/server/server-task.cpp` and
`tools/server/README.md` at
[b12977](https://github.com/ggml-org/llama.cpp/tree/b12977/tools/server):

1. Is `--reasoning-budget N` server-wide only, or does a request field (and
   which name) set a budget per request?
2. Does the server map a request's `reasoning_effort` into the template, for
   gpt-oss and for templates with an effort kwarg?
3. Is per-request `chat_template_kwargs.enable_thinking` honoured? Voice
   already depends on it for `none`.
4. When a budget runs out, does the server close the thinking and let the
   model answer, as vLLM does, or does it end the turn?

A server-wide `--reasoning-budget` is no use for levels, because one seat
serves every level. Voice would leave it at its default.

### TensorFold 0.7.5 (`tensorfold-0.7.5`)

The node starts TensorFold with `--thinking`
([node/tensorfold.hl#L59-L65](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/tensorfold.hl#L59-L65)).
Its final chunk echoes `enable_thinking` and `reasoning_effort` in a
`tensorfold` object
([node/tests/turns_test.hl#L164](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/tests/turns_test.hl#L164)),
which suggests it reads both per request. Its source, which is not in this
repository, needs checking for which levels it takes (DeepSeek V4's `max`?)
and whether it has any budget.

### Hosted (`openai-compatible`)

The provider owns the mapping. Voice sends the standard Chat member
`reasoning_effort` unchanged and nothing engine-specific: no
`chat_template_kwargs` and no budget. A provider that does not take a level
refuses or ignores it, as it would for a direct caller.

## The mapping

The api reads and validates the field on both surfaces. It carries the
field in the standard request as `reasoning.effort`, which `chat_body`
writes from Chat's `reasoning_effort`. The node maps the level to the
engine, because only the node knows which server a seat runs
(`EngineSeat.server`). The table lives in one place, beside
`compat_request`.

| Level | Managed, budget available (vLLM; llama-server if 1 holds) | Managed, on/off only | Hosted |
|---|---|---|---|
| absent / `null` | today: nothing sent, the model's default | the same | nothing sent |
| `none` | `enable_thinking: false` | `enable_thinking: false` | `reasoning_effort: "none"` |
| `minimal` | thinking on, budget 256 | on | passed as is |
| `low` | thinking on, budget 1,024 | on | passed as is |
| `medium` | thinking on, budget 4,096 | on | passed as is |
| `high`, `xhigh`, `max` | thinking on, no budget | on | passed as is |

These rules apply on top of the table:

- **Managed seats also get the effort itself.** On vLLM (and on llama-server
  if 2 holds) the level is passed as `reasoning_effort` as well. A template
  with native levels (gpt-oss: `Reasoning: low|medium|high`) then follows
  them, and the budget is the backstop. Voice sends the budget only where
  the engine can enforce it. On vLLM that means a variant that names a
  `reasoning_parser`: without a parser, vLLM has no reasoning boundary to
  cut at.
- **Budgets and `max_tokens`.** Thinking is output, so `max_output_tokens`
  (`max_tokens`, `max_completion_tokens`) still caps thinking and answer
  together, and still ends the turn `length`, as it does today. When the
  caller sets a cap, voice lowers the budget to at most half of that cap, so
  the answer always has room. Example: `max_tokens: 2000` at `medium` thinks
  at most 1,000 tokens.
- **When an engine can't honour a level**, voice does what the engine can
  and says so in its [reporting](#reporting): no 400, and no failover (the
  level is not a routing input, and a seat is not avoided for it). Examples:
  a model that does not think, or a server with on/off only. A model that
  thinks with no template switch at all may still think at `none`; usage
  shows it.
- **No recipe field for the first slice.** Sending the template kwarg and
  the budget to a model that does not think is harmless on vLLM (the kwarg
  is filtered out, and with no parser there is no budget). Whether a recipe
  should say that its model thinks is a later question for the UI's model
  sheet, not for this mapping.

## Reporting

- **`Response.reasoning`** echoes `{"effort": <as asked>, "summary": null}`
  when the request names a level, and stays `null` otherwise. This is the
  standard's own place for it, and today it is always `null`.
- **`voice.served.reasoning`** is new: what was applied on the seat that
  served, either `{"thinking": "off"}`, `{"thinking": "on"}` or
  `{"thinking": "on", "budget": 4096}`. It is absent when the request named
  no level or the seat is hosted. Like the rest of `served`, it is evidence,
  not a choice, and it is what answers "why did low still think 6K tokens".
- **Usage.** Responses already carries
  `output_tokens_details.reasoning_tokens`. Chat usage gains the standard
  `completion_tokens_details.reasoning_tokens`, from the same count, on the
  whole answer and on the last streamed chunk.

## What it needs

- **No new engine flags.** vLLM's budget rides on the `--reasoning-parser`
  voice already passes. Nothing changes in `server_args`, unless the
  llama-server check finds that a budget needs a server flag to enable it
  per request. That flag would then be fixed by voice, not by the operator.
- **api**: `chat_body` carries `reasoning_effort` across as
  `reasoning.effort`. Both surfaces validate the level. `Response.reasoning`
  is echoed in `engine.hl`, `stream.hl` and `decision.hl`, and Chat usage
  gains `completion_tokens_details`.
- **node**: the level table, and `compat_request` writing per server kind:
  `reasoning_effort`, `chat_template_kwargs.enable_thinking` and
  `thinking_token_budget` (or llama-server's equivalent) on managed seats;
  `reasoning_effort` alone on hosted seats. This also fixes today's
  `chat_template_kwargs` being sent to hosted seats. The applied setting
  goes back on the run's result for `voice.served.reasoning` (one more field
  in protocol.yaml's result).
- **Tests**:
  - api: Chat `reasoning_effort` reaches the standard request; a bad level
    is a 400 that names its param; `Response.reasoning` is echoed; Chat
    usage carries the reasoning tokens.
  - node, per server kind: each level's request; the budget halved under a
    small cap; no budget for a vLLM variant without a parser; a hosted seat
    never sent `chat_template_kwargs`.
  - A live check on a Spark: Qwen 4 at `low`, `medium` and `high` keeps
    `reasoning_tokens` at or under the budget and still answers.
- **Docs**:
  - `spec/openapi.yaml`: `ChatCompletionRequest.reasoning_effort`, with
    voice's mapping in its description; a note on `CreateResponseRequest`;
    `ChatUsage.completion_tokens_details`; `Served.reasoning`; the
    pass-through sentence corrected. Then regenerate `api/bundle` and
    `docs/api`.
  - The README: what voice honours.
  - `docs/internals.md`: the conversion and relay sections.

## Open questions

1. **Absent field.** The draft keeps today's behaviour: unbounded, the
   model's default. Should an absent field mean `medium` instead, so that
   clients that never send it are capped too? That is the opinionated
   choice, and it changes every current caller's turns.
2. **The budgets.** Are 256 / 1,024 / 4,096 / unbounded right, and should
   `high` have a ceiling (16K?) rather than none?
3. **llama-server** (the four checks above). If b12977 takes no
   per-request budget, is on/off acceptable for Qwen 4 until a llama.cpp
   bump, or is that a reason to bump first?
4. **Half the cap.** Is it the right way to keep room for the answer under
   `max_tokens`, or should the budget ignore the cap?
