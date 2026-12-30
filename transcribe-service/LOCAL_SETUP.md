# Optional automatic transcription

Auditor recording and evidence export work without this service.

## Start the local service
- **Windows:** Install 64-bit Python 3.12 from python.org, extract the complete Auditor ZIP, then double-click `Start-Auditor-Transcription.cmd`.
- **Linux/macOS:** Install Python 3.10+ with venv support, extract the ZIP, then run `bash start-auditor-transcription.sh` from the transcribe-service folder. Python 3.12 is recommended.

First run asks before downloading the model and dependencies. Allow around 2 GB free disk space. Subsequent runs reuse them. Keep the launcher window open to transcribe. Close with Ctrl+C. No administrator access, background autostart or remote service is required.

## Pair once
1. Copy the pairing token shown on first launch.
2. Open Auditor → Sessions → Automatic transcription.
3. Choose **Use local service**, paste the token, enable transcription and confirm consent.
4. Save, then Test connection. Recording and manual transcripts still work if the service is stopped.

On a later day, run the launcher again; it preserves the token. To display the token, run the launcher with the argument `show-token`. To replace a lost or compromised token, stop the service and run with `rotate-token`, then pair again.

Windows uses user-scoped DPAPI token encryption. Other systems require mode 600 on the secret file. The launcher installs into your local user-data folder; it does not overwrite the custom server configuration. Windows/macOS launcher acceptance is pending. The 1.6.0 community beta is offered for testing; recording and export do not require this launcher.

First-time internet access is needed for package/model downloads only. Transcription runs on your computer. No audio is sent to PyPI, Hugging Face or CtrlRock. The model revision is pinned; dependencies are installed in an isolated virtual environment.
