# Auditor by CtrlRock

**Free, MIT-licensed QA recorder.** The Chrome extension is the recommended starting point for browser testing. Install the community beta from [GitHub Releases](https://github.com/timbataos/auditor/releases), or build it with `cd chrome && npm run build`. Read the [Chrome guide](chrome/README.md) and [privacy information](chrome/docs/PRIVACY.md). Optional speech-to-text uses your own computer; no CtrlRock AI account or infrastructure is required.

### Install the browser extension

1. Download `auditor-chrome-1.7.0.zip` from Releases and extract the complete ZIP.
2. Open `chrome://extensions`, enable Developer mode, then choose Load unpacked and select `auditor-chrome/`.
3. Pin Auditor, open the tab you want to test, and click Record this tab. Choose whether to use the microphone. Review your evidence and export a ZIP when done.

Optional: follow `transcribe-service/LOCAL_SETUP.md` to run a private speech-to-text service on your own computer. The initial download installs a public model and dependencies, not an account or paid API. The browser package ships with loopback-only transcription network policy. Recording and export do not require transcription.

**Beta status:** Linux automated browser tests use synthetic tab/microphone sources. Physical Windows/macOS microphone capture, fresh local launcher installation on those platforms and independent security review remain pending. Do not treat it as certified production software. Check evidence before sharing; raw audio and video are not redacted.

The desktop application instructions follow below.

## Desktop Auditor

Auditor records QA feedback on your own computer. It records the screen and
your voice while you test software. You place numbered markers and draw on
the screen, then export a bundle that a person or an AI can review.

- Nothing is uploaded. There is no AI service, account or network use. The
  only exception is the optional speech model, which downloads only after
  you click **Download model** and confirm.
- Recording starts only when you press **Record** or the shortcut.
- Typed keys are never logged. See [Privacy](#privacy).

Built for **Windows first**, with **Linux X11** support. **Wayland is not
supported** (see [Platforms](#platforms)).

## Install and run (from source)

Needs Python 3.10 or later. Everything installs with pip, so no system
packages are needed.

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate     Linux: source .venv/bin/activate
pip install -r requirements.txt
pip install -r requirements-optional.txt   # optional: speech-to-text
python -m auditor
```

Windows packaging: see [docs/WINDOWS_PACKAGING.md](docs/WINDOWS_PACKAGING.md).

## Using it

A small toolbar sits at the top of the screen. Drag it by the `⋮⋮` handle.

| Button | Default shortcut | What it does |
|---|---|---|
| ● Record / ■ Stop | Ctrl+Alt+R | Start or stop recording |
| ❚❚ / ▶ | Ctrl+Alt+P | Pause or resume. Paused time is left out of the recording |
| ⚑ Marker | Ctrl+Alt+M | Adds the next numbered marker and saves a clean and an annotated screenshot |
| 📷 | Ctrl+Alt+S | Screenshot only (clean and annotated) |
| ✎ Draw | Ctrl+Alt+D | Turns drawing on or off. Esc also stops drawing |
| 〰 ➚ ◯ | – | Pen, arrow, circle |
| ↶ | Ctrl+Alt+Z | Undo last drawing |
| ⌫ | Ctrl+Alt+X | Clear drawings |
| ☰ | – | Review and export, Settings, open sessions folder, Quit |

While recording, the toolbar shows a blinking red `REC` and the elapsed
time. When paused, it shows `Paused` in yellow. You can change shortcuts in
Settings. Each shortcut must use Ctrl, Alt or Win; F-keys may be used alone.

**A good way to test:** press Marker when you see a problem, then say what is
wrong. Speech from up to 10 s before to 25 s after a marker is linked to it.
Speech elsewhere is kept as *unmarked feedback*.

When you stop, the **Review and export** window opens:

1. **Speech**: turn speech into text on this computer (faster-whisper),
   untick lines to leave them out, or edit them.
2. **Markers and images**: add notes, leave items out, or black out parts
   of a screenshot. Key frames come from the video, so boxes on a
   screenshot do not cover them. Press **Load key frames** to check, black
   out or drop them too.
3. **Export**: leave out time ranges or click positions, then save:
   - a **review bundle** (small zip for AI or human review), or
   - a **full archive**: the review bundle plus the raw session (video,
     audio, original screenshots, full transcript, event log). The raw
     session is **not** redacted. Untick *Include the raw, unredacted
     session* to leave all of it out (only `session.json` is then added).

### Review bundle contents

```
review_bundle/
  README_AI.md          how to read the bundle; observed vs inferred
  report.html           one self-contained page with images inline
  timeline.json         markers, matched speech, unmarked feedback, observations,
                        inferred tasks, key frames (schema auditor.timeline/1)
  transcript.txt/.srt   relative timestamps; markers in the TXT
  screenshots/          mNNN_clean.png, mNNN_annotated.png, shotNNN_*.png
  keyframes/            JPEGs at each distinct screen + one every 30 s, deduplicated
  session.json          length, screen size, frame rate, mic status, errors
```

All times are seconds from the start of the recording, with paused time
left out. *Observed* items (speech, markers, clicks, screenshots, drawings)
are kept apart from *inferred tasks*. Inferred tasks are guessed from cue
words in English and Lithuanian ("should", "doesn't", "neveikia",
"reikia"...). Each says what it was based on and how confident it is.

### Command line (no display needed)

```bash
python -m auditor list
python -m auditor recover                       # fix interrupted sessions
python -m auditor transcribe SESSION_DIR [--model small] [--language lt] [--download]
python -m auditor import-transcript SESSION_DIR file.srt
python -m auditor export SESSION_DIR --out review.zip
python -m auditor export SESSION_DIR --out archive.zip --full [--no-raw]
python scripts/make_demo.py demo-output         # synthetic sample session + exports
```

`transcribe` never downloads a model unless you pass `--download`.

## How it works

| Part | File | Notes |
|---|---|---|
| Clock | `auditor/clock.py` | Monotonic. Media time leaves out pauses |
| Screen video | `auditor/video.py`, `gui/capture.py` | Qt grabs the screen at native resolution. A writer thread sends exactly one frame per 1/10 s of media time to FFmpeg (H.264, or MPEG-4 if x264 is missing), so frame *n* = *n*/10 s |
| Crash safety | `auditor/storage.py`, `session.py` | Video in 30 s Matroska segments; mic WAV headers refreshed every 2 s; events in append-only JSONL; manifest written atomically. A lock file marks a live recording, so a second copy of Auditor never "recovers" it. On start, interrupted sessions are offered for recovery |
| Microphone | `auditor/audio.py` | Qt Multimedia, 4 s buffer. One WAV per recording run, placed on the timeline by its start time. Lost samples (after a stall) are replaced by silence and logged as `audio_gap`, so later speech keeps its time. A missing or failing mic only adds a warning; screen recording continues |
| Cursor and clicks | `auditor/pointer.py`, `gui/app.py` | Cursor drawn into frames; clicks shown as rings and logged (not clicks on Auditor itself) |
| Drawing | `auditor/annotations.py`, `gui/overlay.py` | Transparent overlay. Shapes are also painted into the video frames and into annotated screenshots at native scale |
| Shortcuts | `auditor/shortcuts.py` | Windows `RegisterHotKey`, X11 `XGrabKey`. Holding a key does not repeat the action |
| Review/export | `timeline.py`, `keyframes.py`, `redaction.py`, `report.py`, `export.py` | Zips are written to a temp file and then renamed |
| Speech-to-text | `auditor/transcript.py` | faster-whisper, CPU int8, `local_files_only=True` |

Session folder: `session.json`, `events.jsonl`, `video/seg_*.mkv`,
`audio/mic_*.wav`, `screenshots/`, `transcript.json`, `review.json` (your
edits), and `derived/screen.mkv` + `derived/mic.wav` after stopping.

Settings live in `%APPDATA%\Auditor\config.json` (Linux:
`~/.config/auditor/`). Sessions go to `Documents/Auditor Sessions`. Speech
models go to `%LOCALAPPDATA%\Auditor\models`.

## Privacy

- No keyboard hook is installed. Global shortcuts ask the OS for only the
  configured key combinations. On Windows, `GetAsyncKeyState` is called only
  for the three mouse buttons. The event log refuses any keyboard event or
  key field, and a test scans the source for keylogging APIs.
- Cursor positions are logged 5 times a second while recording (you can turn
  this off in Settings). They are never included in the review bundle.
- Redaction applies to the review bundle and to the review copy inside the
  full archive. It does not change the raw session files, which go into the
  full archive only if you tick the raw option.

## Platforms

| | Windows 10/11 | Linux X11 | Linux Wayland |
|---|---|---|---|
| Screen recording | yes | yes | **no**: Wayland blocks it (the app warns) |
| Global shortcuts | yes | yes | no: they work only while an Auditor window has focus |
| Click events | yes | yes | no |
| Toolbar/drawings left out of video | yes (Win10 2004+) | no: the toolbar shows in the video | – |
| Transparent drawing layer | yes | needs a compositing window manager | – |

On Wayland, log in with an X11 session (for example "Ubuntu on Xorg").
macOS is not supported in V1. Only one screen is recorded (pick it in
Settings).

## Tests

```bash
pip install -r requirements-dev.txt
python -m pytest -q tests          # runs headless (Qt offscreen); ~30 s
```

All tests use synthetic data: generated frames, a generated tone as the
microphone, made-up transcripts and a fake clock.

### What is tested and what is not

**Tested automatically on Linux (headless, Qt offscreen, real FFmpeg):**
clock and pause logic; atomic files; torn JSONL lines; WAV header repair;
recovery of an interrupted session, including a corrupt last video segment;
exact frame counts (frame n = n/10 s) across pause/resume; odd screen sizes;
audio segments placed on the timeline; recording that carries on after a mic
failure; speech-to-marker matching; unmarked feedback; observed vs inferred;
TXT/SRT output; keyframe scene detection and deduplication; bundle and
archive contents; redaction of text, images, time ranges and items;
self-contained HTML; no model download without consent; shortcut parsing;
the no-keylogging source guard; click detection; key-repeat debounce;
the archive without raw files holding nothing that was removed; black boxes
and drops on key frames; apostrophes in folder names; a live session not
being recovered; recovered length taken from the media; audio gap padding;
a stopped mic after failure; markers and screenshots saved when you stop
straight after them; drawing and annotated
rendering at 2× scale; the GUI flow on a virtual screen (record, draw with
mouse events, marker through the shortcut signal path, pause/resume, undo,
stop, finalize); the review dialog saving edits; the settings dialog
rejecting unsafe shortcuts; the CLI in a separate process with no Qt app.

**Not tested (no real desktop, microphone or Windows machine was available):**
- anything on Windows: global shortcuts, click polling, capture exclusion,
  DPI handling, the Qt microphone (WASAPI), the PyInstaller build;
- on Linux X11: XGrabKey shortcuts, XQueryPointer clicks, real screen
  capture speed, overlay transparency under a compositor;
- real microphone capture on any OS (Qt Multimedia could not load on the
  build server: `libpulse.so.0` missing);
- faster-whisper transcription and model download (package not installed);
- performance on 4K or multi-monitor setups, and recordings of several hours;
- how the report looks in a browser (checked as HTML text and images only).

## Known limitations

- The video is a sequence of screen grabs taken by Qt. On large screens a slow
  PC may fall behind. Frames are then repeated to keep sync, and an
  `encoder_warning` is logged.
- Audio is placed by start time per run. It is not resampled against the
  screen clock, so a long run without pausing may drift by the sound card's
  clock error (often a few tenths of a second per hour; not measured).
- Inferred tasks use simple word matching. They are hints, and the bundle
  says so.
- The HTML report is the single review document. There is no PDF.
- No marker text entry while recording; add notes in the Review window.
