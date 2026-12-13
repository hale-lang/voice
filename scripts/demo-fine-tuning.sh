#!/usr/bin/env bash
# Fine-tune a base model on voice end to end: copy a dataset into a node's
# inbox, declare it, hand the node to training, run a job and watch it.
# `demo-fine-tuning.sh --help` says how; docs/demo-fine-tuning.md walks
# through what it shows.
set -euo pipefail

usage() {
  cat <<'EOF'
usage: demo-fine-tuning.sh [DATASET]

Fine-tune a base model on a running voice, end to end:

  1. copy DATASET (default: demo/fine-tuning/style.jsonl) into NODE's inbox
  2. declare it (POST /v1/datasets) and wait until NODE holds it
  3. hand NODE to training (a training placement for the base), unless a
     training placement there already takes the base (lists it, or lists
     no base and so takes any voice trains)
  4. start a job (POST /v1/fine_tuning/jobs) and print its events, and how
     far NODE has fetched the base while it does, until the job ends
  5. print how to place the fine-tuned model and ask it and its base the
     same question

Environment:
  VOICE_API          voice's address, e.g. http://voice.example:8080
  VOICE_ADMIN_TOKEN  the operator token (va-...)
  VOICE_KEY          a project key (vk-...); VOICE_API_KEY is read too
  NODE               the node to train on, by its id
  NODE_SSH           where to scp the dataset: that node's inbox, as
                     user@host:/path/to/inbox (a path without a leading /
                     is from the login's home: user@host:.voice/node-data/inbox)
  VOICE_ACCOUNT      the account the training placement spends (only
                     needed when this creates one)
  BASE               the base model (default: qwen3-0.6b)

The tokens are never printed or passed on a command line. Needs curl, jq,
scp and ssh, and sha256sum or shasum.
EOF
}

me=demo-fine-tuning
die() { echo "$me: $*" >&2; exit 1; }
say() { echo "==> $*"; }

case "${1:-}" in -h|--help) usage; exit 0 ;; esac
[ $# -le 1 ] || { echo "usage: demo-fine-tuning.sh [DATASET] (--help for more)" >&2; exit 2; }

here=$(cd "$(dirname "$0")" && pwd)
dataset=${1:-$here/../demo/fine-tuning/style.jsonl}
[ -r "$dataset" ] || die "cannot read the dataset ($dataset)"
case "$dataset" in *.jsonl) ;; *) die "the dataset's name ends .jsonl: a node's inbox takes no other" ;; esac

for c in curl jq scp ssh; do command -v "$c" >/dev/null || die "needs $c"; done
if command -v sha256sum >/dev/null; then sha256() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null; then sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
else die "needs sha256sum or shasum"; fi

need() { [ -n "${!1:-}" ] || die "set $1 ($2)"; }
need VOICE_API "voice's address, e.g. http://voice.example:8080"
need VOICE_ADMIN_TOKEN "the operator token, va-..."
need NODE "the id of the node to train on"
need NODE_SSH "the node's inbox as an scp target, user@host:/path/to/inbox"
API=${VOICE_API%/}
key=${VOICE_KEY:-${VOICE_API_KEY:-}}
[ -n "$key" ] || die "set VOICE_KEY (a project key, vk-...)"
admin=$VOICE_ADMIN_TOKEN
for t in "$key" "$admin"; do
  [[ "$t" =~ ^[A-Za-z0-9._~+/=-]+$ ]] || die "a token holds characters a token does not"
done
base=${BASE:-qwen3-0.6b}
case "$NODE_SSH" in ?*:?*) ;; *) die "NODE_SSH is user@host:/path/to/inbox, the node's inbox as an scp target" ;; esac

# curl with a token: the header is read from a config on stdin, so the token
# is never on a command line
vcurl() { printf 'header = "Authorization: Bearer %s"\n' "$key" | curl -K - "$@"; }
acurl() { printf 'header = "Authorization: Bearer %s"\n' "$admin" | curl -K - "$@"; }

