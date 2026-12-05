"""An OpenAI-compatible upstream with a prompt cache, as TensorFold keeps
one, and its sampling keyed to the prompt unless a request names a seed, as
TensorFold samples by default (hale-lang/voice#269).

A request's prompt is its tools and messages as JSON, a token every 4
characters. The cache keeps each prompt it read, and resumes a new one from
the longest prefix it shares with one kept, in whole blocks of 64 tokens;
`cache_salt` keys a request's prompt apart, so a salted one reads afresh.
Its usage says how many tokens the cache held
(`prompt_tokens_details.cached_tokens`).

It drives a tool-using conversation: a turn whose prompt ends in the user's
message, or in the first tool result, is answered with a call to `shell`;
the turn after the second tool result is answered in words. But that third
turn, resumed from the cache and drawn from the prompt's own seed, is
answered as the seat on the lab answered a coding agent: two tokens, `stop`,
nothing in them. Each request's body is a line in the file named by the
second argument.

    python3 scripts/cached-upstream.py PORT REQUESTS_FILE
"""
import json
import socket
import sys
import threading

port, log = int(sys.argv[1]), sys.argv[2]
BLOCK = 64
kept = []
lock = threading.Lock()


def chunk(b):
    return b"%x\r\n" % len(b) + b + b"\r\n"


def tokens(req):
    # the tools first, as a chat template renders them, then the conversation
    text = json.dumps([req.get("tools", []), req.get("messages", [])], sort_keys=True)
    salt = req.get("cache_salt")
    return (salt + "\0" if salt else "") + text


def resume(prompt):
    """The tokens of `prompt` the cache holds, in whole blocks; `prompt` kept."""
    with lock:
        best = 0
        for p in kept:
            n = 0
            for a, b in zip(p, prompt):
                if a != b:
                    break
                n += 1
            best = max(best, n)
        if prompt not in kept:
            kept.append(prompt)
    return (best // 4) // BLOCK * BLOCK


def event(obj):
    return b"data: " + json.dumps(obj).encode() + b"\n\n"


def answer(req, cached, total):
    results = sum(1 for m in req.get("messages", []) if m.get("role") == "tool")
    base = {"id": "chatcmpl-c", "object": "chat.completion.chunk", "model": "stub-7b"}
    out = [event({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}}]})]
    if results < 2:
        call = {"index": 0, "id": "call_%d" % (results + 1), "type": "function",
                "function": {"name": "shell", "arguments": json.dumps({"cmd": "step %d" % (results + 1)})}}
        out.append(event({**base, "choices": [{"index": 0, "delta": {"tool_calls": [call]}}]}))
        finish, n = "tool_calls", 12
    elif cached > 0 and "seed" not in req:
        finish, n = "stop", 2
    else:
        out.append(event({**base, "choices": [{"index": 0, "delta": {"content": "Both steps ran."}}]}))
        finish, n = "stop", 5
    out.append(event({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]}))
    out.append(event({**base, "choices": [], "usage": {
        "prompt_tokens": total, "completion_tokens": n, "total_tokens": total + n,
        "prompt_tokens_details": {"cached_tokens": cached}}}))
    out.append(b"data: [DONE]\n\n")
    return out


def serve(conn):
    try:
        data = b""
        while b"\r\n\r\n" not in data:
            more = conn.recv(65536)
            if not more:
                return
            data += more
        head, body = data.split(b"\r\n\r\n", 1)
        length = 0
        for line in head.split(b"\r\n")[1:]:
            k, _, v = line.partition(b":")
            if k.strip().lower() == b"content-length":
                length = int(v.strip())
        while len(body) < length:
            more = conn.recv(65536)
            if not more:
                break
            body += more
        with open(log, "ab") as f:
            f.write(body.replace(b"\n", b" ") + b"\n")
        req = json.loads(body)
        prompt = tokens(req)
        total = max(1, len(prompt) // 4)
        cached = resume(prompt)
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
        for e in answer(req, cached, total):
            conn.sendall(chunk(e))
        conn.sendall(b"0\r\n\r\n")
    finally:
        conn.close()


s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", port))
s.listen(16)
while True:
    c, _ = s.accept()
    threading.Thread(target=serve, args=(c,), daemon=True).start()
