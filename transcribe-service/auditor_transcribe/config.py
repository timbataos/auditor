"""Configuration: a JSON file (default config.json beside the package) plus
AUDITOR_TX_* environment overrides. The secret lives in its own 0600 file and
is never read from, or written to, the config file or the logs."""
from __future__ import annotations

import ipaddress
import json
import os
import secrets
import stat
import re
import tempfile
from dataclasses import dataclass, field, fields
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LANGUAGES = ("auto", "en", "lt", "es")
CGNAT = ipaddress.ip_network("100.64.0.0/10")  # Tailscale IPv4 range


class ConfigError(ValueError):
    pass


@dataclass
class Config:
    host: str = "127.0.0.1"
    port: int = 18830
    token_file: str = str(ROOT / "secrets" / "token")
    model_dir: str = str(ROOT / "models" / "faster-whisper-small")
    model_name: str = "small"
    device: str = "cpu"                 # "cuda" only after you verify it (see README)
    compute_type: str = "int8"
    cpu_threads: int = 3                # bounded: never all cores
    nice: int = 10
    max_upload_bytes: int = 100 * 1024 * 1024
    max_audio_seconds: int = 5400       # 90 minutes
    max_queue: int = 6                  # queued + running, all owners
    max_jobs_per_owner: int = 3
    result_ttl_s: int = 3600            # results vanish after this
    job_timeout_s: int = 7200
    spool_dir: str = str(ROOT / "spool")
    allowed_origins: list = field(default_factory=list)  # empty: any chrome-extension:// origin
    allowed_hosts: list = field(default_factory=list)  # extra Host values, e.g. a MagicDNS name:port
    allow_loopback: bool = False        # explicit local-only opt-in
    log_file: str = ""
    min_free_vram_mb: int = 1500

    def validate(self) -> "Config":
        try:
            ip = ipaddress.ip_address(self.host)
        except ValueError:
            raise ConfigError("host must be an IP address (a Tailscale address such as 100.x.y.z)")
        if ip.is_unspecified:
            raise ConfigError("refusing to bind all interfaces; use the Tailscale address")
        if ip.version != 4:
            raise ConfigError("only IPv4 is supported")
        if ip.is_loopback:
            if not self.allow_loopback:
                raise ConfigError("loopback requires explicit allow_loopback=true")
        elif ip.version != 4 or ip not in CGNAT:
            raise ConfigError("host is not a Tailscale (100.64.0.0/10) address; refusing to bind it")
        if not ((1024 <= int(self.port) <= 65535) or (self.allow_loopback and int(self.port) == 0)):
            raise ConfigError("port out of range")
        if self.device not in ("cpu", "cuda"):
            raise ConfigError("device must be cpu or cuda")
        if not (1 <= self.cpu_threads <= 8):
            raise ConfigError("cpu_threads must be 1..8")
        for o in self.allowed_origins:
            if not re.fullmatch(r"chrome-extension://[a-p]{32}", str(o)):
                raise ConfigError("allowed_origins must be chrome-extension:// origins")
        return self

    @property
    def bind_authority(self) -> str:
        return f"{self.host}:{self.port}"


def load(path: str | None = None) -> Config:
    path = path or os.environ.get("AUDITOR_TX_CONFIG") or str(ROOT / "config.json")
    data = {}
    p = Path(path)
    if p.is_file():
        data = json.loads(p.read_text("utf-8"))
    names = {f.name for f in fields(Config)}
    unknown = set(data) - names
    if unknown:
        raise ConfigError(f"unknown config keys: {sorted(unknown)}")
    cfg = Config(**data)
    for f in fields(Config):
        env = os.environ.get(f"AUDITOR_TX_{f.name.upper()}")
        if env is None:
            continue
        cur = getattr(cfg, f.name)
        if isinstance(cur, bool):
            val = env.lower() in ("1", "true", "yes")
        elif isinstance(cur, int):
            val = int(env)
        elif isinstance(cur, list):
            val = [x for x in env.split(",") if x]
        else:
            val = env
        setattr(cfg, f.name, val)
    return cfg.validate()


def _windows_dpapi(data: bytes, decrypt: bool = False) -> bytes:
    """User-scoped encryption on Windows; no machine-wide protection."""
    import ctypes as c
    from ctypes import wintypes as w
    class Blob(c.Structure):
        _fields_ = [("cbData", w.DWORD), ("pbData", c.POINTER(c.c_ubyte))]
    buf = (c.c_ubyte * len(data)).from_buffer_copy(data)
    src, dst = Blob(len(data), buf), Blob()
    crypt = c.windll.crypt32
    fn = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    fn.restype = w.BOOL
    if not fn(c.byref(src), None, None, None, None, 1, c.byref(dst)):
        raise ConfigError("Windows could not protect or read the pairing token. Pair again.")
    try:
        return c.string_at(dst.pbData, dst.cbData)
    finally:
        free = c.windll.kernel32.LocalFree
        free.argtypes = [c.c_void_p]
        free.restype = c.c_void_p
        free(c.cast(dst.pbData, c.c_void_p))


def read_token(path: str) -> str:
    p = Path(path)
    if not p.is_file():
        raise ConfigError("no token yet; run: python -m auditor_transcribe pair")
    if os.name == "nt":
        raw = p.read_bytes()
        if not raw.startswith(b"ADP1"):
            raise ConfigError("Windows token is not protected. Pair again.")
        tok = _windows_dpapi(raw[4:], decrypt=True).decode("utf-8").strip()
    else:
        mode = stat.S_IMODE(p.stat().st_mode)
        if mode & 0o077:
            raise ConfigError("token file must not be readable by group or others (chmod 600)")
        tok = p.read_text("utf-8").strip()
    if len(tok) < 32:
        raise ConfigError("token is too short; run pair again")
    return tok


def make_token(path: str) -> str:
    """Create a new protected secret atomically. Returns the plaintext once."""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tok = secrets.token_urlsafe(32)
    raw = (tok + "\n").encode()
    if os.name == "nt":
        raw = b"ADP1" + _windows_dpapi(raw)
    fd, tmp = tempfile.mkstemp(prefix=".token-", dir=p.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
        os.replace(tmp, p)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return tok
