#!/usr/bin/env python3
"""Voice's trainer: the entrypoint of ghcr.io/hale-lang/voice-trainer.

The node writes one JSON config and starts the image on it, with no network,
the base weights and the dataset read-only, and one writable run directory:

    train.py --config CONFIG            train, resuming from the run's latest checkpoint
    train.py --config CONFIG --validate validate the dataset and count its tokens, no GPU
    train.py --self-test                check this program without a GPU, weights or config

It reads the config, validates the dataset (OpenAI's chat fine-tuning format
for `supervised`, its preference format for `dpo`) with the base model's own
tokenizer, writes the result to <run>/validation.json, trains a QLoRA adapter
(rank 16, voice's fixed method) with Unsloth (and, for `dpo`, TRL's
DPOTrainer, the base itself the reference), reports each event as one JSON
line in <run>/progress.jsonl, and writes the adapter
(adapter_model.safetensors and adapter_config.json, nothing else) to the
output directory. runtimes/README.md holds the contract.

Exit codes:
    0    done: the adapter is in the output directory (or, with --validate, the
         dataset is valid)
    1    training failed (a `failed` event says why)
    2    the config is not voice's (a `failed` event, when its run_dir could be read)
    3    the dataset was refused (validation.json lists the lines; a `failed` event)
    4    the base model was refused: no safetensors, or a file that could carry code
    143  stopped (SIGTERM): nothing more is written; the run resumes from its latest whole
         checkpoint when started again on the same config
"""

import hashlib
import json
import math
import os
import shutil
import signal
import sys
import tempfile

CONFIG_VERSION = 1
# supervised: SFT on chat examples; dpo: direct preference optimization on
# preference examples (an input, a preferred and a non-preferred output)
METHODS = ("supervised", "dpo")

# voice's fixed method: QLoRA, the base in 4 bits, a rank-16 adapter on
# Unsloth's default projections, one sequence per micro-batch at most
# max_seq_len tokens (so the recipe's one training memory figure holds), the
# batch reached by accumulating gradients
LORA_RANK = 16
LORA_ALPHA = 16
BASE_LEARNING_RATE = 2e-4  # at learning_rate_multiplier 1
# DPO moves a policy that already answers: a far smaller step, as Unsloth's
# and TRL's DPO recipes for LoRA take it
DPO_BASE_LEARNING_RATE = 5e-6
# "auto" beta: TRL's default, the DPO paper's
AUTO_BETA = 0.1
MICRO_BATCH = 1
WARMUP = 0.03  # of the run's steps
WEIGHT_DECAY = 0.0
OPTIMIZER = "adamw_8bit"
CHECKPOINTS = 10  # a checkpoint every tenth of the run, the last two kept
KEEP_CHECKPOINTS = 2

# OpenAI's ranges for its hyperparameters
MAX_EPOCHS = 50
MAX_BATCH = 256
MAX_LR_MULTIPLIER = 10.0
MAX_BETA = 2.0
MAX_SEQ_LEN = 1 << 20
MAX_SEED = (1 << 31) - 1

# "auto" epochs, as OpenAI's fine-tuning data guide derives them: three,
# unless that trains on fewer than 100 or more than 25,000 examples in all
AUTO_EPOCHS = 3
AUTO_MIN_EXAMPLES = 100
AUTO_MAX_EXAMPLES = 25000
AUTO_MAX_EPOCHS = 25

ROLES = ("system", "developer", "user", "assistant", "tool")
MAX_ERRORS = 20
# what a base model directory may not hold: anything a loader could unpickle
# or run in place of the safetensors (voice places safetensors alone)
REFUSED_SUFFIXES = (".bin", ".pt", ".pth", ".pkl", ".pickle", ".ckpt", ".py", ".pyc", ".msgpack", ".h5", ".npz", ".npy")
ADAPTER_FILES = ("adapter_model.safetensors", "adapter_config.json")

EXIT_DONE, EXIT_FAILED, EXIT_CONFIG, EXIT_DATASET, EXIT_BASE, EXIT_STOPPED = 0, 1, 2, 3, 4, 143


class Refused(Exception):
    """A run that cannot go on: its exit code, and what to tell the caller."""

    def __init__(self, code, message, errors=None):
        super().__init__(message)
        self.code = code
        self.errors = errors or []


# ---------------------------------------------------------------- the config


def parse_config(raw):
    """The config voice writes, checked: every key known, every value in range."""
    if not isinstance(raw, dict):
        raise Refused(EXIT_CONFIG, "the config is a JSON object")
    known = {"version", "method", "base", "training_file", "validation_file", "run_dir",
             "output_dir", "max_seq_len", "hyperparameters", "seed"}
    extra = sorted(set(raw) - known)
    if extra:
        raise Refused(EXIT_CONFIG, "the config has keys this trainer does not know: " + ", ".join(extra))
    if raw.get("version") != CONFIG_VERSION:
        raise Refused(EXIT_CONFIG, "the config's version is %d" % CONFIG_VERSION)
    method = raw.get("method")
    if method not in METHODS:
        raise Refused(EXIT_CONFIG, "method is one of: " + ", ".join(METHODS))
    c = {"version": CONFIG_VERSION, "method": method}
    for key in ("base", "training_file", "run_dir", "output_dir"):
        c[key] = _abs_path(raw, key)
    c["validation_file"] = _abs_path(raw, "validation_file") if raw.get("validation_file") is not None else None
    c["max_seq_len"] = _int(raw.get("max_seq_len"), "max_seq_len", 64, MAX_SEQ_LEN)
    c["seed"] = _int(raw.get("seed"), "seed", 0, MAX_SEED)
    h = raw.get("hyperparameters")
    if not isinstance(h, dict):
        raise Refused(EXIT_CONFIG, "hyperparameters is an object")
    known = {"n_epochs", "learning_rate_multiplier", "batch_size"} | ({"beta"} if method == "dpo" else set())
    extra = sorted(set(h) - known)
    if extra:
        raise Refused(EXIT_CONFIG, "%s's hyperparameters are %s; not %s" % (
            method, ", ".join(sorted(known)), ", ".join(extra)))
    c["n_epochs"] = _auto_or(h.get("n_epochs", "auto"), "n_epochs", lambda v: _int(v, "n_epochs", 1, MAX_EPOCHS))
    c["batch_size"] = _auto_or(h.get("batch_size", "auto"), "batch_size", lambda v: _int(v, "batch_size", 1, MAX_BATCH))
    c["learning_rate_multiplier"] = _auto_or(
        h.get("learning_rate_multiplier", "auto"), "learning_rate_multiplier", _multiplier)
    if method == "dpo":
        # a supervised config has no beta at all, so its digest is what it was
        c["beta"] = _auto_or(h.get("beta", "auto"), "beta", _beta)
    if c["output_dir"] == c["run_dir"]:
        raise Refused(EXIT_CONFIG, "output_dir is not the run_dir: checkpoints stay in the run")
    return c


def _abs_path(raw, key):
    v = raw.get(key)
    if not isinstance(v, str) or not v.startswith("/") or "\0" in v:
        raise Refused(EXIT_CONFIG, "%s is an absolute path" % key)
    return os.path.normpath(v)


def _int(v, key, lo, hi):
    if isinstance(v, bool) or not isinstance(v, int) or not lo <= v <= hi:
        raise Refused(EXIT_CONFIG, "%s is an integer from %d to %d" % (key, lo, hi))
    return v


