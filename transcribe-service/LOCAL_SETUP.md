# Optional automatic transcription

Auditor recording and evidence export work without this service.

## Start the local service
- **Windows:** Extract the companion ZIP, then double-click `Start-Auditor-Transcription.cmd`.
- **macOS:** Open `Start-Auditor-Transcription.command` in the extracted folder. If your ZIP utility does not preserve permissions, run `bash start-auditor-transcription.sh` in Terminal.
- **Linux:** Run `bash start-auditor-transcription.sh` from the extracted transcribe-service folder.

No system Python installation is needed. The launcher asks before downloading the checksum-verified portable uv installer, Python 3.12, then packages and the speech model. It uses private user folders. Only use these launchers from the official release.

First run asks before downloading the model and dependencies. Allow around 2 GB free disk space. Subsequent runs reuse them. Keep the launcher window open to transcribe. Close with Ctrl+C. No administrator access, background autostart or remote service is required.

## Pair once
1. Copy the pairing token shown on first launch.
2. Open Auditor → Sessions → Automatic transcription.
3. Choose **Use local service**, paste the token, enable transcription and confirm consent.
4. Save, then Test connection. Recording and manual transcripts still work if the service is stopped.

On a later day, run the launcher again; it preserves the token. To display the token, run the launcher with the argument `show-token`. To replace a lost or compromised token, stop the service and run with `rotate-token`, then pair again.

Windows uses user-scoped DPAPI token encryption. Other systems require mode 600 on the secret file. The launcher installs into your local user-data folder; it does not overwrite the custom server configuration. Recording and export do not require this launcher. On unsupported platforms, install Python 3.12 64-bit and run `python start_local.py`.

First-time internet access is needed for package/model downloads only. Transcription runs on your computer. No audio is sent to GitHub, Python distribution download providers, PyPI, Hugging Face or CtrlRock. The model revision is pinned; dependencies are installed in an isolated virtual environment.
