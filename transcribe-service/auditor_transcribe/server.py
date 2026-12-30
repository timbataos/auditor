"""HTTP API (standard library only). Private use: bound to one Tailscale
address, bearer-token auth, Host and Origin checks, bounded uploads.

  GET    /v1/health
  POST   /v1/jobs?language=auto|en|lt|es     body: raw audio (webm/ogg/wav)
  GET    /v1/jobs/<id>                       status, progress, result when done
  DELETE /v1/jobs/<id>                       cancel and forget

Every request needs   Authorization: Bearer <token>   and
                      X-Auditor-Client: <client id>   (owns the jobs it makes).
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import socket
import secrets
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from .config import LANGUAGES, Config
from .jobs import DONE, JobManager, QueueFull

CLIENT_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
JOB_RE = re.compile(r"^/v1/jobs/([A-Za-z0-9_-]{16,32})$")
MAGIC = (b"\x1a\x45\xdf\xa3", b"OggS", b"RIFF")  # webm/matroska, ogg, wav
SOCKET_TIMEOUT_S = 30
MAX_CONNECTIONS = 12
MAX_PER_IP = 4
CONNECTION_DEADLINE_S = 300   # total life of one connection, however slowly it sends


def log_line(cfg: Config, text: str) -> None:
    # Only fixed words and short ids go here: never tokens, URLs with
    # queries, headers, audio or transcript text.
    line = f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {text}\n"
    if cfg.log_file:
        with open(cfg.log_file, "a", encoding="utf-8") as f:
            f.write(line)
    else:
        sys.stderr.write(line)


class AuthGuard:
    """Slows down guessing: 10 bad tokens from one address in a minute locks it for a minute."""
    def __init__(self, clock=time.monotonic):
        self.clock, self.fails, self.lock = clock, {}, threading.Lock()

    def blocked(self, addr):
        with self.lock:
            now = self.clock()
            hits = [t for t in self.fails.get(addr, []) if now - t < 60]
            self.fails[addr] = hits
            return len(hits) >= 10

    def fail(self, addr):
        with self.lock:
            self.fails.setdefault(addr, []).append(self.clock())


class Handler(BaseHTTPRequestHandler):
    server_version = "AuditorTx"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = SOCKET_TIMEOUT_S

    # ------------------------------------------------ plumbing
    @property
    def app(self):
        return self.server.app

    def log_message(self, fmt, *args):  # replaced by log_req: default format prints the URL
        pass

    def log_req(self, status):
        # Never log arbitrary attacker-controlled paths or methods.
        try:
            path = urlsplit(self.path).path
        except ValueError:
            path = ""
        route = path if path in ("/v1/health", "/v1/jobs") else "/v1/jobs/<id>" if JOB_RE.fullmatch(path) else "<unknown>"
        method = self.command if self.command in ("GET", "POST", "DELETE", "OPTIONS") else "OTHER"
        log_line(self.app.cfg, f"{self.client_address[0]} {method} {route} {status}")

    def send_json(self, status, obj, extra=None, close=False):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        origin = self.headers.get("Origin")
        if origin and self.origin_ok(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        if close:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)
        self.log_req(status)

    def error(self, status, code, message, close=False):
        self.send_json(status, {"error": {"code": code, "message": message}}, close=close)

    def origin_ok(self, origin: str) -> bool:
        cfg = self.app.cfg
        if not re.fullmatch(r"chrome-extension://[a-p]{32}", origin):
            return False
        return not cfg.allowed_origins or origin in cfg.allowed_origins

    def host_ok(self) -> bool:
        host = (self.headers.get("Host") or "").lower()
        return host in self.app.hosts

    # ------------------------------------------------ checks
    def gate(self):
        """Host, Origin and auth checks. Returns the owner id or None (response sent)."""
        app = self.app
        if not self.host_ok():
            self.error(421, "bad_host", "Unexpected Host header.", close=True)
            return None
        origin = self.headers.get("Origin")
        if origin and not self.origin_ok(origin):
            self.error(403, "bad_origin", "This origin is not allowed.", close=True)
            return None
        addr = self.client_address[0]
        if app.guard.blocked(addr):
            self.error(429, "locked", "Too many failed attempts. Wait a minute.", close=True)
            return None
        auth = self.headers.get("Authorization", "")
        given = auth[7:] if auth.startswith("Bearer ") else ""
        if not given or not hmac.compare_digest(hashlib.sha256(given.encode()).digest(), app.token_hash):
            app.guard.fail(addr)
            self.error(401, "unauthorized", "Missing or wrong token.", close=True)
            return None
        owner = self.headers.get("X-Auditor-Client", "")
        if not CLIENT_RE.match(owner):
            self.error(400, "bad_client", "X-Auditor-Client must be 16-64 letters, digits, _ or -.")
            return None
        return owner

    # ------------------------------------------------ routes
    def do_OPTIONS(self):
        origin = self.headers.get("Origin", "")
        if not self.host_ok() or not self.origin_ok(origin):
            return self.error(403, "bad_origin", "This origin is not allowed.", close=True)
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE")
        self.send_header("Access-Control-Allow-Headers", "Authorization, X-Auditor-Client, Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Vary", "Origin")
        self.send_header("Content-Length", "0")
        self.end_headers()
        self.log_req(204)

    def do_GET(self):
        owner = self.gate()
        if not owner:
            return
        path = urlsplit(self.path).path
        cfg = self.app.cfg
        if path == "/v1/health":
            return self.send_json(200, {"ok": True, "version": self.app.version, "model": self.app.jobs.engine.model_name,
                                        "device": cfg.device, "languages": list(LANGUAGES),
                                        "limits": {"max_upload_bytes": cfg.max_upload_bytes,
                                                   "max_audio_seconds": cfg.max_audio_seconds,
                                                   "result_ttl_s": cfg.result_ttl_s}})
        m = JOB_RE.match(path)
        if not m:
            return self.error(404, "not_found", "Unknown path.")
        job = self.app.jobs.get(m.group(1), owner)
        if not job:
            return self.error(404, "not_found", "No such job.")
        self.send_json(200, job.public(with_result=job.state == DONE))

    def do_DELETE(self):
        owner = self.gate()
        if not owner:
            return
        m = JOB_RE.match(urlsplit(self.path).path)
        if not m or not self.app.jobs.delete(m.group(1), owner):
            return self.error(404, "not_found", "No such job.")
        self.send_json(200, {"ok": True})

    def do_POST(self):
        owner = self.gate()
        if not owner:
            return
        u = urlsplit(self.path)
        if u.path != "/v1/jobs":
            return self.error(404, "not_found", "Unknown path.", close=True)
        cfg, app = self.app.cfg, self.app
        q = parse_qs(u.query)
        language = (q.get("language", ["auto"])[0] or "auto").lower()
        if language not in LANGUAGES:
            return self.error(400, "bad_language", f"Language must be one of {', '.join(LANGUAGES)}.", close=True)
        raw_len = self.headers.get("Content-Length")
        if self.headers.get("Transfer-Encoding"):
            return self.error(411, "length_required", "Send Content-Length; chunked uploads are not accepted.", close=True)
        if not raw_len or not re.fullmatch(r"[0-9]{1,12}", raw_len):
            return self.error(411, "length_required", "Send Content-Length.", close=True)
        length = int(raw_len)
        if length < 1024:
            return self.error(400, "bad_audio", "The audio is empty or too small.", close=True)
        if length > cfg.max_upload_bytes:
            return self.error(413, "too_large", f"Upload limit is {cfg.max_upload_bytes // 1048576} MB.", close=True)
        try:
            app.jobs.check_capacity(owner)          # before reading the body
        except QueueFull as e:
            msg = "You already have the most jobs allowed." if e.code == "owner_limit" else "The server is busy. Try again later."
            return self.error(429, e.code, msg, close=True)
        os.makedirs(cfg.spool_dir, mode=0o700, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix="up-", suffix=".bin", dir=cfg.spool_dir)
        sha, got, ok = hashlib.sha256(), 0, False
        try:
            with os.fdopen(fd, "wb") as f:
                head = self.rfile.read(min(4, length))
                if not head.startswith(MAGIC):
                    return self.error(415, "unsupported_media", "Only webm, ogg or wav audio is accepted.", close=True)
                f.write(head); sha.update(head); got = len(head)
                while got < length:
                    chunk = self.rfile.read(min(1 << 16, length - got))
                    if not chunk:
                        return self.error(400, "short_body", "Upload ended early.", close=True)
                    f.write(chunk); sha.update(chunk); got += len(chunk)
            ok = True
        except (TimeoutError, ConnectionError, OSError):
            self.close_connection = True
            return
        finally:
            if not ok:
                try:
                    os.unlink(tmp)
                except FileNotFoundError:
                    pass
        try:
            job, dup = app.jobs.submit(owner, sha.hexdigest(), None if language == "auto" else language, tmp)
        except QueueFull:
            return self.error(429, "queue_full", "The server is busy. Try again later.")
        self.send_json(200 if dup else 202, {**job.public(), "duplicate": dup})


class App:
    def __init__(self, cfg: Config, token: str, jobs: JobManager, version: str):
        self.cfg, self.jobs, self.version = cfg, jobs, version
        self.token_hash = hashlib.sha256(token.encode()).digest()
        self.guard = AuthGuard()
        self.hosts = set()


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 16
    deadline = CONNECTION_DEADLINE_S

    def __init__(self, app: App):
        self.app = app
        self.slots = threading.BoundedSemaphore(MAX_CONNECTIONS)
        self.per_ip, self.ip_lock = {}, threading.Lock()
        super().__init__((app.cfg.host, app.cfg.port), Handler)
        host, port = self.server_address[:2]   # real bound address (port 0 in tests)
        app.cfg.port = port
        app.hosts = {f"{host}:{port}".lower(), *[h.lower() for h in app.cfg.allowed_hosts]}

    def server_bind(self):
        if os.name == "nt":
            self.allow_reuse_address = False
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def process_request(self, request, client_address):
        ip = client_address[0]
        with self.ip_lock:
            over = self.per_ip.get(ip, 0) >= MAX_PER_IP
            if not over:
                self.per_ip[ip] = self.per_ip.get(ip, 0) + 1
        if over or not self.slots.acquire(blocking=False):  # too many connections: drop
            if not over:
                with self.ip_lock:
                    self.per_ip[ip] -= 1
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        # Watchdog: a slow sender cannot hold a slot longer than the deadline.
        dog = threading.Timer(self.deadline, lambda: self.shutdown_request(request))
        dog.daemon = True
        dog.start()
        try:
            super().process_request_thread(request, client_address)
        finally:
            dog.cancel()
            self.slots.release()
            with self.ip_lock:
                self.per_ip[client_address[0]] = max(0, self.per_ip.get(client_address[0], 1) - 1)


def sweeper(jobs: JobManager, spool_dir: str, stop: threading.Event):
    while not stop.wait(60):
        jobs.sweep()


def clean_spool(spool_dir: str) -> int:
    n = 0
    if os.path.isdir(spool_dir):
        for name in os.listdir(spool_dir):
            if name.startswith("up-"):
                try:
                    os.unlink(os.path.join(spool_dir, name)); n += 1
                except OSError:
                    pass
    return n
