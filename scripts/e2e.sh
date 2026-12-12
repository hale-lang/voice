#!/usr/bin/env bash
# voice end to end on one machine: NATS, Postgres, the api, the brain and a
# node, the node configured and enrolled through the admin plane, then a
# response and a chat completion queued, pulled and served by its static
# seat, validated against the spec, and a local pause that takes the seat
# out of service. The api runs
# attached to an organization's nerves (a JetStream server of its own, as
# Hale's DNA hands it over), and each served request lands there as a
# usage event.
#
#   DATABASE_URL=postgres://... scripts/e2e.sh      # the store in that
#                                                   # database, migrated first,
#                                                   # and brains over it; NATS
#                                                   # in a container of its own
#   NATS_URL=nats://127.0.0.1:4222 DATABASE_URL=... scripts/e2e.sh   # that NATS
#
# A database is required: every request is queued on the work stream the
# brain keeps (docs/design/queue-routing.md), and the brain needs Postgres.
#   E2E_BROKER=grafted scripts/e2e.sh   # voice's own NATS as a habitat's
#                                       # broker hands it over: one account,
#                                       # every subject under heart.zz.>
#
# Needs api/api, node/node and brain/brain built, build/openapi.bundled.json,
# build/node.bundled.json and spec/validate's packages (see
# .github/workflows/ci.yml).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -n "${DATABASE_URL:-}" ] || { echo "scripts/e2e.sh needs DATABASE_URL: requests are queued on the work stream the brain keeps, and the brain needs Postgres"; exit 2; }

API_PORT=${API_PORT:-18090}
NODE_PORT=${NODE_PORT:-18091}
NODE2_PORT=${NODE2_PORT:-18092}
# each node's readings (node/readings.hl): voice's 9476 is one node's per
# host, and this host runs several
READINGS_PORT=${READINGS_PORT:-19476}
QUIET_PORT=${QUIET_PORT:-18093}
UPSTREAM_PORT=${UPSTREAM_PORT:-14296}
NATS_PORT=${NATS_PORT:-14222}
ORG_PORT=${ORG_PORT:-14298}
NERVES_PORT=${NERVES_PORT:-14297}
# the upstreams of the cancel cases: ports of their own, never one of the
# stubs' above (UPSTREAM_PORT + 1 is NERVES_PORT)
NOHEAD_PORT=${NOHEAD_PORT:-14300}
KEPT_PORT=${KEPT_PORT:-14302}
# the tool-argument case's strict upstream
STRICT_PORT=${STRICT_PORT:-14304}
# the warm-cache conversation's upstream
CACHED_PORT=${CACHED_PORT:-14306}
work=$(mktemp -d)
container=""
org_container="voice-e2e-org-$$"
pids=()
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  if [ -n "$container" ]; then docker stop "$container" >/dev/null 2>&1 || true; fi
  docker stop "$org_container" >/dev/null 2>&1 || true
  # the strays the leftovers case made, by their own names
  docker rm -f "voice-e2e-stray-$$" "voice-e2e-other-$$" >/dev/null 2>&1 || true
  docker network rm "voice-e2e-stray-$$" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

nats_conf=deploy/nats/nats.conf
[ "${E2E_BROKER:-}" = grafted ] && nats_conf=scripts/e2e-broker-nats.conf
if [ -z "${NATS_URL:-}" ] || [ "${E2E_BROKER:-}" = grafted ]; then
  container="voice-e2e-nats-$$"
  docker run -d --rm --name "$container" -p "127.0.0.1:${NATS_PORT}:4222" -v "$PWD/$nats_conf:/etc/nats/voice.conf:ro" nats:2.11-alpine -c /etc/nats/voice.conf >/dev/null
  NATS_URL="nats://127.0.0.1:${NATS_PORT}"
fi
for i in $(seq 1 50); do (exec 3<>"/dev/tcp/127.0.0.1/${NATS_URL##*:}") 2>/dev/null && break; sleep 0.2; done

# the organization's nerves: its stream over `zzorg.>`, the application's
# user, and that user's password in a vault of one entry
docker run -d --rm --name "$org_container" -p "127.0.0.1:${ORG_PORT}:4222" -v "$PWD/scripts/e2e-org-nats.conf:/etc/nats/org.conf:ro" nats:2.11-alpine -c /etc/nats/org.conf >/dev/null
for i in $(seq 1 50); do (exec 3<>"/dev/tcp/127.0.0.1/${ORG_PORT}") 2>/dev/null && break; sleep 0.2; done
nats_box() { docker run --rm --network host natsio/nats-box:latest nats -s "nats://owner:ownerpw@127.0.0.1:${ORG_PORT}" "$@"; }
nats_box stream add ZZORG --subjects 'zzorg.>' --defaults >/dev/null
mkdir -m 700 "$work/vault"
printf 'apppw' >"$work/vault/nats-zzorg-app-voice"
chmod 600 "$work/vault/nats-zzorg-app-voice"
# a brain pointed at a NATS of a step's own: grafted, the hand-over's
# address is the one it dials, so the step names it there too
broker_at() { if [ "${E2E_BROKER:-}" = grafted ]; then echo "HALE_DNA_BROKER_URL=$1"; fi; }
if [ "${E2E_BROKER:-}" = grafted ]; then
  # the habitat's hand-over of the broker, for the api and the brains
  printf 'brokerpw' >"$work/vault/nats-heart-zz"
  printf '%s' 'no"de\pw' >"$work/vault/nats-heart-zz-node"
  chmod 600 "$work/vault/nats-heart-zz" "$work/vault/nats-heart-zz-node"
  export HALE_VAULT_DIR="$work/vault" HALE_DNA_BROKER_URL="$NATS_URL" HALE_DNA_BROKER_USER=heart-zz HALE_DNA_BROKER_VAULT=nats-heart-zz HALE_DNA_BROKER_SUBJECTS='heart.zz.>' HALE_DNA_BROKER_NODE_USER=heart-zz-node HALE_DNA_BROKER_NODE_VAULT=nats-heart-zz-node
fi
# the api reaches them through a proxy the e2e can stall
python3 scripts/nerves-proxy.py "$NERVES_PORT" "$ORG_PORT" "$work/stall" &
pids+=($!)
for i in $(seq 1 50); do (exec 3<>"/dev/tcp/127.0.0.1/${NERVES_PORT}") 2>/dev/null && break; sleep 0.2; done

api=http://127.0.0.1:${API_PORT}
api/api migrate --database "$DATABASE_URL" --migrations store/migrations
# the habitat runs it at every graft, migrate and upgrade: at the head it
# applies nothing and exits 0
api/api migrate --database "$DATABASE_URL" --migrations store/migrations >"$work/migrate2.log" 2>&1 || { echo "a second migrate at the head failed"; cat "$work/migrate2.log"; exit 1; }
grep -q 'applied=0 ' "$work/migrate2.log" || { echo "a second migrate at the head applied something"; cat "$work/migrate2.log"; exit 1; }
echo "migrate is idempotent: at the head it applies nothing and exits 0"
store=(--database "$DATABASE_URL")
# the brain: it keeps the work stream every request is queued on, and plans
# which queues each seat pulls; nothing is served until one works
brain/brain --database "$DATABASE_URL" --nats "$NATS_URL" >"$work/brain1.log" 2>&1 &
first=$!
pids+=($first)
for i in $(seq 1 50); do grep -q 'working' "$work/brain1.log" && break; sleep 0.2; done
grep -q 'working' "$work/brain1.log" || { echo "the brain did not work"; cat "$work/brain1.log"; exit 1; }
# a seat has 30 s to its first output (120 s by default), then may be silent
# 10 s (30 s by default), so the steps that kill a node mid-stream end in
# seconds. glibc's mmap threshold is fixed at 1 MiB, so each block over it
# (a copy of a 12 MiB body) is mapped on its own and unmapped when freed:
# the api's resident size is then what it holds, which the 12 MiB step
# measures, not what glibc's heap kept of earlier requests (its threshold
# otherwise rises to the largest block freed, up to 32 MiB, and freed
# blocks stay resident to be reused, or not, as they fit)
GLIBC_TUNABLES=glibc.malloc.mmap_threshold=1048576 HALE_DNA_NATS_ORG=zzorg HALE_DNA_NATS_URL_APP="nats://127.0.0.1:${NERVES_PORT}" HALE_DNA_NATS_USER_APP=app-voice HALE_DNA_NATS_VAULT_APP=nats-zzorg-app-voice HALE_VAULT_DIR="$work/vault" HALE_SECRET_TENANT_KEY_FAMILY=secret-dna_e2e-tenant-key-- HALE_DNA_HABITAT_NAME=e2e \
  api/api --port "$API_PORT" --nats "$NATS_URL" --seat-first-s 30 --seat-idle-s 10 "${store[@]}" --state "$work/state" >"$work/api.log" 2>&1 &
api_pid=$!
pids+=($api_pid)
for i in $(seq 1 50); do curl -fsS "$api/healthz" >/dev/null 2>&1 && break; sleep 0.2; done
# the admin plane takes the operator token the api minted on its start
# (api/operator.hl), kept in its database or its state directory; it goes
# into a file and a header file, never onto a command line
api/api admin-token "${store[@]}" --state "$work/state" >"$work/admin.token"
printf 'Authorization: Bearer %s\n' "$(cat "$work/admin.token")" >"$work/admin.h"
grep -q '^Authorization: Bearer va-' "$work/admin.h" || { echo "no operator token"; exit 1; }

post() { curl -fsS -X POST "$api$1" -H @"$work/admin.h" -H 'content-type: application/json' -d "$2"; }
field() { python3 -c "import json,sys; print(json.load(sys.stdin)[sys.argv[1]])" "$1"; }

post /admin/v1/models '{"id": "echo-1", "price": {"input_per_mtok_micros": 3000000, "output_per_mtok_micros": 15000000}}' >/dev/null
post /admin/v1/accounts '{"id": "static", "name": "Static"}' >/dev/null
post /admin/v1/projects '{"id": "work", "name": "Work"}' >/dev/null
key=$(post /admin/v1/projects/work/keys '{"name": "e2e"}' | field secret)
token=$(post /admin/v1/nodes '{"id": "laptop"}' | field enrollment_token)
post /admin/v1/nodes/laptop/seats '{"id": "static", "engine": "static", "account": "static", "serves": [{"model": "echo-1"}], "config": {"text": "hello from voice", "chunk_chars": 8}}' >/dev/null

node/node --id laptop --api "$api" --token "$token" --data "$work/node-data" --capabilities deploy/node/capabilities.json --port "$NODE_PORT" --readings-port "$READINGS_PORT" >"$work/node.log" 2>&1 &
laptop_pid=$!
pids+=($laptop_pid)

# a write to a node's local API (port $1, data directory $2) takes the admin
# token the node keeps there: read from its file into the request's
# headers, never onto a command line
node_put() {
  printf 'Authorization: Bearer %s\n' "$(cat "$2/admin.token")" \
    | curl -fsS -X PUT -H @- "http://127.0.0.1:$1/node/v1/local" -d "$3"
}