# call caller|admin METHOD PATH [BODY]: the answer's body on stdout; an
# answer outside 2xx ends the script, saying what voice said
call() {
  local plane=$1 method=$2 path=$3 body=${4:-} out code
  local args=(-sS -m 30 -X "$method" "$API$path" -w '\n%{http_code}')
  [ -z "$body" ] || args+=(-H 'Content-Type: application/json' -d "$body")
  if [ "$plane" = admin ]; then out=$(acurl "${args[@]}") || die "$API did not answer $method $path"
  else out=$(vcurl "${args[@]}") || die "$API did not answer $method $path"; fi
  code=${out##*$'\n'}
  out=${out%$'\n'*}
  case "$code" in
    2??) printf '%s\n' "$out" ;;
    *) die "$method $path: $code: $(printf '%s' "$out" | jq -r '.error.message // .' 2>/dev/null || printf '%s' "$out")" ;;
  esac
}

# ---- 1. the dataset into the node's inbox

sha=$(sha256 "$dataset")
bytes=$(wc -c <"$dataset" | tr -d ' ')
name=$(basename "$dataset")
host=${NODE_SSH%%:*}
dir=${NODE_SSH#*:}
dir=${dir%/}
# a path in single quotes for the remote shell, each ' in it written '\''
quote() { local sq="'" esc="'\\''"; printf "'%s'" "${1//$sq/$esc}"; }
# Sent under a hidden name of its own, then published as <sha256>.jsonl
# without replacing anything: the inbox keeps every sender's originals, so a
# file already there is never overwritten. One there under that name with
# this digest is this dataset, and is used as it is; one with another digest
# is someone else's, and is left alone.
staged=$dir/.$sha.$$.$RANDOM.part
published=$dir/$sha.jsonl
say "copying $name ($bytes bytes, sha256 $sha) into $NODE's inbox as $sha.jsonl"
scp -q "$dataset" "$host:$staged"
# shellcheck disable=SC2029 # the paths are quoted here for the remote shell
there=$(ssh "$host" "s=$(quote "$staged"); f=$(quote "$published");"' mv -n -- "$s" "$f" 2>/dev/null; rm -f -- "$s";
  { sha256sum -- "$f" 2>/dev/null || shasum -a 256 -- "$f"; } | cut -d" " -f1') \
  || die "could not publish the dataset in $NODE_SSH"
[ -n "$there" ] || die "could not publish the dataset in $NODE_SSH as $sha.jsonl"
[ "$there" = "$sha" ] \
  || die "$NODE_SSH already holds another file named $sha.jsonl (sha256 $there); left as it is"

# ---- 2. the dataset, declared, and held by the node

ds=$(call caller POST /v1/datasets "$(jq -nc --arg s "$sha" --argjson b "$bytes" --arg n "${name%.jsonl}" \
  '{format: "chat", sha256: $s, bytes: $b, source: {kind: "inbox"}, name: $n}')")
ds_id=$(jq -r .id <<<"$ds")
say "dataset $ds_id; waiting for $NODE to take it into its store (it scans its inbox every 10 s)"
last=""
for _ in $(seq 1 120); do
  ds=$(call caller GET "/v1/datasets/$ds_id")
  jq -e --arg n "$NODE" '.held_by | index($n)' <<<"$ds" >/dev/null && break
  now=$(jq -r '.status + (if .inbox == [] then "" else " (in the inbox of " + (.inbox | join(", ")) + ")" end)' <<<"$ds")
  [ "$now" = "$last" ] || echo "    $now"
  last=$now
  sleep 5
done
jq -e --arg n "$NODE" '.held_by | index($n)' <<<"$ds" >/dev/null \
  || die "$NODE does not hold $ds_id after 10 minutes: is $NODE_SSH the inbox $NODE declares, and is $NODE up?"
say "held by $NODE"

# ---- 3. a training placement on the node for the base

placements=$(call admin GET /admin/v1/placements)
# one that lists the base; or one that lists none (any base voice trains),
# but only when the memory it holds covers a training figure of the base's
# that its trainer reads: it was sized as it was made, and voice refuses it
# a base it cannot hold
placement=$(jq -r --arg n "$NODE" --arg b "$base" \
  '[.data[] | select(.kind == "training" and .leader == $n and any(.models[]?; .model == $b))][0].id // empty' <<<"$placements")
if [ -z "$placement" ]; then
  recipe_id=$(call admin GET "/admin/v1/models/$base" | jq -r '.recipe // empty')
  recipe=$([ -z "$recipe_id" ] || call admin GET "/admin/v1/recipes/$recipe_id")
  while read -r candidate runtime reserved; do
    [ -n "$candidate" ] && [ -n "$recipe" ] || continue
    formats=$(call admin GET "/admin/v1/runtimes/$runtime" | jq -c '.formats // []')
    if jq -e --argjson f "$formats" --argjson r "$reserved" \
      'any(.variants[]?; (.format as $x | $f | index($x)) and (.training.memory_bytes // 0) > 0 and .training.memory_bytes <= $r)' \
      <<<"$recipe" >/dev/null; then
      placement=$candidate
      break
    fi
  done < <(jq -r --arg n "$NODE" \
    '.data[] | select(.kind == "training" and .leader == $n and ((.models // []) | length) == 0) | "\(.id) \(.runtime // "") \(.reserved_bytes // 0)"' <<<"$placements")
fi
if [ -n "$placement" ]; then
  say "training placement $placement already takes $base on $NODE"
else
  need VOICE_ACCOUNT "the account the training placement spends"
  # a fresh id each time: a removed placement's id stays taken
  placement="ft-demo-${NODE:0:42}-$(date +%s)"
  call admin POST /admin/v1/placements "$(jq -nc --arg id "$placement" --arg n "$NODE" --arg a "$VOICE_ACCOUNT" --arg b "$base" \
    '{id: $id, kind: "training", nodes: [$n], account: $a, models: [{model: $b}]}')" >/dev/null
  say "training placement $placement: $NODE trains $base (its one seat pulls the trainer now; a job's base is fetched when the job runs)"
fi

# ---- 4. the job, watched until it ends

job=$(call caller POST /v1/fine_tuning/jobs "$(jq -nc --arg m "$base" --arg f "$ds_id" \
  '{model: $m, training_file: $f, suffix: "style", method: {type: "supervised"}}')")
job_id=$(jq -r .id <<<"$job")
say "job $job_id ($base on $ds_id); Ctrl-C stops watching, not the job (GET /v1/fine_tuning/jobs/$job_id)"

# the events since the newest one printed, oldest first; a page is newest
# first, so pages are read back until one holds the newest printed
seen=""
print_events() {
  local page after="" all='[]' q
  while :; do
    q="/v1/fine_tuning/jobs/$job_id/events?limit=100${after:+&after=$after}"
    page=$(call caller GET "$q")
    all=$(jq -c --argjson all "$all" --arg seen "$seen" \
      '$all + ([.data[]] | if $seen == "" then . else (map(.id) | index($seen)) as $i | if $i == null then . else .[:$i] end end)' <<<"$page")
    if [ -n "$seen" ] && jq -e --arg seen "$seen" 'any(.data[]; .id == $seen)' <<<"$page" >/dev/null; then break; fi
    jq -e .has_more <<<"$page" >/dev/null || break
    after=$(jq -r '.data[-1].id // empty' <<<"$page")
    [ -n "$after" ] || break
  done
  jq -r 'reverse[] | (.created_at | localtime | strftime("%H:%M:%S")) + "  " +
    if .type == "metrics" and (.data.train_loss? != null) then
      "step \(.data.step)/\(.data.total_steps)  loss \(.data.train_loss * 10000 | round / 10000)  (\(.data.trained_tokens) tokens trained)"
    elif .type == "metrics" and (.data.valid_loss? != null) then
      "step \(.data.step)  validation loss \(.data.valid_loss * 10000 | round / 10000)"
    else (if .level == "info" then "" else .level + ": " end) + .message end' <<<"$all"
  local newest
  newest=$(jq -r '.[0].id // empty' <<<"$all")
  [ -z "$newest" ] || seen=$newest
}

status=""
waiting=""
while :; do
  job=$(call caller GET "/v1/fine_tuning/jobs/$job_id")
  print_events
  now=$(jq -r .status <<<"$job")
  [ "$now" = "$status" ] || say "status: $now"
  status=$now
  # what it waits for: a placement, its file, or its base while NODE
  # fetches it, how far
  w=$(jq -r '.voice.waiting.message // empty' <<<"$job")
  [ -z "$w" ] || [ "$w" = "$waiting" ] || echo "    $w"
  waiting=$w
  case "$status" in succeeded|failed|cancelled) break ;; esac
  sleep 5
done

if [ "$status" != succeeded ]; then
  die "the job ended $status: $(jq -r '.error | if . == null then "no error given" else .code + ": " + .message end' <<<"$job")"
fi

# ---- 5. what to do with the fine-tuned model

model=$(jq -r .fine_tuned_model <<<"$job")
# the node that ran it, which holds its adapter: any training node that
# held the dataset could have taken the job, not only NODE
trained_on=$(jq -r '.voice.node // empty' <<<"$job")
[ -n "$trained_on" ] || die "the job succeeded but names no node (voice.node)"
# the account the placements spend: VOICE_ACCOUNT, else that of the training
# placement that ran the job, which may be one this script found, not made
account=${VOICE_ACCOUNT:-}
if [ -z "$account" ]; then
  ran=$(jq -r '.voice.placement // empty' <<<"$job")
  [ -n "$ran" ] || die "the job succeeded but names no placement (voice.placement); set VOICE_ACCOUNT"
  account=$(call admin GET "/admin/v1/placements/$ran" | jq -r '.account // empty')
  [ -n "$account" ] || die "placement $ran names no account; set VOICE_ACCOUNT"
fi
stamp=$(date +%s)
place() {  # the body of a pinned placement $1 of model $2 on the node that trained it
  jq -nc --arg id "$1" --arg m "$2" --arg n "$trained_on" --arg a "$account" \
    '{id: $id, model: $m, nodes: [$n], account: $a}'
}
slug() { printf '%s' "$1" | tr -c 'a-z0-9' '-' | cut -c1-"$2"; }
serving=$(call admin GET /admin/v1/placements | jq -r --arg b "$base" \
  '[.data[] | select(.kind != "training" and (.model == $b or any(.models[]?; .model == $b)))][0].id // empty')
say "trained: $model ($(jq -r .trained_tokens <<<"$job") tokens) on $trained_on, its adapter in $trained_on's store"
cat <<EOF

Place it on $trained_on, the one node that holds its adapter:

  curl -sS -X POST "\$VOICE_API/admin/v1/placements" -H "Authorization: Bearer \$VOICE_ADMIN_TOKEN" \\
    -H 'Content-Type: application/json' -d '$(place "$(slug "$model" 63)" "$model")'
EOF
if [ -z "$serving" ]; then
  cat <<EOF

No placement serves $base yet; place it too, to compare:

  curl -sS -X POST "\$VOICE_API/admin/v1/placements" -H "Authorization: Bearer \$VOICE_ADMIN_TOKEN" \\
    -H 'Content-Type: application/json' -d '$(place "$(slug "$base" 52)-$stamp" "$base")'
EOF
fi
cat <<EOF

Once they serve, ask both the same question:

  for m in $base $model; do
    echo "== \$m"
    curl -sS "\$VOICE_API/v1/chat/completions" -H "Authorization: Bearer \${VOICE_KEY:-\$VOICE_API_KEY}" -H 'Content-Type: application/json' \\
      -d "{\\"model\\": \\"\$m\\", \\"max_tokens\\": 1000, \\"messages\\": [{\\"role\\": \\"user\\", \\"content\\": \\"How do I keep cut flowers fresh?\\"}]}" \\
      | jq -r '.choices[0].message.content // .error.message'
  done
EOF
