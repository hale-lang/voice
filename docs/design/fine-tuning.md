# Fine-tuning

Implementation status: in part. Merged: this design
[#302](https://github.com/hale-lang/voice/pull/302); the node's inbox
source [#305](https://github.com/hale-lang/voice/pull/305) (migration 59);
datasets on the api [#306](https://github.com/hale-lang/voice/pull/306)
(migration 60); the trainer image
[#304](https://github.com/hale-lang/voice/pull/304), its runtime
`unsloth-0.1.0-cuda` shipped with the training placement
[#307](https://github.com/hale-lang/voice/pull/307); trained recipes and
their serving [#303](https://github.com/hale-lang/voice/pull/303). Not
built yet: jobs (slice 6), and so runs, `/v1/fine_tuning/jobs`, billing
and `RuntimeCreate.methods`; DPO (slice 8). No recipe voice ships carries
a training figure yet. Notes marked "As built" say where what shipped
differs from what follows.

Proposed, 2026-12-11. Decided with the operator the same day
([hale-lang/voice#295](https://github.com/hale-lang/voice/issues/295)); the
first iteration's data rule was approved the same day.

A caller starts a **job**: a base model, a dataset, a method. The job runs
on a **training placement**, a kind of placement the operator hands to
training. It produces a **trained recipe**: the base plus a LoRA adapter,
each file pinned by its sha256. The operator places it like any model.

Training data is the organisation's own material or, later, the model's own
samples. Voice does not plan, enable or document training on another
provider's model outputs (no distillation): a standing rule of the operator.

## What the operator decided

- **Methods.** LoRA SFT, then DPO, on the same job object; RL against
  tests later.
- **Trainer.** A voice-built Unsloth container, pinned by digest, as
  sd-server is.
- **Caller API.** OpenAI-shaped `/v1/fine_tuning/jobs`, a compatibility
  surface, extended only by the `voice` object.
- **Output.** A `trained` recipe, which the operator places.
- **Identity is the digest; transport is the node's business.** A dataset
  is a sha256. How its bytes reach a node never reaches the job. A recipe
  already works this way, and the fetcher already lands every file in
  `blobs/<sha256>` ([`node/fetch.hl`](../../node/fetch.hl)).
- **The first iteration's data rule.** Datasets reach nodes only by the
  operator's scp into a node's `inbox` source. The node adopts a file into
  its store only for a digest a dataset declares. A job names its dataset,
  never a node, and runs only where the dataset's digest is held.

## Data

### Datasets

A dataset is one JSONL file, scoped to a project and created on the caller
plane. It is a record of a digest, never the bytes: the api never holds or
reads a dataset's content.

- `format`: `chat` (SFT, a `messages` array per line) or `preference` (DPO,
  a prompt with a preferred and a non-preferred answer per line, in
  OpenAI's shape; see [DPO](#dpo)).
- `sha256` and `bytes`: what the file is. A node uses a file only if its
  sha256 matches, whichever way it arrived.
- `source`: where the bytes come from, with that source's locator. First
  `{"kind": "inbox"}`, which has no locator: the file's name on the node is
  never part of the dataset.
- JSONL only: never code, a pickle or a remote reference.

### Sources live on the node

This follows two axioms: "the node decides what is possible", and "voice
never holds the credential; the engine does, on its node"
(`hub_token_vault` and `api_key_vault` today).

The capabilities file ([`node.yaml`](../../spec/node.yaml), "The
capabilities file") gains `sources`, each named, with a kind:

- `inbox` (first): a directory on the node, `<data>/inbox` unless the file
  names one: an absolute, clean path, never inside `blobs/`. The operator
  scps files there. No credential.
- `git` (later): a host and the repos it allows, with `token_vault`. A
  dataset pins `repo`, `commit` (40 hex) and `path`.
- `s3` (later): an S3-compatible endpoint and bucket, credentials in the
  vault. A dataset pins `key` (and `version_id`). A habitat's storage
  organism is reached this way.

The node declares each source's name and kind with its capabilities
([`protocol.yaml`](../../spec/protocol.yaml): `Capabilities.sources`), never
its path or its secret, and again when the file changes; the api keeps
them with the node's capabilities. Until a kind is built, a source of it is
refused at start (`git` and `s3` today), as is a kind the node does not
know. The coordinator and the brain never see a credential. Later, the
Hugging Face path reads as one more source kind; nothing is refactored for
it now.

As built (#305): a node declares at most 8 sources
(`Capabilities.sources`), and the api keeps a kind it does not know, so a
node upgraded before its api still registers.

### The inbox

**Adoption requires an expected digest, and adopts a copy.** The node
cannot tell from the inbox when an upload is complete: a plain scp can
pause through a whole scan, and the sender keeps its open descriptor and
can go on writing after the node has read, moved or renamed the file. So
the node never adopts a file on its own judgement: it adopts one only when
the api names the file's digest, and the api names only a digest a dataset
declares. A partial file's digest is never declared, with one exception: a
dataset B that begins with the whole of another declared dataset A matches
A's digest and size while its upload is paused just past A's last row. A
digest that matches proves what the bytes are at that moment, never that
the writer is done. So the node never makes the inbox file a blob: it
copies it, and keeps the copy only if the copy has the declared digest. A
writer still holding the original's descriptor can change only the
original, never the blob. In the case above the blob holds exactly A's
bytes, which is A, and B is adopted under its own digest once it is whole.

The node watches each `inbox` source on a thread of its own, every 10 s.
A scan looks at no more than 64 files: it walks the directory from a
cursor that rotates across it, scan by scan, and keeps what it observed
of each file across the rotation, so a directory of more files is covered
in turn and no file is hidden by the per-scan cap.

A node considers at most 512 eligible inbox files, all its sources
together, and every one of them can be reported. Files past that are
ignored and counted (`NodeStatus.inbox.overflow`), and the node logs that
it ignores them, so no file it considers can wait unseen and none it
ignores goes unsaid.

1. **It sees a file.** Only a regular file at the top of the directory
   whose name ends `.jsonl` and does not begin with `.`; never a link, a
   directory, or a file another name links to (more than one hard link):
   the node takes only a file the inbox alone names. A file over 4 GiB is
   logged and left alone.
2. **It hashes the file once it holds still.** Each look at a file is one
   `stat`, and what the node keeps of it is its **key**: name, inode,
   device, size, mtime and ctime. It hashes a file (streamed, 1 MiB at a
   read) only once its key held from one look to the next. The digest is
   kept with that key, so a file is hashed once: a look that finds the
   same key reuses it, and any change of it (a file replaced by another of
   the same size and mtime is another inode, and its ctime moves) drops
   the digest and waits for the file to hold still again.
3. **It reports the file as a candidate.** The inventory
   (`PUT /node/v1/inventory`, [`protocol.yaml`](../../spec/protocol.yaml)
   `Inventory`) gains `inbox`: each candidate's sha256 and bytes, beside
   the store's `blobs`. The api keeps them with the node's inventory
   (`node_inventory.inbox`, [`store.md`](../../spec/store.md) migration
   59). A candidate counts as held by nothing. A coordinator from before
   refuses an inventory with `inbox` (`400`), and the node then reports its
   blobs alone until it next registers.
4. **The api names what to adopt.** The node's assignment
   (`Assignment.adopt`) lists the sha256 of each candidate the node
   reported that some dataset declares, and nothing else. The api
   recomputes the list, and sends the assignment again when it changes,
   when a dataset is created or a node reports its candidates.
5. **The node adopts a named candidate by copying it.** It copies the file
   to a temporary name of the copy's own, `blobs/<sha256>.inbox.<source>`,
   which the inventory never counts: a clone where the filesystem can make
   one, else a plain copy (`cp --reflink=auto` on Linux; `cp -c`,
   clonefile, on macOS, falling back to a plain `cp`). It closes the copy
   and hashes it. Only if the copy's digest and size are the declared ones
   is it made read-only (`chmod a-w`; fetched files are not) and renamed to
   `blobs/<sha256>`; otherwise the copy is removed and the original stays a
   candidate, to be hashed afresh once it holds still. A digest the store
   already holds is never copied again.

   **One adoption at a time.** Adoptions are serialized by one worker per
   node, across all its sources, so no two copies run at once. The
   temporary name is private to its copy all the same: two sources that
   offer the same declared digest never share a path, the first copy to be
   published as `blobs/<sha256>` wins, and the second finds the digest held
   and is dropped.
6. **It reports the blob.** Keeping the copy is keeping a blob
   (`BlobKept`, [`node/inventory.hl`](../../node/inventory.hl)), so the
   node sends its inventory again, the digest now in `blobs`.
7. **It never deletes an inbox file.** The node cannot know that a sender
   is done with a file, however long it has been still: an upload paused
   for an hour may be the sender's only copy of a longer dataset. So the
   original stays, whatever the store holds, and is the sender's or the
   operator's to remove, once the dataset shows the node in `held_by`.
   The node's status lists each original whose digest the store holds as
   safe to remove: safe for the store, which no longer needs it; whether a
   sender is still writing it is the sender's to know. One that changes
   is a new candidate under its new digest once it holds still: B, in the
   case above.

A file in the inbox that no dataset declares stays there, reported, and is
never copied. Datasets are created on the caller plane and the files are
copied onto the node in either order.

**Copied, never moved or linked.** A move would hand the store the very
inode a sender may still be writing through its descriptor; a hard link
would too, and scp to an existing name truncates and rewrites that inode.
A copy is a new inode no writer holds, and its digest is taken from it as
it rests in the store. A copy works across filesystems, so the inbox need
not be on the data directory's. **Disk:** an inbox on the data
directory's filesystem, where that filesystem can clone (APFS, btrfs,
XFS with reflink), costs its bytes once: the clone shares them with the
original until the original changes. Anywhere else (ext4, or another
filesystem than the data directory's) an adopted file is on disk twice,
the original and the blob, until the operator removes the original. A
copy the node's free disk cannot hold waits, and the node logs why.

The node logs each candidate and each adoption (the name, the digest,
the size), and records in `inbox.json` in its data directory what its
local API serves (`GET /node/v1/status`,
[`node.yaml`](../../spec/node.yaml) `NodeStatus.inbox`): `waiting`, the
files waiting, each with its digest; `originals`, the inbox files whose
digest the store holds, safe to remove (`InboxOriginal`); and `adopted`,
the last 16 adopted; and `overflow`, the eligible files past the 512 the
node considers. The operator who sent a file reads its digest there, and
which originals may go.

The node makes the inbox when it is missing, the node's user's alone
(0700).

`practice` **Send under a hidden name and rename.** `rsync` writes to a
dot-name and renames it at the end; scp to a dot-name and then `mv` does
the same. The sender has closed the file before it enters the watched
names, so the node never hashes a partial file, and a prefix of another
dataset is never adopted on the way. Adoption is safe without it, since
the blob is a copy checked after it is made, but each pause of a plain
scp costs a hash.

### Where a job's data is

A job names its dataset by id, and a dataset is pinned to a sha256. Where
the job runs is decided when it is assigned:

- **The job names a digest, never a node.** Callers never name a node.
- **Of the training placements free to take the job, jobs in the order
  they were queued, only those whose node's inventory holds the digest
  are eligible:** the training file's and, when the job names one, the
  validation file's.
- **A job no holder can take stays `queued`, and says why**
  (`voice.waiting.reason`): `placement`, no training placement lists its
  base under an account it may spend; `method`, no such placement's
  trainer trains the job's method ("no training placement's trainer runs
  dpo: place one on unsloth-0.2.0 or later"); `busy`, the placements whose node
  holds its files are not free (each saying why: another job, its base
  still fetched, its node down); `adopting`, its file is in a node's inbox
  and being taken into the store; `dataset`, no training node holds it,
  with the nodes that do (`held_by`) and the training nodes to scp it into
  the inbox of (`scp_to`). Each change of it is an event.
- A dataset's `held_by` is read from the inventories when it is read: the
  nodes whose last report lists its sha256 at its size in `blobs`, after
  adoption. A candidate is never held; the nodes whose inbox holds it are
  the dataset's `inbox`, and its `status` is `waiting`, `adopting` or
  `held`.

Later steps change neither the API nor the job object, because a job names
only a digest: first a node-to-node fetch from a holder, then a habitat
storage organism behind the `s3` source kind.

The same rule places a trained recipe: only on nodes whose inventory holds
the adapter's blobs, at first the training node alone.

## Training placement

`PlacementCreate.kind` gains `training`, beside dynamic placement's `pinned`
and `dynamic` ([`dynamic-placement.md`](./dynamic-placement.md), the `kind`
its slice 4 adds). A training placement names:

- one node;
- `models`: the base catalog models it may train;
- `account`: what its runs spend.

**Fit.**

- Only a recipe whose safetensors variant carries a **`training` block** can
  be a base: `{memory_bytes, max_seq_len}` (`RecipeVariant.training`). It is
  one hand-measured figure for voice's fixed method (QLoRA, rank 16, a fixed
  sequence length), so the "one figure" rule holds.
- The placement holds the **largest** training figure among its bases, as a
  dynamic placement holds its largest model's footprint: one run at a time.
- Disk is checked for every base together, as a dynamic placement's models
  are.

As built (#307): `models` takes 1 to 8 bases, each generative and with a
training figure on some variant; a refusal names the model. Disk counts
the bases' weights together, and a runtime's archive when its runtime
declares one (`unheld_runtime`). The trainer declares none: it is a
container image, and placement counts no image's size, so a node that has
room for the weights can take the placement and then fail to pull the
trainer, its seat down with Docker's reason (the image is about 7 GB
unpacked, [`runtimes/README.md`](../../runtimes/README.md)). A documented
limit; counting a declared image size is a possible follow-up. A training
placement takes no serving claim, so a pinned or dynamic placement of the
same base may sit beside it, each counting the other's memory.

**Seats.** Each base gets a seat with `contract: training`, on standby
(`ManagedConfig.standby`, [`protocol.yaml`](../../spec/protocol.yaml)): the
node fetches and verifies the base's weights and the trainer's image when
the placement is made, and starts nothing. Downloads are the placement's,
never a run's. A base's weights are on the node when its seat's `verified`
(`SeatState.verified`) is the key of the config the api assigned it, and a
run is assigned only to such a seat. A training seat consumes no queue: a
run is no ticket. The api assigns a training placement only to a node that
registered the `training` feature (`Registration.features`).

As built (#307): a training seat is `<placement>-<n>`, the base's variant
on the trainer runtime, with no `serves`, so eligibility, `/v1/models`
and queue planning never see it, and the brain holds it, pulling no
queue. `training` is a seat contract only, never a catalog model's
(`ModelContract` is unchanged). A node that re-registers without the
`training` feature is sent its training seats disabled. A seat is ready
to train only when it stands by with `verified` equal to its config's
`inputs_key` (lib/work `inputs_verified`; the api's `training_unready`
says why not).

**Runs are durable Postgres rows.** State stays in Postgres. They are not
tickets on the work queues ([`queue-routing.md`](./queue-routing.md)): no
api instance holds a caller across a multi-hour run.

**Assignment.** The api tries to assign runs after any of these commits:

- a job is created, or a run ends;
- a training placement is made;
- a node with one registers;
- a node's inventory holds a digest it did not (an adoption);
- a training seat reports a `verified` that newly matches the key of the
  config it was assigned: a placement made where its base and dataset were
  already on disk fetches nothing and reports no new inventory, and this is
  the report that makes it eligible;
- a training seat's node applies an assignment version it had not: a seat
  whose run ended is ready again only once its node has applied the
  assignment that took the run away, so that report is what frees it;
- a node with a training placement comes back up: the api's down→up
  transition, its first heartbeat after it was marked down, whatever its
  assignment version. A node that returns with the same version, its base
  verified and the dataset in its inventory reports nothing else new, and
  this is what lets the job waiting for it start.

Each try runs after the write that caused it commits, so it reads it.
Jobs are ordered by a monotonic `seq` the store gives each as it is made,
never by their creation time, which two api instances may stamp out of
order. For each free training placement it takes the first `queued` job by
`seq` that placement may take:

- the job's base is one of the placement's `models`, and that seat is
  verified;
- the seat's runtime trains the job's method (`RuntimeCreate.methods`,
  below): a seat that does not is skipped before the claim, so it never
  takes a job its trainer would fail;
- the placement's account is one the job may spend (its `voice.account`, or
  one of its project's accounts);
- the node's inventory holds the job's digests;
- the node is up and not revoked.

A job no free placement can take never holds back one behind it.

**The job is claimed atomically**, in one transaction:

1. take the placement's advisory lock, as a write takes the lock on its
   path;
2. check that none of the placement's seats carries a run;
3. claim the job by a conditional transition: `UPDATE` it to
   `validating_files` and this placement `WHERE` its status is still
   `queued`, `RETURNING` it;
4. write the run into its base seat's config (`ManagedConfig.run`, with
   `standby: false`).

The lock keeps one seat from two runs; the conditional `UPDATE` keeps one
job from two seats, since two api instances, each holding a different
placement's lock, could both pick the same job. Only the instance that
gets the row back writes the run; one that gets nothing lost the job to
another placement, and takes the next. The memory store makes the same
compare-and-set. The run reaches the node through the assignment path that
already exists ([`api/link.hl`](../../api/link.hl) `assign`).

**A run nobody saw end.** The brain fails a run whose seat no longer
carries it, or whose node is revoked, with nothing reported of its end
(`run_lost`). Removing a training placement fails its job the same way.

## A run on the node

The runner ([`node/run.hl`](../../node/run.hl)) runs a training seat's run
as it runs a server, its steps in a file of their own. A run has two
stages, which the api sets in the seat's `ManagedConfig.run.stage`, so the
coordinator decides what runs and a restarted node takes up what its
assignment says:

1. **`validate`.**
   - Verify the dataset's blob against its digest. The base weights are
     already there, fetched with the placement.
   - Check each line against its format's schema, and count its tokens with
     the base model's tokenizer.
   - Report the count. The api resolves the job's epochs on it, reserves
     its budget (below) and sets the stage to `train`, or fails the job.
2. **`train`.**
   - Start the trainer container: by digest, under `--network none`, the
     weights and the dataset mounted read-only, one writable run directory
     (`train/<job>/` in the node's data). Voice writes its config file.
   - Tail the trainer's progress JSONL (step, loss, trained tokens, eval
     loss).
   - Keep checkpoints in the run directory alone, so a run resumes from its
     last one after a node restart. Checkpoints hold trainer state, which
     can include pickles, so they **never** become recipe files.
   - When the run ends, hash `adapter_model.safetensors` and
     `adapter_config.json` into `blobs/`. The inventory reports them.

The node reports a run on the node plane, `PUT /node/v1/runs/{id}`: its
stage, its progress, its count, its adapter's files by sha256 and size, or
why it failed. Progress goes as the trainer's lines, numbered from the
run's first, so a line sent again is counted once. It reports at each
change of stage and at most every 10 s between. The api turns each report
into the job's events.

**How a trainer ends.** Its exit code says why, and the job fails with it:
3 `invalid_training_file`, 4 `invalid_base_model`, 2
`invalid_trainer_config`, 1 `training_failed`. Any other end (the
container killed, the machine out of memory) is retried, up to 3 times in
a row, from the last complete checkpoint; past that the job fails
`run_failed`. The node stops a trainer only by its exact container id or
pid.

**Cancel.** The api takes the run out of the assignment, and the node stops
the container. A run directory leaves the node when its run leaves the
assignment, its adapter already in the store.

## Trainer runtime

- **Image:** `runtimes/unsloth/` builds `ghcr.io/hale-lang/voice-trainer`,
  CUDA arm64 first (GB10, sm_121), in the pattern of `runtimes/sd-server/`
  and `.github/workflows/runtime-*.yml`
  ([`runtimes/README.md`](../../runtimes/README.md)). As built (#304): for
  linux arm64 and x86_64 from the start, on CUDA 13, the host on driver
  R580 or later; `unsloth-0.1.0-cuda` pins its manifest list by digest.
- **Runtime:** a new `SERVERS` entry, `unsloth`
  ([`api/runtimes.hl`](../../api/runtimes.hl)), that serves the `training`
  contract alone, and a runtime JSON per architecture.
- **Methods** (not built yet; comes with the jobs and DPO): a trainer
  runtime declares the methods it trains,
  `RuntimeCreate.methods` (`supervised`, `dpo`): required for server
  `unsloth`, and refused for any other. A training seat's methods are its
  runtime's. Assignment takes a job only to a seat whose runtime trains
  its method; a job whose method no placement's trainer trains waits
  `queued`, with reason `method`. The operator moves a training placement
  to a newer trainer by placing it again, as for any change of runtime:
  publishing a newer trainer leaves every existing pin as it is.
- **Entrypoint:** voice's own, in the image. It reads voice's config and
  writes progress JSONL. It loads safetensors with
  `trust_remote_code=False`. Voice sets no knobs beyond the OpenAI
  hyperparameters (epochs, learning rate multiplier, batch size, and DPO's
  beta). As built (#304): the config takes `method: supervised` (`dpo`
  reserved), `n_epochs`, `learning_rate_multiplier`, `batch_size` and
  `seed`; `--validate` checks a dataset and counts its tokens without a
  GPU; the contract, its events and exit codes are in
  [`runtimes/README.md`](../../runtimes/README.md).
- **Versions:** `unsloth-0.1.0-cuda` declares `[supervised]`; DPO needs
  the trainer image 0.2.0, published after its slice merged and pinned by
  `runtimes/unsloth-0.2.0-cuda.json`, which declares
  `[supervised, dpo]`.

## DPO

DPO trains on the same job object as SFT: `method: {type: "dpo", dpo:
{hyperparameters}}` over a `preference` dataset.

- **Format.** OpenAI's, a line each:

  ```
  {"input": {"messages": [...], "tools": [...], "parallel_tool_calls": true},
   "preferred_output": [{"role": "assistant", ...}],
   "non_preferred_output": [{"role": "assistant", ...}]}
  ```

  `tools` and `parallel_tool_calls` are optional. `input` ends on a user
  or a tool message. Each output is exactly one assistant message, and a
  line whose two outputs are the same is refused. There is no `weight`.
  The field names are the ones OpenAI's guide uses (`_output`), not its
  specification's (`_completion`).
- **Reference model.** The base with the adapter off: one model in memory,
  so the training figure holds. A fine-tuned model is refused as a base.
  Chaining SFT into DPO is deferred: it needs the earlier adapter both as
  what is trained and as the reference, and a trained recipe made from a
  trained recipe.
- **Length.** Each sequence, the input with one output, is capped at half
  the variant's `max_seq_len`, so a pair fits in what the recipe's one
  training figure was measured for.
- **Hyperparameters.** `beta`: `"auto"` is 0.1, a number in (0, 2]. The
  base learning rate is 5×10⁻⁶ at a multiplier of 1 (SFT's own is
  higher); epochs and batch size resolve as SFT's do, a batch counting
  pairs.
- **Trained tokens.** A pair counts its input once and each output once,
  times the epochs. The validation count, the step events, the
  reservation and the usage record all count it so.
- **Events.** A DPO step's `metrics` event carries, beside the loss,
  `rewards: {chosen, rejected, accuracy, margin}` in its data.

## Caller API

A compatibility surface, extended only by the `voice` object. Every job and
dataset belongs to the key's project.

**Datasets** are voice's own, since OpenAI has no file held by reference:

```
POST /v1/datasets
{"format": "chat", "sha256": "<64 hex>", "bytes": 1048576,
 "source": {"kind": "inbox"}, "name": "support-replies", "metadata": {}}
```

- It answers the dataset (`201`): `id` (`ds_` and 24 hex digits),
  `object: "dataset"`, the fields above, `created_at`, and where its file
  is now: `status`, `held_by` and `inbox`.
- A dataset of the same `sha256` and `format` in the project is answered as
  the one already there (`200`), never made twice; the same digest at
  another size is `409`.
- A source kind voice does not read, or one no registered node declares,
  is refused `400`, naming it.
- `GET /v1/datasets` and `GET /v1/datasets/{id}`.

As built (#306): `GET /v1/datasets` is paged (`limit`, `cursor`), as
`/v1/open-interest` is; `DELETE /v1/datasets/{id}` removes a dataset for
its own project (another project's is `404`), a hard delete that is not
in the change log, and a node keeps what it adopted; unknown fields are
`400`; `GET /admin/v1/datasets` lists every project's, and the admin UI
shows them on a Datasets screen under Models. `Assignment.adopt` names at
most 64 digests, sorted. `preference` is accepted now; matching a job's
method to a dataset's format comes with the jobs.

**Jobs** are OpenAI-shaped:

- `POST /v1/fine_tuning/jobs`: `model` (the base), `training_file` and
  `validation_file` (dataset ids), `method` (`{type: supervised | dpo,
  supervised | dpo: {hyperparameters}}`), `suffix`, `seed`, `metadata`,
  and `voice: {account}`. What the api can judge without the bytes is
  refused at once: a model that is no base (a catalog model whose recipe's
  variant carries a training figure), a dataset not in the project or of a
  format the method does not take, a hyperparameter out of range, no
  training placement that lists the base (`400`); a model the key may not
  use, or no account it may spend that such a placement spends (`403`).
  Made, the job is answered `200`, as OpenAI answers it, `queued`.
- `POST /{id}/cancel` cancels a job not yet ended; one that has ended is
  `400`.
- `GET /v1/fine_tuning/jobs[/{id}]`, `/{id}/events`, `/{id}/checkpoints`.
- Statuses: `queued`, then `validating_files` (the node's `validate`
  stage), `running`, and one of `succeeded | failed | cancelled`. OpenAI
  validates before it queues; voice validates where the bytes are, once a
  placement takes the job. A client that waits for a terminal status sees
  no difference.
- A `queued` job's `voice.waiting` says what it waits for (`placement`,
  `method`, `busy`, `adopting` or `dataset`, above). Each change of it is a
  `message` event too.
- `fine_tuned_model` is the catalog model voice creates for the trained
  recipe, `ft:<base>[:<suffix>]:<the first 8 hex digits of the job's id>`
  (all 24 on a clash), priced as its base. It serves once placed, and is
  refused `no_eligible_seat` until then.
- `/checkpoints` lists the steps the run checkpointed, with their metrics.
  None is a model, so `fine_tuned_model_checkpoint` is null on each.

**Billing.** The unit is the trained token. `ModelPrice` gains
`training_per_mtok_micros`, the one price a generative model carries beside
its own unit's, and `UsageRecord` gains `trained_tokens`. The api reserves
the budget for the count times the resolved epochs, at the base's training
price, when the node reports the count, against what the project's budget
has left in its window, and fails a job the budget cannot cover
(`budget_exhausted`). A job records its usage once, when it ends, at the
trained tokens its last report gave: a job that succeeded or was cancelled
is charged them, as a request cut off is charged what it generated; a job
that failed is charged nothing.

**Admin.** `GET /admin/v1/fine-tuning/jobs`, every project's, each job and
its events. A training placement's inspector shows its run and the jobs
waiting for it.

## Trained recipe and serving

- **Recipe:** `Recipe.origin` gains `trained`. A trained recipe, whose id
  is its job's, names `base: {recipe, variant}` and `adapter.files` (each
  pinned by sha256), and records its job and the node that trained it.
  It is held to every rule a recipe is: tensors and settings only, never a
  checkpoint.
- **Serving:** vLLM, `--enable-lora --lora-modules`. A runtime gains
  `adapters: true`, and placement fit picks such a runtime. Memory is the
  base's plus the adapter's.
- **Where it can run:** only on a node whose inventory holds the adapter's
  blobs, at first the training node. The base's files are fetched as any
  recipe's.

As built (#303): the operator names a trained recipe's id; it records
`trained: {run?, node}`, so a hand-made one over a shipped base is placed
and served before any job exists. Its base is a generative recipe's
safetensors variant, itself not trained; everything else is the base's,
its license included, and a base a trained recipe names cannot be
removed. Its memory is the base's plus twice the adapter's bytes (vLLM's
CPU cache and its GPU slot). Only a runtime with `adapters: true` serves
it (`vllm-26.09`), and only on a node that registered the `adapters`
feature; a node that re-registers without it is sent its trained seats
disabled. The node takes the adapter only from its own store, checked by
size and sha256, and starts vLLM with `--enable-lora --max-lora-rank 16`,
the adapter under the model's name and the base as `<model>-base`. A
trained recipe makes no catalog model by itself: the operator makes one,
as for any recipe. Voice ships none.

## Not in this

- `git` and `s3` sources, `s3` as the output sink, and a node-to-node fetch
  from a holder.
- Training across two nodes (a multi-node trainer).
- RL scored by tests.
- DPO on a fine-tuned model (SFT then DPO): the earlier adapter as both
  what is trained and the reference, and a trained recipe of a trained
  recipe.
- Adapters on llama-server (GGUF).
- Training as a tenant of dynamic placement.
- Removing a dataset's bytes from a node: the store keeps what it adopted,
  as it keeps weights a placement no longer uses.

## Slices

Merged: 1 (#302), 2 (#305), 3 (#306), 4 (#304; its runtime JSON with
#307, and no shipped recipe carries a training figure yet), 5 (#307), 7
(#303, ahead of 6: a hand-made trained recipe stands on its own). Open: 6
and 8. Each a pull request, with its part of the contract (openapi.yaml,
protocol.yaml, node.yaml, store.md) beside its code:

1. This design and DIRECTION.md.
2. **The node's inbox source:** `sources` in the capabilities file and
   `Capabilities.sources`; the watch, the hash once, the candidates in
   `Inventory.inbox`; adoption of what `Assignment.adopt` names, as a copy
   checked once made, and the inventory sent again; originals listed as
   safe to remove, never deleted.
3. **Datasets on the api:** the table and its migration
   ([`store.md`](../../spec/store.md)), `/v1/datasets`, the `adopt` list
   each node is assigned, `held_by` from the inventory
   ([`api/downloads.hl`](../../api/downloads.hl)).
4. **The trainer runtime:** the `runtimes/unsloth/` image, its workflow, a
   runtime JSON, the entrypoint's contract; a `training` block on one
   hand-measured recipe (qwen3-0.6b for tests, then one real base).
5. **The training placement:** the kind, fit, the memory it holds, its
   seats on standby ([`api/placements.hl`](../../api/placements.hl)
   `fit_recipe`, `reserve`), the `training` feature, the UI form.
6. **Jobs:** admission, the two stages, reservation, FIFO assignment on the
   digest by `seq` and its triggers, the atomic claim, the run on the node,
   progress, exit codes and retries, events, cancel, resume, the lost run
   in the brain.
7. **Trained recipe and serving:** `origin: trained`, the catalog model,
   vLLM LoRA, placement on held blobs.
8. **DPO:** the `preference` format, `method.type: dpo`, the base as its
   own reference, the trainer image 0.2.0 ([DPO](#dpo)). Done as
   specified, on the same job object.

Slices 2 and 4 start now, in parallel. Slice 3 follows 2. Slice 5 builds on
dynamic placement's `kind` (its slice 4) and on standby seats and their
`verified` inputs (its slice 3), and comes after both merge.

## Verification

- **Each slice:** `hale test` (`-run` for the package touched), the spec's
  validation (`spec/validate/`), `hale check --matrix .`, CI green, the
  reviewer's findings resolved.
- **Cases the tests name:**
  - *A paused upload.* A file in the inbox is hashed while partial and
    reported as a candidate under a digest no dataset declares, and is
    never copied; once complete and still, its digest is the declared one,
    and it is adopted. A copy whose digest is not the declared one is
    removed, and no blob is kept for it (slice 2).
  - *A prefix of another dataset.* Datasets A and B are declared, B being
    A's rows and one more. A plain upload of B pauses just past A's last
    row, so the candidate matches A's digest and size, and is adopted as
    A; the sender then resumes and writes B's last row through its open
    descriptor, after the copy is hashed. The blob named for A holds
    exactly A's bytes; the original stays, becomes a candidate under B's
    digest once it holds still, and is adopted as B. The same with A
    already in the store before B's upload began (slice 2).
  - *A long pause.* An upload of B paused past A's last row for more than
    an hour, A held: the original is never deleted, and B is adopted when
    the sender finishes. No inbox file is deleted by the node, ever; an
    adopted one is listed as safe to remove (slice 2).
  - *A replaced file.* A file replaced by another of the same name, size
    and mtime (a new inode, a new ctime) is hashed again, and its old
    digest is never reported for it (slice 2).
  - *More files than a scan looks at.* A cold inbox of 128 files that
    hold still, at 64 a scan: every file is discovered by the end of the
    first rotation, and, since a hash needs a second matching look, every
    one is reported by the end of the second, none hidden by the cap
    (slice 2).
  - *More files than a node considers.* Past 512 eligible files across
    its sources, the rest are ignored, counted in
    `NodeStatus.inbox.overflow` and logged; every file considered is
    reported (slice 2).
  - *Two sources, one digest.* Two inboxes offer the same declared
    digest: each copy has its own temporary name, one is published, and
    the other finds the digest held; no copy is validated or renamed while
    another writes it (slice 2).
  - *Everything already on disk.* A training placement made on a node that
    already holds the base's files and the dataset's blob: its seat's
    first `verified` report assigns the waiting job, with no inventory
    report (slice 6).
  - *Two placements, one job.* Two training placements free for the same
    oldest job, each assigned by its own api instance at once, over
    Postgres as `scripts/race.sh` runs two instances, and on the memory
    store: exactly one claims the job and writes a run; the other assigns
    nothing or the next job (slice 6).
  - *A run that ended.* Its seat takes the next job only once its node has
    applied the assignment without the run, and that report assigns it;
    a trainer that ends on no known code is retried from its last
    checkpoint, three times at most (slice 6).
  - *A mixed fleet.* A DPO job, with two free placements holding its base
    and its files, one on `unsloth-0.1.0-cuda` and one on
    `unsloth-0.2.0-cuda`, the first earlier in the order: only the second
    claims it. With only the first, the job stays `queued`, waiting for
    `method`, while supervised jobs behind it are taken (slice 8).
  - *A node that comes back.* The only eligible node is marked down while
    a job waits for it, and comes back on a plain heartbeat, with the
    same assignment version, its base verified and the dataset in its
    inventory: the queued job starts, with no other event (slice 6).
- **End to end on a DGX Spark, after slice 7:**
  1. scp a small chat JSONL that teaches a distinctive fixed reply style
     into the node's inbox, and see its digest among the inventory's
     candidates.
  2. `POST /v1/datasets` with that digest, and see the node adopt it (its
     `held_by`); then a training placement for qwen3-0.6b, then
     `POST /v1/fine_tuning/jobs`.
  3. Watch the events and the loss, and the adapter's blobs in the node's
     downloads.
  4. Place the trained recipe and call `/v1/chat/completions` with the
     `fine_tuned_model`. The style shows; the base model is unchanged.
  5. A job whose dataset no node holds stays `queued`, saying to scp it.

## Open questions

1. **A dataset's size.** The inbox takes a file of at most 4 GiB. Still
   open: a cap on `bytes` at creation and on a line's length at
   validation. *Recommend* setting them once a real dataset has been
   measured.
2. **The inventory's cap.** A node reports at most 4096 blobs, the first by
   sha256; a dataset past it would not be seen as held. *Recommend* paging
   the report when a node nears it, not before.