def _multiplier(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 < v <= MAX_LR_MULTIPLIER or v != v:
        raise Refused(EXIT_CONFIG, "learning_rate_multiplier is a number above 0, at most %g" % MAX_LR_MULTIPLIER)
    return float(v)


def _beta(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 < v <= MAX_BETA or v != v:
        raise Refused(EXIT_CONFIG, "beta is a number above 0, at most %g" % MAX_BETA)
    return float(v)


def _auto_or(v, key, check):
    return "auto" if v == "auto" else check(v)


def resolve_hyperparameters(c, examples, sequences=None):
    """The run's numbers, "auto" resolved against the training file's size:
    its examples (lines), and the sequences they are trained as (more than
    the examples where a template trains each turn on its own; a dpo pair
    is one). Both methods resolve epochs and batch alike; dpo's learning
    rate is its own, and so is its beta."""
    n = examples
    if c["n_epochs"] == "auto":
        epochs = AUTO_EPOCHS
        if n * AUTO_EPOCHS < AUTO_MIN_EXAMPLES:
            epochs = min(AUTO_MAX_EPOCHS, math.ceil(AUTO_MIN_EXAMPLES / n))
        elif n * AUTO_EPOCHS > AUTO_MAX_EXAMPLES:
            epochs = max(1, AUTO_MAX_EXAMPLES // n)
    else:
        epochs = c["n_epochs"]
    # "auto" batch: about 0.2% of the examples, from 1 to 256, as OpenAI's
    batch = c["batch_size"] if c["batch_size"] != "auto" else max(1, min(MAX_BATCH, round(n * 0.002)))
    mult = c["learning_rate_multiplier"] if c["learning_rate_multiplier"] != "auto" else 1.0
    steps_per_epoch = math.ceil((sequences or n) / batch)
    total = steps_per_epoch * epochs
    hp = {
        "n_epochs": epochs,
        "batch_size": batch,
        "learning_rate_multiplier": mult,
        "learning_rate": (DPO_BASE_LEARNING_RATE if c["method"] == "dpo" else BASE_LEARNING_RATE) * mult,
        "total_steps": total,
        "save_steps": max(1, math.ceil(total / CHECKPOINTS)),
    }
    if c["method"] == "dpo":
        hp["beta"] = AUTO_BETA if c["beta"] == "auto" else c["beta"]
    return hp


def config_digest(c):
    return hashlib.sha256(json.dumps(c, sort_keys=True).encode()).hexdigest()


# ---------------------------------------------------------------- the dataset


def read_dataset(path, method="supervised"):
    """Each line of a JSONL, checked against OpenAI's fine-tuning format for
    `method`: (examples, errors). A chat example (supervised) is (line,
    messages, tools, trained), its messages as a chat template takes them
    and `trained` the indexes of the assistant messages it trains on; a
    preference example (dpo) is (line, messages, tools, preferred,
    non_preferred), its input's messages and its two outputs."""
    check = check_preference_line if method == "dpo" else check_line
    examples, errors = [], []
    try:
        f = open(path, "rb")
    except OSError as e:
        raise Refused(EXIT_DATASET, "the dataset cannot be read: %s" % e.strerror)
    with f:
        data = f.read()
    lines = data.split(b"\n")
    if lines and lines[-1] == b"":
        lines.pop()
    if not lines:
        raise Refused(EXIT_DATASET, "the dataset has no lines")
    for i, raw in enumerate(lines, 1):
        try:
            examples.append(check(i, raw))
        except ValueError as e:
            errors.append({"line": i, "error": str(e)})
    return examples, errors


def _json_line(raw):
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError("not UTF-8")
    if not text.strip():
        raise ValueError("empty")
    try:
        obj = json.loads(text)
    except ValueError as e:
        raise ValueError("not JSON: %s" % e)
    if not isinstance(obj, dict):
        raise ValueError("not a JSON object")
    return obj


def check_line(i, raw):
    obj = _json_line(raw)
    if "messages" not in obj and "preferred_output" in obj:
        raise ValueError("a preference example (`input`, `preferred_output`, `non_preferred_output`): "
                         "a supervised run trains on chat examples (`messages`)")
    extra = sorted(set(obj) - {"messages", "tools", "parallel_tool_calls"})
    if extra:
        raise ValueError("unknown keys: " + ", ".join(extra))
    msgs = obj.get("messages")
    if not isinstance(msgs, list) or not msgs:
        raise ValueError("`messages` is a non-empty array")
    tools = _tools(obj, "`tools`")
    out, trained = [], []
    for k, m in enumerate(msgs):
        out.append(check_message("messages[%d]" % k, m))
        if m.get("role") == "assistant" and m.get("weight", 1) == 1:
            trained.append(k)
    if not trained:
        raise ValueError("no assistant message to train on (each example has one, weight 1)")
    return (i, out, tools, trained)


def check_preference_line(i, raw):
    """A line of OpenAI's preference (DPO) format: `input`, the conversation
    so far (`messages`, with `tools` and `parallel_tool_calls` beside them as
    in a chat example), ending on the user's or a tool's message that the
    outputs answer; `preferred_output` and `non_preferred_output`, each one
    assistant message, the answer to prefer and the one not to. Nothing in
    the input is trained on, so it carries no `weight`."""
    obj = _json_line(raw)
    if "messages" in obj and "input" not in obj:
        raise ValueError("a chat example (`messages`): a dpo run trains on preference examples "
                         "(`input`, `preferred_output`, `non_preferred_output`)")
    extra = sorted(set(obj) - {"input", "preferred_output", "non_preferred_output"})
    if extra:
        raise ValueError("unknown keys: " + ", ".join(extra))
    inp = obj.get("input")
    if not isinstance(inp, dict):
        raise ValueError("`input` is an object of `messages` (and `tools`)")
    extra = sorted(set(inp) - {"messages", "tools", "parallel_tool_calls"})
    if extra:
        raise ValueError("`input` has unknown keys: " + ", ".join(extra))
    msgs = inp.get("messages")
    if not isinstance(msgs, list) or not msgs:
        raise ValueError("`input.messages` is a non-empty array")
    tools = _tools(inp, "`input.tools`")
    out = [check_message("input.messages[%d]" % k, m, weight=False) for k, m in enumerate(msgs)]
    if msgs[-1]["role"] not in ("user", "tool"):
        raise ValueError("`input.messages` ends with the user's or a tool's message, which the outputs answer")
    pair = []
    for key in ("preferred_output", "non_preferred_output"):
        o = obj.get(key)
        if not isinstance(o, list) or len(o) != 1 or not isinstance(o[0], dict) or o[0].get("role") != "assistant":
            raise ValueError("`%s` is an array of one assistant message" % key)
        pair.append(check_message(key + "[0]", o[0], weight=False))
    if pair[0] == pair[1]:
        raise ValueError("`preferred_output` and `non_preferred_output` are the same message")
    return (i, out, tools, pair[0], pair[1])


def _tools(obj, where):
    tools = obj.get("tools")
    if tools is not None:
        if not isinstance(tools, list) or not all(_is_function_tool(t) for t in tools):
            raise ValueError("%s is an array of function tools ({\"type\":\"function\",\"function\":{\"name\":...}})" % where)
    return tools


def _is_function_tool(t):
    return (isinstance(t, dict) and t.get("type") == "function" and isinstance(t.get("function"), dict)
            and isinstance(t["function"].get("name"), str) and t["function"]["name"] != "")


def check_message(where, m, weight=True):
    """A message at `where`; an assistant's may carry `weight` only where
    `weight` says the example trains on its messages (chat)."""
    if not isinstance(m, dict):
        raise ValueError("%s is an object" % where)
    role = m.get("role")
    if role not in ROLES:
        raise ValueError("%s.role is one of %s" % (where, ", ".join(ROLES)))
    allowed = {"role", "content", "name"}
    if role == "assistant":
        allowed |= {"tool_calls", "weight"} if weight else {"tool_calls"}
    if role == "tool":
        allowed |= {"tool_call_id"}
    extra = sorted(set(m) - allowed)
    if extra:
        raise ValueError("%s (%s) has unknown keys: %s" % (where, role, ", ".join(extra)))
    if "name" in m and not isinstance(m["name"], str):
        raise ValueError("%s.name is a string" % where)
    if "weight" in m and (isinstance(m["weight"], bool) or m["weight"] not in (0, 1)):
        raise ValueError("%s.weight is 0 or 1" % where)
    content = _content(where, m.get("content"), nullable=(role == "assistant" and bool(m.get("tool_calls"))))
    # developer is OpenAI's name for a system message; chat templates know system
    out = {"role": "system" if role == "developer" else role, "content": content}
    if "name" in m:
        out["name"] = m["name"]
    if role == "assistant" and m.get("tool_calls") is not None:
        out["tool_calls"] = _tool_calls(where, m["tool_calls"])
    if role == "tool":
        if not isinstance(m.get("tool_call_id"), str) or not m["tool_call_id"]:
            raise ValueError("%s (tool) has a tool_call_id" % where)
        out["tool_call_id"] = m["tool_call_id"]
    return out


def _content(where, c, nullable):
    if c is None:
        if nullable:
            return ""
        raise ValueError("%s.content is a string" % where)
    if isinstance(c, str):
        return c
    # an array of text parts; no images, audio or files
    if isinstance(c, list) and c and all(isinstance(p, dict) and p.get("type") == "text"
                                        and isinstance(p.get("text"), str) and set(p) <= {"type", "text"} for p in c):
        return "".join(p["text"] for p in c)
    raise ValueError("%s.content is a string or an array of text parts" % where)


def _tool_calls(where, calls):
    if not isinstance(calls, list) or not calls:
        raise ValueError("%s.tool_calls is a non-empty array" % where)
    out = []
    for j, t in enumerate(calls):
        w = "%s.tool_calls[%d]" % (where, j)
        if not isinstance(t, dict) or t.get("type") != "function" or not isinstance(t.get("function"), dict):
            raise ValueError("%s is a function call" % w)
        fn = t["function"]
        if not isinstance(fn.get("name"), str) or not fn["name"] or not isinstance(fn.get("arguments"), str):
            raise ValueError("%s.function has a name and its arguments as a JSON string" % w)
        try:
            args = json.loads(fn["arguments"])
        except ValueError:
            raise ValueError("%s.function.arguments is not JSON" % w)
        if not isinstance(args, dict):
            raise ValueError("%s.function.arguments is a JSON object" % w)
        call = {"type": "function", "function": {"name": fn["name"], "arguments": args}}
        if isinstance(t.get("id"), str):
            call["id"] = t["id"]
        out.append(call)
    return out


def tokenize_example(tok, example, max_seq_len):
    """[(input_ids, labels, truncated)]: the conversation as the base model's
    chat template renders it, trained on the tokens of each assistant message
    it trains on (the end of its turn included) and on nothing else, at most
    max_seq_len tokens a sequence.

    A trained message's tokens are what the template adds for it when it is
    the conversation's last: the rendering up to it, less the rendering of
    what precedes it with the generation prompt, which is the model's view of
    that turn when it answers. Where the template renders each earlier
    message the same once later ones follow, the conversation is one
    sequence with every trained message in it. Where it does not (some drop
    an earlier turn's reasoning block), each trained message is a sequence of
    its own, the conversation up to it, so that every turn is trained as the
    model will be asked for it."""
    line, msgs, tools, trained = example
    full = tok.render(msgs, tools, False)
    spans, stable = [], True
    for k in trained:
        before = tok.render(msgs[:k], tools, True)
        upto = tok.render(msgs[:k + 1], tools, False)
        if not upto.startswith(before):
            raise ValueError("the base model's chat template does not render messages[%d] after its own "
                             "generation prompt" % k)
        spans.append((len(before), len(upto), upto))
        stable = stable and full.startswith(upto)
    if stable:
        seqs = [(full, [(a, b) for a, b, _ in spans])]
    else:
        seqs = [(upto, [(a, b)]) for a, b, upto in spans]
    out = []
    for text, marks in seqs:
        ids, offsets = tok.encode(text)
        labels = [-100] * len(ids)
        s = 0
        for t, (a, _b) in enumerate(offsets):
            while s < len(marks) and a >= marks[s][1]:
                s += 1
            if s < len(marks) and marks[s][0] <= a < marks[s][1]:
                labels[t] = ids[t]
        truncated = len(ids) > max_seq_len
        ids, labels = ids[:max_seq_len], labels[:max_seq_len]
        if all(x == -100 for x in labels):
            raise ValueError("nothing to train on within max_seq_len (%d tokens)" % max_seq_len)
        out.append((ids, labels, truncated))
    return out


def tokenize_pair(tok, example, max_seq_len):
    """(prompt_ids, preferred_ids, non_preferred_ids, truncated): a
    preference example as DPO trains it, two sequences that share the
    prompt. The prompt is the input as the base model's chat template
    renders it with its generation prompt; each output's tokens are what
    the template adds for it as the conversation's last message, the end of
    its turn included, cut where the two renderings part from the prompt's
    tokens (as TRL's DPOTrainer cuts them). A pair is one micro-batch of
    those two sequences, so each is cut at half max_seq_len: the
    micro-batch's tokens stay within the recipe's one training figure. An
    input that fills that half leaves nothing of its outputs, and is
    refused; so is a pair whose two outputs are the same tokens once cut
    (two answers that differ only past the cut), which would train no
    preference and still be counted. These are the very ids training takes
    (`validate` keeps them), so validation and training never disagree."""
    line, msgs, tools, preferred, non_preferred = example
    prompt = tok.render(msgs, tools, True)
    prompt_ids, _ = tok.encode(prompt)
    full = []
    for key, out in (("preferred_output", preferred), ("non_preferred_output", non_preferred)):
        text = tok.render(msgs + [out], tools, False)
        if not text.startswith(prompt):
            raise ValueError("the base model's chat template does not render %s after its own generation prompt" % key)
        full.append(tok.encode(text)[0])
    shared = min(_common_prefix(prompt_ids, full[0]), _common_prefix(prompt_ids, full[1]))
    outputs = [ids[shared:] for ids in full]
    if not outputs[0] or not outputs[1]:
        raise ValueError("an output renders to no tokens of its own")
    half = max_seq_len // 2
    if shared >= half:
        raise ValueError("the input fills half of max_seq_len (%d of %d tokens): each of a pair's two sequences "
                         "is at most %d tokens, and nothing of its outputs would be left" % (shared, half, half))
    room = half - shared
    truncated = any(len(o) > room for o in outputs)
    preferred_ids, non_preferred_ids = outputs[0][:room], outputs[1][:room]
    if preferred_ids == non_preferred_ids:
        raise ValueError("its two answers are the same once cut to max_seq_len (each sequence at most %d tokens, "
                         "the prompt's %d among them): the pair teaches no preference" % (half, shared))
    return prompt_ids[:shared], preferred_ids, non_preferred_ids, truncated


def _common_prefix(a, b):
    n = 0
    for x, y in zip(a, b):
        if x != y:
            break
        n += 1
    return n


class ChatTokenizer:
    """The base model's tokenizer, as tokenize_example uses it."""

    def __init__(self, hf):
        if not getattr(hf, "chat_template", None):
            raise Refused(EXIT_BASE, "the base model has no chat template")
        if not getattr(hf, "is_fast", False):
            raise Refused(EXIT_BASE, "the base model's tokenizer has no fast (tokenizer.json) form")
        self.hf = hf

    def render(self, msgs, tools, prompt):
        return self.hf.apply_chat_template(msgs, tools=tools, tokenize=False, add_generation_prompt=prompt)

    def encode(self, text):
        enc = self.hf(text, add_special_tokens=False, return_offsets_mapping=True)
        return enc["input_ids"], enc["offset_mapping"]


VALIDATION = "validation.json"


def validation_phase(c, events, load=None):
    """The base model's directory, its tokenizer and the dataset, checked:
    validation.json says ok only for this start's dataset. A previous report
    is removed first, and every failure, of whatever kind, writes one that
    says why before it is raised."""
    path = os.path.join(c["run_dir"], VALIDATION)
    remove(path)
    try:
        check_base(c["base"])
        tok = (load or load_tokenizer)(c["base"])
        return validate(c, tok, events)
    except Exception as e:
        if not os.path.exists(path):
            write_json(path, {"ok": False, "error": str(e) if isinstance(e, Refused) else "%s: %s" % (type(e).__name__, e),
                              "training_file": None, "validation_file": None})
        raise


def remove(path):
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def validate(c, tok, events):
    """The dataset and its token count: validation.json, a `validated` event,
    and the tokenized examples; or Refused, naming the lines (a file that
    cannot be read, or has no lines, is named with its own error). A
    supervised example is its sequences, each its tokens; a dpo example is
    one pair (its `sequences`), its tokens the prompt's once and each
    output's: what voice counts as trained."""
    result = {"ok": False, "training_file": None, "validation_file": None}
    sets = {}
    for key in ("training_file", "validation_file"):
        if c[key] is None:
            continue
        try:
            examples, errors = read_dataset(c[key], c["method"])
        except Refused as e:
            result[key] = {"examples": 0, "sequences": 0, "tokens": 0, "truncated": 0, "error": str(e), "errors": []}
            result["error"] = "%s: %s" % (key, e)
            write_json(os.path.join(c["run_dir"], VALIDATION), result)
            raise Refused(e.code, result["error"])
        data, tokens, truncated = [], 0, 0
        for ex in examples:
            if len(errors) >= MAX_ERRORS:
                break
            try:
                if c["method"] == "dpo":
                    pair = tokenize_pair(tok, ex, c["max_seq_len"])
                else:
                    seqs = tokenize_example(tok, ex, c["max_seq_len"])
            except ValueError as e:
                errors.append({"line": ex[0], "error": str(e)})
                continue
            if c["method"] == "dpo":
                # a pair counts its prompt once and each output once
                prompt, preferred, non_preferred, cut = pair
                data.append({"prompt_ids": prompt, "chosen_ids": preferred, "rejected_ids": non_preferred})
                tokens += len(prompt) + len(preferred) + len(non_preferred)
                truncated += cut
                continue
            for ids, labels, cut in seqs:
                data.append({"input_ids": ids, "labels": labels})
                tokens += len(ids)
                truncated += cut
        errors.sort(key=lambda e: e["line"])
        result[key] = {"examples": len(examples), "sequences": len(data), "tokens": tokens,
                       "truncated": truncated, "errors": errors[:MAX_ERRORS]}
        if errors:
            result["error"] = "%s has %s invalid line%s; the first: line %d: %s" % (
                key, "%d" % len(errors) if len(errors) < MAX_ERRORS else "%d or more" % MAX_ERRORS,
                "" if len(errors) == 1 else "s", errors[0]["line"], errors[0]["error"])
            write_json(os.path.join(c["run_dir"], VALIDATION), result)
            raise Refused(EXIT_DATASET, result["error"], errors[:MAX_ERRORS])
        sets[key] = data
        if key == "training_file":
            sets["examples"] = len(examples)
    result["ok"] = True
    write_json(os.path.join(c["run_dir"], VALIDATION), result)
    t = result["training_file"]
    events.write({"type": "validated", "examples": t["examples"], "tokens": t["tokens"]})
    return sets


# ---------------------------------------------------------------- the run


class Progress:
    """<run>/progress.jsonl: one event a line, each line one append (O_APPEND,
    a single write) and synced to disk before the trainer goes on. A line a
    stop cut short (no newline at its end) is cut off when the file is next
    opened, so every line a reader finds whole is an event."""

    def __init__(self, run_dir):
        path = os.path.join(run_dir, "progress.jsonl")
        self.fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_APPEND, 0o644)
        size = os.fstat(self.fd).st_size
        if size:
            with open(path, "rb") as f:
                data = f.read()
            if not data.endswith(b"\n"):
                os.ftruncate(self.fd, data.rfind(b"\n") + 1)
                os.fsync(self.fd)

    def write(self, event):
        line = (json.dumps(event, separators=(",", ":"), allow_nan=False) + "\n").encode()
        n = os.write(self.fd, line)
        if n != len(line):
            raise OSError("progress.jsonl: a short write (%d of %d bytes)" % (n, len(line)))
        os.fsync(self.fd)


def write_json(path, obj):
    """The file whole or not at all: written beside it, synced, renamed over
    it, and the directory synced."""
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=1)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    sync_dir(os.path.dirname(path))


def sync_dir(d):
    fd = os.open(d, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def check_base(base):
    """The base model's directory holds safetensors and a config, and nothing
    a loader could unpickle or run."""
    if not os.path.isdir(base):
        raise Refused(EXIT_BASE, "the base model's directory is not there")
    names = []
    for root, _dirs, files in os.walk(base):
        for n in files:
            names.append(os.path.relpath(os.path.join(root, n), base))
    refused = sorted(n for n in names if n.lower().endswith(REFUSED_SUFFIXES))
    if refused:
        raise Refused(EXIT_BASE, "the base model's directory holds files that are not weights voice loads: " + ", ".join(refused[:5]))
    if "config.json" not in names:
        raise Refused(EXIT_BASE, "the base model has no config.json")
    if not any(n.endswith(".safetensors") for n in names):
        raise Refused(EXIT_BASE, "the base model has no safetensors")


COMPLETE = "voice-complete.json"


def checkpoints(run_dir):
    """[(step, path)] of the run's checkpoint directories, newest first."""
    d = os.path.join(run_dir, "checkpoints")
    try:
        entries = os.listdir(d)
    except FileNotFoundError:
        return []
    out = []
    for n in entries:
        if n.startswith("checkpoint-") and n[len("checkpoint-"):].isdigit() and os.path.isdir(os.path.join(d, n)):
            out.append((int(n[len("checkpoint-"):]), os.path.join(d, n)))
    return sorted(out, reverse=True)


def mark_complete(path, step):
    """After the trainer has saved a checkpoint (its on_save): every file in
    it synced to disk, then voice's marker, naming the step and each file
    with its size, written whole (written beside, synced, renamed). A
    checkpoint is whole only when its marker says so."""
    files = {}
    for root, dirs, names in os.walk(path):
        dirs.sort()
        for n in sorted(names):
            rel = os.path.relpath(os.path.join(root, n), path)
            if rel.startswith(COMPLETE):
                continue
            fd = os.open(os.path.join(root, n), os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
            files[rel] = os.path.getsize(os.path.join(root, n))
        sync_dir(root)
    write_json(os.path.join(path, COMPLETE), {"step": step, "files": files})


def checkpoint_complete(step, path):
    """The marker is there and whole, names this step, every file it names
    has its size, and the trainer's state parses and is at this step."""
    try:
        with open(os.path.join(path, COMPLETE), encoding="utf-8") as f:
            mark = json.load(f)
        if not isinstance(mark, dict) or mark.get("step") != step or not isinstance(mark.get("files"), dict):
            return False
        if "trainer_state.json" not in mark["files"]:
            return False
        for n, size in mark["files"].items():
            if os.path.isabs(n) or ".." in n.split(os.sep):
                return False
            if os.path.getsize(os.path.join(path, n)) != size:
                return False
        with open(os.path.join(path, "trainer_state.json"), encoding="utf-8") as f:
            state = json.load(f)
        return isinstance(state, dict) and state.get("global_step") == step
    except (OSError, ValueError, TypeError):
        return False


def latest_checkpoint(run_dir):
    """The run's newest whole checkpoint, (step, path), or None: one a stop
    cut short is passed over for the one before it."""
    for step, path in checkpoints(run_dir):
        if checkpoint_complete(step, path):
            return step, path
    return None


def clear_after(run_dir, resume):
    """Every checkpoint directory past the one the run resumes from (or all,
    when it starts afresh) is a save a stop cut short: removed, so the
    trainer saves those steps into empty directories and its rotation counts
    only whole ones."""
    for step, path in checkpoints(run_dir):
        if resume is None or step > resume[0]:
            shutil.rmtree(path)


def hold_run(c):
    """The run directory belongs to one config: a restart on another is refused
    (its checkpoints are not that run's)."""
    path = os.path.join(c["run_dir"], "run.json")
    digest = config_digest(c)
    try:
        with open(path, encoding="utf-8") as f:
            held = json.load(f).get("config_sha256")
    except FileNotFoundError:
        write_json(path, {"config_sha256": digest})
        return
    except ValueError:
        raise Refused(EXIT_CONFIG, "the run directory's run.json is not JSON")
    if held != digest:
        raise Refused(EXIT_CONFIG, "the run directory was started with another config")


def set_environment(run_dir):
    """Offline, and every cache in the run directory (the image's own file
    system may be read-only, and the node's account is not root)."""
    cache = os.path.join(run_dir, "cache")
    os.makedirs(cache, exist_ok=True)
    for k, v in {
        "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "HF_DATASETS_OFFLINE": "1",
        "HF_HUB_DISABLE_TELEMETRY": "1", "UNSLOTH_DISABLE_STATISTICS": "1",
        "HF_HOME": os.path.join(cache, "hf"),
        "TRITON_CACHE_DIR": os.path.join(cache, "triton"),
        "TORCHINDUCTOR_CACHE_DIR": os.path.join(cache, "inductor"),
        "UNSLOTH_COMPILE_LOCATION": os.path.join(cache, "unsloth_compiled_cache"),
        "XDG_CACHE_HOME": cache, "MPLCONFIGDIR": os.path.join(cache, "matplotlib"),
        "TOKENIZERS_PARALLELISM": "false",
    }.items():
        os.environ[k] = v
    os.chdir(run_dir)


def load_tokenizer(base):
    from transformers import AutoTokenizer
    return ChatTokenizer(AutoTokenizer.from_pretrained(base, trust_remote_code=False, local_files_only=True))


def run_validate(c, events):
    set_environment(c["run_dir"])
    validation_phase(c, events)
    return EXIT_DONE


def step_event(step, total_steps, trained_tokens, epoch, logs):
    """A `step` event from the trainer's logs at an optimizer step: its loss,
    the tokens trained so far across epochs, and, for dpo, its rewards as
    TRL measures them (the mean of beta times each output's log-ratio to the
    reference, how often the preferred output's is the higher, and the mean
    margin between them), where every one of them is a finite number."""
    e = {"type": "step", "step": step, "total_steps": total_steps, "loss": float(logs["loss"]),
         "trained_tokens": int(trained_tokens), "epoch": round(float(epoch or 0), 4)}
    names = (("chosen", "rewards/chosen"), ("rejected", "rewards/rejected"),
             ("accuracy", "rewards/accuracies"), ("margin", "rewards/margins"))
    try:
        rewards = {k: float(logs[name]) for k, name in names}
    except (KeyError, TypeError, ValueError):
        return e
    if all(math.isfinite(v) for v in rewards.values()):
        e["rewards"] = rewards
    return e


def pair_tokens(attention_mask, completion_mask):
    """The tokens a micro-batch of dpo pairs trains, as voice counts them: its
    rows are the pairs' preferred sequences, then their non-preferred ones
    (TRL's DataCollatorForPreference); each pair counts its prompt and its
    preferred output (the first row's every token) and its non-preferred
    output (the second row's completion), so the prompt once."""
    preferred, _ = attention_mask.chunk(2, dim=0)
    _, non_preferred = completion_mask.chunk(2, dim=0)
    return int(preferred.sum().item()) + int(non_preferred.sum().item())


def dpo_trainer(c, hp, settings, model, tok, train, evals, report):
    """TRL's DPOTrainer, as Unsloth patched it when it was imported, on the
    pairs voice tokenized (`validate`) and cut at half max_seq_len: the
    adapter trained, the base (the adapter off) the reference, the sigmoid
    loss of the DPO paper at the run's beta. The trainer's own count of
    tokens seen is voice's (`pair_tokens`), so a step's `trained_tokens`
    is what the job is charged for."""
    from datasets import Dataset
    from trl import DPOConfig, DPOTrainer

    class VoiceDPOTrainer(DPOTrainer):
        def _prepare_dataset(self, dataset, processing_class, args, dataset_name):
            # voice's tokenization, which validation counted, is what trains
            return dataset

        def _track_num_input_tokens(self, inputs):
            if "attention_mask" not in inputs or "completion_mask" not in inputs:
                raise RuntimeError("a dpo micro-batch without its attention and completion masks")
            self.state.num_input_tokens_seen += pair_tokens(inputs["attention_mask"], inputs["completion_mask"])

    args = DPOConfig(**settings, beta=hp["beta"], loss_type=["sigmoid"], max_length=c["max_seq_len"] // 2,
                     precompute_ref_log_probs=False)
    return VoiceDPOTrainer(model=model, ref_model=None, args=args, processing_class=tok,
                           train_dataset=Dataset.from_list(train),
                           eval_dataset=Dataset.from_list(evals) if evals else None, callbacks=[report])


def run_train(c, events):
    set_environment(c["run_dir"])
    hold_run(c)
    # Unsloth patches transformers and PEFT as it is imported: first
    from unsloth import FastLanguageModel
    import torch
    from transformers import Trainer, TrainerCallback, TrainingArguments

    sets = validation_phase(c, events)
    train, evals = sets["training_file"], sets.get("validation_file")
    hp = resolve_hyperparameters(c, sets["examples"], len(train))

    model, hf_tok = FastLanguageModel.from_pretrained(
        model_name=c["base"], max_seq_length=c["max_seq_len"], dtype=None, load_in_4bit=True,
        trust_remote_code=False, use_exact_model_name=True, random_state=c["seed"])
    model = FastLanguageModel.get_peft_model(
        model, r=LORA_RANK, lora_alpha=LORA_ALPHA, lora_dropout=0.0, bias="none",
        use_gradient_checkpointing="unsloth", random_state=c["seed"], use_rslora=False)
    pad = hf_tok.pad_token_id if hf_tok.pad_token_id is not None else hf_tok.eos_token_id

    def collate(batch):
        n = max(len(b["input_ids"]) for b in batch)
        ids = [b["input_ids"] + [pad] * (n - len(b["input_ids"])) for b in batch]
        labels = [b["labels"] + [-100] * (n - len(b["labels"])) for b in batch]
        mask = [[1] * len(b["input_ids"]) + [0] * (n - len(b["input_ids"])) for b in batch]
        return {"input_ids": torch.tensor(ids), "labels": torch.tensor(labels), "attention_mask": torch.tensor(mask)}

    class Report(TrainerCallback):
        def on_log(self, args, state, control, logs=None, **kw):
            logs = logs or {}
            if "loss" in logs:
                events.write(step_event(state.global_step, state.max_steps, state.num_input_tokens_seen,
                                        state.epoch, logs))
            if "eval_loss" in logs:
                events.write({"type": "eval", "step": state.global_step, "eval_loss": float(logs["eval_loss"])})

        def on_save(self, args, state, control, **kw):
            # the trainer calls this once the checkpoint's every file,
            # trainer_state.json last, is written and older ones rotated out
            path = os.path.join(args.output_dir, "checkpoint-%d" % state.global_step)
            mark_complete(path, state.global_step)
            events.write({"type": "checkpoint", "step": state.global_step})

    bf16 = torch.cuda.is_bf16_supported()
    settings = dict(
        output_dir=os.path.join(c["run_dir"], "checkpoints"),
        per_device_train_batch_size=MICRO_BATCH, per_device_eval_batch_size=MICRO_BATCH,
        gradient_accumulation_steps=hp["batch_size"], num_train_epochs=hp["n_epochs"],
        learning_rate=hp["learning_rate"], lr_scheduler_type="linear", warmup_steps=WARMUP,
        weight_decay=WEIGHT_DECAY, optim=OPTIMIZER, bf16=bf16, fp16=not bf16,
        logging_steps=1, save_strategy="steps", save_steps=hp["save_steps"], save_total_limit=KEEP_CHECKPOINTS,
        eval_strategy="steps" if evals else "no", eval_steps=hp["save_steps"] if evals else None,
        seed=c["seed"], data_seed=c["seed"], include_num_input_tokens_seen="non_padding",
        remove_unused_columns=False, report_to="none", disable_tqdm=True, dataloader_num_workers=0)
    if c["method"] == "dpo":
        trainer = dpo_trainer(c, hp, settings, model, hf_tok, train, evals, Report())
    else:
        trainer = Trainer(model=model, args=TrainingArguments(**settings), train_dataset=train,
                          eval_dataset=evals, data_collator=collate, callbacks=[Report()])
    resume = latest_checkpoint(c["run_dir"])
    clear_after(c["run_dir"], resume)
    if resume:
        events.write({"type": "resumed", "step": resume[0]})
    trainer.train(resume_from_checkpoint=resume[1] if resume else None)
    if evals:
        trainer.evaluate()

    # the adapter alone, as safetensors, into the output directory: the
    # trained one ("default"), not a frozen copy DPO may keep beside it
    tmp = tempfile.mkdtemp(prefix="adapter-", dir=c["run_dir"])
    model.save_pretrained(tmp, safe_serialization=True, selected_adapters=["default"])
    os.makedirs(c["output_dir"], exist_ok=True)
    for n in ADAPTER_FILES:
        if not os.path.isfile(os.path.join(tmp, n)):
            raise RuntimeError("the adapter was saved without %s" % n)
    for n in ADAPTER_FILES:
        os.replace(os.path.join(tmp, n), os.path.join(c["output_dir"], n))
    shutil.rmtree(tmp)
    events.write({"type": "done", "adapter": list(ADAPTER_FILES)})
    return EXIT_DONE


# ---------------------------------------------------------------- main


def stop(_sig, _frame):
    # the node stops the container (SIGTERM, which PID 1 would ignore
    # without a handler): stop at once; the latest checkpoint stands
    sys.stdout.flush()
    os._exit(EXIT_STOPPED)


def main(argv):
    if argv == ["--self-test"]:
        return self_test()
    if len(argv) not in (2, 3) or argv[0] != "--config" or (len(argv) == 3 and argv[2] != "--validate"):
        print(__doc__.split("\n\n")[1], file=sys.stderr)
        return EXIT_CONFIG
    signal.signal(signal.SIGTERM, stop)
    events = None
    try:
        try:
            with open(argv[1], encoding="utf-8") as f:
                raw = json.load(f)
        except (OSError, ValueError) as e:
            raise Refused(EXIT_CONFIG, "the config cannot be read: %s" % e)
        if isinstance(raw, dict) and isinstance(raw.get("run_dir"), str) and os.path.isdir(raw["run_dir"]):
            events = Progress(raw["run_dir"])
        c = parse_config(raw)
        if events is None:
            raise Refused(EXIT_CONFIG, "the run directory is not there")
        return run_validate(c, events) if len(argv) == 3 else run_train(c, events)
    except Refused as e:
        print("train: " + str(e), file=sys.stderr)
        if events:
            events.write({"type": "failed", "error": str(e)})
        return e.code
    except Exception as e:  # the trainer's own failure: reported, then exit 1
        import traceback
        traceback.print_exc()
        if events:
            events.write({"type": "failed", "error": "%s: %s" % (type(e).__name__, e)})
        return EXIT_FAILED


# ---------------------------------------------------------------- self-test


SAMPLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sample.jsonl")
SAMPLE_PREFERENCE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sample-preference.jsonl")


class _TemplateTokenizer:
    """A stand-in for a base model's tokenizer: a ChatML template, one token a
    character. Enough to check which tokens are trained without a model."""

    def render(self, msgs, tools, prompt):
        s = "".join("<|im_start|>%s\n%s<|im_end|>\n" % (m["role"], m["content"]) for m in msgs)
        return s + ("<|im_start|>assistant\n" if prompt else "")

    def encode(self, text):
        return [ord(ch) for ch in text], [(i, i + 1) for i in range(len(text))]


class _UnstableTokenizer(_TemplateTokenizer):
    """A template that drops earlier assistant turns once a later user turn follows."""

    def render(self, msgs, tools, prompt):
        last_user = max([i for i, m in enumerate(msgs) if m["role"] == "user"] or [-1])
        kept = [m for i, m in enumerate(msgs) if m["role"] != "assistant" or i > last_user]
        return super().render(kept, tools, prompt)


class _Mask(list):
    """A stand-in for a collated mask tensor: rows, halved and summed as
    pair_tokens takes them."""

    def chunk(self, n, dim=0):
        h = len(self) // n
        return _Mask(self[:h]), _Mask(self[h:])

    def sum(self):
        total = sum(sum(row) for row in self)
        return type("_N", (), {"item": lambda _s: total})()


def dpo_checks(check, tmp, dpo, tok):
    """The dpo method's own: its hyperparameters, the preference format, how
    a pair is tokenized, cut and counted, and its step events."""
    hp = resolve_hyperparameters(parse_config(dpo), 1000)
    check("dpo: its own learning rate, its beta", hp["learning_rate"] == DPO_BASE_LEARNING_RATE
          and hp["beta"] == 0.25 and hp["n_epochs"] == 2 and hp["batch_size"] == 2)
    hp = resolve_hyperparameters(parse_config(dict(dpo, hyperparameters={"learning_rate_multiplier": 2})), 10)
    check("dpo: auto beta, and epochs resolved as supervised's", hp["beta"] == AUTO_BETA and hp["n_epochs"] == 10
          and hp["learning_rate"] == DPO_BASE_LEARNING_RATE * 2)

    def text(ids):
        return "".join(chr(x) for x in ids)

    examples, errors = read_dataset(SAMPLE_PREFERENCE, "dpo")
    check("preference sample: every line valid", not errors and len(examples) == 4)
    check("preference: developer is a system message", examples[1][1][0]["role"] == "system")
    for ex in examples:
        line, msgs, tools, preferred, non_preferred = ex
        prompt, pref, nonpref, cut = tokenize_pair(tok, ex, 4096)
        check("preference line %d: the prompt is the input with its generation prompt" % line,
              text(prompt) == tok.render(msgs, tools, True) and not cut)
        check("preference line %d: each output is its message and the end of its turn" % line,
              text(pref) == preferred["content"] + "<|im_end|>\n"
              and text(nonpref) == non_preferred["content"] + "<|im_end|>\n")

    _, errs = read_dataset(SAMPLE, "dpo")
    check("a chat file under dpo: each line named a chat example",
          len(errs) == 4 and all("a dpo run trains on preference examples" in e["error"] for e in errs))
    _, errs = read_dataset(SAMPLE_PREFERENCE, "supervised")
    check("a preference file under supervised: each line named a preference example",
          len(errs) == 4 and all("a supervised run trains on chat examples" in e["error"] for e in errs))

    with open(SAMPLE_PREFERENCE, "rb") as f:
        first = json.loads(f.readline())
    user = {"role": "user", "content": "a"}
    answer = [{"role": "assistant", "content": "b"}]

    def line(**kw):
        obj = json.loads(json.dumps(first))
        for k, v in kw.items():
            if v is None:
                obj.pop(k, None)
            else:
                obj[k] = v
        return json.dumps(obj).encode()

    bad = [
        (line(non_preferred_output=None), "`non_preferred_output` is an array of one assistant message"),
        (line(chosen="x"), "unknown keys: chosen"),
        (line(input=[user]), "`input` is an object"),
        (line(input={"messages": [user], "prompt": "a"}), "`input` has unknown keys: prompt"),
        (line(input={"messages": []}), "`input.messages` is a non-empty array"),
        (line(input={"messages": [user, answer[0]]}), "ends with the user's or a tool's message"),
        (line(input={"messages": [user, dict(answer[0], weight=1), user]}), "has unknown keys: weight"),
        (line(input={"messages": [user], "tools": [{"type": "web_search"}]}), "`input.tools` is an array of function tools"),
        (line(preferred_output=answer + answer), "`preferred_output` is an array of one assistant message"),
        (line(preferred_output=[user]), "`preferred_output` is an array of one assistant message"),
        (line(preferred_output=[dict(answer[0], weight=1)]), "preferred_output[0] (assistant) has unknown keys: weight"),
        (line(preferred_output=answer, non_preferred_output=answer), "are the same message"),
        (line(preferred_output=[{"role": "assistant", "content": [{"type": "image_url", "image_url": {"url": "x"}}]}]),
         "array of text parts"),
        (line(non_preferred_output=[{"role": "assistant", "tool_calls": [
            {"type": "function", "function": {"name": "f", "arguments": "[1]"}}]}]), "arguments is a JSON object"),
    ]
    for raw, words in bad:
        try:
            check_preference_line(1, raw)
            check("preference refused: %s" % words, False)
        except ValueError as e:
            check("preference refused: %s" % words, words in str(e))

    # a pair is two sequences of at most half max_seq_len each
    ex = examples[0]
    p = len(tok.render(ex[1], ex[2], True))
    prompt, pref, nonpref, cut = tokenize_pair(tok, ex, 2 * (p + 5) + 1)
    check("a pair is cut at half max_seq_len", cut and len(prompt) == p and len(pref) == 5 and len(nonpref) == 5)
    try:
        tokenize_pair(tok, ex, 2 * p)
        check("an input that fills half max_seq_len is refused", False)
    except ValueError as e:
        check("an input that fills half max_seq_len is refused", "fills half of max_seq_len" in str(e))

    # two answers that differ only past the cut are the same pair once cut:
    # refused, naming the line, and never counted; a difference the cut
    # keeps is a pair
    common = "x" * 400

    def pair_line(a, b):
        return json.dumps({"input": {"messages": [{"role": "user", "content": "q"}]},
                           "preferred_output": [{"role": "assistant", "content": a}],
                           "non_preferred_output": [{"role": "assistant", "content": b}]})

    late = check_preference_line(1, pair_line(common + "a", common + "b").encode())
    try:
        tokenize_pair(tok, late, 256)
        check("answers the same once cut are refused", False)
    except ValueError as e:
        check("answers the same once cut are refused", "the same once cut to max_seq_len" in str(e))
    early = tokenize_pair(tok, check_preference_line(1, pair_line("a" + common, "b" + common).encode()), 256)
    check("answers that differ within the cut are kept, cut", early[3] and early[1] != early[2]
          and len(early[0]) + len(early[1]) == 128)
    cut_run = os.path.join(tmp, "run-dpo-cut")
    os.makedirs(cut_run)
    cut_file = os.path.join(tmp, "cut.jsonl")
    with open(cut_file, "w") as f:
        f.write(pair_line("a" + common, "b" + common) + "\n" + pair_line(common + "a", common + "b") + "\n")
    cut_cfg = parse_config(dict(dpo, run_dir=cut_run, output_dir=os.path.join(cut_run, "adapter"),
                                training_file=cut_file, max_seq_len=256))
    try:
        validate(cut_cfg, tok, Progress(cut_run))
        check("a file with a pair the cut makes one is refused", False)
    except Refused as e:
        check("a file with a pair the cut makes one is refused, naming its line",
              e.code == EXIT_DATASET and [x["line"] for x in e.errors] == [2]
              and "the same once cut" in e.errors[0]["error"] and "line 2" in str(e))
    with open(os.path.join(cut_run, VALIDATION)) as f:
        v = json.load(f)
    check("and it is never counted", not v["ok"] and v["training_file"]["errors"][0]["line"] == 2
          and v["training_file"]["sequences"] == 1
          and v["training_file"]["tokens"] == len(early[0]) + len(early[1]) + len(early[2]))

    # the count: the prompt once, each output once; and the trainer's count
    # of a collated micro-batch is the same
    run = os.path.join(tmp, "run-dpo")
    os.makedirs(run)
    cfg = parse_config(dict(dpo, run_dir=run, output_dir=os.path.join(run, "adapter"),
                            training_file=SAMPLE_PREFERENCE, validation_file=SAMPLE_PREFERENCE))
    events = Progress(run)
    sets = validate(cfg, tok, events)
    pairs = [tokenize_pair(tok, ex, cfg["max_seq_len"]) for ex in examples]
    want = sum(len(a) + len(b) + len(c) for a, b, c, _ in pairs)
    with open(os.path.join(run, VALIDATION)) as f:
        v = json.load(f)
    t = v["training_file"]
    check("dpo validation: a pair counts its prompt once and each output once",
          v["ok"] and t["tokens"] == want and t["examples"] == 4 and t["sequences"] == 4 and sets["examples"] == 4
          and sorted(sets["training_file"][0]) == ["chosen_ids", "prompt_ids", "rejected_ids"]
          and v["validation_file"]["tokens"] == want)
    with open(os.path.join(run, "progress.jsonl")) as f:
        check("dpo validation: the validated event's tokens", json.loads(f.readline())["tokens"] == want)
    width = max(len(a) + max(len(b), len(c)) for a, b, c, _ in pairs)

    def pad(row):
        return row + [0] * (width - len(row))

    attention = _Mask([pad([1] * (len(a) + len(b))) for a, b, c, _ in pairs]
                      + [pad([1] * (len(a) + len(c))) for a, b, c, _ in pairs])
    completion = _Mask([pad([0] * len(a) + [1] * len(b)) for a, b, c, _ in pairs]
                       + [pad([0] * len(a) + [1] * len(c)) for a, b, c, _ in pairs])
    check("the trainer counts a micro-batch of pairs as validation does", pair_tokens(attention, completion) == want)
    try:
        validate(parse_config(dict(dpo, run_dir=run, output_dir=os.path.join(run, "adapter"), training_file=SAMPLE)),
                 tok, events)
        check("a chat file under dpo is refused", False)
    except Refused as e:
        check("a chat file under dpo is refused", e.code == EXIT_DATASET and len(e.errors) == 4)

    e = step_event(3, 10, 400, 0.312345, {"loss": 0.69, "rewards/chosen": 0.1, "rewards/rejected": -0.2,
                                          "rewards/accuracies": 0.75, "rewards/margins": 0.3})
    check("a dpo step carries its rewards", e["rewards"] == {"chosen": 0.1, "rejected": -0.2, "accuracy": 0.75,
                                                             "margin": 0.3}
          and e["trained_tokens"] == 400 and e["epoch"] == 0.3123 and json.dumps(e, allow_nan=False))
    check("a supervised step carries none", "rewards" not in step_event(3, 10, 400, 0.3, {"loss": 1.2}))
    check("rewards that are not finite are left out", "rewards" not in step_event(
        3, 10, 400, 0.3, {"loss": 1.2, "rewards/chosen": float("nan"), "rewards/rejected": 0.0,
                          "rewards/accuracies": 0.0, "rewards/margins": 0.0}))


def self_test():
    """Checks this program with no GPU, weights or network: the config, the
    dataset format, auto hyperparameters, which tokens are trained, and the
    run directory's files. Imports nothing beyond the standard library."""
    checks = []

    def check(name, ok):
        checks.append(name)
        if not ok:
            raise AssertionError(name)

    def refused(raw, code, words):
        try:
            parse_config(raw)
        except Refused as e:
            return e.code == code and words in str(e)
        return False

    with tempfile.TemporaryDirectory() as tmp:
        run = os.path.join(tmp, "run")
        os.makedirs(run)
        good = {"version": 1, "method": "supervised", "base": "/weights", "training_file": "/data/train.jsonl",
                "run_dir": run, "output_dir": os.path.join(run, "adapter"), "max_seq_len": 2048,
                "hyperparameters": {"n_epochs": "auto", "learning_rate_multiplier": 0.5, "batch_size": 8}, "seed": 7}
        c = parse_config(good)
        check("config parses", c["batch_size"] == 8 and c["n_epochs"] == "auto" and c["validation_file"] is None)
        dpo = dict(good, method="dpo", hyperparameters={"n_epochs": 2, "beta": 0.25})
        d = parse_config(dpo)
        check("config: dpo parses, with its beta", d["method"] == "dpo" and d["beta"] == 0.25 and d["n_epochs"] == 2)
        check("config: dpo's beta is auto when left out",
              parse_config(dict(dpo, hyperparameters={}))["beta"] == "auto")
        check("config: a supervised config has no beta", "beta" not in c)
        check("config: beta is dpo's", refused(
            dict(good, hyperparameters={"beta": 0.1}), EXIT_CONFIG, "not beta"))
        for b in (0, -0.1, 2.5, True, "0.1", float("nan")):
            check("config: beta %r is refused" % (b,), refused(
                dict(dpo, hyperparameters={"beta": b}), EXIT_CONFIG, "beta is a number above 0, at most 2"))
        check("config: beta 2 is the most", parse_config(dict(dpo, hyperparameters={"beta": 2}))["beta"] == 2.0)
        check("config: dpo's unknown hyperparameter", refused(
            dict(dpo, hyperparameters={"l2_multiplier": 0.1}), EXIT_CONFIG, "l2_multiplier"))
        check("config: the digest holds the method", config_digest(c) != config_digest(parse_config(dict(good, method="dpo"))))
        check("config: unknown method", refused(dict(good, method="rl"), EXIT_CONFIG, "method is one of"))
        check("config: unknown key", refused(dict(good, lora_rank=64), EXIT_CONFIG, "lora_rank"))
        check("config: unknown hyperparameter", refused(
            dict(good, hyperparameters={"n_epochs": 1, "warmup": 3}), EXIT_CONFIG, "warmup"))
        check("config: relative path", refused(dict(good, base="weights"), EXIT_CONFIG, "base is an absolute path"))
        check("config: epochs range", refused(
            dict(good, hyperparameters={"n_epochs": 0}), EXIT_CONFIG, "n_epochs is an integer"))
        check("config: batch is no bool", refused(
            dict(good, hyperparameters={"batch_size": True}), EXIT_CONFIG, "batch_size"))
        check("config: multiplier above 0", refused(
            dict(good, hyperparameters={"learning_rate_multiplier": 0}), EXIT_CONFIG, "learning_rate_multiplier"))
        check("config: version", refused(dict(good, version=2), EXIT_CONFIG, "version"))
        check("config: output is not the run", refused(dict(good, output_dir=run), EXIT_CONFIG, "output_dir"))
        check("config: digest is stable", config_digest(c) == config_digest(parse_config(json.loads(json.dumps(good)))))

        hp = resolve_hyperparameters(parse_config(dict(good, hyperparameters={})), 10)
        check("auto: few examples, more epochs", hp["n_epochs"] == 10 and hp["batch_size"] == 1)
        hp = resolve_hyperparameters(parse_config(dict(good, hyperparameters={})), 1000)
        check("auto: three epochs", hp["n_epochs"] == 3 and hp["batch_size"] == 2 and hp["learning_rate"] == BASE_LEARNING_RATE)
        hp = resolve_hyperparameters(parse_config(dict(good, hyperparameters={})), 20000)
        check("auto: many examples, one epoch", hp["n_epochs"] == 1 and hp["batch_size"] == 40)
        hp = resolve_hyperparameters(c, 100)
        check("given: steps and checkpoints", hp["total_steps"] == 13 * 3 and hp["save_steps"] == 4
              and hp["learning_rate"] == BASE_LEARNING_RATE * 0.5)
        hp = resolve_hyperparameters(c, 100, 150)
        check("steps count the sequences, epochs the examples", hp["n_epochs"] == 3 and hp["total_steps"] == 19 * 3)

        def text(labels):
            return "".join(chr(x) for x in labels if x != -100)

        examples, errors = read_dataset(SAMPLE)
        check("sample: every line valid", not errors and len(examples) >= 3)
        tok = _TemplateTokenizer()
        for ex in examples:
            seqs = tokenize_example(tok, ex, 4096)
            want = "".join(ex[1][k]["content"] + "<|im_end|>\n" for k in ex[3])
            check("sample line %d: one sequence, trained on its assistant messages alone" % ex[0],
                  len(seqs) == 1 and text(seqs[0][1]) == want)
        ex = check_line(1, json.dumps({"messages": [
            {"role": "user", "content": "a"}, {"role": "assistant", "content": "b", "weight": 0},
            {"role": "user", "content": "c"}, {"role": "assistant", "content": "d"}]}).encode())
        check("weight 0 is not trained", ex[3] == [3])
        seqs = tokenize_example(_UnstableTokenizer(), ex, 4096)
        check("a template that drops earlier turns: the last one trains",
              len(seqs) == 1 and text(seqs[0][1]) == "d<|im_end|>\n")
        seqs = tokenize_example(_UnstableTokenizer(), check_line(1, json.dumps({"messages": [
            {"role": "user", "content": "a"}, {"role": "assistant", "content": "b"},
            {"role": "user", "content": "c"}, {"role": "assistant", "content": "d"}]}).encode()), 4096)
        check("a template that drops earlier turns: each trained turn its own sequence",
              [text(l) for _, l, _ in seqs] == ["b<|im_end|>\n", "d<|im_end|>\n"]
              and "".join(chr(x) for x in seqs[0][0]).endswith("assistant\nb<|im_end|>\n"))
        line, msgs, tools, trained = examples[0]
        at = len(tok.render(msgs[:trained[0]], tools, True)) + 5
        ((ids, labels, cut),) = tokenize_example(tok, examples[0], at)
        check("truncated to max_seq_len", len(ids) == at and cut and sum(x != -100 for x in labels) == 5)
        try:
            tokenize_example(tok, examples[0], at - 5)
            check("an example with nothing to train within max_seq_len is refused", False)
        except ValueError as e:
            check("an example with nothing to train within max_seq_len is refused", "max_seq_len" in str(e))

        bad = [
            (b"", "empty"),
            (b"{not json", "not JSON"),
            (b"[1]", "not a JSON object"),
            (b'{"prompt":"a","completion":"b"}', "unknown keys"),
            (b'{"messages":[]}', "non-empty array"),
            (b'{"messages":[{"role":"user","content":"a"}]}', "no assistant message"),
            (b'{"messages":[{"role":"robot","content":"a"}]}', "role is one of"),
            (b'{"messages":[{"role":"user","content":"a"},{"role":"assistant","content":"b","weight":2}]}', "weight is 0 or 1"),
            (b'{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"x"}}]},'
             b'{"role":"assistant","content":"b"}]}', "array of text parts"),
            (b'{"messages":[{"role":"user","content":"a"},{"role":"assistant","content":null}]}', "content is a string"),
            (b'{"messages":[{"role":"user","content":"a"},{"role":"assistant","tool_calls":[{"type":"function",'
             b'"function":{"name":"f","arguments":"[1]"}}]}]}', "arguments is a JSON object"),
            (b'{"messages":[{"role":"tool","content":"a"},{"role":"assistant","content":"b"}]}', "tool_call_id"),
            (b'{"messages":[{"role":"user","content":"a","weight":1},{"role":"assistant","content":"b"}]}', "unknown keys: weight"),
            (b"\xff", "not UTF-8"),
        ]
        for raw, words in bad:
            try:
                check_line(1, raw)
                check("refused: %r" % raw, False)
            except ValueError as e:
                check("refused: %s" % words, words in str(e))

        path = os.path.join(tmp, "mixed.jsonl")
        with open(path, "wb") as f, open(SAMPLE, "rb") as s:
            f.write(s.read() + b'{"messages":[]}\n')
        examples, errors = read_dataset(path)
        check("a file's bad line is named", len(errors) == 1 and errors[0]["line"] == len(examples) + 1)

        c = parse_config(dict(good, training_file=path))
        events = Progress(run)
        try:
            validate(c, tok, events)
            check("validate refuses a file with a bad line", False)
        except Refused as e:
            check("validate refuses a file with a bad line", e.code == EXIT_DATASET and len(e.errors) == 1)
        with open(os.path.join(run, "validation.json")) as f:
            check("validation.json names the line", json.load(f)["training_file"]["errors"][0]["line"] == len(examples) + 1)
        c = parse_config(dict(good, training_file=SAMPLE, validation_file=SAMPLE))
        sets = validate(c, tok, events)
        with open(os.path.join(run, "validation.json")) as f:
            v = json.load(f)
        check("validation.json: ok", v["ok"] and v["training_file"]["sequences"] == len(sets["training_file"])
              and v["training_file"]["examples"] == sets["examples"]
              and v["validation_file"]["tokens"] == v["training_file"]["tokens"])
        events.write({"type": "step", "step": 1, "total_steps": 3, "loss": 1.5, "trained_tokens": 120, "epoch": 0.3333})
        with open(os.path.join(run, "progress.jsonl")) as f:
            lines = [json.loads(x) for x in f]
        check("progress.jsonl: one event a line", [e["type"] for e in lines] == ["validated", "step"]
              and lines[0]["tokens"] == v["training_file"]["tokens"])

        dpo_checks(check, tmp, dpo, tok)

        hold_run(c)
        hold_run(c)
        try:
            hold_run(parse_config(dict(good, seed=8)))
            check("a run directory holds to its config", False)
        except Refused as e:
            check("a run directory holds to its config", e.code == EXIT_CONFIG)

        with open(os.path.join(run, "run.json")) as f:
            check("run.json: whole, no temporary left", "config_sha256" in json.load(f)
                  and not os.path.exists(os.path.join(run, "run.json.tmp")))

        # progress.jsonl: a line a stop cut short is cut off on the next open
        with open(os.path.join(run, "progress.jsonl"), "ab") as f:
            f.write(b'{"type":"step","step":2,"tot')
        Progress(run).write({"type": "checkpoint", "step": 2})
        with open(os.path.join(run, "progress.jsonl")) as f:
            lines = [json.loads(x) for x in f]
        check("progress.jsonl: a torn last line is cut off, the next event whole",
              [e["type"] for e in lines] == ["validated", "step", "checkpoint"])

        # checkpoints: whole only with voice's marker, the trainer's state
        # parseable and at its step; a cut-short one is passed over
        def save(step, state=True):
            d = os.path.join(run, "checkpoints", "checkpoint-%d" % step)
            os.makedirs(os.path.join(d, "sub"), exist_ok=True)
            with open(os.path.join(d, "adapter_model.safetensors"), "wb") as f:
                f.write(b"x" * step)
            with open(os.path.join(d, "sub", "extra.bin"), "wb") as f:
                f.write(b"y")
            if state:
                with open(os.path.join(d, "trainer_state.json"), "w") as f:
                    json.dump({"global_step": step}, f)
            return d

        check("no checkpoint yet", latest_checkpoint(run) is None)
        mark_complete(save(4), 4)
        check("a marked checkpoint is whole", latest_checkpoint(run)[0] == 4)
        d8 = save(8)
        check("a checkpoint with no marker is passed over", latest_checkpoint(run)[0] == 4)
        mark_complete(d8, 8)
        check("marked, it is the newest", latest_checkpoint(run)[0] == 8)
        open(os.path.join(d8, "trainer_state.json"), "w").close()
        check("an empty trainer_state.json falls back to the one before", latest_checkpoint(run)[0] == 4)
        with open(os.path.join(d8, "trainer_state.json"), "w") as f:
            f.write('{"global_step": 8, "log_hist')
        check("a partial trainer_state.json falls back", latest_checkpoint(run)[0] == 4)
        with open(os.path.join(d8, "trainer_state.json"), "w") as f:
            json.dump({"global_step": 8}, f)
        check("restored, whole again", latest_checkpoint(run)[0] == 8)
        with open(os.path.join(d8, "adapter_model.safetensors"), "ab") as f:
            f.write(b"more")
        check("a file not the size its marker names falls back", latest_checkpoint(run)[0] == 4)
        with open(os.path.join(d8, COMPLETE), "w") as f:
            f.write('{"step": 8, "fi')
        check("a partial marker falls back", latest_checkpoint(run)[0] == 4)
        d12 = save(12, state=False)
        mark_complete(save(16), 16)
        with open(os.path.join(run, "checkpoints", "checkpoint-16", COMPLETE), "w") as f:
            json.dump({"step": 12, "files": {"trainer_state.json": 16}}, f)
        check("a marker for another step falls back", latest_checkpoint(run)[0] == 4)
        with open(os.path.join(run, "checkpoints", "checkpoint-16", COMPLETE), "w") as f:
            f.write("[16]")
        check("a marker that is not an object falls back", latest_checkpoint(run)[0] == 4)
        clear_after(run, latest_checkpoint(run))
        check("the checkpoints past the one resumed from are removed",
              [st for st, _ in checkpoints(run)] == [4] and not os.path.exists(d12))
        clear_after(run, None)
        check("starting afresh removes them all", checkpoints(run) == [])

        base = os.path.join(tmp, "base")
        os.makedirs(base)
        for n in ("config.json", "model.safetensors", "tokenizer.json"):
            open(os.path.join(base, n), "w").close()
        check_base(base)
        checks.append("a base of safetensors is taken")
        open(os.path.join(base, "pytorch_model.bin"), "w").close()
        try:
            check_base(base)
            check("a base with a pickle is refused", False)
        except Refused as e:
            check("a base with a pickle is refused", e.code == EXIT_BASE and "pytorch_model.bin" in str(e))
        os.unlink(os.path.join(base, "pytorch_model.bin"))

        # validation.json is this start's alone: a refusal of any kind
        # replaces an ok report, and says why
        report = os.path.join(run, VALIDATION)

        def phase(**kw):
            c = parse_config(dict(good, base=base, **kw))
            try:
                validation_phase(c, Progress(run), load=lambda _b: tok)
                code = EXIT_DONE
            except Refused as e:
                code = e.code
            with open(report) as f:
                return code, json.load(f)

        code, v = phase(training_file=SAMPLE)
        check("validation_phase: ok", code == EXIT_DONE and v["ok"] and v["training_file"]["examples"] == 4)
        empty = os.path.join(tmp, "empty.jsonl")
        open(empty, "w").close()
        code, v = phase(training_file=empty)
        check("an emptied dataset replaces the ok report", code == EXIT_DATASET and not v["ok"]
              and "no lines" in v["error"] and v["training_file"]["examples"] == 0)
        phase(training_file=SAMPLE)
        code, v = phase(training_file=os.path.join(tmp, "missing.jsonl"))
        check("an unreadable dataset replaces the ok report", code == EXIT_DATASET and not v["ok"]
              and "cannot be read" in v["error"])
        phase(training_file=SAMPLE)
        code, v = phase(training_file=SAMPLE, validation_file=empty)
        check("an empty validation file is named", code == EXIT_DATASET and not v["ok"]
              and v["validation_file"]["error"] and v["training_file"]["examples"] == 4)
        phase(training_file=SAMPLE)
        open(os.path.join(base, "model.bin"), "w").close()
        code, v = phase(training_file=SAMPLE)
        check("a refused base replaces the ok report", code == EXIT_BASE and not v["ok"] and "model.bin" in v["error"])
        os.unlink(os.path.join(base, "model.bin"))
        phase(training_file=SAMPLE)

        def broken(_b):
            raise OSError("tokenizer.json is truncated")
        try:
            validation_phase(parse_config(dict(good, base=base, training_file=SAMPLE)), Progress(run), load=broken)
            check("a tokenizer that fails to load replaces the ok report", False)
        except OSError:
            with open(report) as f:
                v = json.load(f)
            check("a tokenizer that fails to load replaces the ok report", not v["ok"] and "truncated" in v["error"])

    print("self-test: ok, %d checks" % len(checks))
    return EXIT_DONE


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except AssertionError as e:
        print("self-test: failed: %s" % e, file=sys.stderr)
        sys.exit(EXIT_FAILED)
