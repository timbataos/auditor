import os
import socket
import time

import pytest

from auditor_transcribe.config import Config, ConfigError, make_token, read_token
from auditor_transcribe.engine import FakeEngine
from conftest import CLIENT_A, CLIENT_B, EXT, TOKEN, make_wav


def spool_files(api):
    d = api.cfg.spool_dir
    return os.listdir(d) if os.path.isdir(d) else []


# ------------------------------------------------------------- binding
@pytest.mark.parametrize("host", ["0.0.0.0", "::", "192.168.1.5", "8.8.8.8", "localhost", "100.63.0.1", "100.128.0.1"])
def test_refuses_public_or_non_tailscale_hosts(host):
    with pytest.raises(ConfigError):
        Config(host=host).validate()


def test_accepts_tailscale_range_and_loopback_only_for_tests():
    Config(host="100.64.10.20").validate()
    Config(host="100.64.0.1").validate()
    with pytest.raises(ConfigError):
        Config(host="127.0.0.1").validate()


def test_unknown_origin_in_config_rejected():
    with pytest.raises(ConfigError):
        Config(host="100.64.10.20", allowed_origins=["https://evil.example"]).validate()


# ---------------------------------------------------------------- auth
def test_requires_token(make_api):
    api = make_api()
    assert api.call("GET", "/v1/health", token=None)[0] == 401
    assert api.call("GET", "/v1/health", token="wrong")[0] == 401
    st, body, _ = api.call("GET", "/v1/health")
    assert st == 200 and body["ok"] and body["model"] == "fake"


def test_requires_client_id(make_api):
    api = make_api()
    assert api.call("GET", "/v1/health", client=None)[0] == 400
    assert api.call("GET", "/v1/health", client="short")[0] == 400


def test_lockout_after_repeated_bad_tokens(make_api):
    api = make_api()
    for _ in range(10):
        assert api.call("GET", "/v1/health", token="bad")[0] == 401
    assert api.call("GET", "/v1/health", token="bad")[0] == 429
    assert api.call("GET", "/v1/health")[0] == 429  # even the right token, from the locked address


def test_token_never_logged(make_api):
    api = make_api()
    api.call("GET", "/v1/health", token="secret-guess-AAAA")
    api.call("GET", "/v1/health")
    api.call("POST", "/v1/jobs?language=lt", make_wav(), headers={"Content-Type": "audio/wav"})
    log = api.logfile.read_text()
    assert TOKEN not in log and "secret-guess" not in log and "Bearer" not in log
    assert CLIENT_A not in log
    assert "?language" not in log


def test_host_header_checked(make_api):
    api = make_api()
    st, body, _ = api.call("GET", "/v1/health", headers={"Host": "evil.example:80"})
    assert st == 421 and body["error"]["code"] == "bad_host"


def test_origin_checks(make_api):
    api = make_api(allowed_origins=[EXT])
    assert api.call("GET", "/v1/health", headers={"Origin": "https://evil.example"})[0] == 403
    assert api.call("GET", "/v1/health", headers={"Origin": "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"})[0] == 403
    st, _, h = api.call("GET", "/v1/health", headers={"Origin": EXT})
    assert st == 200 and h["Access-Control-Allow-Origin"] == EXT
    st, _, h = api.call("GET", "/v1/health")  # no Origin: not a browser; token still required
    assert st == 200 and "Access-Control-Allow-Origin" not in h


def test_preflight_only_for_allowed_origin(make_api):
    api = make_api(allowed_origins=[EXT])
    assert api.call("OPTIONS", "/v1/jobs", token=None, client=None, headers={"Origin": EXT})[0] == 204
    assert api.call("OPTIONS", "/v1/jobs", token=None, client=None, headers={"Origin": "https://evil.example"})[0] == 403
    assert api.call("OPTIONS", "/v1/jobs", token=None, client=None)[0] == 403


# ---------------------------------------------------------- input checks
def test_rejects_invalid_inputs(make_api):
    api = make_api(max_upload_bytes=200_000)
    assert api.call("POST", "/v1/jobs", b"hello world" * 200)[0] == 415          # not audio
    assert api.call("POST", "/v1/jobs", b"RIFF")[0] == 400                       # too small
    assert api.call("POST", "/v1/jobs", make_wav(10))[0] == 413                  # 320 KB > 200 KB
    assert api.call("POST", "/v1/jobs?language=fr", make_wav(1))[0] == 400
    assert api.call("POST", "/v1/jobs?language=../etc", make_wav(1))[0] == 400
    assert api.call("GET", "/v1/jobs/../../etc/passwd")[0] == 404
    assert api.call("GET", "/v1/other")[0] == 404
    assert spool_files(api) == []


def test_chunked_upload_refused(make_api):
    api = make_api()
    s = socket.create_connection(("127.0.0.1", api.cfg.port))
    s.sendall((f"POST /v1/jobs HTTP/1.1\r\nHost: 127.0.0.1:{api.cfg.port}\r\nAuthorization: Bearer {TOKEN}\r\n"
               f"X-Auditor-Client: {CLIENT_A}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n").encode())
    assert b" 411 " in s.recv(4096).split(b"\r\n")[0] + b" "
    s.close()


