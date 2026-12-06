#!/usr/bin/env bash
# The heart against a Postgres and a NATS that verify against a CA of their
# own, as a habitat runs them (hale-lang/hale#2323): TLS 1.3 only, a
# throwaway CA and a server certificate for localhost, each server in a
# container of its own on a port of its own. The heart reads the CA
# directly (lib/tlsca): a DSN's sslrootcert or a NATS URL's `ca`, else
# HALE_DNA_TLS_CA, else the system's trust store, which does not know this
# CA. Checked:
#   - `api migrate` verifies the database against the DSN's sslrootcert,
#     and against HALE_DNA_TLS_CA when the DSN names none, saying which;
#   - with neither it is refused (the system store does not know the CA);
#   - an sslrootcert that is not there refuses to start, never falling
#     back to the system store;
#   - the store over TLS (store/tests/pg_page_memory_test.hl);
#   - the brain keeps its work stream on a `tls://` NATS whose `ca` the URL
#     names, and with HALE_DNA_TLS_CA alone; with no CA it does not.
# Removes its containers and files on exit.
#
#   scripts/tls-ca.sh                  # needs api/api and brain/brain built, docker
#   VOICE_TLS_CA_PG_PORT=15546 VOICE_TLS_CA_NATS_PORT=14244 scripts/tls-ca.sh
set -euo pipefail
cd "$(dirname "$0")/.."
pg_port=${VOICE_TLS_CA_PG_PORT:-15546}
nats_port=${VOICE_TLS_CA_NATS_PORT:-14244}
work=$(mktemp -d)
pg="voice-tls-ca-pg-$$"
nats="voice-tls-ca-nats-$$"
pids=()
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  docker rm -f "$pg" "$nats" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# the CA, and a server certificate for localhost it signs (ECDSA P-256,
# SHA-256, as the habitat's are)
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -sha256 -days 1 -nodes \
  -keyout "$work/ca.key" -out "$work/ca.pem" -subj "/CN=voice test habitat CA" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -sha256 -nodes \
  -keyout "$work/server.key" -out "$work/server.csr" -subj "/CN=localhost" 2>/dev/null
openssl x509 -req -in "$work/server.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial \
  -sha256 -days 1 -out "$work/server.crt" \
  -extfile <(printf 'subjectAltName=DNS:localhost,IP:127.0.0.1') 2>/dev/null
