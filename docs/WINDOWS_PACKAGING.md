# Windows packaging (V1 – instructions, not yet tested)

These steps have **not** been run in V1. The build was developed and tested on
Linux only. Follow them on a Windows 10 (2004 or later) or Windows 11 PC and
report what breaks.

## 1. Run from source first

```powershell
py -3.12 -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python -m auditor
```

Check before packaging:

1. The toolbar appears at the top of the screen.
2. **Record** starts the red `REC` timer. Windows may ask for microphone
   permission (Settings → Privacy → Microphone → allow desktop apps).
3. Ctrl+Alt+M adds a marker while another app has focus.
4. Draw with the pen, then add a marker. The `_annotated.png` shows the
   drawing; the `_clean.png` does not.
5. Stop, then export a review bundle and open `report.html`.
6. Run the tests: `.venv\Scripts\pip install pytest` then
   `.venv\Scripts\python -m pytest -q tests`.

## 2. Build with PyInstaller

```powershell
.venv\Scripts\pip install pyinstaller
.venv\Scripts\pyinstaller packaging\auditor.spec --noconfirm
```

The app is in `dist\Auditor\`. Start `Auditor.exe`. The FFmpeg binary from
`imageio-ffmpeg` is bundled. Auditor finds it inside the bundle, through the
`imageio_ffmpeg` package, through the `AUDITOR_FFMPEG` environment variable,
or on `PATH`.

## 3. Optional speech-to-text

`faster-whisper` is left out of the build to keep it small. To include it,
install `requirements-optional.txt` before building, remove `faster_whisper`
from `excludes` in the spec, and add
`collect_dynamic_libs("ctranslate2")` to `binaries` (import it from
`PyInstaller.utils.hooks`). Models are not bundled.
Users download one from the Review window, and only after they confirm.

## 4. Installer and signing (not done)

- Wrap `dist\Auditor` with Inno Setup or WiX to make an installer.
- Sign `Auditor.exe` and the installer. Unsigned apps trigger SmartScreen
  warnings, and some antivirus tools flag apps that capture the screen.
- The licences to ship with it: LGPL (Qt/PySide6), the FFmpeg build's licence
  (imageio-ffmpeg ships a GPL build that includes x264), and MIT for
  faster-whisper if you include it. Check these before you distribute it.

## Windows details the code relies on (unverified on real hardware)

| Feature | API | Fallback |
|---|---|---|
| Global shortcuts | `RegisterHotKey` (only the configured combinations) | Shortcuts work only when an Auditor window has focus |
| Click events | `GetAsyncKeyState` on the mouse-button keys only | No click events |
| Keep toolbar/drawings out of the video | `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` (Windows 10 2004+) | Toolbar shows in the video; clean screenshots briefly hide it |
| Native-resolution capture | Per-monitor DPI awareness v2 | Capture may be scaled on HiDPI screens |
| Microphone | Qt Multimedia (WASAPI) | Recording continues without audio, with a warning |
