# Auditor 1.5.0 — release candidate evidence (2026-12-23)

**Hold public release.** One microphone timing assertion remains unresolved under the current shared-host workload. The website and Store assets are drafts only.

## Automated checks

| Suite | Passed | Failed |
|---|---:|---:|
| Chrome unit | 61 | 0 |
| Desktop | 55 | 0 |
| Transcription service | 37 | 0 |
| Recording / recovery smoke | 49 | 0 |
| Toolbar smoke | 93 | 0 |
| Evidence / review smoke | 31 | 0 |
| Upgrade and rollback | 9 | 0 |
| Transcription end-to-end | 37 | 1 |
| Total | 372 | 1 |

Browser UI checks passed in light/dark mode at phone and desktop widths; website preview passed all nine page/viewport checks. Chromium uses synthetic tab video and a prerecorded fake microphone for automation; it is not proof of actual operating-system capture. Linux launcher exercised using a previously installed runtime/model: health, real English speech recognition, refusal to rotate while listening, and shutdown. A fresh runtime download, Windows/macOS functionality and Lithuanian/Spanish accuracy remain unverified.

## Open timing issue

The last transcription end-to-end run recorded an 18.304-second active session, but FFmpeg decoded approximately 14.16 seconds of microphone audio. The requested 6-second pause was correctly excluded from the wall-clock duration. Speech recognition, ordering, transcript export, authorization and spool cleanup all passed. Other runs produced variable timing results; do not assume the shared-host load is the sole cause. Retest on an isolated browser host and compare audio packet timestamps, first-chunk offset, active session clock and actual sample duration. Do not widen assertion tolerances to hide this issue. The recorder implementation has not been changed from 1.4.

A storage access-level hardening attempt caused recording startup to time out and was reverted. Independent security review is still required. Do not claim that content scripts have been isolated from extension storage.

## Package checks

Manual ZIP: auditor-chrome-1.5.0.zip, 137248 bytes, SHA-256
78d858495fe1db026accf42fcf0405ed19f65bd763a655764875f5733ff62119

Store ZIP: auditor-store-1.5.0.zip, 92481 bytes, SHA-256
acc8b89c86edf12b06548fbeb8707371c90fe5ccdfceca1c2227fe969b7e3393

Both passed archive CRC, manifest version and known internal address/path scans. Manual ZIP includes the local launcher; Store ZIP contains only the extension with root manifest. No public deployment or Store submission was made. Store assets are in chrome/store-assets; use synthetic screenshots only.

Follow PLATFORM_ACCEPTANCE.md and RELEASE_CHECKLIST.md before public distribution.
