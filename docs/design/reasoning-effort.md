# Reasoning effort

Status: built, 2026-12-14. Proposed and decided with the operator the
same day ([#326](https://github.com/hale-lang/voice/pull/326)), and built
in the follow-up PR (`api/reasoning-effort`). The live acceptance runs on
a Spark are still to be made: [Running the acceptance](#running-the-acceptance).

Voice honours the **standard** reasoning-effort field and nothing else:
Chat Completions `reasoning_effort` and Responses `reasoning.effort`. Voice
maps the level to each engine's own control: a thinking-token budget where
the engine has one, its off switch where it has only that. It then says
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
- **Voice maps it.** The level becomes a thinking budget that voice
  chooses, per engine, as it chooses sandboxing and engines. Callers never
  name a token count for thinking, and operators never set one.
- **An absent field is today's behaviour.** No budget, and the model thinks
  as it does by default. Nothing changes silently; a caller opts in by
  naming a level.
- **Budgets.** `minimal` 256, `low` 1,024, `medium` 4,096 tokens. These are
  voice's starting defaults. Voice tunes them from measured runs and ships
  any change as a release, never as a caller or operator setting.
- **`high`, `xhigh` and `max` get no budget from voice.** Their only
  ceiling is the caller's own `max_tokens`. When the caller sets
  `max_tokens`, a budgeted level's budget is at most half of it (see
  [The mapping](#the-mapping)).

Settled in review of #326 the same day:

- **The budget is per thinking block, on every engine.** Both llama-server
  and vLLM start the count again at each thinking block. So each block is
  ended where the pinned engine's forcing rule ends it, the whole turn is
  held to the caller's `max_tokens`, and voice makes no promise about a
  turn's total thinking or about room left for the answer. The doc names
  each engine's rule; the implementation's tests against the pinned engines
  decide its exact edges.
- **The half cap stays, as a sizing rule only.** Under a caller's
  `max_tokens`, the budget is at most half of it. It promises nothing about
  the answer: the forced closing sequence is output too, so a small cap can
  still end `length` with no visible answer.
- **gpt-oss on vLLM.** A level that Harmony refuses is mapped to the
  nearest one it takes: `none` and `minimal` become `low`, and `xhigh` and
  `max` become `high`. gpt-oss cannot stop thinking.
- **Reporting.** `voice.served.reasoning` says what voice sent, never what
  state the engine was in: the level asked, the level applied, whether
  voice sent the off switch (`thinking: "off"`) or no switch
  (`thinking: "default"`), and the budget it sent. A budget does not turn
  thinking on: on llama-server, thinking follows the model's default.
- **The Responses enum is widened** in the one vendored `ReasoningEffortEnum`,
  as a recorded local amendment. Both the request and the response
  reference that enum, and `allOf` cannot widen it.
- **A provider's refusal of a level is the caller's error,** never a
  failover.
- **The acceptance test counts the thinking span's tokens.** It never
  compares the reported `reasoning_tokens`, and it has a two-block fixture
  on both engines.

## What voice does today

Evidence at main `3cd0ca5f`. The first two findings are bugs, which the
implementation fixes.

- **Bug: Chat Completions drops the field.** `chat_body` converts a Chat
  request into the standard request by copying the members it knows:
  messages, the output cap, `temperature`, `top_p`, `metadata`,
  `prompt_cache_key`, tools, `response_format`. `reasoning_effort` is not
  one of them, so it is lost without a word
  ([api/inference.hl#L2880-L2936](https://github.com/hale-lang/voice/blob/3cd0ca5f/api/inference.hl#L2880-L2936)).
  That contradicts `ChatCompletionRequest`'s own description, "Fields voice
  does not recognise are passed through to engines that accept them"
  ([spec/openapi.yaml#L5698-L5704](https://github.com/hale-lang/voice/blob/3cd0ca5f/spec/openapi.yaml#L5698-L5704)).
  `stop` and `seed` are dropped the same way. They are out of scope here,
  but the description is corrected with this change.
- **Bug: hosted seats are sent `enable_thinking:false`.** A Responses body
  reaches the node as it came
  ([api/inference.hl#L2685](https://github.com/hale-lang/voice/blob/3cd0ca5f/api/inference.hl#L2685)).
  The node's `compat_request` turns it into the chat request that every
  managed engine and every hosted relay is sent, and it honours one value:
  `reasoning.effort: "none"` becomes
  `chat_template_kwargs: {"enable_thinking": false}`
  ([node/compat.hl#L331-L338](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/compat.hl#L331-L338),
  tested at
  [node/tests/compat_test.hl#L870-L881](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/tests/compat_test.hl#L870-L881)).
  This is not gated on `CompatConfig.managed`, so an `openai-compatible`
  seat is also sent `chat_template_kwargs`. That member belongs to vLLM and
  llama.cpp, not to OpenAI's API, and an upstream that refuses members it
  does not know fails the seat. `low`, `medium` and `high` are dropped, and
  no seat is ever sent `reasoning_effort` itself.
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

**The published Responses schema.** `CreateResponseRequest` and `Response`
take `reasoning` from the vendored schema through `allOf`. Both the
request's `ReasoningParam` and the response's `Reasoning` refer to the one
vendored `ReasoningEffortEnum`
([openapi.json#L993-L1004](https://github.com/hale-lang/voice/blob/3cd0ca5f/spec/vendor/open-responses/openapi.json#L993-L1004),
referred to at L1021 and L2327), and it lacks `minimal` and `max`. `allOf`
intersects schemas, so no branch in `spec/openapi.yaml` can widen that
enum. The implementation PR therefore amends `ReasoningEffortEnum` in the
vendored copy itself to the seven levels: one local amendment, recorded
where the vendored file is described and kept until Open Responses carries
the levels upstream. Spec validation checks
`{"effort": "minimal", "summary": null}` and the same object with `max`
against both `ReasoningParam` and `Reasoning`, so the echoed response is
checked as well as the request.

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
  Templates with native levels read the effort itself. gpt-oss's Harmony
  renderer is one. It refuses `none`
  ([online_renderer.py#L248-L255](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/renderers/online_renderer.py#L248-L255))
  and every level other than `low`, `medium` and `high`
  ([harmony_utils.py#L67-L71](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/entrypoints/openai/parser/harmony_utils.py#L67-L71),
  [#L123-L132](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/entrypoints/openai/parser/harmony_utils.py#L123-L132)).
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
- **The budget is per thinking block.** The tracker restores the full
  countdown after each end marker. In review, a budget of 4 over two blocks
  of 3 tokens allowed all 6
  ([thinking_budget_state.py#L258-L272](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/v1/sample/thinking_budget_state.py#L258-L272)).
  The GPU path likewise counts from the most recent start marker
  ([gpu/sample/thinking_budget.py#L291-L309](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/v1/worker/gpu/sample/thinking_budget.py#L291-L309)).
- **The same on Responses.** vLLM's own Responses endpoint maps
  `reasoning.effort` the same way
  ([responses/protocol.py#L325-L341](https://github.com/vllm-project/vllm/blob/v0.29.0/vllm/entrypoints/openai/responses/protocol.py#L325-L341)).
  Voice talks chat to vLLM, so this does not matter here.

### llama-server b12977

Read in `tools/server/server-common.cpp` at
[b12977](https://github.com/ggml-org/llama.cpp/blob/b12977/tools/server/server-common.cpp).
A chat request has three per-request controls:

- **`chat_template_kwargs.enable_thinking`** is read per request and
  overrides the server's default. A string value is refused
  ([#L1636-L1651](https://github.com/ggml-org/llama.cpp/blob/b12977/tools/server/server-common.cpp#L1636-L1651)).
- **`reasoning_effort`**, the OpenAI field. `none` or `off` turns thinking
  off. The level is also handed to the template, but only if the template's
  capabilities list it (`reasoning_effort_levels`); otherwise it is removed.
  Any other level is handed to the template as `reasoning_effort`, unless
  the template's capabilities reject it (`reasoning_effort_rejected`). A
  rejected level throws `invalid_argument`, which the server answers 400,
  "not supported by the chat template"
  ([#L1653-L1672](https://github.com/ggml-org/llama.cpp/blob/b12977/tools/server/server-common.cpp#L1653-L1672)).
- **`reasoning_budget_tokens`** (alias `thinking_budget_tokens`) is a real
  per-request budget. `-1` or absent means the server's
  `--reasoning-budget`, which voice does not set. The budget is passed to
  sampling together with the template's thinking start and end tags, plus
  the per-request `reasoning_budget_message` and `reasoning_control`. It is
  armed only when the template has thinking end tags; with none, a budget is
  ignored
  ([#L1683-L1696](https://github.com/ggml-org/llama.cpp/blob/b12977/tools/server/server-common.cpp#L1683-L1696)).

**When a budget is spent:** the sampler lives in `common/reasoning-budget.cpp`,
which was not read. What the server shows is
`common_sampler_reasoning_budget_force`, which a `reasoning_control` request
uses to end a live slot's thinking early
([server-context.cpp#L3108-L3118](https://github.com/ggml-org/llama.cpp/blob/b12977/tools/server/server-context.cpp#L3108-L3118)).
Together with the end tags and the message, that points to the same
behaviour as vLLM's: the sampler forces the end tag, after the budget
message when one is given, and the model goes on to answer. The
implementation confirms this with a test on a seat (Qwen 4 at `low`) before
it lands.

**The budget is per thinking block.** The sampler starts its count again at
each new thinking start tag
([common/reasoning-budget.cpp#L151-L165](https://github.com/ggml-org/llama.cpp/blob/b12977/common/reasoning-budget.cpp#L151-L165);
llama.cpp's own test,
[tests/test-reasoning-budget.cpp#L454-L474](https://github.com/ggml-org/llama.cpp/blob/b12977/tests/test-reasoning-budget.cpp#L454-L474),
found in review). This is the same as on vLLM. A turn that thinks twice,
for example around a tool call, can therefore think twice the budget.

**A block ends by the pinned sampler's forcing rule, not exactly at the
budget.** When the budget runs out partway through a UTF-8 character, the
sampler does not force the end tag until its own UTF-8 check passes. That
can be a token or more past the threshold
([common/reasoning-budget.cpp#L108-L132](https://github.com/ggml-org/llama.cpp/blob/b12977/common/reasoning-budget.cpp#L108-L132),
found in review). The doc does not restate that rule byte by byte. Voice's
guarantee on llama-server is the rule b12977 implements, and the acceptance
test checks it against the token pieces the seat emits.

**A budget does not turn thinking on.** The server sets `enable_thinking`
from its default and any explicit switch, and renders the prompt, before it
reads the budget. It then ignores the budget if the rendered template has
no thinking end tag
([server-common.cpp#L1625-L1697](https://github.com/ggml-org/llama.cpp/blob/b12977/tools/server/server-common.cpp#L1625-L1697)).
So at a budgeted level, thinking on llama-server follows the model's
default, and the budget bounds it only when the model thinks.

**Reported thinking tokens are an estimate.** b12977's usage has only the
total completion tokens, so voice estimates the thinking share from the
text's length
([node/compat.hl#L1186-L1197](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/compat.hl#L1186-L1197)).
That figure cannot show whether a budget held.

### TensorFold 0.7.5 (`tensorfold-0.7.5`)

The node starts TensorFold with `--thinking`
([node/tensorfold.hl#L59-L65](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/tensorfold.hl#L59-L65)).
Its final chunk echoes `enable_thinking` and `reasoning_effort` in a
`tensorfold` object
([node/tests/turns_test.hl#L164](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/tests/turns_test.hl#L164)),
which suggests it reads both per request. Its source is not in this
repository. Until the implementation reads it, TensorFold is treated as
having only an off switch, with no budget: `none` sends
`enable_thinking: false`, and every other level sends nothing, leaving
TensorFold at its `--thinking` default.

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

| Level | vLLM | llama-server | TensorFold | Hosted |
|---|---|---|---|---|
| absent / `null` | nothing sent (today) | nothing sent | nothing sent | nothing sent |
| `none` | `chat_template_kwargs.enable_thinking: false` (gpt-oss: `low`) | `reasoning_effort: "none"` | `enable_thinking: false` | `reasoning_effort: "none"` |
| `minimal` | `reasoning_effort` + `thinking_token_budget: 256` (gpt-oss: `low`) | `reasoning_budget_tokens: 256` | nothing sent | passed as is |
| `low` | as `minimal`, budget 1,024 | `reasoning_budget_tokens: 1024` | nothing sent | passed as is |
| `medium` | as `minimal`, budget 4,096 | `reasoning_budget_tokens: 4096` | nothing sent | passed as is |
| `high`, `xhigh`, `max` | `reasoning_effort` alone (gpt-oss: `high`) | nothing sent | nothing sent | passed as is |

These rules apply on top of the table:

- **vLLM: `none` stays a template kwarg.** Sent as
  `reasoning_effort: "none"`, it would be refused by gpt-oss's Harmony
  renderer. Other levels go as `reasoning_effort`, so a template with native
  levels follows them, and the budget is the backstop. The budget is sent
  only for a variant that names a `reasoning_parser`: without a parser,
  vLLM has no reasoning boundary to cut at.
- **vLLM, gpt-oss: the nearest level Harmony takes.** Harmony takes only
  `low`, `medium` and `high`, and gpt-oss cannot stop thinking. So on a
  gpt-oss seat, voice sends `none` and `minimal` as `low`, and `xhigh` and
  `max` as `high`. The node knows a gpt-oss seat the way vLLM does, by the
  weights' `config.json` `model_type: gpt_oss`, read when the seat starts,
  so no recipe field is needed.
- **llama-server: only `none` goes as a level.** Voice cannot see a
  template's `reasoning_effort_rejected` list before the call, and a
  rejected level is a 400. So voice forwards no level that a template might
  reject; it applies the budget instead, and no 400 from this reaches the
  caller. `none` is never rejected: llama-server handles it before it looks
  at the template's list. Voice sends no `enable_thinking: true` with a
  budget, so at a budgeted level thinking follows the model's default.
- **Budgets and `max_tokens`.** On every engine the budget bounds each
  thinking block, not the turn: both servers start counting again at each
  block. Thinking is output, so `max_output_tokens` (`max_tokens`,
  `max_completion_tokens`) caps the whole turn, thinking and answer
  together, and still ends it `length`, as it does today. That is the whole
  guarantee: each block ends where the pinned engine's forcing rule ends it
  for that budget (on llama-server that can be a little past the budget,
  as [above](#llama-server-b12977)), and the turn is at most the caller's
  cap.
  Voice makes no promise about a turn's total thinking, or about room left
  for the answer.
  - **The half cap is a sizing rule, not a promise.** When the caller sets
    a cap, a budgeted level's budget is at most half of it. Example:
    `max_tokens: 2000` at `medium` gives a budget of 1,000. Nothing is
    promised about room for the answer. The forced closing sequence (the
    end tag, and on llama-server any budget message) counts against the
    cap. So does every further thinking block. With `max_tokens: 2` and a
    budget of 1, one thinking token and the end tag use the whole cap, and
    the turn ends `length` with no visible answer.
  - The levels with no budget have the caller's cap as their only ceiling.
- **A hosted provider that refuses a level fails the request, not the
  seat.** The level is the caller's own field, and another seat would
  refuse it too. A provider's 400 that names `reasoning` or `effort` comes
  back to the caller as `400 invalid_request_error`, with `param` set to
  `reasoning_effort` (or `reasoning.effort`) and the provider's message.
  The node marks this failure non-retryable, so the coordinator does not
  fail over. Today every engine failure is marked retryable
  ([node/serve.hl#L576-L579](https://github.com/hale-lang/voice/blob/3cd0ca5f/node/serve.hl#L576-L579)),
  and the coordinator tries the next seat before any output
  ([api/inference.hl#L832-L859](https://github.com/hale-lang/voice/blob/3cd0ca5f/api/inference.hl#L832-L859)).
  The implementation adds this case.
- **When a managed engine can't honour a level**, voice does what the
  engine can and says so in its [reporting](#reporting): no 400, and no
  failover (the level is not a routing input, and a seat is not avoided for
  it). Examples: a model that does not think, a template with no thinking
  tags, or an engine with on/off only. A model that thinks with no switch
  at all may still think at `none`; the thinking in its answer shows it.
- **No recipe field.** Sending the budget to a model that does not think is
  harmless on both servers: vLLM has no parser to cut at, and llama-server
  arms the budget only when the template has thinking tags.

## Reporting

- **`Response.reasoning`** echoes `{"effort": <as asked>, "summary": null}`
  when the request names a level, and stays `null` otherwise. This is the
  standard's own place for it, and today it is always `null`. Its enum is
  the amended one, so all seven levels validate.
- **`voice.served.reasoning`** is new. It reports what voice sent the seat
  that served, read from the request voice built, never a claim about the
  engine's or the model's state. It has four fields:
  - `asked`: the level the request named.
  - `applied`: the level voice sent the engine, or the level whose budget
    it sent. It is absent when voice sent neither, and left the engine at
    its default.
  - `thinking`: `off` when voice sent the off switch (`reasoning_effort:
    "none"` or `enable_thinking: false`), and `default` when it sent none.
    Voice never sends a switch that turns thinking on.
  - `budget`: present only when voice sent one. It is per thinking block.

  Examples:
  - gpt-oss at `xhigh`: `{"asked": "xhigh", "applied": "high", "thinking": "default"}`.
  - gpt-oss at `none`: `{"asked": "none", "applied": "low", "thinking": "default"}`.
  - llama-server at `none`: `{"asked": "none", "applied": "none", "thinking": "off"}`.
  - llama-server at `low`: `{"asked": "low", "applied": "low", "thinking": "default", "budget": 1024}`.
  - llama-server at `xhigh`: `{"asked": "xhigh", "thinking": "default"}`.

  The object is absent when the request named no level, or when the seat is
  hosted. Like the rest of `served`, it is evidence, not a choice, and it is
  what answers "why did low still think 6K tokens".
- **Usage.** Responses already carries
  `output_tokens_details.reasoning_tokens`. Chat usage gains the standard
  `completion_tokens_details.reasoning_tokens`, from the same count, on the
  whole answer and on the last streamed chunk. The figure is the engine's
  where it reports one (vLLM), and voice's estimate from text length where
  it does not (llama-server b12977).

## What it needs

The implementation is a follow-up PR.

- **No new engine flags.** vLLM's budget rides on the `--reasoning-parser`
  voice already passes, and llama-server's is per request. Nothing changes
  in `server_args`.
- **api**:
  - `chat_body` carries `reasoning_effort` across as `reasoning.effort`
    (bug 1).
  - Both surfaces validate the level against the seven.
  - `Response.reasoning` is echoed in `engine.hl`, `stream.hl` and
    `decision.hl`.
  - Chat usage gains `completion_tokens_details`.
  - A non-retryable reasoning refusal from a seat becomes the caller's
    `400` with its `param`.
- **node**:
  - The level table, and `compat_request` writing per server kind as the
    table says, with gpt-oss's nearest-level map.
  - Hosted seats are sent `reasoning_effort` alone, never
    `chat_template_kwargs` (bug 2).
  - A hosted 400 naming `reasoning` or `effort` is classified
    non-retryable in `serve.hl`.
  - The applied setting goes back on the run's result for
    `voice.served.reasoning` (one more field in protocol.yaml's result).
- **Tests**:
  - api:
    - Chat `reasoning_effort` reaches the standard request.
    - A bad level is a 400 that names its param.
    - `Response.reasoning` is echoed.
    - Chat usage carries the reasoning tokens.
    - With two seats, a provider's reasoning refusal is a 400 with its
      param, and the second seat receives no request.
  - node, per server kind:
    - Each level's request, and the budget halved under a small cap.
    - No budget for a vLLM variant without a parser.
    - gpt-oss's `none`, `minimal`, `xhigh` and `max` sent as `low`, `low`,
      `high` and `high`, with `served.reasoning` reporting each.
    - llama-server at `xhigh` reports `{"asked": "xhigh", "thinking": "default"}`.
    - On a llama-server seat whose thinking is off by default, `low` sends
      the budget and no switch, and reports `thinking: "default"` with the
      budget: the report matches the request sent, whatever the model
      then does.
    - A hosted seat is never sent `chat_template_kwargs`.
    - For `high`, the relay test checks that the request sent to the engine
      has no budget field (`reasoning_budget_tokens` on llama-server,
      `thinking_token_budget` on vLLM).
  - Acceptance, live on a Spark: Qwen 4 under llama-server, and a vLLM
    variant with a reasoning parser.
    - **It counts the thinking span's tokens.** It never compares the
      reported `reasoning_tokens` to the budget: b12977 reports only total
      completion tokens, and voice's figure is an estimate. It counts each
      thinking block's tokens instead, from the generated token ids (a
      non-streamed call with `n_probs` on llama-server, logprobs on vLLM),
      or by passing the block's text to the seat's `/tokenize`.
    - **The pinned forcing rule, from the emitted pieces.** On llama-server
      the test takes the token pieces the seat emitted, and replays
      b12977's forcing rule over them
      ([reasoning-budget.cpp#L108-L132](https://github.com/ggml-org/llama.cpp/blob/b12977/common/reasoning-budget.cpp#L108-L132),
      with llama.cpp's own UTF-8 check) to find the token where forcing
      must start. It checks that the forced end begins there. Every
      per-block assertion below uses that same allowance, never a bare
      `length ≤ budget`. On vLLM the per-block bound is its tracker's
      count, checked the same way from the emitted ids.
    - **Bounded levels.** At `low` and `medium` with a cap large enough
      for the closing sequence and an answer, each block ends where the
      rule says, and the turn answers visibly. This also settles what
      happens when a budget is spent.
    - **A cap the closing sequence fills.** With a tiny cap (for example
      `max_tokens: 2` at a budget of 1), the test expects the turn to end
      `length` with an empty answer, not a failure.
    - **Two blocks, on both engines.** A response with two thinking blocks
      (a tool-call turn) shows each block within the rule on its own, and
      more than the budget in total.
    - **llama-server, a split character.** A prompt that thinks in a
      multi-byte script, with a budget chosen so that a character splits at
      the threshold. Forcing starts where the replayed rule says, which may
      be after the token that completes the character and the token after
      it.
- **Docs**:
  - `spec/openapi.yaml`:
    - `ChatCompletionRequest.reasoning_effort`, with voice's mapping in its
      description.
    - `ChatUsage.completion_tokens_details` and `Served.reasoning`.
    - The pass-through sentence corrected.
  - The vendored `ReasoningEffortEnum`, amended to the seven levels and
    recorded as voice's amendment, with the validation of `minimal` and
    `max` against `ReasoningParam` and `Reasoning`.
  - Then regenerate `api/bundle` and `docs/api`.
  - The README: what voice honours.
  - `docs/internals.md`: the conversion and relay sections.

## As built

- The table is `reasoning_sent` in `node/compat.hl`; the request
  (`compat_request`) and the result's `served.reasoning`
  (`reasoning_report`) both read it. gpt-oss is known by
  `weights_model_type` (`node/run.hl`) when a vLLM seat starts.
- TensorFold's off switch is sent as voice sent it before,
  `chat_template_kwargs.enable_thinking: false`.
- The refusal is `Result.error.param: reasoning.effort` on an
  `invalid_request` failure (protocol.yaml); the api answers it
  `400 invalid_request`, voice's envelope type for a caller's error. "A
  400 that names `reasoning` or `effort`" is narrowed, as review found an
  unrelated 400 (`param: temperature`, "temperature is unsupported on
  reasoning models") taken for one: it counts only when voice sent the
  seat a level and the provider names that field as the cause, its
  `param` `reasoning_effort`, `reasoning.effort` or `reasoning`, or, with
  no `param`, a message naming `reasoning_effort`, `reasoning.effort` or
  "reasoning effort" (`reasoning_refusal`).
- `voice.served.reasoning` is `ServedReasoning` in `spec/openapi.yaml`, on
  the answer's `served` only: `Served`, which usage records share, does
  not carry it, as a record does not keep it.
- The vendored enum's check is `spec/validate/amended.mjs`, in CI.
- The node tests (`node/tests/reasoning_effort_test.hl`) replay each
  pinned engine's forcing rule over fixtures: two blocks on both
  engines, a block past its budget caught, a split character on
  llama-server, and a cap the closing sequence fills. The api's are in
  `api/tests/serve_test.hl` (`reasoning_effort`).

## Running the acceptance

Not yet run: it needs a Spark with the seats below, and is run by hand.
`spec/validate/reasoning-live.mjs` asks a managed seat's own server, on
its node, the request voice sends it at a budgeted level, with every
generated token's piece back (`logprobs`), and replays the pinned
engine's forcing rule over those pieces, block by block, as the node
tests replay it over fixtures. It checks `low` and `medium` (each block
ends where the rule says, and the turn answers visibly), a cap the
closing sequence fills (`max_tokens: 2` at a budget of 1 ends `length`,
empty), two blocks in a tool-call turn (each within the rule, more than
the budget in all; one block, or blocks no larger than one budget between
them, cannot tell a budget per block from a shared one and are
inconclusive, never a failure).

**The split character is not checked live.** It is not observable
through llama-server's API: b12977 holds back a token that leaves a UTF-8
character unfinished and sends the tokens since its last send as one
`logprobs` entry, its bytes all of theirs and its `id` the last token's
alone (server-context.cpp, the `incomplete` check; server-task.cpp
`probs_vector_to_json`), so the piece where a budget runs out inside a
character never shows, nor do the merged tokens' ids. The script says
so ("split character: not observable through llama-server's API;
covered by the node replay of the pinned rule"); the node tests replay
b12977's rule, its UTF-8 check with it, over a split-character fixture,
and that is where it is verified. The design's live split-character case
above is replaced by it.

**What a count is on llama-server.** For the same reason an entry there
may stand for several tokens. One the script recognises as merged (its
own `top_logprobs` show the sampled token's piece shorter than the
entry's bytes) proves at least two tokens and at most one a byte before
that last piece and the last piece itself; every token but the last
left a character unfinished, so none of them was whole by the sampler's
UTF-8 check, and the last was whole as its own piece says. The replay
runs b12977's rule over the tokens twice, each merged entry at its
fewest and at its most: a trace that breaks the rule at the fewest is a
provable overrun and fails (a merged character, then 1,023 more entries
at a budget of 1,024, is at least 1,025 tokens); one that breaks it only
at the most is ambiguous, and inconclusive. A block's count takes each
merged entry at its two, a lower bound on its tokens. An entry merged but
not recognised (its sampled token not among its `top_logprobs`) counts
one, and an overrun may hide behind the tokens it held. vLLM sends a
token an entry, and its counts are exact.

On the Spark's node, for each seat (Qwen 4 under llama-server; a vLLM
variant with a reasoning parser):

```sh
# the seat's server listens on loopback from port 47100 up, one a seat
# (`ss -ltnp` on the node shows which); its key is in the node's data
# directory while the server runs
cd spec/validate
node reasoning-live.mjs llama-server http://127.0.0.1:<port>/v1 <data>/run/<seat>.key <model> --open
node reasoning-live.mjs vllm http://127.0.0.1:<port>/v1 <data>/run/<seat>.key <model> --open
```

A check passes only on evidence: the generated tokens' trace (the script
asks `top_logprobs: 1`; llama-server reads it as `n_probs`, and 0 gives
no trace) and a thinking block that ended. A reply with no trace, or a
required case the model never produced (two blocks), is INCONCLUSIVE and
exits 2; a failure exits 1.
`spec/validate/reasoning-live.test.mjs` runs it over canned replies in
CI.

`--open` is for a template that opens the thinking block in the prompt
(Qwen's and DeepSeek's do); `--start` and `--end` name other thinking
tags. Then through voice, for the report: a request at each level to
the seat's model shows `voice.served.reasoning` as the table says, and
a Chat answer's `usage.completion_tokens_details.reasoning_tokens`.
Should a run show a block ending other than where the replayed rule
says, the rule voice states is wrong for the pinned engine: the budgets
and this doc are corrected from the run, and shipped as a release.
