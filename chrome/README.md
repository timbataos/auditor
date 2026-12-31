# Auditor by CtrlRock for Chrome

Free QA recorder · 1.7.0 community beta. See USER_GUIDE.md, PRIVACY.md and TROUBLESHOOTING.md.

Record one browser tab for QA feedback: the page at up to 10 frames per
second, your voice, numbered markers, drawings and the page element you
point at. Then review, black out or remove anything private, and export a
bundle an AI (or a person) can read. Everything stays on your computer,
unless you turn on automatic transcription (version 1.1), which sends only
the microphone audio to a service you run yourself on your private network.

This is the browser version of the Auditor desktop app. It writes the same
timeline format (`auditor.timeline/1`).

## Install (Load unpacked)

1. Unzip `auditor-chrome-1.7.0.zip`. You get `auditor-chrome/`,
   `companion/`, `transcribe-service/`, `TRANSCRIPTION.md`, `CHANGELOG.md` and this file.
2. Open `chrome://extensions` in Chrome (version 116 or later).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the `auditor-chrome` folder (the one
   with `manifest.json` in it).
5. Pin the Auditor button: click the puzzle icon in the toolbar, then the pin.
6. Optional: open `chrome://extensions/shortcuts` to change the shortcuts.

To update, replace the files **inside the same folder** and click the reload
arrow on the extension's card. Recordings are kept. Do not remove the
extension and do not load it from another folder: Chrome would treat it as a
new extension, and removing it deletes the recordings.

## Record

1. Open the page you want to test and click the Auditor button.
2. Tick **Record my microphone** if you want to talk. The first time, click
   **Allow microphone…** and allow it in the tab that opens. Chrome only
   asks on a visible page, so this is a separate step.
3. Click **Record this tab**. A red dot and timer appear in a small toolbar
   on the page, and the Auditor button shows **REC**. Chrome also shows its
   own sharing sign on the tab.
4. While you test:
   - **Mark** places a numbered marker and saves two screenshots: a clean
     one and one with your drawings and the marker number.
   - **Mark element**: click any part of the page. The marker then holds the
     element's tag, visible label, a CSS selector and its position.
   - **Draw, Arrow, Circle, Highlight**: click a tool (its button turns
     red), draw on the page and talk, then click the same tool again. That
     saves a numbered marker with a clean and an annotated screenshot, clears
     the drawing and gives the page back its mouse. Switching to another tool
     saves a drawing first; an empty drawing never makes a marker. **Undo**
     and **Clear** work while drawing. Esc never throws a drawing away. If a
     save fails, the drawing stays and the toolbar offers **Retry**. If the
     page loads again or the tab closes first, the drawing is still saved as
     a marker, with the picture taken when you began to draw.
   - While drawing: **Enter** saves, **Z** or **Ctrl+Z** undoes, **Delete**
     clears, **1–4** switch tool, **Esc** leaves the tool if nothing is drawn.
     These keys work only while a tool is on, and no key is ever recorded.
   - **Pause** / **Resume**: an unfinished drawing is saved first. Paused
     time is left out of the recording and the timeline.
   - The **Mic** label in the toolbar warns you if your voice is not being
     recorded.
   - **Stop** ends the recording and opens the Sessions page.
   - You can drag the toolbar by the dot, and make it smaller with **‹**.
5. The popup has the same buttons and lists your shortcuts. Chrome leaves a
   suggested shortcut unassigned, without saying so, when another program or
   extension uses it; the popup shows which are unassigned. Set them at
   `chrome://extensions/shortcuts` (the **Shortcuts** button). Auditor never
   overrides a shortcut you chose.

   | Action | Suggested |
   |---|---|
   | Draw tool (press again to save) | Ctrl+Shift+1 |
   | Arrow tool | Ctrl+Shift+2 |
   | Circle tool | Ctrl+Shift+3 |
   | Highlight tool | Ctrl+Shift+4 |
   | Place marker, Pause/resume, Stop | not suggested: Chrome allows only four suggestions. Set your own. |

   On Windows, Alt+Shift often switches the keyboard language, which is why
   1.2 no longer suggests it.

Recording continues when you follow links in the same tab. It stops on its
own, and keeps what was saved, when you close the tab or Chrome stops the
capture.

### Popup options

- **Keep page address details**: by default page addresses are saved
  without the part after `?` or `#`, which often holds tokens or search terms.
- **Note page errors**: off by default. When on, script errors, failed
  promises and failed image/script loads on the recorded page are noted
  (message shortened, addresses without query). `console.error` calls and
  network details are not seen. To see script errors, Auditor adds a small
  listener to the page's own scripts; it does this only when this option is
  on. A page could fake such reports, so treat them as the page's claims.

## What is and is not recorded

Recorded: the tab picture, your microphone (if you allow it), the time of
each marker, pause and drawing, click positions and button (left, right,
middle), the label of a clicked button, menu item or tab, page addresses as
described above, the viewport size, details of elements you pick, and on Odoo
pages the model, view, action and record ids. Button labels can contain names
shown on the page: **Leave out click positions and button names** removes them.

Not separately collected: typed keys, form field values, passwords, cookies,
headers, network data or other tabs. The visible recording, screenshots and
spoken feedback can still contain sensitive information. Labels of picked elements never come from field
values; e-mail addresses and long numbers in labels are masked.

Nothing is sent anywhere by default. Automatic transcription (off until you
turn it on and agree once for an address) sends **only microphone audio** to
your own self-hosted service, never to a cloud service; see
[TRANSCRIPTION.md](TRANSCRIPTION.md). The extension's pages may connect only
to `self`, `127.0.0.1` and explicitly configured private addresses in custom builds
(`connect-src`), load no outside scripts, and have no analytics. It
requires `activeTab`, `scripting`, `tabCapture`, `offscreen` and
`storage`. Optional site-specific permissions can be granted for toolbar restoration.

