# Automatic transcription (Auditor by CtrlRock 1.5)

Optional. Off until you set it up. It sends **only the microphone audio** of a session to a
transcription service you run yourself on this computer or a separately configured private network. It never uses a cloud service.

## Set up once

1. On the transcription computer follow `transcribe-service/README.md` (venv, model, `pair`).
2. In Chrome: Auditor button → **Sessions** → **Automatic transcription**.
3. Enter the service address, paste the token, choose a default language, tick **Allow sending…**
   and the agreement box, then **Save**. Use **Test connection** to check.
   You agree once per address; changing the address asks again.
4. Optional: leave **Transcribe automatically when a recording stops** ticked.

The public candidate only connects to `http://127.0.0.1:*` by default. For another private address, rebuild with
`AUDITOR_TX_CONNECT="http://100.x.y.z:PORT" npm run build`, or edit `connect-src` in `manifest.json`
and reload the extension. Only private addresses are accepted (Tailscale `100.64.0.0/10`, `*.ts.net`, this computer).
No extra browser permission is requested.

## Use

- After **Stop**, a transcript appears on the session page when the job finishes (watch the progress bar).
- Any session, including ones recorded with 1.0.0, has **Transcribe**. Pick English, Lithuanian, Spanish or detect.
- **Cancel** stops a job. **Retry** appears after a failure. Export works while a job runs (you get a warning).
- If the session already has a transcript you typed, imported or edited, the new one waits for you:
  **Replace mine** or **Keep mine**. After replacing, **Restore the previous transcript** undoes it.
- The token is stored in this browser profile only. It is never in exports, session data or logs.

## Timestamps

The service returns times from the start of the uploaded audio. Chrome's recorder leaves paused time out of the
audio, and Auditor's clock leaves it out too, so a line's session time is its audio time plus the moment the
microphone recorder started (`audio.start_offset_s`, normally under 0.1 s). Lines past the end of the recording are
trimmed or dropped.

## Historical upgrade notes (1.0.0 to 1.1.0)

1. Keep `auditor-chrome-1.0.0.zip` (it is not changed or deleted by the build).
2. Unzip `auditor-chrome-1.1.0.zip`. Replace the contents of the folder you loaded as the unpacked extension with the new
   `auditor-chrome` folder (same path keeps the same extension id and your recordings), then press the reload arrow on
   `chrome://extensions`. If you load it from a different path Chrome treats it as a new extension; export what you need first.
3. Old sessions stay readable; use **Transcribe** on any of them. Nothing is sent until you do the setup above.
4. To go back, load the 1.0.0 folder again. Sessions keep working; the extra fields 1.1 adds are ignored by 1.0.0.

## Language quality

The default model is multilingual `small`. English and Spanish are usually good. Lithuanian works but has more mistakes
than English; proofread it. A larger model (`medium`) is more accurate but slower and needs about 1.5 GB of disk.