# the node has applied the assignment the last change to its seats made: the
# seat's status is only that of the assignment before it until then
applied() {
  curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/laptop" | python3 -c 'import json,sys; n=json.load(sys.stdin); sys.exit(0 if n.get("applied_version") == n["assignment_version"] else 1)'
}

seat_status() { curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/laptop/seats/static" | field status; }
# a seat takes requests once the brain's board has it pulling: wait for a
# board written after it came up (one written before may hold it)
boarded() {
  local b="" since="" v=""
  for i in $(seq 1 50); do
    b=$(curl -H @"$work/admin.h" -s "$api/admin/v1/queues" || true)
    v=$(printf '%s' "$b" | python3 -c 'import json, sys; print(json.load(sys.stdin)["version"])' 2>/dev/null || true)
    [ -z "$since" ] && since="$v"
    if [ -n "$v" ] && [ "$v" != "$since" ] && printf '%s' "$b" | python3 -c 'import json, sys; s = [x for x in json.load(sys.stdin)["seats"] if x["seat"] == sys.argv[1]]; sys.exit(0 if s and s[0]["hold"] is None else 1)' "$1"; then
      return 0
    fi
    sleep 0.2
  done
  echo "the board never had $1 pulling: $b"; exit 1
}
wait_for() {
  for i in $(seq 1 100); do
    if [ "$(seat_status)" = "$1" ] && applied; then
      [ "$1" = "up" ] && boarded laptop/static
      return 0
    fi
    sleep 0.2
  done
  echo "the seat never became $1: $(curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/laptop")"; echo "--- api"; cat "$work/api.log"; echo "--- node"; cat "$work/node.log"
  return 1
}
wait_for up
echo "laptop/static is up"

# the node's readings say so too, on every interface, beside the runtime's own
readings=$(curl -fsS "http://127.0.0.1:$READINGS_PORT/metrics")
printf '%s\n' "$readings" | grep -qx 'voice_node_seat_up{seat="static",engine="static"} 1' || { echo "the node's readings do not say laptop/static is up:"; printf '%s\n' "$readings" | grep '^voice_node' ; exit 1; }
printf '%s\n' "$readings" | grep -q '^hale_process_' || { echo "the node's readings carry none of the runtime's own"; exit 1; }
echo "laptop's readings say static is up"

# the node told what its store holds once it registered: nothing yet, a
# static seat fetches no file; its summary and its downloads say so
held=""
for i in $(seq 1 50); do
  held=$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/laptop/downloads")
  printf '%s' "$held" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d["reported_at"] and d["files"] == 0 and d["data"] == [] and d["other_files"] == 0 else 1)' && break
  sleep 0.2
done
printf '%s' "$held" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d["reported_at"] else 1)' || { echo "laptop never reported what its store holds: $held"; exit 1; }
curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/laptop" | python3 -c 'import json,sys; n=json.load(sys.stdin); sys.exit(0 if n["downloaded"] == {"files": 0, "bytes": 0} else 1)' || { echo "laptop's summary does not say its store is empty"; exit 1; }
echo "laptop reported its store: empty"


(cd spec/validate && node served.mjs ../../build/openapi.bundled.json "$api" "$key")
(cd spec/validate && node served.mjs ../../build/openapi.bundled.json "$api" "$key" stream)

# a served request's record carries the seat's own timing, to its first
# output and to its end, which is what its throughput is read from; and the
# node's readings count its tokens and time its generation
curl -H @"$work/admin.h" -fsS "$api/admin/v1/usage?limit=20" | python3 -c '
import json, sys
rows = [r for r in json.load(sys.stdin)["data"] if r["status"] == "served" and r["output_tokens"] > 0]
assert rows, "no served request with output in the ledger"
t = rows[0]["timing"]
assert "first_output_ms" in t and "engine_ms" in t and t["engine_ms"] >= t["first_output_ms"] >= 0, t
' || exit 1
readings=$(curl -fsS "http://127.0.0.1:$READINGS_PORT/metrics")
printf '%s\n' "$readings" | grep -qE '^voice_node_tokens_total\{seat="static",engine="static",kind="output"\} [1-9]' || { echo "the node's readings count no output tokens:"; printf '%s\n' "$readings" | grep '^voice_node'; exit 1; }
printf '%s\n' "$readings" | grep -qE '^voice_node_generation_seconds_count\{seat="static",engine="static"\} [1-9]' || { echo "the node's readings time no generation:"; printf '%s\n' "$readings" | grep '^voice_node'; exit 1; }
echo "a served request's record says its seat's timing, and the node's readings count its tokens"

# the newest usage event on the organization's stream, as JSON
last_event() {
  local seq
  seq=$(nats_box stream info ZZORG -j | python3 -c 'import json,sys; print(json.load(sys.stdin)["state"]["last_seq"])')
  nats_box stream get ZZORG "$seq" -j | python3 -c 'import base64,json,sys; print(base64.b64decode(json.load(sys.stdin)["data"]).decode())'
}
# a usage event with this status lands within 10 s
told_as() {
  local i
  for i in $(seq 1 50); do last_event | python3 -c 'import json,sys; e=json.load(sys.stdin); sys.exit(0 if e["status"] == sys.argv[1] else 1)' "$1" && return 0; sleep 0.2; done
  echo "no usage event told the request as $1: $(last_event)"; return 1
}

# each request a seat served is told to the organization: a usage event on
# zzorg.app.voice.usage.recorded, its id the request's, acknowledged by
# the stream
for i in $(seq 1 50); do
  told=$(nats_box stream info ZZORG -j | python3 -c 'import json,sys; print(json.load(sys.stdin)["state"]["messages"])')
  [ "$told" -gt 0 ] && break; sleep 0.2
done
[ "$told" -gt 0 ] || { echo "no usage event reached the organization's stream"; tail -5 "$work/api.log"; exit 1; }
nats_box stream get ZZORG 1 -j | python3 -c '
import base64, json, sys
m = json.load(sys.stdin)
assert m["subject"] == "zzorg.app.voice.usage.recorded", m["subject"]
e = json.loads(base64.b64decode(m["data"]))
assert e["id"].startswith("resp_") and e["project"] == "work" and e["status"] in ("served", "incomplete"), e
assert e["requested_model"] == "echo-1" and e["seat"] == "laptop/static" and e["endpoint"] in ("responses", "chat.completions"), e
assert e["input_tokens"] > 0 and e["currency"] == "USD", e
' || { echo "the usage event is not as served"; nats_box stream get ZZORG 1 -j; exit 1; }
echo "each served request is told to the organization ($told usage events on zzorg.app.voice.usage.recorded)"

# an organism of voice's habitat (`e2e`) calls with the key the habitat drew
# for it (a member of the tenant-key family, in the vault the api reads):
# voice makes it a project, e2e-organism-a, a child of the habitat's own,
# e2e-habitat, inheriting its accounts, none until the operator gives the
# habitat some (api/tenants.hl)
tenant_key=$(openssl rand -hex 16)
printf '%s' "$tenant_key" >"$work/vault/secret-dna_e2e-tenant-key--organism-a"
chmod 600 "$work/vault/secret-dna_e2e-tenant-key--organism-a"
tenant() { curl -s -o "$work/tenant.out" -w '%{http_code}' "$api$1" -H "Authorization: Bearer $2" "${@:3}"; }
[ "$(tenant /v1/models "$tenant_key")" = 200 ] || { echo "a tenant's key was refused on /v1/models: $(cat "$work/tenant.out")"; exit 1; }
python3 - "$work/tenant.out" <<'PY' || exit 1
import json, sys
m = {x["id"]: x["voice"] for x in json.load(open(sys.argv[1]))["data"]}
assert "echo-1" in m and m["echo-1"]["available"] is False and m["echo-1"]["capabilities"]["tools"] is False, m
PY
curl -fsS -H @"$work/admin.h" "$api/admin/v1/projects/e2e-organism-a" | python3 -c 'import json,sys; p=json.load(sys.stdin); assert p["parent"] == "e2e-habitat" and p["inherits"] is True and p["accounts"] == [] and p["key_count"] == 2, p' || { echo "the tenant is not the habitat's inheriting child"; exit 1; }
curl -fsS -H @"$work/admin.h" "$api/admin/v1/projects/e2e-habitat" | python3 -c 'import json,sys; p=json.load(sys.stdin); assert p["accounts"] == [] and not p.get("parent"), p' || { echo "the habitat's project is not as it should be"; exit 1; }
# an arrangement kept in the store, planned again on demand, and forgotten
curl -fsS -X PUT -H @"$work/admin.h" "$api/admin/v1/arrangements/e2e" -H 'content-type: application/json' -d '{"name": "E2E", "wants": {"roles": [{"role": "small", "count": 2}]}}' >/dev/null || { echo "an arrangement was not kept"; exit 1; }
curl -fsS -X PUT -H @"$work/admin.h" "$api/admin/v1/arrangements/e2e" -H 'content-type: application/json' -d '{"name": "E2E again", "wants": {"roles": [{"role": "small"}]}}' >/dev/null || { echo "an arrangement was not kept again"; exit 1; }
curl -fsS -X POST -H @"$work/admin.h" "$api/admin/v1/arrangements/e2e/plan" -H 'content-type: application/json' -d '{}' | python3 -c 'import json,sys; p=json.load(sys.stdin); assert "add" in p and "unmet" in p and len(p["add"]) + len(p["unmet"]) == 1, p' || { echo "a kept arrangement was not planned"; exit 1; }
curl -fsS -H @"$work/admin.h" "$api/admin/v1/arrangements" | python3 -c 'import json,sys; a=json.load(sys.stdin)["data"]; assert len(a) == 1 and a[0]["name"] == "E2E again" and a[0]["wants"]["roles"][0]["role"] == "small" and a[0]["planned_at"] and a[0]["fleet_changed"] is False, a' || { echo "the kept arrangement does not read back"; exit 1; }
curl -fsS -X DELETE -H @"$work/admin.h" "$api/admin/v1/arrangements/e2e" >/dev/null
[ "$(curl -s -o /dev/null -w '%{http_code}' -H @"$work/admin.h" "$api/admin/v1/arrangements/e2e")" = 404 ] || { echo "a forgotten arrangement is still read"; exit 1; }
echo "an arrangement is kept, planned on demand and forgotten"
code=$(tenant /v1/chat/completions "$tenant_key" -H 'content-type: application/json' -d '{"model": "echo-1", "messages": [{"role": "user", "content": "hi"}]}')
[ "$code" != 200 ] || { echo "a tenant with no account was served"; exit 1; }
# the operator gives the habitat's project the account, once: the tenant is
# served on its next call, its own project untouched
ask_tenant() { tenant /v1/chat/completions "$tenant_key" -H 'content-type: application/json' -d '{"model": "echo-1", "messages": [{"role": "user", "content": "hi"}]}'; }
curl -fsS -X PATCH -H @"$work/admin.h" "$api/admin/v1/projects/e2e-habitat" -H 'content-type: application/json' -d '{"accounts": ["static"]}' >/dev/null
[ "$(ask_tenant)" = 200 ] || { echo "a tenant of a granted habitat was not served: $(cat "$work/tenant.out")"; exit 1; }
# narrowed on its project to no account, it is not; set to inherit, it is again
curl -fsS -X PATCH -H @"$work/admin.h" "$api/admin/v1/projects/e2e-organism-a" -H 'content-type: application/json' -d '{"accounts": []}' >/dev/null
[ "$(ask_tenant)" != 200 ] || { echo "a tenant narrowed to no account was served"; exit 1; }
curl -fsS -X PATCH -H @"$work/admin.h" "$api/admin/v1/projects/e2e-organism-a" -H 'content-type: application/json' -d '{"inherits": true}' >/dev/null
[ "$(ask_tenant)" = 200 ] || { echo "a tenant set to inherit again was not served: $(cat "$work/tenant.out")"; exit 1; }
# renamed by the operator, it is still the tenant's: rotated, the old value
# stops and the new one serves; removed, it stops
tkey=$(curl -fsS -H @"$work/admin.h" "$api/admin/v1/projects/e2e-organism-a/keys" | python3 -c 'import json,sys; print([k for k in json.load(sys.stdin)["data"] if not k["internal"]][0]["id"])')
curl -fsS -X PATCH -H @"$work/admin.h" "$api/admin/v1/projects/e2e-organism-a/keys/$tkey" -H 'content-type: application/json' -d '{"name": "organism a"}' >/dev/null
tenant_new=$(openssl rand -hex 16)
printf '%s' "$tenant_new" >"$work/vault/secret-dna_e2e-tenant-key--organism-a"
[ "$(tenant /v1/models "$tenant_key")" = 401 ] || { echo "a rotated tenant key's old value still works"; exit 1; }
[ "$(tenant /v1/models "$tenant_new")" = 200 ] || { echo "a rotated tenant key's new value was refused"; exit 1; }
rm -f "$work/vault/secret-dna_e2e-tenant-key--organism-a"
[ "$(tenant /v1/models "$tenant_new")" = 401 ] || { echo "a removed tenant's key still works"; exit 1; }
echo "a tenant's key: a child of the habitat's project, inheriting its accounts live; narrowed and inheriting again; renamed, rotated and removed"
# every project has its own system key for the requests voice makes for it:
# listed with its keys, internal, and no token names it
curl -fsS -H @"$work/admin.h" "$api/admin/v1/projects" \
  | python3 -c 'import json,sys; print("\n".join(p["id"] for p in json.load(sys.stdin)["data"] if p["status"] == "active"))' >"$work/projects.txt"