## Transcribe

Chrome has no built-in offline speech-to-text that an extension can use,
so Auditor does not pretend to transcribe in the browser. Pick one:

0. **Automatic (version 1.1, opt-in).** Your own transcription service transcribes
   the microphone audio locally or in a custom private-network build and the transcript appears on the
   Sessions page, in English, Lithuanian or Spanish (or detected). Works for
   old sessions too. Setup, privacy and update steps: [TRANSCRIPTION.md](TRANSCRIPTION.md).
1. **Local companion (recommended).** On the Sessions page click **Save
   microphone audio**. Then, with Python 3.10+:

   ```
   pip install faster-whisper
   cd companion
   python3 transcribe_audio.py ~/Downloads/SESSION_mic.webm --model small --download
   ```

   `--download` is needed only the first time (the model, 75 MB to 3 GB,
   comes from Hugging Face). After that it works offline. The included companion uses the bundled Auditor Python support modules. It writes `SESSION_mic.srt` and `SESSION_mic.transcript.json`;
   import either on the Sessions page.
2. **Import** any `.srt` file, or a desktop `transcript.json`.
3. **Type it yourself**: one line per remark, such as `0:42 Save does nothing`.

You can fix wording or untick lines before export.

## Review and export

On the Sessions page (**Sessions** in the popup):

- **Recover** a recording that was cut short (Chrome crash, extension
  reload). Everything saved up to that moment is kept; recordings are saved
  in one-second pieces.
- For each marker: edit the note, untick the marker, drop the element
  details, or **Black out areas** by dragging boxes over private parts.
- Read **Checks before export**: it lists what may be missing.
- Set each marker's category, and the project name and version you tested.
- If you black out a marker screenshot, its before and after pictures are
  left out unless you black them out too.
- Untick key frames you do not want, or black out parts of them. Boxes on a
  marker do not cover key frames or the raw video: check those as well.
- Leave out click positions, page addresses, page errors or whole time ranges.
- **Export review bundle (.zip)** saves `auditor_SESSION_review.zip`:

  | File | What |
  |---|---|
  | `findings.md` | One entry per marker: observed facts, then suggestions |
  | `manifest.json` | Completeness checks and a SHA-256 for every file |
  | `report.html` | Everything on one page, images included |
  | `timeline.json` | Markers, speech, observations, inferred tasks |
  | `transcript.txt`, `transcript.srt` | Speech with times |
  | `screenshots/m001_clean.png`, `…_annotated.png` | Marker screenshots |
  | `screenshots/m001_before.jpg`, `…_after.jpg` | The tab shortly before and after |
  | `keyframes/kf_…ms.jpg` | One frame per distinct screen and one every 30 s |
  | `session.json` | Recording facts, including the measured frame rate |
  | `README_AI.md` | How an AI reviewer should read the bundle |

  Removed items are not written to the bundle at all, and blacked-out images
  are new files with solid boxes, so the hidden pixels are gone. The option
  **Also include raw video and microphone audio** adds `raw_media/`: these
  are the original files and are **not** redacted.

The timeline keeps what was observed (speech, markers, clicks, pages,
errors) apart from **inferred** tasks, which come from simple word matching
and must be checked. Speech not near any marker is kept as unmarked feedback.

## Limits

- **Pages Chrome protects** (`chrome://` pages, the Chrome Web Store, other
  extensions, the PDF viewer) cannot show the toolbar. Recording them may
  also be refused. Use the popup buttons and shortcuts there.
- **Following links to another site.** The picture keeps recording, but
  Chrome may withdraw the extension's access to the new site, so the
  toolbar cannot come back on its own. The Auditor button then shows
  **REC!**; click it. The popup brings the toolbar back, or offers **Always
  allow on this site**, which asks Chrome for access to that one site only. Markers still work from
  the popup and shortcuts meanwhile, but have no drawings or page details.
- **Frame rate**: Auditor asks Chrome for at most 10 frames per second and
  measures what it got (`session.json` → `capture`). Chrome sends a new frame
  only when the page changes, so a still page measures lower.
- **Toolbar in the video**: the tab picture includes the toolbar and
  drawings. Marker screenshots hide the toolbar first; key frames may show it.
- **Shortcuts** work only while Chrome has focus, and Chrome allows at most
  four suggested ones (see the table above). Some keys may clash with your system or other
  extensions; change them at `chrome://extensions/shortcuts`.
- **Microphone and video** are recorded separately. They start within a few
  hundredths of a second of each other; `session.json` gives each start offset.
- **Storage**: recordings use the browser's storage for this profile
  (about 20 MB a minute at 1080p). Delete old sessions on the Sessions page.
- **Single-page apps** that change address without loading a page are not
  logged as navigations.
- Exports over 4 GB are refused (no ZIP64).

## For developers

No build tools or dependencies are needed to run the extension.

```
npm run icons     # redraw icons
npm test          # unit tests (Node 20+); parity checks run against ../auditor if present
npm run build     # dist/auditor-chrome/ and dist/auditor-chrome-<version>.zip (AUDITOR_TX_CONNECT adds a private endpoint to the CSP)
npm run smoke     # real Chromium smoke test; needs Playwright (see tests/smoke/smoke.mjs)
npm run smoke:tx  # real Chromium + real transcription service and model (needs ../transcribe-service set up)
```

## Optional local transcription launcher

See transcribe-service/LOCAL_SETUP.md for the simplified setup. The first run downloads dependencies and the pinned speech model after confirmation. No account is required.
