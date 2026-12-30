# Auditor 1.5.0 — public release gates

Positioning: Auditor by CtrlRock. Free QA recorder for browser-based products. No account, payment, analytics or cloud backend required. Keep own-server transcription optional. Do not equate free with open-source; publisher must choose distribution terms.

## Engineering
- Preserve 1.3.0 and 1.4.0 and test upgrade/rollback.
- Run unit, desktop, service, Chromium recording, toolbar, transcription, evidence and upgrade suites. Record exact result and commit.
- Verify ZIP CRC, correct manifest root for store build, no credentials/internal machine paths or private endpoint defaults.
- Test public build with local service, including real speech in English, Lithuanian and Spanish. Confirm no network transmission by default; check offline export, recovery and redaction.
- Test real Chrome tab capture on Windows and Linux with a human, microphone consent, interrupted sessions, long recordings, low disk space, narrow layout and optional site permissions.
- Review permissions and security independently before publication.

## Distribution
- Review publisher legal identity, support email, privacy policy and distribution/license terms.
- Host public privacy policy, help and release notes on CtrlRock website.
- Prepare store screenshots of synthetic QA sessions, icon, listing, permission justifications and test steps.
- Use the store ZIP, not the manual install ZIP. Submit only when every required gate is signed off.
- Chrome Web Store policies and privacy fields: https://developer.chrome.com/docs/webstore/program-policies/policies and https://developer.chrome.com/docs/webstore/cws-dashboard-privacy

## Brand building
- Product landing page: capture issues, annotate, review, export; privacy-first design, free download, documentation and support.
- No forced lead form or unsolicited tracking. Keep branding modest inside the product and exported reports.
- Public feedback channel and versioned updates. No promise of automatic transcription accuracy or complete redaction.