while read -r pid; do
  curl -fsS -H @"$work/admin.h" "$api/admin/v1/projects/$pid/keys" \
    | python3 -c 'import json,sys; pid=sys.argv[1]; ks={k["id"]: k for k in json.load(sys.stdin)["data"]}; k=ks.get(pid + "-system"); assert k and k["internal"] and k["status"] == "active", (pid, list(ks))' "$pid" \
    || { echo "project $pid has no system key"; exit 1; }
done <"$work/projects.txt"
echo "every project has its system key, internal"

# grafted: the nodes' account on the broker, as registration hands it over.
# laptop serves only because it connected with it (the broker takes no
# unauthenticated client); a node enrolled for the probe registers and
# reads the account from the answer, and the broker refuses it everything
# outside its grants
if [ "${E2E_BROKER:-}" = grafted ]; then
  ptoken=$(post /admin/v1/nodes '{"id": "probe"}' | field enrollment_token)
  curl -fsS -D "$work/reg.headers" -o "$work/reg.json" -X POST "$api/node/v1/register" -H "Authorization: Bearer $ptoken" -H 'content-type: application/json' \
    -d "{\"protocol\": 3, \"version\": \"e2e\", \"capabilities\": {\"engines\": [{\"id\": \"static\", \"kind\": \"static\", \"models\": null, \"config_schema\": {\"type\": \"object\"}}]}, \"local\": {\"paused\": false, \"paused_seats\": []}}"
  python3 - "$work/reg.json" <<'PY' || { echo "the registration did not hand over the nodes' account: $(cat "$work/reg.json")"; exit 1; }
import json, sys
n = json.load(open(sys.argv[1]))["nats"]
assert n["subject"] == "heart.zz.node.probe" and n["user"] == "heart-zz-node" and n["password"] == 'no"de\\pw', n
PY
  grep -qi '^cache-control: no-store' "$work/reg.headers" || { echo "the registration's answer may be stored: $(cat "$work/reg.headers")"; exit 1; }
  ! grep -qF 'no"de' "$work/api.log" || { echo "the api logged the nodes' password"; exit 1; }
  # what the CLI said, its own failure apart (a refusal is one)
  as_node() { docker run --rm --network host natsio/nats-box:latest nats -s "nats://127.0.0.1:${NATS_PORT}" --user heart-zz-node --password 'no"de\pw' "$@" 2>&1 || true; }
  grep -q 'Published' <<<"$(as_node pub heart.zz.reply.probe.event x)" || { echo "the nodes' account may not publish a reply"; exit 1; }
  for refused in "pub heart.zz.node.laptop.assign x" "pub heart.zz.work.m.x x" "pub voice.node.laptop.assign x"; do
    grep -q 'Permissions Violation' <<<"$(as_node $refused)" || { echo "the nodes' account was not refused: $refused"; exit 1; }
  done
  grep -q 'Permissions Violation' <<<"$(as_node sub 'heart.zz.reply.>' --count 1 --timeout 3s)" || { echo "the nodes' account may read others' replies"; exit 1; }
  grep -q 'Authorization Violation' <<<"$(docker run --rm --network host natsio/nats-box:latest nats -s "nats://127.0.0.1:${NATS_PORT}" pub heart.zz.reply.x y 2>&1 || true)" || { echo "the broker took a client with no account"; exit 1; }
  curl -H @"$work/admin.h" -fsS -X DELETE "$api/admin/v1/nodes/probe" >/dev/null
  echo "grafted, a node is handed the nodes' account at registration, connects with it, and is refused outside its grants"
fi

# the nerves stall (they take connections and say nothing): no answer
# waits on them; once they are back, the events queued meanwhile land
touch "$work/stall"
sleep 0.3
for i in 1 2 3; do
  ms=$(curl -s -o /dev/null -w '%{time_total}' -X POST "$api/v1/responses" -H "authorization: Bearer $key" -d '{"model": "echo-1", "input": "hi"}' | python3 -c 'import sys; print(int(float(sys.stdin.read()) * 1000))')
  [ "$ms" -lt 1000 ] || { echo "an answer waited ${ms} ms on stalled nerves"; tail -5 "$work/api.log"; exit 1; }
done
rm -f "$work/stall"
for i in $(seq 1 150); do
  now=$(nats_box stream info ZZORG -j | python3 -c 'import json,sys; print(json.load(sys.stdin)["state"]["messages"])')
  [ "$now" -ge $((told + 3)) ] && break; sleep 0.2
done
[ "$now" -ge $((told + 3)) ] || { echo "the events queued while the nerves stalled did not land ($now on the stream, $((told + 3)) expected)"; tail -5 "$work/api.log"; exit 1; }
echo "answers did not wait on stalled nerves, and the three events queued meanwhile landed after"

# the operator, charged to a project (api/operator_key.hl), as the admin
# UI's Chat streams: the same path as a key's, its answer and its usage
# record naming the project's operator key, and the seat that served it
curl -s -N --max-time 40 -X POST "$api/v1/responses" -H @"$work/admin.h" -H 'Voice-Project: work' -H 'content-type: application/json' -d '{"model": "echo-1", "input": "hi", "stream": true}' >"$work/operator.sse"
python3 - "$work/operator.sse" >"$work/operator.id" <<'PY' || { echo "the operator's stream was not the project's: $(head -c 600 "$work/operator.sse")"; exit 1; }
import json, sys
done = [json.loads(l[6:]) for l in open(sys.argv[1]) if l.startswith("data: {") and '"response.completed"' in l]
v = done[-1]["response"]["voice"]
assert v["project"] == "work" and v["key"] == "work-operator" and v["served"]["seat"] == "laptop/static", v
print(v["request_id"])
PY
curl -fsS -H @"$work/admin.h" "$api/admin/v1/usage/$(cat "$work/operator.id")" | python3 -c 'import json,sys; r = json.load(sys.stdin); assert r["project"] == "work" and r["key"] == "work-operator", r' \
  || { echo "the operator's request is not on the ledger as the project's operator key"; exit 1; }
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'Voice-Project: work' -d '{"model": "echo-1", "input": "hi"}')
[ "$code" = 401 ] || { echo "a project key took Voice-Project: $code"; exit 1; }
echo "the operator, charged to a project, streamed as its operator key, on the ledger so; a project key may not name a project"

