# 1.7.0 — release candidate

- Optional transcription companion with consent-based portable Python setup.
- Separate companion download and clean Chrome Web Store package.
- Private company builds never alter the public Store manifest.

# 1.6.0 — Community beta

- Free MIT-licensed source and standalone installation package.
- Optional speech-to-text runs through a user-owned local service.
- Freeze recording duration at encoder stop, before waiting for final chunks and storage writes.
- Bound transcription service worker thread pools on high-core-count hosts.
- Added public installation and privacy information.

# 1.5.0 release candidate

- Local speech-to-text launcher and simplified pairing.
- Protected Windows tokens, restricted origins, safe request-route logging, no automatic redirects and protected request handling.
- Windows and macOS acceptance still pending.

# 1.4.0 release candidate

- CtrlRock branding, refreshed popup, sessions, report and help.
- Public package defaults to local transcription; no internal ROCK address in the manifest or service config.
- User guide, privacy information and troubleshooting; bundled standalone companion support modules.
- Public release remains gated on final QA, publisher policy and distribution.

# Changelog

## 1.3.0 – evidence quality (release candidate)
Recording
- The toolbar shows the microphone state (**Mic on**, **No mic**, **Mic lost**, **Mic silent?**) and **Not saving!** if Chrome cannot store data. The popup says the same.
- A second Start during startup can no longer close the running recorder.

Drawing, toolbar, shortcuts
- An unsaved drawing is no longer lost when the page loads again, the tab closes or capture stops: it becomes a marker, and the marker says so.
- **Pause** saves an unfinished drawing first. Tools wait for **Resume**.
- While drawing: **Enter** saves, **Z** or **Ctrl+Z** undoes, **Delete** clears, **1–4** switch tool, **Esc** stays with Auditor and not the page.
- Four drawing colours. Scrolling is held while a drawing is unsaved. A single-page app that changes the page under a drawing now warns you.
- The toolbar can be made smaller (‹) and keeps its place across page loads.

Transcription
- **Checks before export** list what may be missing: audio cut short or with gaps, a silent microphone, sound with no words, a transcript that covers less audio than recorded, a failed or unfinished job. Export asks before it saves an incomplete bundle.
- Replacing a transcript keeps the previous one. A new result that is much shorter waits for your decision. A line you emptied counts as your edit.
- **Project words** fix names that are heard wrong; the original transcript is kept.

Evidence
- Each marker also keeps a **before** picture and an **after** picture, with times.
- Odoo model, view, action and record ids; button names and field names on picked elements; labels of clicked buttons.
- A category for each marker, a project name and version tested.
- New in the export: `findings.md` (observed apart from suggested) and `manifest.json` (checks, size and SHA-256 of every file).
- A quick edit on the Sessions page is no longer lost when you switch session.

Permissions, extension identity, storage format and the transcription service are unchanged.

## 1.2.0 – toolbar and marking
- Fixed: the toolbar could be missing, and nothing said why. It is now placed with retries, put back if the page removes it, replaced if left over from a reloaded extension, and checked on every navigation. If Chrome refuses, the popup says so and offers **Show toolbar** or an optional per-site allow.
- Fixed: shortcuts were silently unassigned when they clashed (Alt+Shift is the language switch on many Windows setups). The popup now lists each shortcut or says it is not set. Suggested keys are now Ctrl+Shift+1..4 for the four tools; Mark, Pause and Stop have no suggestion (Chrome allows four) and need setting once. Your own assignments are never changed.
- New: **Draw, Arrow, Circle, Highlight** buttons. Click to draw (red), click again to save a numbered marker with clean and annotated screenshots. Switching tools saves a non-empty drawing; empty drawings make no marker. Undo and Clear while drawing.
- New: marker count and a clear recording dot in the toolbar; Pause turns red and offers Resume; "Marker #N saved" appears only after the screenshots are stored. A failed save keeps the drawing and offers Retry; the marker number is not used up.
- Stop saves an unfinished drawing before it ends. One marker is saved at a time, so double clicks cannot make duplicates.
- Popup, toolbar and shortcuts share one code path.
- New optional site access (`optional_host_permissions`): nothing is granted at install; Chrome asks, for one site, only when you press **Always allow on this site**.
- Unchanged: recordings, sessions, export, the transcription service and the extension ID.

## 1.1.0 – automatic transcription (opt-in)
- New: send only the microphone audio to your own ROCK transcription service over Tailscale and get a timestamped transcript back.
  Off by default; you agree once per service address.
- New: **Transcribe / Retry / Cancel** on any session, including sessions recorded with 1.0.0 (no re-recording).
- New: language choice: detect, English, Lithuanian, Spanish.
- New: progress and clear error messages; export stays possible while a job runs (with a warning).
- Your typed, imported or edited transcript is never replaced without asking; **Restore the previous transcript** undoes a replacement.
- New `transcribe-service/` (Python, faster-whisper `small`, CPU int8) with token auth, private binding, bounded uploads and queue, no audio kept.
- Permissions are unchanged. The content security policy now also allows connecting to `http://127.0.0.1:*` and the service address (see TRANSCRIPTION.md).
- Recordings, markers, review and export formats are unchanged.

## 1.0.0
First release.
