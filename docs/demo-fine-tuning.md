# Demo: fine-tuning

A walk-through of voice's fine-tuning end to end: a small dataset copied
onto a node, a job that trains a LoRA adapter over Qwen3-0.6B there, and the
fine-tuned model asked a question beside its base. The design is
[`design/fine-tuning.md`](design/fine-tuning.md); the script that runs it
is [`scripts/demo-fine-tuning.sh`](../scripts/demo-fine-tuning.sh).

## What it needs

- A voice whose api serves fine-tuning jobs (`/v1/fine_tuning/jobs`, in
  main since [hale-lang/voice#309](https://github.com/hale-lang/voice/pull/309)).
- A trainer runtime pinned, `unsloth-0.1.0-cuda` or `unsloth-0.2.0-cuda`
  ([`runtimes/README.md`](../runtimes/README.md#unsloth)), and a base whose
  recipe carries a training figure: `qwen3-0.6b`
  ([`recipes/README.md`](../recipes/README.md#training-figures)), as a
  catalog model of that id the project's key may use.
- A node with an NVIDIA GPU the trainer runs on (a DGX Spark's GB10, say)
  that registered it keeps training seats, takes them on demand
  (`training-on-demand`: install the node at this revision) and serves
  adapters, and declares
  an `inbox` source you can scp into
  ([An inbox for datasets](adding-a-node.md#an-inbox-for-datasets):
  `~/.voice/node-data/inbox` unless its capabilities file names another).
- An account the training placement spends, which the project may spend.

## Run it

```sh
export VOICE_API=http://voice.example:8080
export VOICE_ADMIN_TOKEN=va-...        # voice-api admin-token
export VOICE_KEY=vk-...                # a project key
export NODE=node-a                     # the node's id in voice
export NODE_SSH=me@node-a.example:.voice/node-data/inbox
export VOICE_ACCOUNT=local             # the training placement's account
scripts/demo-fine-tuning.sh
```

It takes the dataset as its argument, [`demo/fine-tuning/style.jsonl`](../demo/fine-tuning/style.jsonl)
when none is given: 80 everyday questions, each answered in exactly three
bullet points and the line `— trained by voice`, a habit no base model has.
It holds the organisation's own writing, as training data must
([the data rule](design/fine-tuning.md)).

## What you'll see

1. **The dataset reaches the node.** The script copies the file into the
   inbox under a hidden name of its own and publishes it as
   `<sha256>.jsonl`, never replacing a file already there (one of that name
   with the same digest is the same dataset, and is used; one with another
   is left alone, and the script stops). It declares it
   (`POST /v1/datasets`, by its sha256 and size), and waits while its
   status goes `waiting`, `adopting`, then held by the node: the node scans
   its inbox every 10 s, hashes a file once it holds still, and copies it
   into its store once a dataset names its digest. About half a minute.
2. **The node is handed to training.** A training placement for
   `qwen3-0.6b` on the node (`ft-demo-<node>-<unix time>`: a removed
   placement's id stays taken), unless one there already takes the base
   (lists it, or lists no base and holds the memory for a training figure
   of the base's that its trainer reads: such a placement was sized as it
   was made, and a base added since may need more). It reserves
   the recipe's training figure, 7.0 GB, and has one seat, which pulls the
   trainer image (about 3.7 GB compressed, once per node) and fetches no
   base until a job runs.
3. **The job runs.** `POST /v1/fine_tuning/jobs`, then its events as they
   come: `queued` until the seat stands by (its trainer pulled), then
   `validating_files`, first while the node fetches the base's weights
   (1.5 GB; the script prints how far, from the job's `voice.waiting`;
   once per node, as the node keeps them in its store), then while it
   counts the file (80 examples, 5,674 tokens), `running` with a line a
   step and its loss (246 steps: three epochs of 82 sequences, a batch of
   one), and `succeeded`. Training takes a few minutes on a GB10; the
   first run's downloads take what the node's link gives them, and a run
   of the same base after it fetches nothing.
4. **The fine-tuned model.** The job names it, `ft:qwen3-0.6b:style:<8 hex>`,
   and the script prints the placement that serves it on the node that
   trained it (the job's `voice.node`: any training node holding the
   dataset may take the job), which alone holds its adapter, one for the
   base if nothing serves it yet, and a loop
   that asks both the same question. The base answers as it always has
   (Qwen3 thinks first, then writes free prose); the fine-tuned model
   answers in three bullets and signs off `— trained by voice`.

Ctrl-C stops the script's watching, not the job:
`GET /v1/fine_tuning/jobs/<id>` and its `/events` go on answering. The
admin UI's Fine-tuning screen shows the same job and its loss.

## When it waits

A queued job says what it waits for (`voice.waiting`, and an event each
time that changes): `placement` (no training placement takes the base
under an account the job may spend), `busy` (the placement's seat not
standing by yet, its trainer still being pulled, or another job running),
`disk` (the node's disk cannot hold the base's weights it does not have
and the run's output), `adopting` or `dataset` (the file is not in the
node's store yet, with the nodes to scp it to). A job a placement took
waits `fetching` while the node fetches its base, with how far; a base
the node cannot fetch fails the job, `base_fetch_failed`, saying why. The
design's [Where a job's data is](design/fine-tuning.md#where-a-jobs-data-is)
and [Training placement](design/fine-tuning.md#training-placement) say
each.