# a body over 12 MiB (`max_request_bytes` of the listener, which the data
# plane shares) is refused 413 `too_large` before it is read; one just under
# it is served, through a NATS message well over the 1 MiB default
# (deploy/nats/nats.conf allows 16 MiB). Its cost is linear in its size (it
# was ~9.5 GB at 12 MiB before hale 0.25.1; FRICTION.md): each request's
# own, measured from the api's resident size just before it, its peak reset
# then (clear_refs), never the process's lifetime peak. What it may add is
# the copies of the body its path holds at once, and half a body for the
# rest, so one copy more fails. At the peak (the NATS publish) they are:
#   2  hale's std::http reading it (v0.43.0's Rest fallback): the receive
#      buffer, handed over as the body's bytes (Request.body_bytes), and the
#      body as text
#   1  read_inference: the body, answered into the handler's arena
#   1  the serve message (serve_message), the body written into it
#   2  the NATS frame (pond's pub_frame): the frame, and the builder it is
#      finished from, freed just after
# DataPlane.route's routing context (std::http::build_context) is built of
# the request's method and path alone, so it holds no copy: built of the
# whole request it held four, the text and the bytes copied in and out.
# 6 in all; streamed, 7: its `stream` member is cut as the serve message
# is written, from the body as bytes (std has no append of a String's
# range). The api's own are the serve message and that one; the rest are
# hale's std and pond's, and the bound comes down as they go.
python3 -c 'import json; print(json.dumps({"model": "echo-1", "input": "x" * (13 * 1024 * 1024)}))' >"$work/big.json"
python3 -c 'import json; print(json.dumps({"model": "echo-1", "input": "x" * (12 * 1024 * 1024 - 4096)}))' >"$work/near.json"
python3 -c 'import json; print(json.dumps({"model": "echo-1", "stream": True, "input": "x" * (12 * 1024 * 1024 - 4096)}))' >"$work/near-stream.json"
body_kb=$(($(wc -c <"$work/near.json") / 1024))
vm() { awk -v k="$1:" '$1 == k {print $2}' "/proc/$api_pid/status"; }
# the api's peak reset to its resident size now, which is answered (kB)
reset_peak() {
  echo 5 >"/proc/$api_pid/clear_refs" 2>/dev/null || { echo "the api's peak could not be reset (/proc/$api_pid/clear_refs)" >&2; exit 1; }
  local rss hwm; rss=$(vm VmRSS); hwm=$(vm VmHWM)
  [ "$hwm" -le $((rss + 1024)) ] || { echo "the api's peak was not reset: VmHWM $hwm kB, VmRSS $rss kB" >&2; exit 1; }
  echo "$rss"
}
# that a request grew the api by under `copies` bodies and a half since `base`
held() {
  local base=$1 copies=$2 what=$3 grown bound
  grown=$(($(vm VmHWM) - base)); bound=$((copies * body_kb + body_kb / 2))
  [ "$grown" -lt "$bound" ] || { echo "$what grew the api by $grown kB from $base kB, over the $bound kB of $copies bodies and a half"; exit 1; }
  echo "$what grew the api by $((grown / 1024)) MB from $((base / 1024)) MB: under $copies bodies and a half ($((bound / 1024)) MB)"
}
big=$(curl -s -w '\n%{http_code}' -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' --data-binary @"$work/big.json" || true)
case "$big" in *'"kind":"too_large"'*413) echo "a 13 MiB body is refused 413 too_large" ;; *) echo "a 13 MiB body: $big" | tail -c 300; exit 1 ;; esac
base=$(reset_peak)
near=$(curl -s -o "$work/near.out" -w '%{http_code}' -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' --data-binary @"$work/near.json" || true)
[ "$near" = "200" ] || { echo "a body just under 12 MiB was answered $near: $(head -c 300 "$work/near.out")"; tail -5 "$work/api.log"; tail -5 "$work/node.log"; exit 1; }
held "$base" 6 "a body just under 12 MiB, served through a NATS message over the 1 MiB default,"
base=$(reset_peak)
streamed=$(curl -s -o "$work/near-stream.out" -w '%{http_code}' -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' --data-binary @"$work/near-stream.json" || true)
[ "$streamed" = "200" ] && grep -q '^event: response.completed' "$work/near-stream.out" || { echo "a streamed body just under 12 MiB was answered $streamed: $(head -c 300 "$work/near-stream.out")"; exit 1; }
held "$base" 7 "streamed, it is served too, and"

# one streamed inference held open does not hold the api: an admin read, the
# node link, the event stream and a cancel all complete promptly beside it
# (only the moments a request touches Postgres take turns)
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "'$(printf 'y%.0s' $(seq 1 100))'", "chunk_chars": 1, "chunk_interval_ms": 200}}' >/dev/null
wait_for up
curl -s -N --max-time 40 -D "$work/held.head" -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' -d '{"model": "echo-1", "input": "hi", "stream": true}' >"$work/held.sse" &
held_curl=$!
for i in $(seq 1 100); do
  [ "$(curl -fsS "http://127.0.0.1:${NODE_PORT}/node/v1/status" | python3 -c 'import json,sys; print(json.load(sys.stdin)["in_flight"])')" = "1" ] && break
  sleep 0.1
done
held_id=$(tr -d '\r' <"$work/held.head" | awk -F': ' 'tolower($1) == "x-request-id" {print $2}')
[ -n "$held_id" ] || { echo "the held stream has no request id"; cat "$work/held.head"; exit 1; }
sleep 1
within() { # <label> <max ms> <command...>
  local label=$1 max=$2; shift 2
  local t=$(date +%s%N)
  "$@" >/dev/null || { echo "$label failed beside a held stream"; exit 1; }
  local ms=$(( ($(date +%s%N) - t) / 1000000 ))
  [ "$ms" -lt "$max" ] || { echo "$label took $ms ms beside a held stream"; exit 1; }
  echo "$label: $ms ms beside a held stream"
}
within "an admin read" 2000 curl -H @"$work/admin.h" -fsS --max-time 10 "$api/admin/v1/projects"
within "a change-log read" 2000 curl -H @"$work/admin.h" -fsS --max-time 10 "$api/admin/v1/changes?limit=1"
within "the node link" 2000 curl -fsS --max-time 10 "$api/node/v1/assignment" -H "authorization: Bearer $token"
# the event stream is held open: it answers at once with the subscriber's
# place (its first event) and stays open, read here for a moment
first_event() {
  curl -H @"$work/admin.h" -sS -N --max-time 1 "$api/admin/v1/events?type=change" >"$work/events.out" 2>/dev/null
  grep -q '^id: u' "$work/events.out"
}
within "the event stream's first event" 2000 first_event
t0=$(date +%s%N)
python3 scripts/nats-publish.py "${NATS_URL#nats://}" "voice.node.laptop.cancel" '{"type": "cancel", "request_id": "'"$held_id"'"}'
for i in $(seq 1 40); do
  [ "$(curl -fsS "http://127.0.0.1:${NODE_PORT}/node/v1/status" | python3 -c 'import json,sys; print(json.load(sys.stdin)["in_flight"])')" = "0" ] && break
  sleep 0.1
done
released_ms=$(( ($(date +%s%N) - t0) / 1000000 ))
[ "$released_ms" -lt 2000 ] || { echo "a cancel took $released_ms ms to release the held stream"; exit 1; }
echo "a cancel released the held stream in $released_ms ms"
kill "$held_curl" 2>/dev/null || true
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "hello from voice", "chunk_chars": 8}}' >/dev/null
wait_for up

# a caller that goes away mid-stream: the api stops at once, tells the seat
# to stop, and answers the next caller
slow='{"config": {"text": "'$(printf 'x%.0s' $(seq 1 100))'", "chunk_chars": 1, "chunk_interval_ms": 200}}'
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d "$slow" >/dev/null
wait_for up
curl -s -N --max-time 2 -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' -d '{"model": "echo-1", "input": "hi", "stream": true}' >"$work/left.sse" || true
t0=$(date +%s%N)
health_ms=$(curl -fsS -o /dev/null -w '%{time_total}' "$api/healthz")
for i in $(seq 1 50); do
  [ "$(curl -fsS "http://127.0.0.1:${NODE_PORT}/node/v1/status" | python3 -c 'import json,sys; print(json.load(sys.stdin)["in_flight"])')" = "0" ] && break
  sleep 0.1
done
stopped_ms=$(( ($(date +%s%N) - t0) / 1000000 ))
[ "$stopped_ms" -lt 2000 ] || { echo "the seat served on $stopped_ms ms after its caller left"; cat "$work/node.log"; exit 1; }
python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) < 2 else 1)' "$health_ms" || { echo "/healthz waited $health_ms s behind a caller that left"; exit 1; }
echo "a caller that left after 2 s of a 20 s stream: the seat stopped within $stopped_ms ms, /healthz answered in $health_ms s"
# what its seat spent on the caller is told, as cancelled, its tokens unknown
told_as cancelled
last_event | python3 -c 'import json,sys; e=json.load(sys.stdin); assert e["seat"] == "laptop/static" and "output_tokens" not in e and e["price_micros"] == 0, e' || exit 1
echo "the stream the caller left is told as cancelled"
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "hello from voice", "chunk_chars": 8}}' >/dev/null
wait_for up

# a seat slower to its first output than the idle span is waited for: it has
# the first-output span until then
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "slow to start", "first_output_ms": 12000}}' >/dev/null
wait_for up
t0=$(date +%s%N)
late=$(curl -s -X POST "$api/v1/responses" -H "authorization: Bearer $key" -d '{"model": "echo-1", "input": "hi"}' || true)
ms=$(( ($(date +%s%N) - t0) / 1000000 ))
echo "$late" | python3 -c '
import json, sys
r = json.load(sys.stdin)
assert r["status"] == "completed" and r["voice"]["served"]["seat"] == "laptop/static", r
' || { echo "a seat 12 s to its first output was not waited for: $late"; exit 1; }
echo "a seat 12 s to its first output, past the 10 s idle span, served in $ms ms"

# a caller that leaves while its seat is quiet is found at the next
# keep-alive (15 s after the stream's last event): the empty comment a second
# after it is the write that fails, since a closed caller takes the first and
# answers it with a reset. That is before the first-output span (30 s) ends:
# the seat is cancelled, and /healthz, waiting behind the stream, answers by
# then
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "never sent", "first_output_ms": 60000}}' >/dev/null
wait_for up
curl -s -N --max-time 2 -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' -d '{"model": "echo-1", "input": "hi", "stream": true}' >"$work/quiet.sse" || true
t0=$(date +%s%N)
grep -q '^event: response.created' "$work/quiet.sse" || { echo "the quiet seat's stream did not open: $(head -c 300 "$work/quiet.sse")"; exit 1; }
health_s=$(curl -fsS -o /dev/null -w '%{time_total}' --max-time 40 "$api/healthz")
for i in $(seq 1 300); do
  [ "$(curl -fsS "http://127.0.0.1:${NODE_PORT}/node/v1/status" | python3 -c 'import json,sys; print(json.load(sys.stdin)["in_flight"])')" = "0" ] && break
  sleep 0.1
done
stopped_ms=$(( ($(date +%s%N) - t0) / 1000000 ))
[ "$stopped_ms" -lt 20000 ] || { echo "the quiet seat served on $stopped_ms ms after its caller left: the keep-alive did not find it gone"; tail -5 "$work/api.log"; tail -5 "$work/node.log"; exit 1; }
python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) < 20 else 1)' "$health_s" || { echo "/healthz waited $health_s s behind a caller that left a quiet seat"; exit 1; }
echo "a caller that left a quiet seat after 2 s: found by its keep-alive, the seat stopped within $stopped_ms ms, /healthz answered in $health_s s"
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "hello from voice", "chunk_chars": 8}}' >/dev/null
wait_for up