def test_truncated_body_leaves_no_files(make_api):
    api = make_api()
    s = socket.create_connection(("127.0.0.1", api.cfg.port))
    s.sendall((f"POST /v1/jobs HTTP/1.1\r\nHost: 127.0.0.1:{api.cfg.port}\r\nAuthorization: Bearer {TOKEN}\r\n"
               f"X-Auditor-Client: {CLIENT_A}\r\nContent-Length: 100000\r\n\r\n").encode() + make_wav(1)[:5000])
    s.shutdown(socket.SHUT_WR)
    s.recv(4096); s.close()
    time.sleep(0.2)
    assert spool_files(api) == [] and not api.jobs.jobs


def test_slow_client_times_out(make_api, monkeypatch):
    import auditor_transcribe.server as srv
    monkeypatch.setattr(srv.Handler, "timeout", 0.5)
    api = make_api()
    s = socket.create_connection(("127.0.0.1", api.cfg.port))
    s.sendall(b"POST /v1/jobs HTTP/1.1\r\nHost: x\r\n")  # never finishes the headers
    s.settimeout(3)
    assert s.recv(10) == b""  # server closed the connection
    s.close()


# ------------------------------------------------------------- job flow
def test_job_completes_and_audio_is_removed(make_api):
    api = make_api()
    st, body, _ = api.call("POST", "/v1/jobs?language=es", make_wav(4))
    assert st == 202 and not body["duplicate"]
    done = api.wait(body["id"])
    assert done["state"] == "done"
    r = done["result"]
    assert r["language"] == "es" and r["duration"] == 4.0
    assert [s["text"] for s in r["segments"]] == ["hello", "end"]
    assert spool_files(api) == []
    assert api.call("DELETE", f"/v1/jobs/{body['id']}")[0] == 200
    assert api.call("GET", f"/v1/jobs/{body['id']}")[0] == 404


def test_audio_deleted_before_inference_starts(make_api):
    seen = {}

    class Probe(FakeEngine):
        def transcribe(self, audio, language, progress, cancelled):
            seen["files"] = os.listdir(self.spool)
            return super().transcribe(audio, language, progress, cancelled)

    eng = Probe()
    api = make_api(eng)
    eng.spool = api.cfg.spool_dir
    api.wait(api.call("POST", "/v1/jobs", make_wav(2))[1]["id"])
    assert seen["files"] == []


def test_ownership_isolated(make_api):
    api = make_api()
    jid = api.call("POST", "/v1/jobs", make_wav(2))[1]["id"]
    api.wait(jid)
    assert api.call("GET", f"/v1/jobs/{jid}", client=CLIENT_B)[0] == 404
    assert api.call("DELETE", f"/v1/jobs/{jid}", client=CLIENT_B)[0] == 404
    assert api.call("GET", f"/v1/jobs/{jid}")[0] == 200


def test_duplicate_upload_returns_same_job(make_api):
    api = make_api(FakeEngine(delay=0.3))
    wav = make_wav(2)
    a = api.call("POST", "/v1/jobs?language=en", wav)
    b = api.call("POST", "/v1/jobs?language=en", wav)
    assert a[0] == 202 and b[0] == 200 and b[1]["duplicate"] and a[1]["id"] == b[1]["id"]
    api.wait(a[1]["id"])
    assert api.engine.calls == 1
    c = api.call("POST", "/v1/jobs?language=en", wav)   # finished result is reused until it expires
    assert c[1]["id"] == a[1]["id"]
    d = api.call("POST", "/v1/jobs?language=lt", wav)   # different language: new job
    assert d[1]["id"] != a[1]["id"]
    e = api.call("POST", "/v1/jobs?language=en", wav, client=CLIENT_B)  # other owner never shares
    assert e[1]["id"] != a[1]["id"]
    api.wait(d[1]["id"]); api.wait(e[1]["id"], client=CLIENT_B)
    assert spool_files(api) == []


def test_queue_limits(make_api):
    api = make_api(FakeEngine(delay=0.5), max_queue=2, max_jobs_per_owner=2)
    assert api.call("POST", "/v1/jobs", make_wav(1.0))[0] == 202
    assert api.call("POST", "/v1/jobs", make_wav(1.1))[0] == 202
    st, body, _ = api.call("POST", "/v1/jobs", make_wav(1.2))
    assert st == 429 and body["error"]["code"] in ("owner_limit", "queue_full")
    st, body, _ = api.call("POST", "/v1/jobs", make_wav(1.3), client=CLIENT_B)
    assert st == 429 and body["error"]["code"] == "queue_full"


