# Auditor 1.3.0 plan and checkpoint

Roadmap: EVIDENCE_SPEC.md. Extension only; the live transcription service and desktop app stay untouched.
Baseline (2026-12-08): unit 51, desktop 55, service 35, smoke 49, toolbar 93, tx 38 - all pass.

## Defects found by reading 1.2.0
- A failed microphone start or a dead microphone is not shown while recording.
- Failed IndexedDB writes (full disk, quota) only reach the console.
- A second start() during startup can close the running recorder.
- A pending drawing is lost on page load, tab close, and is stuck when paused.
- Scrolling under a pending drawing misaligns it; Esc also reaches the page.
- Toolbar position resets on every page.
- Re-transcription replaces an automatic transcript with no backup, even by a shorter one.
- Clearing a line's text does not count as manual work.
- Pending review edits can be lost when switching session or when a transcript arrives.

## Stages
1. [x] Recording reliability: mic level and health on toolbar, write-failure warning, start guard.
2. [x] Drawing, toolbar, shortcuts: draft rescue, pause saves, keys while drawing, colours, collapse, position.
3. [x] Transcription: completeness checks, backups, shorter-result decision, project words.
4. [x] Evidence export: before/after frames, Odoo ids, button names, categories, project, findings.md, integrity manifest.
5. [x] Tests, independent review, full regression, 1.3.0 ZIP, owner test guide.

## Deferred (not in this candidate)
Comparing audit rounds, ROCK Monitor task creation from findings, server-side vocabulary and
multilingual accuracy evaluation (need service changes, which this task does not allow).

## Result (2026-12-08)
Release candidate ready for owner testing: OWNER_TEST_1.3.md, evidence-1.3/README.md.
Not done from EVIDENCE_SPEC.md: the deferred items above; transcription confidence
(the service does not return it); per-chunk retry of long audio (one job per recording).
The 1.2.0 ZIP in this copy had been rewritten by a build with unchanged version; it was
restored from auditor-v1-20261201 and matches the recorded SHA-256.