# an upstream that goes silent does not pin a request the api cancelled: the
# node reads it a second at a time, the opening (the response's head) too, and
# services its control messages between reads, so a `cancel` releases the
# request within about a second, however long the upstream stays quiet (the
# exchange's deadline is 30 min). Two upstreams: one that opens its stream and
# then says nothing, and one that never sends a head.
quiet_cancel() { # <name> <upstream mode> <upstream port> <node port>
  local name=$1 mode=$2 uport=$3 nport=$4
  python3 scripts/silent-upstream.py "$uport" "$work/$name-upstream.log" $mode &
  pids+=($!)
  for i in $(seq 1 50); do (echo > "/dev/tcp/127.0.0.1/$uport") 2>/dev/null && break; sleep 0.1; done
  post /admin/v1/models '{"id": "'"$name"'-1"}' >/dev/null
  local qtoken
  qtoken=$(post /admin/v1/nodes '{"id": "'"$name"'"}' | field enrollment_token)
  post /admin/v1/nodes/$name/seats '{"id": "up", "engine": "openai-compatible", "account": "static", "serves": [{"model": "'"$name"'-1"}], "config": {"base_url": "http://127.0.0.1:'"$uport"'/v1", "model": "stub-7b"}}' >/dev/null
  echo '{"engines": [{"id": "openai-compatible", "kind": "openai-compatible"}]}' >"$work/$name-caps.json"
  node/node --id "$name" --api "$api" --token "$qtoken" --data "$work/$name-data" --capabilities "$work/$name-caps.json" --port "$nport" --readings-port "$((nport + 1000))" >"$work/$name.log" 2>&1 &
  pids+=($!)
  for i in $(seq 1 100); do [ "$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/$name/seats/up" 2>/dev/null | field status 2>/dev/null)" = "up" ] && break; sleep 0.2; done
  # the cancel names the request the node claimed: read off its claim
  python3 scripts/nats-cancel.py "${NATS_URL#nats://}" voice "$name" 2 >"$work/$name.cancelled" &
  local watcher=$!
  sleep 0.3
  curl -s -N --max-time 40 -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' -d '{"model": "'"$name"'-1", "input": "hi", "stream": true}' >"$work/$name-up.sse" &
  local qcurl=$!
  wait "$watcher" || { echo "no claim came from the $name node"; exit 1; }
  local t0
  t0=$(tr -d '\n' <"$work/$name.cancelled")
  for i in $(seq 1 60); do
    [ "$(curl -fsS "http://127.0.0.1:${nport}/node/v1/status" | python3 -c 'import json,sys; print(json.load(sys.stdin)["in_flight"])')" = "0" ] && break
    sleep 0.1
  done
  local released_ms=$(( ($(date +%s%N) - t0) / 1000000 ))
  [ "$released_ms" -lt 3000 ] || { echo "a cancelled request was held $released_ms ms by a silent upstream ($mode)"; tail -5 "$work/$name.log"; exit 1; }
  echo "a cancel released a request on a silent upstream (${mode:-after its head}) in $released_ms ms"
  kill "$qcurl" 2>/dev/null || true
}
quiet_cancel quiet "" "$UPSTREAM_PORT" "$QUIET_PORT"
quiet_cancel nohead nohead "$NOHEAD_PORT" "$((QUIET_PORT + 1))"

# an engine at work on a tool call it sends whole at the end (TensorFold's
# grammar-constrained path) is quiet after its first output past the idle
# span (10 s here), sending only SSE keep-alive comments (18 s of them): its
# node tells the api it is at work (`alive`), so the seat is waited for, and
# the caller's stream is kept alive with `response.in_progress` meanwhile (every
# 15 s)
python3 scripts/silent-upstream.py "$KEPT_PORT" "$work/kept-upstream.log" kept &
pids+=($!)
for i in $(seq 1 50); do (echo > "/dev/tcp/127.0.0.1/$KEPT_PORT") 2>/dev/null && break; sleep 0.1; done
post /admin/v1/models '{"id": "kept-1"}' >/dev/null
ktoken=$(post /admin/v1/nodes '{"id": "kept"}' | field enrollment_token)
post /admin/v1/nodes/kept/seats '{"id": "up", "engine": "openai-compatible", "account": "static", "serves": [{"model": "kept-1"}], "config": {"base_url": "http://127.0.0.1:'"$KEPT_PORT"'/v1", "model": "stub-7b"}}' >/dev/null
echo '{"engines": [{"id": "openai-compatible", "kind": "openai-compatible"}]}' >"$work/kept-caps.json"
node/node --id kept --api "$api" --token "$ktoken" --data "$work/kept-data" --capabilities "$work/kept-caps.json" --port "$((QUIET_PORT + 3))" --readings-port "$((QUIET_PORT + 1003))" >"$work/kept.log" 2>&1 &
pids+=($!)
for i in $(seq 1 100); do [ "$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/kept/seats/up" 2>/dev/null | field status 2>/dev/null)" = "up" ] && break; sleep 0.2; done
curl -s -N --max-time 40 -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' -d '{"model": "kept-1", "input": "write it", "stream": true, "tools": [{"type": "function", "name": "write", "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}]}' >"$work/kept.sse"
python3 - "$work/kept.sse" <<'PY' || { echo "a seat at work past the idle span, sending keep-alives, was not waited for: $(head -c 600 "$work/kept.sse")"; tail -5 "$work/kept.log"; exit 1; }
import sys
names = [l[7:] for l in open(sys.argv[1]).read().split("\n") if l.startswith("event: ")]
assert names[:2] == ["response.created", "response.in_progress"], names
assert names.count("response.created") == 1, names
# the seat's own in_progress is not sent again: the rest are the api's keep-alives
assert names.count("response.in_progress") >= 2, names
assert "response.function_call_arguments.delta" in names and names[-1] == "response.completed", names
assert "error" not in names, names
PY
echo "a seat quiet 18 s past its first output, past the 10 s idle span, its engine sending keep-alives: waited for, its call served"

# tool call arguments: an engine whose model writes a number no double holds
# (`58e595`) has its call reach the caller repaired, in the done events and
# the response, the repair in the ledger; a conversation whose history holds
# the call as the model wrote it is served (the engine, as strict as
# llama-server, fails a request whose past arguments it cannot parse), on
# both wires; and a request every seat fails is a `failed` row with its
# attempts
python3 scripts/strict-upstream.py "$STRICT_PORT" "$work/strict-upstream.log" &
pids+=($!)
for i in $(seq 1 50); do (echo > "/dev/tcp/127.0.0.1/$STRICT_PORT") 2>/dev/null && break; sleep 0.1; done
post /admin/v1/models '{"id": "strict-1"}' >/dev/null
stoken=$(post /admin/v1/nodes '{"id": "strict"}' | field enrollment_token)
post /admin/v1/nodes/strict/seats '{"id": "up", "engine": "openai-compatible", "account": "static", "serves": [{"model": "strict-1"}], "config": {"base_url": "http://127.0.0.1:'"$STRICT_PORT"'/v1", "model": "stub-7b"}}' >/dev/null
echo '{"engines": [{"id": "openai-compatible", "kind": "openai-compatible"}]}' >"$work/strict-caps.json"
node/node --id strict --api "$api" --token "$stoken" --data "$work/strict-data" --capabilities "$work/strict-caps.json" --port "$((QUIET_PORT + 4))" --readings-port "$((QUIET_PORT + 1004))" >"$work/strict.log" 2>&1 &
pids+=($!)
for i in $(seq 1 100); do [ "$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/strict/seats/up" 2>/dev/null | field status 2>/dev/null)" = "up" ] && break; sleep 0.2; done
tools='"tools": [{"type": "function", "name": "write_stdin", "parameters": {"type": "object", "properties": {"session_id": {"type": "number"}, "chars": {"type": "string"}}}}]'
curl -s -N --max-time 30 -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' -d '{"model": "strict-1", "input": "type it", "stream": true, '"$tools"'}' >"$work/strict.sse"
strict_id=$(python3 - "$work/strict.sse" <<'PY' || { echo "a call whose arguments a double cannot read did not reach the caller repaired: $(head -c 800 "$work/strict.sse")"; tail -5 "$work/strict.log"; exit 1; }
import json, sys
events = [json.loads(l[6:]) for l in open(sys.argv[1]).read().split("\n") if l.startswith("data: {")]
fixed = '{"session_id":"58e595","chars":""}'
done = [e for e in events if e["type"] == "response.function_call_arguments.done"]
assert done and done[0]["arguments"] == fixed, done
item = [e for e in events if e["type"] == "response.output_item.done" and e["item"]["type"] == "function_call"]
assert item and item[0]["item"]["arguments"] == fixed, item
deltas = "".join(e["delta"] for e in events if e["type"] == "response.function_call_arguments.delta")
assert deltas == fixed, deltas
end = events[-1]
assert end["type"] == "response.completed", end["type"]
assert [o["arguments"] for o in end["response"]["output"] if o["type"] == "function_call"] == [fixed], end
print(end["response"]["voice"]["request_id"])
PY
)
curl -H @"$work/admin.h" -fsS "$api/admin/v1/usage/$strict_id" | python3 -c 'import json,sys; u=json.load(sys.stdin); assert u["tool_arguments_repaired"] is True and u["status"] == "served", u' \
  || { echo "the repair is not in the ledger"; exit 1; }
poisoned='{"session_id":58e595,"chars":""}'
history=$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$poisoned")
code=$(curl -s -o "$work/strict-again.json" -w '%{http_code}' -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' \
  -d '{"model": "strict-1", "input": [{"role": "user", "content": "type it"}, {"type": "function_call", "call_id": "call_s", "name": "write_stdin", "arguments": '"$history"'}, {"type": "function_call_output", "call_id": "call_s", "output": "ok"}, {"role": "user", "content": "again"}], '"$tools"'}')
[ "$code" = 200 ] || { echo "a conversation holding the call as the model wrote it failed ($code): $(cat "$work/strict-again.json")"; exit 1; }
code=$(curl -s -o "$work/strict-chat.json" -w '%{http_code}' -X POST "$api/v1/chat/completions" -H "authorization: Bearer $key" -H 'content-type: application/json' \
  -d '{"model": "strict-1", "messages": [{"role": "user", "content": "type it"}, {"role": "assistant", "content": null, "tool_calls": [{"id": "call_s", "type": "function", "function": {"name": "write_stdin", "arguments": '"$history"'}}]}, {"role": "tool", "tool_call_id": "call_s", "content": "ok"}, {"role": "user", "content": "again"}], "tools": [{"type": "function", "function": {"name": "write_stdin"}}]}')
[ "$code" = 200 ] || { echo "a chat conversation holding the call as the model wrote it failed ($code): $(cat "$work/strict-chat.json")"; exit 1; }
python3 -c 'import json,sys; m=json.load(open(sys.argv[1]))["choices"][0]["message"]; assert m["tool_calls"][0]["function"]["arguments"] == "{\"session_id\":\"58e595\",\"chars\":\"\"}", m' "$work/strict-chat.json" \
  || { echo "the chat message's call is not repaired: $(cat "$work/strict-chat.json")"; exit 1; }
grep -q ':\\"58e595\\"' "$work/strict-upstream.log" && ! grep -q ':58e595' "$work/strict-upstream.log" \
  || { echo "the engine was sent the call unrepaired: $(tail -c 800 "$work/strict-upstream.log")"; exit 1; }
code=$(curl -s -o "$work/strict-fail.json" -w '%{http_code}' -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' -d '{"model": "strict-1", "input": "fail"}')
[ "$code" = 502 ] || { echo "a request every seat failed was not 502 ($code): $(cat "$work/strict-fail.json")"; exit 1; }
fail_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["error"]["voice"]["request_id"])' "$work/strict-fail.json")
curl -H @"$work/admin.h" -fsS "$api/admin/v1/usage/$fail_id" | python3 -c '
import json, sys
u = json.load(sys.stdin)
assert u["status"] == "failed" and u["resolved_model"] == "strict-1", u
assert u["input_tokens_estimated"] is True and u["input_tokens"] > 0, u
assert len(u["attempts"]) == 1 and u["attempts"][0]["outcome"] == "failed" and "503" in u["attempts"][0]["error"], u
' || { echo "a request every seat failed has no failed row: $(curl -H @"$work/admin.h" -sS "$api/admin/v1/usage/$fail_id")"; exit 1; }
curl -H @"$work/admin.h" -fsS "$api/admin/v1/usage?model=strict-1&limit=40" | FAIL_ID="$fail_id" python3 -c '
import json, sys, os
ids = [r["id"] for r in json.load(sys.stdin)["data"]]
assert os.environ["FAIL_ID"] in ids, ids
' || { echo "the failed row is not listed"; exit 1; }
echo "a call a double cannot read reached the caller repaired and recorded so; its conversation is served again on both wires; a request every seat failed is a failed row"

# a coding agent's conversation, three turns of it, through the Responses
# API, on a seat whose engine keeps a prompt cache and keys its sampling to
# the prompt (scripts/cached-upstream.py): the second and third turns resume
# from the cache, and the third, drawn from its prompt's own seed, is answered
# with nothing, as a TensorFold seat once answered one (hale-lang/voice#269).
# The node asks once more with a seed of its own, and the caller's turn is
# served, on one attempt, none of the empty answer seen
python3 scripts/cached-upstream.py "$CACHED_PORT" "$work/cached-upstream.log" &
pids+=($!)
for i in $(seq 1 50); do (echo > "/dev/tcp/127.0.0.1/$CACHED_PORT") 2>/dev/null && break; sleep 0.1; done
post /admin/v1/models '{"id": "cached-1"}' >/dev/null
ctoken=$(post /admin/v1/nodes '{"id": "cached"}' | field enrollment_token)
post /admin/v1/nodes/cached/seats '{"id": "up", "engine": "openai-compatible", "account": "static", "serves": [{"model": "cached-1"}], "config": {"base_url": "http://127.0.0.1:'"$CACHED_PORT"'/v1", "model": "stub-7b"}}' >/dev/null
echo '{"engines": [{"id": "openai-compatible", "kind": "openai-compatible"}]}' >"$work/cached-caps.json"
node/node --id cached --api "$api" --token "$ctoken" --data "$work/cached-data" --capabilities "$work/cached-caps.json" --port "$((QUIET_PORT + 5))" --readings-port "$((QUIET_PORT + 1005))" >"$work/cached.log" 2>&1 &
pids+=($!)
for i in $(seq 1 100); do [ "$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/cached/seats/up" 2>/dev/null | field status 2>/dev/null)" = "up" ] && break; sleep 0.2; done
last_id=$(python3 - "$api" "$key" <<'PY' || { echo "a three-turn tool conversation on a warm cache was not served: $(tail -c 1500 "$work/cached-upstream.log")"; tail -5 "$work/cached.log"; exit 1; }
import json, sys, urllib.request
api, key = sys.argv[1], sys.argv[2]
instructions = "You are a coding agent. Use the shell tool to run each step, then say what ran. " * 40
tools = [{"type": "function", "name": "shell", "description": "run a command",
          "parameters": {"type": "object", "properties": {"cmd": {"type": "string"}}, "required": ["cmd"]}}]
history = [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "run both steps"}]}]
for turn in (1, 2, 3):
    body = {"model": "cached-1", "instructions": instructions, "input": history, "tools": tools,
            "tool_choice": "auto", "parallel_tool_calls": False, "stream": True}
    req = urllib.request.Request(api + "/v1/responses", json.dumps(body).encode(),
                                 {"authorization": "Bearer " + key, "content-type": "application/json"})
    events = []
    with urllib.request.urlopen(req, timeout=30) as r:
        for line in r.read().decode().split("\n"):
            if line.startswith("data: {"):
                events.append(json.loads(line[6:]))
    names = [e["type"] for e in events]
    assert names.count("response.created") == 1 and "error" not in names, (turn, names)
    end = events[-1]
    assert end["type"] == "response.completed", (turn, names)
    out = end["response"]["output"]
    cached = end["response"]["usage"]["input_tokens_details"]["cached_tokens"]
    if turn > 1:
        assert cached > 0, (turn, "the prompt resumed from the cache", end["response"]["usage"])
    calls = [o for o in out if o["type"] == "function_call"]
    if turn < 3:
        assert len(calls) == 1 and json.loads(calls[0]["arguments"]) == {"cmd": "step %d" % turn}, (turn, out)
        for c in calls:
            history.append({"type": "function_call", "call_id": c["call_id"], "name": c["name"], "arguments": c["arguments"]})
            history.append({"type": "function_call_output", "call_id": c["call_id"], "output": "ran step %d" % turn})
    else:
        said = "".join(p["text"] for o in out if o["type"] == "message" for p in o["content"])
        assert not calls and said == "Both steps ran.", (turn, out)
print(end["response"]["voice"]["request_id"])
PY
)
python3 - "$work/cached-upstream.log" <<'PY' || { echo "the engine was not asked once more, with a seed, for the empty turn: $(tail -c 1500 "$work/cached-upstream.log")"; exit 1; }
import json, sys
sent = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
assert len(sent) == 4, len(sent)
assert ["seed" in r for r in sent] == [False, False, False, True], [sorted(r) for r in sent]
assert sent[2]["messages"] == sent[3]["messages"], "the same conversation asked again"
assert "cache_salt" not in sent[3], "a hosted seat is sent the seed alone"
PY
grep -q 'the engine answered nothing; asked once more' "$work/cached.log" || { echo "the node did not log its second ask"; tail -5 "$work/cached.log"; exit 1; }
curl -H @"$work/admin.h" -fsS "$api/admin/v1/usage/$last_id" | python3 -c '
import json, sys
u = json.load(sys.stdin)
assert u["status"] == "served", u
assert len(u["attempts"]) == 1 and u["attempts"][0]["outcome"] == "served", u
' || { echo "the third turn is not one served attempt: $(curl -H @"$work/admin.h" -sS "$api/admin/v1/usage/$last_id")"; exit 1; }
echo "a three-turn tool conversation on a warm cache: the third turn, answered with nothing on its resumed prompt, asked once more with a seed and served on one attempt"

# the node's local API is the machine's own tools': a request that names
# another host, or that a web page sent, is refused, and a write takes the
# node's admin token
nlocal="http://127.0.0.1:${NODE_PORT}/node/v1/local"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: example.com' "$nlocal")" = 403 ] || { echo "the node's local API answered a request for another host"; exit 1; }
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'Origin: http://example.com' "$nlocal")" = 403 ] || { echo "the node's local API answered a web page"; exit 1; }
[ "$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$nlocal" -d '{"paused": true, "paused_seats": [], "reason": null}')" = 401 ] || { echo "the node's local API took a write without its token"; exit 1; }
[ "$(stat -c %a "$work/node-data/admin.token" 2>/dev/null || stat -f %Lp "$work/node-data/admin.token")" = 600 ] || { echo "the node's admin token is readable by others"; exit 1; }
if grep -qF "$(cat "$work/node-data/admin.token")" "$work/node.log"; then echo "the node logged its admin token"; exit 1; fi
echo "the node's local API refuses another host, a web page, and a write without its token"

# a local pause only restricts: the seat is held, and nothing serves
node_put "$NODE_PORT" "$work/node-data" '{"paused": false, "paused_seats": ["static"], "reason": "e2e"}' >/dev/null
wait_for paused
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$api/v1/responses" -H "authorization: Bearer $key" -d '{"model": "echo-1", "input": "hi"}')
[ "$code" = "503" ] || { echo "a paused seat served: $code"; exit 1; }
node_put "$NODE_PORT" "$work/node-data" '{"paused": false, "paused_seats": [], "reason": null}' >/dev/null
wait_for up

# a standby brain that takes over
# whether the work stream holds the consumer named $1 (JetStream's API,
# on voice's own NATS)
work_stream_has() { python3 scripts/nats-request.py "${NATS_URL#nats://}" "\$JS.API.CONSUMER.INFO.VOICE_WORK.$1" | grep -q '"durable_name"'; }
own_consumer=$(python3 -c 'import hashlib; print("w_" + hashlib.sha256(b"voice.work.s.laptop.static").hexdigest()[:16])')
brain/brain --database "$DATABASE_URL" --nats "$NATS_URL" >"$work/brain2.log" 2>&1 &
pids+=($!)
for i in $(seq 1 50); do grep -q 'standing by' "$work/brain2.log" && break; sleep 0.2; done
grep -q 'standing by' "$work/brain2.log" || { echo "the second brain did not stand by"; cat "$work/brain2.log"; exit 1; }
echo "one brain works, the other stands by"
if [ "${E2E_BROKER:-}" != grafted ]; then
  # the working brain keeps the work stream, and a consumer for each
  # queue the seats configured to serve make: laptop/static's own among
  # them (queue routing)
  for i in $(seq 1 50); do work_stream_has "$own_consumer" && break; sleep 0.2; done
  work_stream_has "$own_consumer" || { echo "the working brain made no work stream with laptop/static's queue"; cat "$work/brain1.log"; exit 1; }
  python3 scripts/nats-request.py "${NATS_URL#nats://}" '$JS.API.STREAM.INFO.VOICE_WORK' | python3 -c 'import json, sys; c = json.load(sys.stdin)["config"]; sys.exit(0 if c["retention"] == "workqueue" and c["discard"] == "new" and c.get("discard_new_per_subject") and c["max_msgs_per_subject"] == 1024 else 1)' \
    || { echo "the work stream's settings are not internal.yaml's"; exit 1; }
  echo "the working brain keeps the work stream and its queues' consumers"
  # the node pulls from them by the brain's plan: laptop/static, finding
  # its queues empty, holds a standing pull on each (its own first)
  pulls() { curl -fsS "http://127.0.0.1:${NODE_PORT}/node/v1/status" | python3 -c 'import json,sys; p = [s for s in json.load(sys.stdin)["seats"] if s["id"] == "static"][0].get("pull") or {}; print(p.get("state"), "planned" if isinstance(p.get("plan_version"), int) else p.get("plan_version"), (p.get("queues") or ["-"])[0])'; }
  for i in $(seq 1 100); do [ "$(pulls)" = "waiting planned voice.work.s.laptop.static" ] && break; sleep 0.2; done
  [ "$(pulls)" = "waiting planned voice.work.s.laptop.static" ] || { echo "the node does not wait on its queues by the brain's plan: $(pulls)"; cat "$work/node.log"; cat "$work/brain1.log"; exit 1; }
  echo "the node's seat pulls from its queues by the brain's plan, waiting on each"
  # the board: laptop/static consuming its own queue, then echo-1's
  psql -X -q -t -A "$DATABASE_URL" -c "SELECT s->>'hold', s->'consume'->>0 FROM board, jsonb_array_elements(body->'seats') s WHERE s->>'seat' = 'laptop/static'" | grep -qx '|voice.work.s.laptop.static' \
    || { echo "the board does not have laptop/static consuming its own queue first"; psql -X "$DATABASE_URL" -c 'SELECT body FROM board'; exit 1; }
  # the admin plane reads it as the contract says (getQueues), and the node
  # says how the seat pulls on its heartbeat, kept with the seat
  (cd spec/validate && node queues.mjs ../../build/openapi.bundled.json "$api" laptop/static "$work/admin.token")
  for i in $(seq 1 50); do curl -fsS -H @"$work/admin.h" "$api/admin/v1/nodes/laptop/seats/static" | python3 -c 'import json,sys; p = json.load(sys.stdin).get("pull") or {}; sys.exit(0 if p.get("state") == "waiting" and isinstance(p.get("plan_version"), int) else 1)' && break; sleep 0.2; done
  curl -fsS -H @"$work/admin.h" "$api/admin/v1/nodes/laptop/seats/static" | python3 -c 'import json,sys; p = json.load(sys.stdin).get("pull") or {}; sys.exit(0 if p.get("state") == "waiting" and isinstance(p.get("plan_version"), int) else 1)' \
    || { echo "the seat does not say how it pulls: $(curl -fsS -H @"$work/admin.h" "$api/admin/v1/nodes/laptop/seats/static")"; exit 1; }
  echo "the admin plane reads the board, and the seat's pulls as its node says them"
  # its account exhausted, which only the brain knows: the brain holds the
  # seat, and it stops pulling; given headroom again, it pulls again
  psql -X -q "$DATABASE_URL" -c "INSERT INTO quota_window (account, name, used_percent, resets_at, observed_at) VALUES ('static', 'e2e', 100, now() + interval '1 hour', now())"
  for i in $(seq 1 50); do [ "$(pulls)" = "held planned -" ] && break; sleep 0.2; done
  [ "$(pulls)" = "held planned -" ] || { echo "the brain did not hold the seat of an exhausted account: $(pulls)"; cat "$work/brain1.log"; exit 1; }
  grep -q 'a seat is held: it pulls nothing.*laptop/static' "$work/brain1.log" || { echo "the brain did not say it held the seat"; cat "$work/brain1.log"; exit 1; }
  psql -X -q "$DATABASE_URL" -c "DELETE FROM quota_window WHERE account = 'static' AND name = 'e2e'"
  for i in $(seq 1 50); do [ "$(pulls)" = "waiting planned voice.work.s.laptop.static" ] && break; sleep 0.2; done
  [ "$(pulls)" = "waiting planned voice.work.s.laptop.static" ] || { echo "the seat did not pull again once its account had headroom: $(pulls)"; exit 1; }
  echo "the brain held the seat of an exhausted account, which stopped pulling, and let it go again"
fi
(cd spec/validate && node queues.mjs ../../build/openapi.bundled.json "$api" laptop/static "$work/admin.token")
kill "$first"
for i in $(seq 1 50); do grep -q 'working' "$work/brain2.log" && break; sleep 0.2; done
grep -q 'working' "$work/brain2.log" || { echo "the standby did not take over"; cat "$work/brain2.log"; exit 1; }
echo "the standby took over"
(cd spec/validate && node queues.mjs ../../build/openapi.bundled.json "$api" laptop/static "$work/admin.token")
# a brain that stops without its connection dropping (SIGSTOP stands in
# for a host gone silent) loses the lock: Postgres ends its idle session
# after 10 s, and the standby takes over
second=${pids[${#pids[@]}-1]}
brain/brain --database "$DATABASE_URL" --nats "$NATS_URL" >"$work/brain3.log" 2>&1 &
pids+=($!)
for i in $(seq 1 50); do grep -q 'standing by' "$work/brain3.log" && break; sleep 0.2; done
before=$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/queues" | field version)
kill -STOP "$second"
t0=$(date +%s)
if [ "${E2E_BROKER:-}" != grafted ]; then
  # the work stream lost while the working brain is stopped: the standby,
  # its lock not yet freed (10 s), makes nothing, and makes it once it works
  python3 scripts/nats-request.py "${NATS_URL#nats://}" '$JS.API.STREAM.DELETE.VOICE_WORK' >/dev/null
  sleep 3
  ! work_stream_has "$own_consumer" || { echo "a standby brain made the work stream"; cat "$work/brain3.log"; exit 1; }
  ! grep -q 'work stream' "$work/brain3.log" || { echo "a standby brain kept the work stream"; cat "$work/brain3.log"; exit 1; }
  echo "a standby brain leaves the work stream alone"
fi
for i in $(seq 1 150); do grep -q 'working' "$work/brain3.log" && break; sleep 0.2; done
kill -CONT "$second"
grep -q 'working' "$work/brain3.log" || { echo "the standby did not take over from a stopped brain"; cat "$work/brain3.log"; exit 1; }
echo "the standby took over from a stopped brain in $(( $(date +%s) - t0 )) s"
if [ "${E2E_BROKER:-}" != grafted ]; then
  for i in $(seq 1 50); do work_stream_has "$own_consumer" && break; sleep 0.2; done
  work_stream_has "$own_consumer" || { echo "the brain that took over did not make the work stream again"; cat "$work/brain3.log"; exit 1; }
  grep -q 'the work stream created' "$work/brain3.log" && grep -q "the work stream's new incarnation told" "$work/brain3.log" \
    || { echo "the brain that took over did not say it made the stream and told its incarnation"; cat "$work/brain3.log"; exit 1; }
  echo "the brain that took over made the work stream again, its queues' consumers with it, and told its new incarnation"
fi
sleep 1.5
after=$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/queues" | field version)
[ "$after" -gt "$before" ] || { echo "the board's version went from $before to $after"; exit 1; }
(cd spec/validate && node queues.mjs ../../build/openapi.bundled.json "$api" laptop/static "$work/admin.token")
# a NATS address that never answers holds no tick: the board goes on
# every second and one brain keeps the lock
for p in "${pids[@]}"; do case "$(ps -o comm= -p "$p" 2>/dev/null)" in brain*) kill "$p" 2>/dev/null || true ;; esac; done
env $(broker_at nats://10.255.255.1:4222) brain/brain --database "$DATABASE_URL" --nats nats://10.255.255.1:4222 >"$work/brain4.log" 2>&1 &
pids+=($!)
for i in $(seq 1 100); do grep -q 'working' "$work/brain4.log" && break; sleep 0.2; done
grep -q 'working' "$work/brain4.log" || { echo "a brain with an unanswering NATS did not work"; cat "$work/brain4.log"; exit 1; }
sleep 1
before=$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/queues" | field version)
sleep 5
after=$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/queues" | field version)
[ $(( after - before )) -ge 3000 ] || { echo "with NATS not answering the board went from $before to $after in 5 s"; cat "$work/brain4.log"; exit 1; }
! grep -q 'dropping' "$work/brain4.log" || { echo "the brain dropped its lock"; cat "$work/brain4.log"; exit 1; }
echo "with NATS not answering, the board advanced $(( after - before )) ms in 5 s and the brain kept the lock"
[ "$(grep -c 'the work stream is not kept' "$work/brain4.log")" = 1 ] || { echo "the work stream's trouble was not said once"; cat "$work/brain4.log"; exit 1; }
echo "and said once that it keeps no work stream"
# a brain that works on voice's NATS again, for the rest: it keeps the
# work stream every request is queued on
kill "${pids[${#pids[@]}-1]}" 2>/dev/null || true
brain/brain --database "$DATABASE_URL" --nats "$NATS_URL" >"$work/brain5.log" 2>&1 &
pids+=($!)
for i in $(seq 1 100); do grep -q 'working' "$work/brain5.log" && break; sleep 0.2; done
grep -q 'working' "$work/brain5.log" || { echo "a brain on voice's NATS again did not work"; cat "$work/brain5.log"; exit 1; }
boarded laptop/static

# a change on the coordinator reaches the node over NATS
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "hello again"}}' >/dev/null
for i in $(seq 1 50); do
  out=$(curl -s -X POST "$api/v1/responses" -H "authorization: Bearer $key" -d '{"model": "echo-1", "input": "hi"}' || true)
  case "$out" in *'hello again'*) echo "the new assignment serves"; break ;; esac
  sleep 0.2
done
case "$out" in *'hello again'*) ;; *) echo "the node never applied the new assignment: $out"; cat "$work/node.log"; exit 1 ;; esac
if [ "${E2E_BROKER:-}" != grafted ]; then
  # queued: the work stream the brain made is there and laptop's node
  # pulls, so the request was published as a ticket, pulled, claimed,
  # granted and served. Its
  # opening's derived key makes it a conversation's turn, homed on
  # laptop/static, the one seat: its ticket goes first to the seat's own
  # queue for its window, half the estimated miss of its input. Once the
  # node has measured the seat's prefill rate (from a request long enough
  # to time), a turn of a few tokens misses next to nothing, its window is
  # 0, and it goes straight to echo-1's partition; with no rate yet, the
  # window is 1 s, on its own queue
  consumed() { python3 scripts/nats-request.py "${NATS_URL#nats://}" "\$JS.API.CONSUMER.INFO.VOICE_WORK.$1" | python3 -c 'import json,sys; c = json.load(sys.stdin); print(c["delivered"]["stream_seq"], c["num_ack_pending"])'; }
  echo_queue=$(python3 -c 'import hashlib; print("w_" + hashlib.sha256(b"voice.work.m.echo-1.internal.any").hexdigest()[:16])')
  own=$(consumed "$own_consumer")
  shared=$(consumed "$echo_queue")
  rate=$(curl -fsS -H @"$work/admin.h" "$api/admin/v1/nodes/laptop/seats/static" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("prefill_rate") or "")')
  [ $(( ${own%% *} + ${shared%% *} )) -ge 1 ] || { echo "no turn went through the work stream: laptop/static's own queue $own, echo-1's $shared"; cat "$work/api.log"; exit 1; }
  [ -n "$rate" ] || [ "${own%% *}" -ge 1 ] || { echo "with no prefill rate, no turn went through laptop/static's own queue: $own (echo-1's: $shared)"; cat "$work/api.log"; exit 1; }
  echo "the request was queued (laptop/static's own queue delivered ${own%% *}, echo-1's partition ${shared%% *}; its prefill rate ${rate:-not measured}), claimed, granted and served"
