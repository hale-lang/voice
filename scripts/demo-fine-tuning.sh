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
     training placement there already lists the base
  4. start a job (POST /v1/fine_tuning/jobs) and print its events until it
     ends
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
say "copying $name ($bytes bytes, sha256 $sha) into $NODE's inbox"
# under a hidden name, then renamed: the node never hashes a partial file
scp -q "$dataset" "$host:$dir/.$name"
# shellcheck disable=SC2029 # the paths are quoted here for the remote shell
ssh "$host" "mv -f -- $(quote "$dir/.$name") $(quote "$dir/$name")"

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
placement=$(jq -r --arg n "$NODE" --arg b "$base" \
  '[.data[] | select(.kind == "training" and .leader == $n and any(.models[]?; .model == $b))][0].id // empty' <<<"$placements")
if [ -n "$placement" ]; then
  say "training placement $placement already lists $base on $NODE"
else
  need VOICE_ACCOUNT "the account the training placement spends"
  placement="ft-demo-$NODE"
  placement=${placement:0:61}
  call admin POST /admin/v1/placements "$(jq -nc --arg id "$placement" --arg n "$NODE" --arg a "$VOICE_ACCOUNT" --arg b "$base" \
    '{id: $id, kind: "training", nodes: [$n], account: $a, models: [{model: $b}]}')" >/dev/null
  say "training placement $placement: $NODE trains $base (its first run fetches the base and the trainer)"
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
while :; do
  job=$(call caller GET "/v1/fine_tuning/jobs/$job_id")
  print_events
  now=$(jq -r .status <<<"$job")
  [ "$now" = "$status" ] || say "status: $now"
  status=$now
  case "$status" in succeeded|failed|cancelled) break ;; esac
  sleep 5
done

if [ "$status" != succeeded ]; then
  die "the job ended $status: $(jq -r '.error | if . == null then "no error given" else .code + ": " + .message end' <<<"$job")"
fi

# ---- 5. what to do with the fine-tuned model

model=$(jq -r .fine_tuned_model <<<"$job")
account=${VOICE_ACCOUNT:-<account>}
place() {  # the body of a pinned placement of model $1 on NODE
  jq -nc --arg id "$(printf '%s' "$1" | tr -c 'a-z0-9' '-' | cut -c1-63)" --arg m "$1" --arg n "$NODE" \
    --arg a "$account" '{id: $id, model: $m, nodes: [$n], account: $a}'
}
serving=$(call admin GET /admin/v1/placements | jq -r --arg b "$base" \
  '[.data[] | select(.kind != "training" and (.model == $b or any(.models[]?; .model == $b)))][0].id // empty')
say "trained: $model ($(jq -r .trained_tokens <<<"$job") tokens), its adapter in $NODE's store"
cat <<EOF

Place it on $NODE, the one node that holds its adapter:

  curl -sS -X POST "\$VOICE_API/admin/v1/placements" -H "Authorization: Bearer \$VOICE_ADMIN_TOKEN" \\
    -H 'Content-Type: application/json' -d '$(place "$model")'
EOF
if [ -z "$serving" ]; then
  cat <<EOF

No placement serves $base yet; place it too, to compare:

  curl -sS -X POST "\$VOICE_API/admin/v1/placements" -H "Authorization: Bearer \$VOICE_ADMIN_TOKEN" \\
    -H 'Content-Type: application/json' -d '$(place "$base")'
EOF
fi
cat <<EOF

Once they serve, ask both the same question:

  for m in $base $model; do
    echo "== \$m"
    curl -sS "\$VOICE_API/v1/chat/completions" -H "Authorization: Bearer \$VOICE_KEY" -H 'Content-Type: application/json' \\
      -d "{\\"model\\": \\"\$m\\", \\"max_tokens\\": 1000, \\"messages\\": [{\\"role\\": \\"user\\", \\"content\\": \\"How do I keep cut flowers fresh?\\"}]}" \\
      | jq -r '.choices[0].message.content // .error.message'
  done
EOF