def test_cancel_queued_and_running(make_api):
    api = make_api(FakeEngine(delay=5))
    a = api.call("POST", "/v1/jobs", make_wav(1.0))[1]["id"]
    b = api.call("POST", "/v1/jobs", make_wav(1.1))[1]["id"]
    for _ in range(100):
        if api.call("GET", f"/v1/jobs/{a}")[1]["state"] == "running":
            break
        time.sleep(0.02)
    t0 = time.monotonic()
    assert api.call("GET", f"/v1/jobs/{b}")[1]["state"] == "queued"
    assert api.call("DELETE", f"/v1/jobs/{b}")[0] == 200       # queued: gone at once, file removed
    assert api.call("GET", f"/v1/jobs/{b}")[0] == 404
    assert api.call("DELETE", f"/v1/jobs/{a}")[0] == 200       # running: stops quickly
    st = api.wait(a, ("cancelled", "done", "failed"), tries=200) if api.call("GET", f"/v1/jobs/{a}")[0] == 200 else None
    assert time.monotonic() - t0 < 3
    assert st is None or st["state"] == "cancelled"
    assert spool_files(api) == []


def test_failures_report_actionable_error_without_internals(make_api):
    api = make_api(FakeEngine(fail="Model ran out of memory"))
    r = api.wait(api.call("POST", "/v1/jobs", make_wav(1.5))[1]["id"])
    assert r["state"] == "failed" and r["error"]["code"] == "engine_failed"
    assert spool_files(api) == []


def test_undecodable_audio_fails_cleanly(make_api):
    api = make_api()
    junk = b"RIFF" + b"\x00" * 5000
    r = api.wait(api.call("POST", "/v1/jobs", junk)[1]["id"])
    assert r["state"] == "failed" and r["error"]["code"] == "bad_audio"
    assert spool_files(api) == []


def test_too_long_audio_rejected(make_api):
    api = make_api(max_audio_seconds=2)
    r = api.wait(api.call("POST", "/v1/jobs", make_wav(5))[1]["id"])
    assert r["error"]["code"] == "too_long"


def test_results_expire(make_api):
    api = make_api(result_ttl_s=1)
    jid = api.call("POST", "/v1/jobs", make_wav(1.5))[1]["id"]
    api.wait(jid)
    time.sleep(1.3)
    assert api.call("GET", f"/v1/jobs/{jid}")[0] == 404


def test_restart_cleans_spool(tmp_path):
    from auditor_transcribe.server import clean_spool
    d = tmp_path / "spool"; d.mkdir()
    (d / "up-1.bin").write_bytes(b"x"); (d / "keep.txt").write_text("k")
    assert clean_spool(str(d)) == 1 and os.listdir(d) == ["keep.txt"]


def test_token_file_permissions(tmp_path):
    p = str(tmp_path / "s" / "token")
    tok = make_token(p)
    assert read_token(p) == tok
    if os.name == "nt":
        from pathlib import Path
        raw = Path(p).read_bytes()
        assert raw.startswith(b"ADP1") and tok.encode() not in raw
        Path(p).write_text(tok)
    else:
        assert oct(os.stat(p).st_mode & 0o777) == "0o600"
        os.chmod(p, 0o644)
    with pytest.raises(ConfigError):
        read_token(p)


def test_odd_unicode_content_length_is_rejected_cleanly(make_api):
    api = make_api()
    s = socket.create_connection(("127.0.0.1", api.cfg.port))
    s.sendall((f"POST /v1/jobs HTTP/1.1\r\nHost: 127.0.0.1:{api.cfg.port}\r\nAuthorization: Bearer {TOKEN}\r\n"
               f"X-Auditor-Client: {CLIENT_A}\r\nContent-Length: ²\r\n\r\n").encode("utf-8"))
    assert b" 411 " in s.recv(4096).split(b"\r\n")[0] + b" "
    s.close()


def test_one_address_cannot_hold_every_connection(make_api):
    api = make_api()
    held = [socket.create_connection(("127.0.0.1", api.cfg.port)) for _ in range(4)]
    time.sleep(0.3)
    extra = socket.create_connection(("127.0.0.1", api.cfg.port))
    extra.settimeout(3)
    assert extra.recv(10) == b""          # dropped: per-address cap reached
    for h in held + [extra]:
        h.close()
    time.sleep(0.3)
    assert api.call("GET", "/v1/health")[0] == 200   # slots come back


def test_connection_deadline_closes_slow_senders(make_api, monkeypatch):
    import auditor_transcribe.server as srv
    monkeypatch.setattr(srv.Server, "deadline", 0.6)
    monkeypatch.setattr(srv.Handler, "timeout", 30)
    api = make_api()
    s = socket.create_connection(("127.0.0.1", api.cfg.port))
    s.sendall(b"POST /v1/jobs HTTP/1.1\r\n")
    s.settimeout(4)
    assert s.recv(10) == b""
    s.close()


def test_unknown_paths_and_credentials_never_logged(make_api):
    api = make_api()
    assert api.call("GET", "/secret-path-DO-NOT-LOG")[0] == 404
    assert "secret-path-DO-NOT-LOG" not in api.logfile.read_text()
    assert "<unknown>" in api.logfile.read_text()


def test_malformed_extension_origin_is_rejected(make_api):
    api = make_api()
    for origin in ("chrome-extension://not-an-id", EXT + "/path", EXT + ".evil"):
        assert api.call("GET", "/v1/health", headers={"Origin": origin})[0] == 403