fi

responds() { curl -s -X POST "$api/v1/responses" -H "authorization: Bearer $key" -d '{"model": "echo-1", "input": "hi"}' || true; }

# an assign lost while NATS is down reaches the node when it is back: the
# node reads its assignment on reconnecting, and its heartbeat says the
# version it applied
if [ -n "$container" ]; then
  docker rm -f "$container" >/dev/null
  curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "after the blip"}}' >/dev/null
  docker run -d --rm --name "$container" -p "127.0.0.1:${NATS_PORT}:4222" -v "$PWD/$nats_conf:/etc/nats/voice.conf:ro" nats:2.11-alpine -c /etc/nats/voice.conf >/dev/null
  t0=$(date +%s)
  for i in $(seq 1 100); do
    out=$(responds)
    case "$out" in *'after the blip'*) break ;; esac
    sleep 0.2
  done
  case "$out" in *'after the blip'*) echo "the assignment sent while NATS was down arrived $(( $(date +%s) - t0 )) s after it came back" ;; *) echo "the node never recovered the lost assignment: $out"; curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/laptop"; cat "$work/node.log"; exit 1 ;; esac
else
  echo "NATS is not this script's own, so the NATS outage step is skipped"
fi

# failover after a slow failure: while the api waits on a seat that fails
# after 8 s, the other node keeps heartbeating to the busy api, and claims
# the next attempt, which avoids laptop's seat, at once
token2=$(post /admin/v1/nodes '{"id": "mini"}' | field enrollment_token)
post /admin/v1/nodes/mini/seats '{"id": "steady", "engine": "static", "account": "static", "serves": [{"model": "echo-1"}], "config": {"text": "from the mini"}}' >/dev/null
# mini's token is in the vault, as a grafted node's is (laptop's is in the
# open, on the command line, as a standalone node may still give it)
printf '%s' "$token2" >"$work/vault/node-mini-enrollment"
chmod 600 "$work/vault/node-mini-enrollment"
HALE_VAULT_DIR="$work/vault" node/node --id mini --api "$api" --token-vault node-mini-enrollment --data "$work/node2-data" --capabilities deploy/node/capabilities.json --port "$NODE2_PORT" --readings-port "$((READINGS_PORT + 1))" >"$work/node2.log" 2>&1 &
mini_pid=$!
pids+=($mini_pid)
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "never", "fail_after_ms": 8000}}' >/dev/null
for i in $(seq 1 100); do
  [ "$(seat_status)" = "up" ] && [ "$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/mini/seats/steady" | field status)" = "up" ] && break
  sleep 0.2
