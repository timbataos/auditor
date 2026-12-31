# Auditor by CtrlRock — Chrome Web Store submission draft

## Short description
Record browser feedback with voice, annotated screenshots and evidence bundles. Local-first, free QA recorder by CtrlRock.

## Description
Show the problem instead of writing a long bug report. Auditor records the browser tab you choose and optionally your voice. Mark issues, draw arrows, circle controls, add highlights and review the evidence before exporting.

- Capture a browser tab with optional microphone narration.
- Save numbered markers, annotated screenshots and before/after evidence.
- Review, edit and import transcripts; connect your own optional transcription service.
- Remove unwanted evidence and black out sensitive parts of exported screenshots.
- Export a ZIP with a readable report and structured findings for developers or AI tools.

Free. No account or payment required. Recordings are stored in your browser profile unless you explicitly share them or configure a transcription service. Raw video and audio are not redacted.

## Single purpose
Record and package user-directed browser QA feedback for review and sharing.

## Permission explanations
- activeTab: start capture on the selected tab at the user's request.
- tabCapture: capture the chosen tab's visible content.
- scripting: inject the recording toolbar and evidence annotation controls.
- offscreen: run the recorder and audio/video processing while the popup is closed.
- storage: retain local settings and transcription consent.
- Optional site access: restore the toolbar after navigation when requested for that site; no blanket access is granted on installation.

Publisher: CtrlRock. Support: rock@ctrlrock.com. Privacy policy: https://timbataos.github.io/auditor/privacy.html. Homepage: https://timbataos.github.io/auditor/. Source/license: https://github.com/timbataos/auditor (MIT). Category: Developer Tools. Free; no in-app purchases. Final publisher account details and policy certification must be confirmed by the account owner.

## Reviewer instructions
Load the extension, open a regular web page, record and annotate, then review and export. Microphone and transcription are optional. Manual transcript and export work without a service. Automatic transcription uses the separate free local companion at https://timbataos.github.io/auditor/guide.html#transcription.

Assets: use the actual extension screenshots captured from synthetic test recordings, 1280 × 800, and the 128 × 128 icon. See https://developer.chrome.com/docs/webstore/images.

## Privacy questionnaire preparation (review before certifying)
- Single purpose as above. No monetization, ads, analytics, account, third-party sale or remote executable extension code.
- Handle website content (visible page, selected elements, screenshots), web history (the active tab's address and navigation while recording), user activity (clicks/markers) and optional microphone audio. Recordings can incidentally include personal or sensitive content, including communications or authentication information visible on screen. No deliberate collection of browsing outside an active recording or of typed credentials. Review each current dashboard data category; do not certify exclusions solely because the data stays local.
- The extension writes evidence to the browser profile. With explicit consent, the optional companion receives microphone audio over loopback and deletes the audio spool after decoding. Export is initiated by the user. No data is sent to CtrlRock.
- Host access is optional and user-granted; request only for a site where toolbar restoration is needed. The public package's connection policy allows only loopback service requests.
- The companion is an independent optional local process, not executable code loaded into the extension. No AI account required.
- Publish the privacy policy at the public URL and review Limited Use. The account owner must verify the live questionnaire and certify it.
- Upload the archive with manifest.json at root (auditor-store ZIP), not the manual install ZIP. Upload 128 x 128 icon and 1280 x 800 synthetic screenshots from store-assets.
- Set availability to public, free. Reviewer can test recording and export without installing the companion. Chrome Web Store developer registration may require the one-time publisher fee and 2-step verification; no fee is charged to Auditor users.
