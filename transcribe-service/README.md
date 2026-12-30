# Auditor transcription service (self-hosted)

A small, private speech-to-text service for Auditor by CtrlRock 1.5.
It runs **faster-whisper** (multilingual `small`, CPU, int8) and speaks a
three-call HTTP API. No cloud service is used. Standard library HTTP server;
the only dependencies are `faster-whisper` and `av`.

## Safety rules built in

| Rule | How |
|---|---|
| Private only | Binds one address. Refuses `0.0.0.0`, `::`, public and LAN addresses. Accepts only Tailscale `100.64.0.0/10` or explicitly enabled IPv4 loopback. If the bind fails, nothing is exposed. |
| Authenticated | Every call needs `Authorization: Bearer <token>`. Token stored with mode 600 on POSIX or user-scoped DPAPI protection on Windows, compared in constant time. 10 bad tokens from one address lock it for a minute. |
| Per-job ownership | Each browser sends a random `X-Auditor-Client` id. A job is invisible (404) to any other id. |
| Host / Origin checks | `Host` must equal the bound `ip:port` (add MagicDNS names in `allowed_hosts`). A request with an `Origin` must be a `chrome-extension://` origin (and in `allowed_origins` if you set it). No CORS for web sites. |
| Bounded | 100 MB upload, 90 min audio, 6 jobs queued+running, 3 per owner, one worker, 3 CPU threads, `nice 10`, 30 s socket timeout, 12 connections. Chunked uploads refused. Queue is checked before the body is read. |
| No audio kept | Upload goes to `spool/` (mode 600), is decoded, and is deleted **before** inference starts, and on any failure, cancel or restart. |
| Results expire | In memory only; deleted when the extension fetches them, or after `result_ttl_s` (1 h). |
| Logs | Time, address, method, fixed route (no arbitrary paths or job ids), status. Never tokens, query strings, client ids, audio or text. |

## Recommended local launcher

See [LOCAL_SETUP.md](LOCAL_SETUP.md) for a guided Windows/Linux/macOS setup with an isolated runtime and pinned model revision. Windows/macOS are not yet acceptance-tested.

## Advanced manual setup (project-local, no system packages)

```bash
cd transcribe-service
python3 -m venv .venv            # on Debian without python3-venv: python3 -m venv --without-pip .venv
                                 #   then: ../.venv/bin/pip --python .venv/bin/python install -r requirements.txt
.venv/bin/pip install -r requirements.txt
```

Download the public model once (about 464 MB on disk; Hugging Face `Systran/faster-whisper-small`):

```bash
.venv/bin/python -c "from huggingface_hub import snapshot_download as d; d('Systran/faster-whisper-small', local_dir='models/faster-whisper-small')"
```

Create `config.json` from `config.example.json`. For a local installation keep `host` as `127.0.0.1` and `allow_loopback` as true. For a private Tailscale build, set the host to this computer's Tailscale address and use an unused port. Then check and pair:

```bash
.venv/bin/python -m auditor_transcribe check   # config ok, port free
.venv/bin/python -m auditor_transcribe pair    # writes secrets/token, prints it ONCE
```

## Run

Foreground: `.venv/bin/python -m auditor_transcribe serve`

Background with limits (no systemd bus needed):
`setsid nohup taskset -c 5-7 nice -n 10 .venv/bin/python -m auditor_transcribe serve > logs/stdout.log 2>&1 &`

As a user service: edit paths in `deploy/auditor-transcribe.service`, copy it to
`~/.config/systemd/user/`, then `systemctl --user enable --now auditor-transcribe`.
It sets `CPUQuota=300%`, `MemoryMax=3G`, `Nice=10`, read-only home, and no outside access except IPv4.

Stop: `kill $(cat logs/service.pid)` (or `systemctl --user stop auditor-transcribe`).
Memory while transcribing is about 1.3 GB.

## Pairing with the extension

1. Run `pair` and copy the token.
2. In Chrome open the Auditor **Sessions** page, **Automatic transcription**, enter
   `http://127.0.0.1:18830 (or the configured private address in a custom build)`, paste the token, tick the agreement, **Save**.
3. **Test connection**.
To rotate the token run `pair` again (the old one stops working at the next restart) and paste the new one.
Optional: after pairing, put the extension's origin (`chrome-extension://<id>`, from `chrome://extensions`)
in `allowed_origins`.

## GPU (not enabled)

`"device": "cuda"` is supported in code and refused unless at least `min_free_vram_mb` is free.
It was **not verified**: the GTX 1070 has limited free memory and the CUDA libraries are not installed in this venv.
The default is CPU.

## API

`GET /v1/health` · `POST /v1/jobs?language=auto|en|lt|es` (raw webm/ogg/wav body) → `202 {id,state,duplicate}` ·
`GET /v1/jobs/<id>` → `{state: queued|running|done|failed|cancelled, progress, result?, error?}` · `DELETE /v1/jobs/<id>`.
Result: `{language, duration, model, segments:[{start,end,text}]}`, seconds from the start of the uploaded audio.
An identical upload (same bytes, language, owner) while the job exists returns the same job (`200`, `duplicate: true`).

## Tests

`.venv/bin/python -m pytest -q tests` (includes real-model tests; they skip when the model is missing).