done
boarded mini/steady
# a turn's ticket goes first to its home seat's own queue, the seat its
# opening's derived key hashes to: ask with another opening each tick until
# laptop's is (mini's answers at once)
for try in $(seq 1 12); do
  t0=$(date +%s%N)
  out=$(curl -s -X POST "$api/v1/responses" -H "authorization: Bearer $key" -d '{"model": "echo-1", "input": "hi '"$try"'"}' || true)
  ms=$(( ($(date +%s%N) - t0) / 1000000 ))
  echo "$out" | python3 -c 'import json, sys; sys.exit(0 if json.load(sys.stdin)["voice"]["attempts"][0]["seat"] == "laptop/static" else 1)' 2>/dev/null && break
  sleep 1
done
echo "$out" | python3 -c '
import json, sys
r = json.load(sys.stdin)
a = r["voice"]["attempts"]
assert r["voice"]["served"]["seat"] == "mini/steady", r["voice"]["served"]
assert a[0]["seat"] == "laptop/static" and a[0]["outcome"] == "failed", a
' || { echo "failover after a slow failure did not serve: $out"; cat "$work/node2.log"; exit 1; }
[ "$ms" -lt 15000 ] || { echo "failover took $ms ms, more than the failure (8 s), the ack wait (5 s) and the second seat's own time"; exit 1; }
grep -q 'the enrollment token is in the open' "$work/node.log" || { echo "a node given its token on the command line did not warn that it is in the open"; exit 1; }
! grep -q 'in the open' "$work/node2.log" || { echo "a node with its token in the vault warned"; exit 1; }
echo "a node enrolled with its token from the vault; one given it in the open warned"
echo "failed over from laptop/static to mini/steady in $ms ms"

