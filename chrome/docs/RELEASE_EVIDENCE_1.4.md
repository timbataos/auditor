# Auditor 1.4.0 — release evidence (2026-12-23)

Source: 5b8fd34. Original 1.3.0 candidate remains at 7f47de5.

The full regression was run during development. Unit and recording/toolbar smoke tests were rerun after final layout changes; public UI tested actual unpacked extension in Chromium light/dark, desktop and narrow viewport. Browser recording tests use synthetic tab video and fake microphone. English real-model transcription verified; Windows and real human tab capture, Lithuanian/Spanish accuracy, independent security review and publication remain pending. Initial transcription test failed due to missing worktree service environment, then passed after linking existing test venv/model. Initial UI test used an invalid Chrome extension origin, corrected and rerun. Private infrastructure not changed.

### unit

```
ℹ tests 61
ℹ suites 0
ℹ pass 61
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 2532.18723
```

### desktop

```
55 passed in 32.00s
```

### service

```
35 passed in 16.19s
```

### smoke

```
{"passed":49,"failed":0,"total":49}
```

### toolbar

```
{"passed":93,"failed":0,"total":93}
```

### tx

```
38 passed, 0 failed
```

### v13

```
{"passed":31,"failed":0,"total":31}
```

### upgrade

```
{"passed":9,"failed":0,"total":9}
```

### public-ui

```
PASS public UI light/dark, narrow and desktop, no page errors
```

## Packages
- auditor-chrome-1.4.0.zip: SHA-256 `a90215a3801d846f52a4495c05e714303f2c72fd2d41a0ad04b88688a9a0dd70`
- auditor-store-1.4.0.zip: SHA-256 `53a823c6ca826193e9e5d23b63c23c5103f6f0fbfeadf0347d85c97ab5701e99`
