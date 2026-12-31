# Auditor by CtrlRock — Privacy information (community beta)

Auditor is designed to work without a CtrlRock account or analytics. This document describes the candidate's behavior and must be reviewed before publication.

- Recording starts at the user's request. The selected tab's visible contents and optional microphone are saved in the browser's local extension storage. Screens and spoken words can contain personal or confidential information.
- Recording may include click coordinates, visible labels, chosen element details, page address (query and fragment omitted by default), Odoo context, and optional page error messages. It does not intentionally collect typed keys, form field values, cookies or network headers. Visible text and screenshots may still expose sensitive content.
- Nothing is sent to CtrlRock by default. Optional automatic transcription sends microphone audio to the explicitly configured and consented service. The included service requires a token, removes its audio spool after decoding and expires job results. A separately operated service may have different retention practices. First-time optional companion setup downloads a portable installer, Python runtime, packages and a model from GitHub, Python distribution download providers, PyPI and Hugging Face with consent, but does not send audio to these providers. The public extension permits only loopback transcription.
- Users can review, remove and export sessions. Export redaction changes exported evidence images, not the original session or raw media. Raw video and audio are not redacted. Exported files remain wherever the user saves or shares them.
- No analytics, advertisements or cloud account are included in this candidate. Browser or OS privacy settings and separately downloaded transcription software are outside Auditor's control.
- Optional site permission is requested to enable toolbar restoration on a specific site, not as a blanket install permission. Remove granted site permissions in the browser's extension settings.
- Removing the extension can delete locally stored recordings; export important sessions first.

Auditor’s use of information received from Chrome APIs adheres to the Chrome Web Store User Data Policy, including the Limited Use requirements. CtrlRock does not receive or sell the recordings or analytics. Contact rock@ctrlrock.com.

CtrlRock maintains Auditor. Report security concerns using GitHub private vulnerability reporting when available. This information is not a legal compliance certification.