# the api serves its callers at once: two requests, each on a seat that
# takes 3 s to its first output, are both served in about 3 s, one on each
# node; served in turn they would take 6
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "from the laptop", "first_output_ms": 3000}}' >/dev/null
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/mini/seats/steady" -H 'content-type: application/json' -d '{"config": {"text": "from the mini", "first_output_ms": 3000}}' >/dev/null
for i in $(seq 1 100); do
  [ "$(seat_status)" = "up" ] && [ "$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/mini/seats/steady" | field status)" = "up" ] && break
  sleep 0.2
done
t0=$(date +%s%N)
responds >"$work/at-once-1.json" &
first_pid=$!
responds >"$work/at-once-2.json" &
second_pid=$!
wait $first_pid $second_pid
ms=$(( ($(date +%s%N) - t0) / 1000000 ))
python3 - "$work/at-once-1.json" "$work/at-once-2.json" <<'PY' || { echo "two requests at once were not both served, one on each node"; cat "$work/at-once-1.json" "$work/at-once-2.json"; exit 1; }
import json, sys
seats = sorted(json.load(open(f))["voice"]["served"]["seat"] for f in sys.argv[1:])
assert seats == ["laptop/static", "mini/steady"], seats
PY
[ "$ms" -lt 5500 ] || { echo "two requests at once took $ms ms: served in turn, not at once"; exit 1; }
echo "two requests served at once, one on each node, in $ms ms"
# laptop's seat fails again, as the failover left it, for what follows
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "never", "fail_after_ms": 8000}}' >/dev/null
wait_for up

# every seat fails: a 502 that names the request and every attempt
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/mini/seats/steady" -H 'content-type: application/json' -d '{"config": {"text": "never", "fail_after_ms": 100}}' >/dev/null
for i in $(seq 1 100); do [ "$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/mini/seats/steady" | field status)" = "up" ] && break; sleep 0.2; done
(cd spec/validate && node served.mjs ../../build/openapi.bundled.json "$api" "$key" 502)
# a seat that answers with a tool call (the static engine's drill), as a
# chat completion's tool_calls; the node says what it has in flight
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "unused", "tool_call": {"name": "weather", "arguments": "{\"city\": \"Oslo\"}"}, "first_output_ms": 3000}}' >/dev/null
wait_for up
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/mini/seats/steady" -H 'content-type: application/json' -d '{"enabled": false}' >/dev/null
(cd spec/validate && node served.mjs ../../build/openapi.bundled.json "$api" "$key" tool) &
asked=$!
sleep 1.5
busy=$(curl -fsS "http://127.0.0.1:${NODE_PORT}/node/v1/status" | python3 -c 'import json,sys; print(json.load(sys.stdin)["in_flight"])')
wait $asked
[ "$busy" = "1" ] || { echo "the node did not count the request it was serving: in_flight $busy"; exit 1; }
echo "the node counted its request in flight"
# a seat at capacity is busy, not failed: two requests at once to the one
# seat, which takes one at a time and 2 s to its first output, are both
# served there, the second waiting for the first's slot, never a 502
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "from the laptop", "first_output_ms": 2000}}' >/dev/null
wait_for up
responds >"$work/busy-1.json" &
busy1=$!
sleep 0.5
responds >"$work/busy-2.json" &
busy2=$!
wait $busy1 $busy2
python3 - "$work/busy-1.json" "$work/busy-2.json" <<'PY' || { echo "a request to a busy seat did not wait for its slot"; cat "$work/busy-1.json" "$work/busy-2.json"; tail -20 "$work/api.log"; exit 1; }
import json, sys
first, second = (json.load(open(f)) for f in sys.argv[1:])
for r in (first, second):
    assert r.get("voice", {}).get("served", {}).get("seat") == "laptop/static", r
queued = second["voice"]["timing"]["queue_ms"]
assert queued >= 1000, second["voice"]["timing"]
assert [a["outcome"] for a in second["voice"]["attempts"]] == ["served"], second["voice"]["attempts"]
PY
echo "a request to a seat at capacity waited $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["voice"]["timing"]["queue_ms"])' "$work/busy-2.json") ms for its slot and was served"
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d '{"config": {"text": "hello from voice", "chunk_chars": 8}}' >/dev/null
wait_for up

# what coding attempts left on a node from before (node/leftovers.hl): a
# container and a network with voice's attempt label for the node, and its
# `attempts` and `clis` directories, removed as it starts; a container
# labelled for another node is not its to remove
CODER_PORT=${CODER_PORT:-18110}
coder_token=$(post /admin/v1/nodes '{"id": "coder"}' | field enrollment_token)
echo '{"engines": [{"id": "static", "kind": "static"}]}' >"$work/coder-caps.json"
left_on_coder() {
  docker ps -aq --filter label=net.hale-lang.voice.attempt.node=coder
  docker network ls -q --filter label=net.hale-lang.voice.attempt.node=coder
  ls -d "$work/coder-data/attempts" "$work/coder-data/clis" 2>/dev/null || true
}
stray_image=docker.io/library/alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc
docker network create --internal --label net.hale-lang.voice.attempt.node=coder "voice-e2e-stray-$$" >/dev/null
docker create --label net.hale-lang.voice.attempt.node=coder --name "voice-e2e-stray-$$" "$stray_image" true >/dev/null
docker create --label net.hale-lang.voice.attempt.node=not-coder --name "voice-e2e-other-$$" "$stray_image" true >/dev/null
mkdir -p "$work/coder-data/attempts/att_0000stray/work" "$work/coder-data/clis/pi/1.5.2"
[ -n "$(left_on_coder)" ] || { echo "the strays were not made"; exit 1; }
node/node --id coder --api "$api" --token "$coder_token" --data "$work/coder-data" --capabilities "$work/coder-caps.json" --port "$CODER_PORT" --readings-port "$((CODER_PORT + 1000))" >>"$work/coder.log" 2>&1 &
coder_pid=$!
pids+=($coder_pid)
# its own API answers once it started, which is after the removal
for i in $(seq 1 100); do curl -fsS "http://127.0.0.1:${CODER_PORT}/node/v1/status" >/dev/null 2>&1 && break; sleep 0.2; done
[ -z "$(left_on_coder)" ] || { echo "a starting node left what attempts left: $(left_on_coder)"; exit 1; }
[ -n "$(docker ps -aq --filter name="voice-e2e-other-$$")" ] || { echo "a starting node removed another node's container"; exit 1; }
docker rm -f "voice-e2e-other-$$" >/dev/null
kill "$coder_pid"
wait "$coder_pid" 2>/dev/null || true
echo "a starting node removes what coding attempts left: its containers and networks by voice's label, its attempts and clis directories by path, and nothing of another node's"

# the node's own API, with its seat, against node.yaml
(cd spec/validate && node node-live.mjs ../../build/node.bundled.json "http://127.0.0.1:${NODE_PORT}" "$work/node-data/admin.token")

# a node killed mid-stream: the stream ends with the evidence, never as a
# complete answer (laptop for a response, then mini for a chat completion)
node_put "$NODE_PORT" "$work/node-data" '{"paused": false, "paused_seats": [], "reason": null}' >/dev/null
slow='{"config": {"text": "'$(printf 'x%.0s' $(seq 1 100))'", "chunk_chars": 1, "chunk_interval_ms": 200}}'
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/laptop/seats/static" -H 'content-type: application/json' -d "$slow" >/dev/null
wait_for up
curl -s -N -X POST "$api/v1/responses" -H "authorization: Bearer $key" -H 'content-type: application/json' -d '{"model": "echo-1", "input": "hi", "stream": true}' >"$work/killed.sse" &
streaming=$!
sleep 1.5
kill -9 "$laptop_pid"
wait "$streaming" || true
(cd spec/validate && node sse-check.mjs ../../build/openapi.bundled.json /v1/responses "$work/killed.sse" failed) || { head -c 400 "$work/killed.sse"; exit 1; }
curl -H @"$work/admin.h" -fsS -X PATCH "$api/admin/v1/nodes/mini/seats/steady" -H 'content-type: application/json' -d "{\"enabled\": true, ${slow:1:-1}}" >/dev/null
for i in $(seq 1 100); do [ "$(curl -H @"$work/admin.h" -fsS "$api/admin/v1/nodes/mini/seats/steady" | field status)" = "up" ] && break; sleep 0.2; done
boarded mini/steady
curl -s -N -X POST "$api/v1/chat/completions" -H "authorization: Bearer $key" -H 'content-type: application/json' -d '{"model": "echo-1", "messages": [{"role": "user", "content": "hi"}], "stream": true}' >"$work/killed-chat.sse" &
streaming=$!
# the dead laptop takes its 5 s ack wait first, then mini streams
for i in $(seq 1 100); do grep -q '"content": "x"' "$work/killed-chat.sse" 2>/dev/null && break; sleep 0.1; done
sleep 1
kill -9 "$mini_pid"
wait "$streaming" || true
(cd spec/validate && node sse-check.mjs ../../build/openapi.bundled.json /v1/chat/completions "$work/killed-chat.sse" failed) || { head -c 400 "$work/killed-chat.sse"; exit 1; }
echo "a node killed mid-stream ends both streams with the evidence"
told_as failed
echo "a stream whose seat failed after output is told as failed"
