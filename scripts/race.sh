#!/usr/bin/env bash
# Two api instances on one Postgres, written at once.
#
#   DATABASE_URL=postgres://... scripts/race.sh
#
# The database is emptied first (its public schema dropped), so it must be
# one kept for testing. Checks:
#   - two `api migrate` runs at once both succeed;
#   - node PATCHes on one instance and seat PATCHes on the other, in
#     parallel, each move the node's assignment version on by one: the
#     final version is the first plus the number of writes;
#   - two PATCHes to different fields of one seat, one on each instance,
#     both land;
#   - a fine-tuning job two training placements may take, each handed out
#     by its own instance at once, is claimed once, its run written into
#     one seat alone (`ROUNDS` of them, 20 by default).
#
# Needs api/api built, psql and python3.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?DATABASE_URL names a database to empty and race on}"
A_PORT=${A_PORT:-18190}
B_PORT=${B_PORT:-18191}
# each instance's runtime probes on a port of its own
A_PROBE_PORT=${A_PROBE_PORT:-18192}
B_PROBE_PORT=${B_PROBE_PORT:-18193}
# and their hubs (api/hub.hl), on ports of their own too
A_HUB_PORT=${A_HUB_PORT:-18194}
B_HUB_PORT=${B_HUB_PORT:-18195}
# and their MCP servers (api/front.hl)
A_MCP_PORT=${A_MCP_PORT:-18196}
B_MCP_PORT=${B_MCP_PORT:-18197}
N=${N:-40}
work=$(mktemp -d)
pids=()
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  rm -rf "$work"
}
trap cleanup EXIT

psql -q "$DATABASE_URL" -c 'SET client_min_messages = warning' -c 'DROP SCHEMA public CASCADE' -c 'CREATE SCHEMA public' >/dev/null

# two migrations at once
api/api migrate --database "$DATABASE_URL" --migrations store/migrations >"$work/m1.log" 2>&1 &
m1=$!
api/api migrate --database "$DATABASE_URL" --migrations store/migrations >"$work/m2.log" 2>&1 &
m2=$!
wait $m1 || { echo "the first migrate failed:"; cat "$work/m1.log"; exit 1; }
wait $m2 || { echo "the second migrate failed:"; cat "$work/m2.log"; exit 1; }
echo "two migrations at once: $(tail -1 "$work/m1.log"); $(tail -1 "$work/m2.log")"

# no NATS: the default address may be someone else's, and nothing here
# needs a node told anything
VOICE_PROBE_PORT="$A_PROBE_PORT" VOICE_HUB_PORT="$A_HUB_PORT" VOICE_MCP_PORT="$A_MCP_PORT" api/api --port "$A_PORT" --nats "" --database "$DATABASE_URL" >"$work/a.log" 2>&1 &
pids+=($!)
VOICE_PROBE_PORT="$B_PROBE_PORT" VOICE_HUB_PORT="$B_HUB_PORT" VOICE_MCP_PORT="$B_MCP_PORT" api/api --port "$B_PORT" --nats "" --database "$DATABASE_URL" >"$work/b.log" 2>&1 &
pids+=($!)
for port in "$A_PORT" "$B_PORT"; do
  for i in $(seq 1 50); do curl -fsS "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 && break; sleep 0.2; done
done

# the admin plane takes the operator token both instances read from the
# database (api/operator.hl); it goes to the client in a file
api/api admin-token --database "$DATABASE_URL" >"$work/admin.token"

python3 - "$A_PORT" "$B_PORT" "$N" "$work/admin.token" <<'PY'
import json, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor
a, b, n = f"http://127.0.0.1:{sys.argv[1]}", f"http://127.0.0.1:{sys.argv[2]}", int(sys.argv[3])
operator = open(sys.argv[4]).read().strip()