printf 'local all all trust\nhostssl all all all scram-sha-256\n' > "$work/pg_hba.conf"
cat > "$work/nats.conf" <<CONF
port: 4222
jetstream: { store_dir: /tmp/js }
tls { cert_file: "/certs/server.crt", key_file: "/certs/server.key", min_version: "1.3" }
CONF
chmod 0644 "$work"/*

docker run -d --rm --name "$pg" -p "127.0.0.1:$pg_port:5432" \
  -e POSTGRES_USER=voice -e POSTGRES_PASSWORD=voice-tls -e POSTGRES_DB=voice \
  -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 \
  -v "$work:/certs-in:ro" --entrypoint sh postgres:17-alpine -c '
    mkdir -p /certs && cp /certs-in/server.crt /certs-in/server.key /certs-in/pg_hba.conf /certs/
    chown -R postgres /certs && chmod 0600 /certs/server.key
    exec docker-entrypoint.sh postgres -c ssl=on -c ssl_min_protocol_version=TLSv1.3 \
      -c ssl_cert_file=/certs/server.crt -c ssl_key_file=/certs/server.key -c hba_file=/certs/pg_hba.conf' >/dev/null
docker run -d --rm --name "$nats" -p "127.0.0.1:$nats_port:4222" -v "$work:/certs:ro" \
  nats:2.11-alpine -c /certs/nats.conf >/dev/null
for i in $(seq 1 60); do
  docker logs "$pg" 2>&1 | grep -q 'database system is ready to accept connections' \
    && docker exec "$pg" pg_isready -h localhost -U voice >/dev/null 2>&1 && break
  sleep 1
done
for i in $(seq 1 50); do (echo > "/dev/tcp/127.0.0.1/$nats_port") 2>/dev/null && break; sleep 0.2; done
sleep 1

dsn="postgres://voice:voice-tls@localhost:$pg_port/voice?sslmode=verify-full"
ca="$work/ca.pem"
fail() { echo "FAIL: $*"; exit 1; }

# api migrate: the DSN's sslrootcert, then HALE_DNA_TLS_CA, then refused
api/api migrate --database "$dsn&sslrootcert=$ca" --migrations store/migrations >"$work/m1.log" 2>&1 \
  || fail "migrate with sslrootcert: $(tail -3 "$work/m1.log")"
grep -q "verifies the server against $ca (sslrootcert)" "$work/m1.log" || fail "migrate did not say its CA: $(cat "$work/m1.log")"
echo "api migrate verified the database against the DSN's sslrootcert"
HALE_DNA_TLS_CA="$ca" api/api migrate --database "$dsn" --migrations store/migrations >"$work/m2.log" 2>&1 \
  || fail "migrate with HALE_DNA_TLS_CA: $(tail -3 "$work/m2.log")"
grep -q "verifies the server against $ca (HALE_DNA_TLS_CA)" "$work/m2.log" || fail "migrate did not say HALE_DNA_TLS_CA: $(cat "$work/m2.log")"
echo "api migrate verified the database against HALE_DNA_TLS_CA"
if api/api migrate --database "$dsn" --migrations store/migrations >"$work/m3.log" 2>&1; then
  fail "migrate with no CA was not refused"
fi
grep -q "the system's trust store" "$work/m3.log" || fail "migrate with no CA did not say the system store: $(cat "$work/m3.log")"
echo "api migrate with no CA: refused (the system store does not know it)"
code=0
api/api migrate --database "$dsn&sslrootcert=$work/missing.pem" --migrations store/migrations >"$work/m4.log" 2>&1 || code=$?
[ "$code" = 2 ] && grep -q "missing.pem, is not there" "$work/m4.log" \
  || fail "an sslrootcert not there did not refuse to start ($code): $(cat "$work/m4.log")"
echo "an sslrootcert not there refuses to start"

# the store over TLS
VOICE_TEST_DATABASE_URL="$dsn&sslrootcert=$ca" hale test store/tests/pg_page_memory_test.hl >"$work/store.log" 2>&1 \
  || fail "the store over TLS: $(tail -5 "$work/store.log")"
echo "the store over TLS: $(tail -1 "$work/store.log")"

# the brain: its work stream kept on a tls:// NATS
brain_run() { # <name> <nats url> [env assignments...]
  local name=$1 url=$2; shift 2
  env "$@" brain/brain --database "$dsn&sslrootcert=$ca" --nats "$url" >"$work/$name.log" 2>&1 &
  pids+=($!)
  local pid=$!
  for i in $(seq 1 60); do
    grep -q 'the work stream created\|the work stream is kept\|consumers are in place\|the work stream is not kept' "$work/$name.log" && break
    sleep 0.5
  done
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}
brain_run brain1 "tls://localhost:$nats_port?ca=$ca"
grep -q "voice's NATS: its TLS verifies the server against $ca (ca)" "$work/brain1.log" || fail "the brain did not say its NATS CA: $(head -20 "$work/brain1.log")"
grep -q 'the work stream created\|the work stream is kept\|consumers are in place' "$work/brain1.log" || fail "the brain did not keep its work stream: $(tail -10 "$work/brain1.log")"
echo "the brain kept its work stream on tls:// NATS, its CA from the URL"
brain_run brain2 "tls://localhost:$nats_port" HALE_DNA_TLS_CA="$ca"
grep -q "voice's NATS: its TLS verifies the server against $ca (HALE_DNA_TLS_CA)" "$work/brain2.log" || fail "the brain did not say HALE_DNA_TLS_CA: $(head -20 "$work/brain2.log")"
grep -q 'the work stream created\|the work stream is kept\|consumers are in place' "$work/brain2.log" || fail "the brain did not keep its work stream with HALE_DNA_TLS_CA: $(tail -10 "$work/brain2.log")"
echo "the brain kept its work stream with HALE_DNA_TLS_CA"
brain_run brain3 "tls://localhost:$nats_port"
grep -q 'the work stream is not kept' "$work/brain3.log" || fail "the brain with no CA kept a work stream: $(tail -10 "$work/brain3.log")"
echo "the brain with no CA: its NATS refused (the system store does not know it)"
echo "all checks passed"
