# Fine-tuning

Implementation status: built, every slice merged: this design
[#302](https://github.com/hale-lang/voice/pull/302); the node's inbox
source [#305](https://github.com/hale-lang/voice/pull/305) (migration 59);
datasets on the api [#306](https://github.com/hale-lang/voice/pull/306)
(migration 60); the trainer image
[#304](https://github.com/hale-lang/voice/pull/304), its runtime
`unsloth-0.1.0-cuda` shipped with the training placement
[#307](https://github.com/hale-lang/voice/pull/307); trained recipes and
their serving [#303](https://github.com/hale-lang/voice/pull/303); jobs
[#309](https://github.com/hale-lang/voice/pull/309) (migration 61), and
so runs, `/v1/fine_tuning/jobs` and billing; DPO and
`RuntimeCreate.methods` [#310](https://github.com/hale-lang/voice/pull/310);
bases on demand [#319](https://github.com/hale-lang/voice/pull/319)
(migration 62); the trainer image 0.2.0, which trains DPO, pinned as
`unsloth-0.2.0-cuda` [#321](https://github.com/hale-lang/voice/pull/321).
`qwen3-0.6b` carries a training figure
([#316](https://github.com/hale-lang/voice/pull/316), with the demo,
[`demo-fine-tuning.md`](../demo-fine-tuning.md)), an estimate until the
end-to-end run on a DGX Spark ([Verification](#verification)) measures it.
Notes marked "As built" say where what shipped differs from what follows.

Proposed, 2026-12-11. Decided with the operator the same day
([hale-lang/voice#295](https://github.com/hale-lang/voice/issues/295)); the
first iteration's data rule was approved the same day. Amended 2026-12-12:
a training placement fetches a base only for the job it runs (bases on
demand, slice 9).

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
- **Bases on demand** (2026-12-12). "I scp data somewhere, I create a data
  source record, I create the job, which says which model I need as the
  base. When a placement actually runs training, it downloads on the fly,
  just like placements already do." A training placement fetches no base
  as it is made: its one seat is given the job's base with the job's run,
  and its node fetches it then, as any seat's weights. Listing its bases is
  optional: one that lists none takes any base voice trains that its
  node's memory holds.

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
  (`voice.waiting.reason`): `placement`, no training placement takes its
  base (lists it, or lists none and holds the memory for its figure)
  under an account it may spend; `method`, no such placement's trainer
  trains the job's method ("no training placement's trainer runs dpo:
  place one on unsloth-0.2.0 or later"); `busy`, the placements whose node
  holds its files are not free (each saying why: another job, its seat
  not standing by, its node down); `disk`, every such placement is free,
  and its node's disk has no room for what of the base its store does not
  hold and the run's output; `adopting`, its file is in a node's inbox and
  being taken into the store; `dataset`, no training node holds it, with
  the nodes that do (`held_by`) and the training nodes to scp it into the
  inbox of (`scp_to`). Each change of it is an event.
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
- `models`, optional: the base catalog models it allows. Listing none, it
  allows any catalog model voice trains whose training figure the memory
  it holds covers;
- `runtime`, optional: its trainer, one for all its bases. Left out, voice
  picks the trainer that runs on the node, as it picks a runtime for a
  safetensors variant there (as built, #321: of trainers the node runs
  equally well, the one that trains the most methods). A base names no
  runtime of its own;
- `account`: what its runs spend.

**Fit.**

- Only a recipe whose safetensors variant carries a **`training` block** can
  be a base: `{memory_bytes, max_seq_len}` (`RecipeVariant.training`). It is
  one hand-measured figure for voice's fixed method (QLoRA, rank 16, a fixed
  sequence length), so the "one figure" rule holds.
- Each base it lists is fitted to the node by that figure under its
  trainer, beside what the node's other placements hold, and the placement
  is refused, naming the base, when one does not fit.
- Listing none, every catalog model voice trains (one that answers text,
  made from a published recipe, never a fine-tuned one) is judged so as
  the placement is made, and the placement is refused when none fits.
- The placement holds the **largest** training figure among the bases it
  allows (those it lists, or those that fitted as it was made), as a
  dynamic placement holds its largest model's footprint: one run at a time.
- No base is fetched as it is made, so its bases' files need not fit the
  disk together: the disk is judged when a job is assigned (below).

As built (#307, then slice 9): a training placement takes no serving
claim, so a pinned or dynamic placement of the same base may sit beside it,
each counting the other's memory. The trainer is a container image, whose
size no disk judgment counts (a runtime's declared archive alone is,
`unheld_runtime`): a node that has room for a base can fail to pull the
trainer, its seat down with Docker's reason (the image is about 7 GB
unpacked, [`runtimes/README.md`](../../runtimes/README.md)). A documented
limit; counting a declared image size is a possible follow-up.

**One seat, idle.** The placement has one seat, `<id>-1`, with `contract:
training`, on standby (`ManagedConfig.standby`,
[`protocol.yaml`](../../spec/protocol.yaml)). As the placement makes it,
it is idle: its config names no base (no `model`, no `variant`), only its
trainer (`runtime`), which its node fetches, and the memory the placement
holds (`reserved_bytes`); the node reports it `standby`. Nothing else is
fetched until a job is assigned it. A training seat consumes no queue: a
run is no ticket. The api assigns a training placement only to a node that
registered the `training` feature (`Registration.features`), which keeps a
training seat and runs its run, and `training-on-demand`, which takes it
idle and fetches a base given it: a node with `training` alone refuses an
idle seat, so it is given no run, and its seat, once idle, is assigned
disabled, saying to upgrade the node (a run under way there, as the api
is upgraded under it, goes on to its end).

As built (slice 9): the training seat has no `serves`, so eligibility,
`/v1/models` and queue planning never see it, and the brain holds it,
pulling no queue. `training` is a seat contract only, never a catalog
model's (`ModelContract` is unchanged). A node that re-registers without
the `training` feature is sent its training seat disabled. The api's
`training_unready` says why a seat is not free for a job.

**Runs are durable Postgres rows.** State stays in Postgres. They are not
tickets on the work queues ([`queue-routing.md`](./queue-routing.md)): no
api instance holds a caller across a multi-hour run.

**Assignment.** The api tries to assign runs after any of these commits:

- a job is created, or a run ends;
- a training placement is made;
- a node with one registers;
- a node's inventory holds a digest it did not (an adoption);
- a training seat's state for its config as it is changes (its node
  reports it standing by, its trainer fetched; its last base's fetch
  ended): a placement made where the dataset is on disk already reports
  no new inventory, and this is the report that makes it eligible;
- a training seat's node applies an assignment version it had not: a seat
  whose run ended is free again only once its node has applied the
  assignment that took the run away, so that report is what frees it;
- a node with a training placement comes back up: the api's down→up
  transition, its first heartbeat after it was marked down, whatever its
  assignment version. A node that returns with the same version, its seat
  standing by and the dataset in its inventory reports nothing else new,
  and this is what lets the job waiting for it start.

Each try runs after the write that caused it commits, so it reads it.
Jobs are ordered by a monotonic `seq` the store gives each as it is made,
never by their creation time, which two api instances may stamp out of
order. For each training placement whose seat is free it takes the first
`queued` job by `seq` that placement may take:

- the placement allows the job's base: it lists it (on the variant chosen
  for it when the placement was made), or it lists none and the base is a
  catalog model voice trains with a variant its trainer reads whose figure
  the memory it holds covers (the largest such);
- the seat's runtime trains the job's method (`RuntimeCreate.methods`,
  below): a seat that does not is skipped before the claim, so it never
  takes a job its trainer would fail;
- the placement's account is one the job may spend (its `voice.account`, or
  one of its project's accounts);
- the node's inventory holds the job's digests;
- the node's disk has room: what of the base's files its store does not
  hold (a held blob takes no disk, as a placement's disk is judged) and
  the run's output (its adapter and checkpoints, counted as a sixteenth of
  the base's files, at least 1 GiB) fit what the node declared free less
  what its other seats still fetch there; else the job waits, `disk`;
- the seat is free: it carries no run, it is assigned enabled, its node is
  up, not revoked or draining, has applied its assignment and holds it by
  no local control, and its node reported it for its config as it is
  `standby` (idle, or keeping its last run's base) or `down` (idle, its
  trainer not pulled: the job's base, given it now, is other inputs, which
  its node fetches with the trainer afresh). A seat its node reports
  fetching a base no run waits for is given none until that is done.

A base its node's store holds already is fetched no more: the store is
the cache. A job no free placement can take never holds back one behind
it.

**The job is claimed atomically**, in one transaction:

1. move the node's version on, as any write of its seats does, and take
   the placement's advisory lock;
2. check that the placement's seat carries no run;
3. claim the job by a conditional transition: `UPDATE` it to
   `validating_files` and this placement `WHERE` its status is still
   `queued`, `RETURNING` it;
4. write the job's base and its run into the seat's config: the base's
   `model`, `variant` (whole), `context_length` and figure
   (`reserved_bytes`), its trainer as it is, and the run
   (`ManagedConfig.run`, with `standby: false`, and what it holds of the
   node's disk, `disk_bytes`), the seat stamped with the node's new
   assignment version, so a report of an assignment from before the claim
   is no word of the base and run it is given now.

The claim takes the node's lock too (before the placement's), and holds
the disk to what the node's runs hold together: its claimer judged the
node's room for runs (the disk it declared free less what its seats with
no run still fetch), and the store, with the node's lock held, adds this
run's `disk_bytes` to every other run's on the node and takes the job
only when that fits the room. Two placements on one node that claim at
once take turns, and the second counts the first's run, so they never
spend one room.

The lock keeps one seat from two runs; the conditional `UPDATE` keeps one
job from two seats, since two api instances, each holding a different
placement's lock, could both pick the same job. Only the instance that
gets the row back writes the run; one that gets nothing lost the job to
another placement, and takes the next. The memory store makes the same
compare-and-set. The base and the run reach the node through the
assignment path that already exists ([`api/link.hl`](../../api/link.hl)
`assign`).

**After a run.** When a run ends (succeeded, failed, cancelled) the seat
keeps its base, its config less the run, on standby again, when its node
has the base fetched and verified (its last report `standby` on those
inputs). A job of the same base after it has its node fetch nothing again
and verify nothing new: its inputs are the same. A base its node has not
fetched (its fetch cut off by a cancel, or failed) is none to keep: the
seat goes idle again, so the next job's base is other inputs, which its
node fetches afresh and reports anew, never on its word of an attempt
before. A job of another base replaces the one kept, and the last base's
files stay in the node's store, as a placement's weights do, so a job of
it later fetches nothing either.

**A run nobody saw end.** The brain fails a run whose seat no longer
carries it, or whose node is revoked, with nothing reported of its end
(`run_lost`). Removing a training placement fails its job the same way.

**A placement from before.** A training placement made before this had a
seat per base, each fetching its base as the placement was made. Store
migration 62 ([`store.md`](../../spec/store.md)) keeps one of its seats:
the one that carries a run, so a job running there runs on, else its first
base's. The placement and each base it lists name that seat and its
trainer, the other seats go with their states, and the node's assignment
moves on. The seat kept keeps its base, as a seat does after a run.

## A run on the node

The runner ([`node/run.hl`](../../node/run.hl)) runs a training seat's run
as it runs a server, its steps in a file of their own
([`node/train.hl`](../../node/train.hl)).

**The base, fetched on assignment.** The run comes in the seat's config
with its base. The node fetches the base as any seat's weights
([`node/fetch.hl`](../../node/fetch.hl)): each file into `blobs/<sha256>`,
kept only when its sha256 matches, a file the store holds not fetched
again. While it fetches, the seat is `fetching`, with its bytes
(`SeatState.progress`); once every file and the trainer's image are
verified, it is `standby`, and the run's first stage starts. The job is
`validating_files` all the while, and says what it waits for meanwhile:
`voice.waiting` `fetching`, with `progress` (`done_bytes` of
`total_bytes`), its message "node N fetches its base M: 1.2 of 16.0 GB";
an event when the fetch begins ("Fetching base M on node N") and when the
base is there ("Base M is on node N"), none for the bytes between. A base
the store holds whole is verified at once, and the job waits for nothing.
A base the node cannot fetch (unreachable, a file that does not verify, no
room on its disk) has the seat `down`, saying why, for its config as it
is: the job fails `base_fetch_failed` with the node's reason, and the
seat, idle again, is free for the next job, whose own base its node
fetches afresh.

A run has two stages, which the api sets in the seat's
`ManagedConfig.run.stage`, so the coordinator decides what runs and a
restarted node takes up what its assignment says:

1. **`validate`.**
   - Verify the dataset's blob against its digest. The base weights are
     there, fetched and verified once the job was assigned.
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
- **Methods** (as built, #310): a trainer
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
  GPU. Image 0.2.0 (#310) takes `method: dpo` and its `beta`. The
  contract, its events and exit codes are in
  [`runtimes/README.md`](../../runtimes/README.md).
- **Versions:** `unsloth-0.1.0-cuda` declares `[supervised]`; DPO needs
  the trainer image 0.2.0, published after its slice merged and pinned by
  `runtimes/unsloth-0.2.0-cuda.json`, which declares
  `[supervised, dpo]` (#321). A training placement that names no trainer
  is given the one that trains the most methods, so 0.2.0; 0.1.0 stays
  shipped for the placements pinned to it.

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
most 64 digests, sorted. `preference` is accepted now; a job's method is
matched to its datasets' format (`chat` for supervised, `preference` for
DPO) by the jobs (#309, #310).

**Jobs** are OpenAI-shaped:

- `POST /v1/fine_tuning/jobs`: `model` (the base), `training_file` and
  `validation_file` (dataset ids), `method` (`{type: supervised | dpo,
  supervised | dpo: {hyperparameters}}`), `suffix`, `seed`, `metadata`,
  and `voice: {account}`. What the api can judge without the bytes is
  refused at once: a model that is no base (a catalog model whose recipe's
  variant carries a training figure), a dataset not in the project or of a
  format the method does not take, a hyperparameter out of range, no
  training placement that takes the base (`400`: one that lists it, or
  that lists none and holds the memory for its figure); a model the key
  may not use, or no account it may spend that such a placement spends
  (`403`).
  Made, the job is answered `200`, as OpenAI answers it, `queued`.
- `POST /{id}/cancel` cancels a job not yet ended; one that has ended is
  `400`.
- `GET /v1/fine_tuning/jobs[/{id}]`, `/{id}/events`, `/{id}/checkpoints`.
- Statuses: `queued`, then `validating_files` (its base fetched, unless
  its node holds it, then the node's `validate` stage), `running`, and one
  of `succeeded | failed | cancelled`. OpenAI
  validates before it queues; voice validates where the bytes are, once a
  placement takes the job. A client that waits for a terminal status sees
  no difference.
- A `queued` job's `voice.waiting` says what it waits for (`placement`,
  `method`, `busy`, `disk`, `adopting` or `dataset`, above); a
  `validating_files` job's, its base while its node fetches it
  (`fetching`, with `progress`). Each change of its reason is a `message`
  event too.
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
its events. A training placement's inspector shows its seat's base now
(`SeatSummary.base`: the run's, or the last run's; none while idle), how
far its node has fetched it, its run and the jobs waiting for it.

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
#307, and `qwen3-0.6b`'s training figure with #316), 5 (#307), 7 (#303,
ahead of 6: a hand-made trained recipe stands on its own), 6 (#309), 8
(#310), 9 (#319). Each a pull request, with its part of the contract (openapi.yaml,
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
9. **Bases on demand** (the operator's decision of 2026-12-12): a training
   placement's one seat, idle until a job is given it with its base;
   `models` optional; the trainer pinned as `runtime`; the base fetched on
   assignment, the job waiting `fetching` with its progress, or `disk`;
   `base_fetch_failed`; a seat that keeps its last base; store migration
   62 for the placements of slice 5; the node's idle training seat; the
   UI's form and inspector.

Slices 2 and 4 started in parallel. Slice 3 followed 2. Slice 5 built on
dynamic placement's `kind` (its slice 4) and on standby seats and their
`verified` inputs (its slice 3), and came after both merged.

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
    first report, standing by, assigns the waiting job, with no inventory
    report, and the job waits for no fetch (slices 6, 9).
  - *A placement with and without its bases listed.* One that lists its
    bases holds the largest of their figures and takes no other base,
    however it would fit; one that lists none holds the largest figure
    among the catalog models voice trains that fit its node, takes any
    whose figure that covers, and is refused where none fits. Neither
    fetches a base as it is made: its one seat is idle (slice 9).
  - *A base fetched for its run.* A job whose base the node's store does
    not hold: the claim writes the base and the run into the seat; the
    job is `validating_files`, waiting `fetching`, its progress as the
    node reports it; once the node reports the seat standing by, its base
    verified, the wait ends and the run's `validate` stage starts (slice
    9).
  - *The same base again.* The next job of that base, its files in the
    node's store: claimed, its seat's inputs the same, it waits for no
    fetch (slice 9).
  - *A base the disk cannot take.* A job whose base's files the node does
    not hold, with the run's output, past the node's free disk: it waits
    `disk`, saying how much it needs and has, and is never claimed (slice
    9).
  - *A base that cannot be fetched.* The node reports the seat `down` for
    the config that carries the run: the job fails `base_fetch_failed`
    with the node's reason; the seat goes idle again, and takes the next
    job with its own base, fetched afresh (slice 9).
  - *A base not listed.* A placement that lists its bases, free, never
    takes a job of another base; that job never holds back one behind it
    of a base it lists (slice 9).
  - *A placement from before.* Store migration 62 over a training
    placement with a seat per base, one of them carrying a run: that seat
    is kept with its base and run, the placement and its bases name it,
    the others go with their states, and the node's assignment moves on;
    run again, it changes nothing (slice 9).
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
    same assignment version, its seat standing by and the dataset in its
    inventory: the queued job starts, with no other event (slice 6).
- **End to end on a DGX Spark, after slice 7:**
  1. scp a small chat JSONL that teaches a distinctive fixed reply style
     into the node's inbox, and see its digest among the inventory's
     candidates.
  2. `POST /v1/datasets` with that digest, and see the node adopt it (its
     `held_by`); then a training placement (listing qwen3-0.6b, or none),
     then `POST /v1/fine_tuning/jobs`, and see its node fetch the base
     (`voice.waiting` `fetching`).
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
