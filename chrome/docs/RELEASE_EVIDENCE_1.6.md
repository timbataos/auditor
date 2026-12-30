# Auditor 1.6.0 community beta — 2026-12-30

Automated results on a Linux test host, using Chromium with synthetic tab capture and a prerecorded test microphone signal. No real client recordings were used.

| Suite | Passed | Failed in final run |
|---|---:|---:|
| Chrome unit | 61 | 0 |
| Desktop | 55 | 0 |
| Transcription API | 37 | 0 |
| Recording/recovery | 49 | 0 |
| Toolbar | 93 | 0 |
| Transcription end-to-end | 38 | 0 |
| Evidence/review | 31 | 0 |
| Upgrade/rollback from 1.2.0 | 9 | 0 |
| Upgrade/rollback from 1.5.0 | 9 | 0 |
| **Total** | **382** | **0** |

Initial failures from a hard-coded version expectation and missing legacy ZIP were corrected; both suites were then rerun. The earlier paused-microphone timing assertion passed on 1.5 and on the 1.6 build without increasing tolerance. Public UI light/dark, narrow and desktop checks passed; public website checked at 375, 768 and 1440 px. Package CRC, local-only default connection policy, prohibited private configuration/path scan and license inclusion passed. No private server or tokens ship with the community release.

**Beta limitation:** physical microphone capture on target operating systems, Windows/macOS fresh launcher installation, multilingual accuracy and independent security review remain pending. Content-script access to Chrome extension storage has not been separately hardened or certified. See `PLATFORM_ACCEPTANCE.md` for target-computer checks.
