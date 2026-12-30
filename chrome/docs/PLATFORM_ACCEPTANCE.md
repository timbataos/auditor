# Final platform acceptance

Do not mark production-ready until this passes on actual target computers. Use a disposable browser profile and a synthetic web project, not customer data.

## Windows 11 / current Chrome, Linux / current Chrome, macOS if offered
1. Unzip and load unpacked extension. Record a regular tab with microphone, pause/resume, mark and annotate, navigate, stop.
2. Review session, remove sensitive screenshots, edit transcript and export with raw media disabled. Open the report and inspect ZIP.
3. Restart Chrome mid-recording; recover the session. Repeat on low-storage and long-recording cases.
4. Upgrade in the original extension folder, verify existing sessions, then roll back.
5. Check site permissions when navigating domains. Test the microphone deny path.
6. Install Python 3.12 64-bit, run local launcher in a fresh user-data directory, decline download once, then accept. Inspect that only dependencies/model download; pair with token and test connection.
7. Record short English, Lithuanian and Spanish samples with known transcripts and inspect timestamp accuracy and content.
8. Stop and restart launcher; token remains valid. Rotate while stopped and verify old token no longer works after restart.
9. Windows: verify token file is DPAPI encrypted, cannot be read by a different Windows account, and the launcher never needs administrator permissions.
10. Confirm unknown sites cannot access the service; check logs for no tokens, client ids, arbitrary paths or audio.

## Publisher checks
Confirm publisher legal identity, support email, distribution terms, actual website and privacy policy URL. Review dependencies and permissions independently. Submit only after approval.