def call(base, method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data=data, method=method, headers={"content-type": "application/json", "authorization": f"Bearer {operator}"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status, json.loads(r.read() or b"null")

call(a, "POST", "/admin/v1/accounts", {"id": "static", "name": "Static"})
call(a, "POST", "/admin/v1/nodes", {"id": "nv"})
call(a, "POST", "/admin/v1/nodes/nv/seats", {"id": "s", "engine": "static", "account": "static", "serves": [{"model": "echo-1"}], "config": {"text": "x"}})
start = call(a, "GET", "/admin/v1/nodes/nv")[1]["assignment_version"]

def node_write(i):
    return call(a, "PATCH", "/admin/v1/nodes/nv", {"name": f"n{i}"})[0]

def seat_write(i):
    return call(b, "PATCH", "/admin/v1/nodes/nv/seats/s", {"config": {"text": f"x{i}"}})[0]

with ThreadPoolExecutor(max_workers=8) as pool:
    futures = [pool.submit(node_write, i) for i in range(n)] + [pool.submit(seat_write, i) for i in range(n)]
    codes = [f.result() for f in futures]
assert all(c == 200 for c in codes), codes
end = call(a, "GET", "/admin/v1/nodes/nv")[1]["assignment_version"]
assert end == start + 2 * n, f"assignment version {start} -> {end}, expected {start + 2 * n}: bumps were lost"
print(f"{2 * n} concurrent writes on two instances: assignment version {start} -> {end}")

# two fields of one seat, one on each instance, at once
with ThreadPoolExecutor(max_workers=2) as pool:
    x = pool.submit(call, a, "PATCH", "/admin/v1/nodes/nv/seats/s", {"enabled": False})
    y = pool.submit(call, b, "PATCH", "/admin/v1/nodes/nv/seats/s", {"concurrency": 3})
    x.result(); y.result()
seat = call(a, "GET", "/admin/v1/nodes/nv/seats/s")[1]
assert seat["enabled"] is False and seat["concurrency"] == 3, seat
print("two fields written at once on two instances: both kept")
PY

# two training placements, one job (docs/design/fine-tuning.md,
# "Verification"): each round a job is made that no node holds the file of,
# then both nodes report holding it at once, each to its own instance, so
# each instance hands out runs with the job queued: exactly one claims it
# and writes its run into its seat; the other writes nothing
python3 - "$A_PORT" "$B_PORT" "${ROUNDS:-20}" "$work/admin.token" <<'PY'
import hashlib, json, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor
a, b, rounds = f"http://127.0.0.1:{sys.argv[1]}", f"http://127.0.0.1:{sys.argv[2]}", int(sys.argv[3])
operator = open(sys.argv[4]).read().strip()

def call(base, method, path, body=None, token=operator):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data=data, method=method, headers={"content-type": "application/json", "authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=60) as r:
        text = r.read()
        return r.status, text

def member(text, key):
    """Object `text`'s member `key`, its raw JSON as it is written there
    (lib/work `inputs_key` reads it so), "" when it has none."""
    i, depth, n = 0, 0, len(text)
    while i < n:
        c = text[i]
        if c == '"':
            j = i + 1
            while text[j] != '"':
                j += 2 if text[j] == '\\' else 1
            name = text[i + 1:j]
            i = j + 1
            if depth == 1:
                while text[i] in ' \t\r\n':
                    i += 1
                if text[i] == ':':
                    i += 1
                    while text[i] in ' \t\r\n':
                        i += 1
                    start, d = i, 0
                    while i < n:
                        ch = text[i]
                        if ch == '"':
                            i += 1
                            while text[i] != '"':
                                i += 2 if text[i] == '\\' else 1
                        elif ch in '{[':
                            d += 1
                        elif ch in '}]':
                            if d == 0:
                                break
                            d -= 1
                        elif ch == ',' and d == 0:
                            break
                        i += 1
                    if name == key:
                        return text[start:i].strip()
                    continue
            continue
        if c in '{[':
            depth += 1
        elif c in '}]':
            depth -= 1
        i += 1
    return ""

def inputs_key(config):
    ident = "".join(f"{k}={member(config, k)}\n" for k in ["runtime", "variant", "model", "contract", "context_length", "cache_tokens", "reserved_bytes", "cluster"])
    return hashlib.sha256(ident.encode()).hexdigest()

def seat_config(assignment, seat):
    for s in json.loads(assignment)["seats"]:
        if s["id"] == seat:
            # the config as the assignment writes it: the text the store holds
            at = assignment.index('"id": "%s"' % seat)
            return member("{" + assignment[assignment.rindex("{", 0, at) + 1:], "config")
    raise SystemExit(f"no seat {seat} in {assignment}")

hardware = {"os": "linux", "arch": "arm64", "memory_bytes": 137438953472, "model_memory_bytes": 120000000000, "accelerators": [{"kind": "cuda", "name": "NVIDIA GB10", "memory_bytes": 137438953472, "unified": True}], "disk_free_bytes": 3500000000000}
call(a, "POST", "/admin/v1/accounts", {"id": "train", "name": "Train"})
call(a, "POST", "/admin/v1/runtimes", {"id": "race-unsloth", "license": {"name": "apache-2.0", "url": "https://github.com/unslothai/unsloth/blob/main/LICENSE"}, "server": "unsloth", "formats": ["safetensors"], "accelerator": "cuda", "platforms": [{"os": "linux", "arch": "arm64"}], "artifact": {"kind": "container", "image": "ghcr.io/hale-lang/voice-trainer", "digest": "sha256:" + "7" * 64}, "methods": ["supervised"]})
call(a, "POST", "/admin/v1/recipes", {"id": "race-base", "license": {"name": "mit", "url": "https://opensource.org/license/mit"}, "variants": [{"id": "bf16", "format": "safetensors", "quantization": "bf16", "source": {"hub": "huggingface", "repo": "o/race-base", "revision": "0123456789abcdef0123456789abcdef01234567"}, "files": [{"path": "model.safetensors", "bytes": 1500000000, "sha256": "c" * 64}], "memory_bytes": 2000000000, "training": {"memory_bytes": 6000000000, "max_seq_len": 2048}}]})
call(a, "POST", "/admin/v1/models", {"id": "race-base", "recipe": "race-base"})
call(a, "POST", "/admin/v1/projects", {"id": "tuning", "name": "Tuning"})
key = json.loads(call(a, "POST", "/admin/v1/projects/tuning/keys", {"name": "race"})[1])["secret"]
tokens = {}
for node, inst in (("ta", a), ("tb", b)):
    tokens[node] = json.loads(call(a, "POST", "/admin/v1/nodes", {"id": node})[1])["enrollment_token"]
    call(inst, "POST", "/node/v1/register", {"protocol": 3, "version": "race", "features": ["standby", "training", "training-on-demand"], "capabilities": {"engines": [{"id": "managed", "kind": "managed", "models": None, "config_schema": {"type": "object"}}], "hardware": hardware, "sources": [{"name": "inbox", "kind": "inbox"}]}, "local": {"paused": False, "paused_seats": [], "reason": None}}, tokens[node])
    call(a, "POST", "/admin/v1/placements", {"id": "tune-" + node, "kind": "training", "models": [{"model": "race-base"}], "nodes": [node], "account": "train"})
ds = json.loads(call(a, "POST", "/v1/datasets", {"format": "chat", "sha256": "e" * 64, "bytes": 4096, "source": {"kind": "inbox"}}, key)[1])["id"]

def report_verified(node, inst):
    text = call(inst, "GET", "/node/v1/assignment", None, tokens[node])[1].decode()
    config = seat_config(text, f"tune-{node}-1")
    version = json.loads(text)["version"]
    call(inst, "POST", "/node/v1/seats", {"assignment_version": version, "seats": [{"id": f"tune-{node}-1", "status": "standby", "in_flight": 0, "verified": inputs_key(config)}]}, tokens[node])

def holds(node, inst, files):
    call(inst, "PUT", "/node/v1/inventory", {"blobs": files}, tokens[node])
    call(inst, "POST", "/node/v1/heartbeat", {"in_flight": 0, "seats": []}, tokens[node])

def run_of(node):
    a_text = call(a, "GET", "/node/v1/assignment", None, tokens[node])[1].decode()
    config = json.loads(seat_config(a_text, f"tune-{node}-1"))
    return (config.get("run") or {}).get("id", "")

held = [{"sha256": "e" * 64, "bytes": 4096}]
for node, inst in (("ta", a), ("tb", b)):
    holds(node, inst, [])
    report_verified(node, inst)
taken = {"ta": 0, "tb": 0}
for r in range(rounds):
    for node, inst in (("ta", a), ("tb", b)):
        holds(node, inst, [])
    job = json.loads(call(a, "POST", "/v1/fine_tuning/jobs", {"model": "race-base", "training_file": ds}, key)[1])
    assert job["status"] == "queued", job
    # each round's first another
    order = [("ta", a), ("tb", b)] if r % 2 == 0 else [("tb", b), ("ta", a)]
    with ThreadPoolExecutor(max_workers=2) as pool:
        x = pool.submit(holds, order[0][0], order[0][1], held)
        y = pool.submit(holds, order[1][0], order[1][1], held)
        x.result(); y.result()
    runs = {node: run_of(node) for node in ("ta", "tb")}
    mine = [node for node, run in runs.items() if run == job["id"]]
    status = json.loads(call(a, "GET", f"/v1/fine_tuning/jobs/{job['id']}", None, key)[1])["status"]
    assert len(mine) == 1 and status == "validating_files", f"round {r}: {runs}, {status}: the job is claimed once"
    other = "tb" if mine[0] == "ta" else "ta"
    assert runs[other] == "", f"round {r}: the other seat carries {runs[other]}"
    taken[mine[0]] += 1
    call(a, "POST", f"/v1/fine_tuning/jobs/{job['id']}/cancel", {}, key)
    assert run_of(mine[0]) == "", f"round {r}: cancelled, its seat still carries a run"
    # its node applies the assignment the cancel moved on: a training seat
    # takes a run only on the assignment its node applied
    report_verified(mine[0], a if mine[0] == "ta" else b)
print(f"{rounds} jobs, each wanted by two placements on two instances at once: each claimed once ({taken})")
PY
