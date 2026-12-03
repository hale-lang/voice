"""Wait for a node's seat to claim a request, then cancel that request.

    python3 scripts/nats-cancel.py HOST:PORT ROOT NODE DELAY_SECONDS

Subscribes to ROOT.reply.>, waits (up to 30 s) for a claim (on
`<reply_to>.claim`) by one of NODE's seats, waits DELAY_SECONDS, publishes
`cancel` for the request it named on ROOT.node.NODE.cancel, and prints the
time it did, in nanoseconds since the epoch.
"""
import json
import re
import socket
import sys
import time

addr, root, node, delay = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
prefix = root + ".node." + node
host, _, port = addr.rpartition(":")
s = socket.create_connection((host, int(port)), timeout=30)
s.recv(4096)
s.sendall(b'CONNECT {"verbose":false,"pedantic":false}\r\n')
s.sendall(b"SUB %s.reply.> 1\r\n" % root.encode())
buf = b""
request_id = None
while request_id is None:
    data = s.recv(65536)
    if not data:
        sys.exit("NATS closed before a claim")
    buf += data
    if b"PING\r\n" in buf:
        s.sendall(b"PONG\r\n")
        buf = buf.replace(b"PING\r\n", b"")
    for m in re.finditer(rb"MSG (\S+)\.claim \d+ (?:\S+ )?(\d+)\r\n", buf):
        n = int(m.group(2))
        body = buf[m.end():m.end() + n]
        if len(body) < n:
            continue
        claim = json.loads(body)
        if claim.get("seat", "").startswith(node + "/"):
            request_id = claim["request_id"]
            break
time.sleep(delay)
cancel = json.dumps({"type": "cancel", "request_id": request_id}).encode()
s.sendall(b"PUB %s.cancel %d\r\n%s\r\nPING\r\n" % (prefix.encode(), len(cancel), cancel))
print(time.time_ns(), flush=True)
s.settimeout(5)
try:
    while b"PONG" not in s.recv(4096):
        pass
except OSError:
    pass
